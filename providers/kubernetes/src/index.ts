import {
  envIdAdoptable,
  BootstrapReport,
  CONTROL_RUNTIME,
  IsletError,
  OPTIONAL_FIELDS,
  REQUIRED_FIELDS,
  type DiagnosticEvent,
  type Capabilities,
  type Diagnostics,
  type PauseDescriptor,
  type Placement,
  type ResolvedSpec,
  type RuntimeRequest,
  type Status,
} from "@islet/protocol";
import { randomBytes } from "node:crypto";
import { connect as tcpConnect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { placementFor, sha256 } from "@islet/core";
import { boundDiagnostics, defineProvider, startedRuntimes, inputsContext, inputsTelemetry, latest, MAX_LOG_LINES, pauseLevel, refuseUnmet, type Provider } from "@islet/provider-kit";
import { explain, logTargets, newestFirst, podSummary, toEvent, type KubeEvent } from "./diagnose.ts";
import { parseConfig, type KubernetesConfig, type KubernetesConfigInput } from "./config.ts";
import { kubeClient, loadKubeAuth, type KubeClient, type KubeObject } from "./kube.ts";
import {
  ANNOTATION,
  DELIVERED,
  quantityBytes,
  cleanupPod,
  diskPlan,
  volumeClaim,
  type DiskMount,
  LABEL,
  MAIN,
  RUN_DIR,
  diskClaim,
  diskName,
  envLabels,
  inputsSecret,
  inputsSecretName,
  networkPolicy,
  objectName,
  ownerHash,
  paths,
  pod as podManifest,
  podInputs,
  poolName,
  poolNetworkPolicy,
  service as serviceManifest,
  shapeHash,
  warmPod,
  type EnvIdentity,
  type InputsFile,
} from "./manifests.ts";
import { lastActiveAt, observe, withBootstrap, withFallbackProblem, type Observed } from "./status.ts";
import { prepareSource, probeDisks, snapshotOf, snapshotReady, volumeSnapshots, type DiskContext, type PreparedSource } from "./disks.ts";
import { zoneHandlers } from "./zones.ts";

export { parseConfig, loadConfig, KubernetesConfig, OPENSHIFT_DEFAULTS, type KubernetesConfigInput } from "./config.ts";
export { kubeAuthFromValues, kubeClient, loadKubeAuth, parseKubeconfig, type KubeAuth, type KubeAuthValues, type KubeClient, type KubeObject } from "./kube.ts";
/** What the provider needs, as data: access reviews check it, and the setup artifacts grant it. */
export { PERMISSIONS, WITHOUT, permissionViews, rbacResource, roleYaml, clusterRoleYaml, type Permission } from "./access.ts";
export { setupFiles } from "./setup.ts";

const VERSION = "0.2.0";
const MERGE = { contentType: "application/merge-patch+json" };
const SUPPORTED: string[] = [...REQUIRED_FIELDS];
/** Pending or provisioning longer than this is worth explaining. */
const SLOW_MS = 20_000;
/**
 * The envIds it takes: its own, and the ssh provider's `env-<host>-<id>` (a move from ssh keeps one), up to 48
 * characters, so `islet-<envId>-cleanup` stays within a label's 63.
 */
const ENV_IDS = { hosted: true, maxLength: 48 } as const;
/** Diagnostics are a handful of API calls; reuse them across the console's once-a-second polls. */
const DIAGNOSTICS_TTL_MS = 5_000;
/** The pod goes, the disk stays: the PersistentVolumeClaim is still billed by the cluster's storage. */
const PAUSE: PauseDescriptor[] = [
  {
    level: "stop",
    default: true,
    label: "Stop",
    billing: "storage",
    survives: "disk",
    resumeSeconds: { typical: 20 },
    notes: [{ severity: "info", text: "The pod is deleted and its disk (a PersistentVolumeClaim) is kept, then attached to a new pod on resume." }],
  },
];

interface Env {
  envId: string;
  /** The inputs Secret: identity, desired state, and which pod and disk are the environment's. */
  anchor: KubeObject;
  podName: string;
  disk: string | undefined;
  /** The current pod receives inputs through exec (a claimed warm pod). */
  warm: boolean;
  pod: KubeObject | undefined;
}

export interface KubernetesProviderOptions {
  config: KubernetesConfigInput | KubernetesConfig;
  /** Defaults to credentials from the config's kubeconfig or the in-cluster service account. */
  client?: KubeClient;
  now?: () => number;
  /** How long a probe's test objects, and a disk snapshot, are waited for (tests shorten it). */
  diskWaitMs?: number;
}

const isPodDone = (pod: KubeObject | undefined) => {
  const phase = (pod?.status as { phase?: string } | undefined)?.phase;
  return phase === "Failed" || phase === "Succeeded";
};
const isReady = (pod: KubeObject) => ((pod.status?.conditions as { type: string; status: string }[] | undefined) ?? []).some((c) => c.type === "Ready" && c.status === "True");

export function kubernetesProvider(options: KubernetesProviderOptions): Provider {
  const config = parseConfig(options.config);
  const kube = options.client ?? kubeClient(() => loadKubeAuth({ ...(config.kubeconfig ? { kubeconfig: config.kubeconfig } : {}), ...(config.context ? { context: config.context } : {}) }));
  const ns = config.namespace;
  const now = options.now ?? Date.now;
  const diagnosticsCache = new Map<string, { at: number; key: string; value: { observed: Observed; diagnostics: Diagnostics } }>();
  const disks: DiskContext = { kube, config, now, ...(options.diskWaitMs !== undefined ? { probeWaitMs: options.diskWaitMs } : {}), pollMs: Math.min(config.suspendPollMs, 1000) };
  const diskWaitMs = options.diskWaitMs ?? 60_000;

  const get = (path: string) => kube.request(`GET`, path, undefined, { allow404: true }) as Promise<KubeObject | undefined>;
  const remove = (path: string) => kube.request("DELETE", path, { propagationPolicy: "Background" }, { allow404: true });
  const listBy = async (collection: string, selector: string) =>
    ((await kube.request<{ items?: KubeObject[] }>("GET", `${collection}?labelSelector=${encodeURIComponent(selector)}`)).items ?? []);
  const createOrKeep = async (path: string, object: KubeObject) => {
    try {
      return await kube.request("POST", `${path}?fieldValidation=Strict`, object);
    } catch (error) {
      if (error instanceof IsletError && error.code === "conflict") return undefined;
      throw error;
    }
  };
  const annotate = (envId: string, annotations: Record<string, string | null>) =>
    kube.request("PATCH", `${paths.secrets(ns)}/${inputsSecretName(envId)}`, { metadata: { annotations } }, MERGE);

  const findEnv = async (envId: string): Promise<Env | undefined> => {
    const anchor = await get(`${paths.secrets(ns)}/${inputsSecretName(envId)}`);
    if (anchor?.metadata.labels?.[LABEL.envId] !== envId) return undefined;
    const a = anchor.metadata.annotations ?? {};
    const podName = a[ANNOTATION.pod] ?? objectName(envId);
    const pod = await get(`${paths.pods(ns)}/${podName}`);
    // A pod by that name that is not this environment's (a reused name) does not count.
    const own = pod?.metadata.labels?.[LABEL.envId] === envId ? pod : undefined;
    return { envId, anchor, podName, disk: a[ANNOTATION.disk], warm: a[ANNOTATION.delivery] === "exec", pod: own };
  };
  const mustFind = async (envId: string) => {
    const env = await findEnv(envId);
    if (!env || env.anchor.metadata.deletionTimestamp) throw new IsletError("not_found", `environment ${envId} not found`);
    return env;
  };

  const readBootstrap = async (pod: KubeObject): Promise<BootstrapReport | undefined> => {
    const result = await kube.exec(ns, pod.metadata.name, MAIN, ["/bin/sh", "-c", `cat ${RUN_DIR}/bootstrap.json 2>/dev/null || true`]);
    if (!result.stdout.trim()) return undefined;
    const parsed = BootstrapReport.safeParse(JSON.parse(result.stdout));
    return parsed.success ? parsed.data : undefined;
  };

  /** Warm pods start without inputs; copy them from the env's Secret. Idempotent through a marker file. */
  const deliverInputs = async (envId: string, pod: KubeObject) => {
    const secret = await get(`${paths.secrets(ns)}/${inputsSecretName(envId)}`);
    const data = secret?.data?.["inputs.json"];
    if (!data) throw new IsletError("internal", `inputs Secret for ${envId} is missing`);
    const json = Buffer.from(data, "base64");
    const script = `set -e; umask 077; [ -e ${DELIVERED} ] && exit 0; head -c ${json.length} > ${RUN_DIR}/.inputs.tmp; mv ${RUN_DIR}/.inputs.tmp ${RUN_DIR}/inputs.json; touch ${DELIVERED}`;
    const result = await kube.exec(ns, pod.metadata.name, MAIN, ["/bin/sh", "-c", script], json.toString("utf8"));
    if (result.exitCode !== 0) throw new IsletError("backend_unavailable", `delivering inputs to ${envId} failed: ${result.stderr.trim()}`);
  };

  const placementOf = (env: Env): { placement?: Placement } => {
    const text = env.anchor.metadata.annotations?.[ANNOTATION.placement];
    try {
      return text ? { placement: JSON.parse(text) as Placement } : {};
    } catch {
      return {};
    }
  };

  const identity = (env: Env) => {
    const a = env.anchor.metadata.annotations ?? {};
    const json = <T>(value: string | undefined, fallback: T): T => (value ? (JSON.parse(value) as T) : fallback);
    return {
      owner: a[ANNOTATION.owner] ?? "",
      specHash: a[ANNOTATION.specHash] ?? "",
      labels: json<Record<string, string>>(a[ANNOTATION.labels], {}),
      runtimes: json<RuntimeRequest[]>(a[ANNOTATION.runtimes], []),
    };
  };

  const observeEnv = async (env: Env): Promise<{ observed: Observed; report?: BootstrapReport }> => {
    const observed = observe(env.anchor, env.pod, env.warm);
    if (!observed.readBootstrap || !env.pod) return { observed };
    try {
      const report = await readBootstrap(env.pod);
      // The real bundle reports `step: inputs` while it waits; delivery is idempotent (a marker file).
      if (env.warm && (!report || (report.state === "running" && report.step === "inputs"))) await deliverInputs(env.envId, env.pod);
      return { observed: withBootstrap(observed, report, env.warm), ...(report ? { report } : {}) };
    } catch (error) {
      if (error instanceof IsletError && (error.code === "forbidden" || error.code === "backend_unavailable")) {
        if (observed.state === "ready") return { observed: { state: "ready" } };
        return { observed: { state: "bootstrapping", phase: "init", message: `cannot read bootstrap state: ${error.message}` } };
      }
      throw error;
    }
  };

  const listEvents = async (name: string): Promise<DiagnosticEvent[]> => {
    const selector = encodeURIComponent(`involvedObject.name=${name}`);
    const list = await kube.request<{ items?: KubeEvent[] } | undefined>("GET", `/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`, undefined, { allow404: true });
    return (list?.items ?? []).map(toEvent);
  };
  const note = (what: string, error: unknown): DiagnosticEvent => ({
    type: "Warning",
    reason: "DiagnosticsUnavailable",
    message: `cannot read ${what}: ${error instanceof IsletError && error.code === "forbidden" ? "forbidden" : error instanceof Error ? error.message : String(error)}`,
    object: `Namespace/${ns}`,
  });
  const secretValues = (env: Env): string[] => {
    const data = env.anchor.data?.["inputs.json"];
    if (!data) return [];
    try {
      return Object.values((JSON.parse(Buffer.from(data, "base64").toString("utf8")) as InputsFile).secrets ?? {});
    } catch {
      return [];
    }
  };

  /** Events, logs and the pod and PVC status, gathered only for environments that are not healthy. Missing RBAC leaves a note, not an error. */
  const diagnose = async (env: Env, observed: Observed): Promise<{ observed: Observed; diagnostics: Diagnostics }> => {
    const pod = env.pod;
    const key = JSON.stringify([observed, pod?.status ?? null]);
    const cached = diagnosticsCache.get(env.envId);
    if (cached && cached.key === key && now() - cached.at < DIAGNOSTICS_TTL_MS) return cached.value;

    const names = [...new Set([env.anchor.metadata.name, env.podName, env.disk].filter((n): n is string => !!n))];
    const notes: DiagnosticEvent[] = [];
    const [eventLists, pvc] = await Promise.all([
      Promise.all(names.map(listEvents)).catch((error: unknown) => (notes.push(note("events", error)), [] as DiagnosticEvent[][])),
      env.disk ? get(`${paths.pvcs(ns)}/${env.disk}`).catch(() => undefined) : undefined,
    ]);
    let logsDenied: unknown;
    const logs = pod
      ? await Promise.all(
          logTargets(pod).map(async ({ container, previous }) => {
            const query = new URLSearchParams({ container, tailLines: String(MAX_LOG_LINES), ...(previous ? { previous: "true" } : {}) });
            try {
              const text = await kube.request<string>("GET", `${paths.pods(ns)}/${pod.metadata.name}/log?${query}`, undefined, { raw: true });
              return [{ source: `${pod.metadata.name}/${container}${previous ? " (previous)" : ""}`, lines: text.split("\n").filter((line) => line !== "") }];
            } catch (error) {
              if (error instanceof IsletError && (error.code === "forbidden" || error.code === "unauthorized")) logsDenied ??= error;
              return [];
            }
          }),
        ).then((sources) => sources.flat())
      : [];
    if (logsDenied) notes.push(note("logs", logsDenied));
    const refused = env.anchor.metadata.annotations?.[ANNOTATION.podError];
    const created: DiagnosticEvent[] = refused && !pod ? [{ type: "Warning", reason: "FailedCreate", message: refused, object: `Pod/${env.podName}` }] : [];
    const events = [...notes, ...created, ...newestFirst(eventLists.flat())];
    const explained = explain(observed, { pod, pvc, events, logs, final: !pod || isPodDone(pod) });
    const diagnostics = boundDiagnostics({ ...(pod ? { pod: podSummary(pod) } : {}), events, logs }, secretValues(env));
    const value = { observed: explained, diagnostics };
    diagnosticsCache.set(env.envId, { at: now(), key, value });
    return value;
  };

  const unhealthy = (env: Env, observed: Observed) => {
    if (observed.state === "failed" || observed.phase === "degraded") return true;
    if (!["pending", "provisioning", "bootstrapping"].includes(observed.state)) return false;
    const since = Date.parse(lastActiveAt(env.anchor, env.pod) ?? "");
    return Number.isFinite(since) && now() - since > SLOW_MS;
  };

  const toStatus = (env: Env, observed: Observed, extra: { report?: BootstrapReport; diagnostics?: Diagnostics } = {}): Status => {
    const created = env.anchor.metadata.creationTimestamp ?? new Date(0).toISOString();
    return {
      envId: env.envId,
      ...identity(env),
      state: observed.state,
      ...(observed.phase ? { phase: observed.phase } : {}),
      ...(observed.message ? { message: observed.message } : {}),
      ...(observed.problem ? { problem: observed.problem } : {}),
      ...(extra.diagnostics ? { diagnostics: extra.diagnostics } : {}),
      ...(observed.state === "ready" && extra.report ? startedRuntimes(extra.report) : {}),
      createdAt: created,
      lastActiveAt: latest(lastActiveAt(env.anchor, env.pod), extra.report?.activeAt) ?? created,
      ...placementOf(env),
    };
  };

  const statusOf = async (env: Env) => {
    const { observed, report } = await observeEnv(env);
    if (!unhealthy(env, observed)) {
      diagnosticsCache.delete(env.envId);
      return toStatus(env, observed, report ? { report } : {});
    }
    const { observed: explained, diagnostics } = await diagnose(env, observed);
    return toStatus(env, withFallbackProblem(explained), { ...(report ? { report } : {}), diagnostics });
  };
  const status = async (envId: string) => statusOf(await mustFind(envId));

  /** Wait for the environment's pod to be gone, so the next pod mounts the disk alone and reads fresh inputs. */
  const untilPodGone = async (env: Env): Promise<void> => {
    const deadline = now() + config.suspendTimeoutSeconds * 1000;
    const path = `${paths.pods(ns)}/${env.podName}`;
    for (;;) {
      const pod = await get(path);
      if (!pod || pod.metadata.labels?.[LABEL.envId] !== env.envId) return;
      if (now() > deadline) throw new IsletError("backend_unavailable", `environment ${env.envId} did not finish stopping within ${config.suspendTimeoutSeconds}s; try again`);
      await sleep(config.suspendPollMs);
    }
  };

  /**
   * A reused envId (a recreate, an archive coming back) must not adopt what its last life is still
   * deleting: its pod shutting down, its disk going with it (pvc-protection). Wait for them, up to the
   * stop timeout, then refuse with a retryable conflict. A disk that is not being deleted (kept on
   * delete) is the environment's to take back.
   */
  const untilLeftoversGone = async (envId: string): Promise<void> => {
    const deadline = now() + config.suspendTimeoutSeconds * 1000;
    const leftovers = [`${paths.pods(ns)}/${objectName(envId)}`, `${paths.pvcs(ns)}/${diskName(objectName(envId))}`];
    for (;;) {
      const going = (await Promise.all(leftovers.map((path) => get(path)))).filter((object) => object?.metadata.deletionTimestamp);
      if (!going.length) return;
      if (now() > deadline) {
        throw new IsletError("conflict", `environment ${envId} is still being deleted (${going.map((o) => o!.kind?.toLowerCase() ?? "object").join(", ")}); try again shortly`, { retryable: true });
      }
      await sleep(config.suspendPollMs);
    }
  };

  /** The environment's own disk (not a directory on a shared volume), if it has one. */
  const ownDisk = (env: Env): string | undefined => (env.anchor.metadata.annotations?.[ANNOTATION.diskPrefix] ? undefined : env.disk);

  /** The spec the environment was created with, from its inputs. */
  const specOf = (env: Env): ResolvedSpec => (JSON.parse(Buffer.from(env.anchor.data?.["inputs.json"] ?? "", "base64").toString("utf8")) as InputsFile).spec;

  /** A pod of the environment's own (every start after a stop, and the cold path), mounting its inputs Secret and disk. */
  const createEnvPod = async (envId: string, owner: string, spec: ResolvedSpec, disk: DiskMount | undefined) => {
    const labels = { ...envLabels(envId, owner), [LABEL.role]: "environment", ...(disk?.subPathPrefix ? { [LABEL.volume]: disk.claimName } : {}) };
    try {
      await createOrKeep(paths.pods(ns), podManifest(objectName(envId), labels, spec, config, { inputsSecret: inputsSecretName(envId), ...(disk ? { disk } : {}) }));
    } catch (error) {
      // Admission (quota, SCC, PodSecurity) refused the pod: keep the reason on the anchor for status to explain.
      // An RBAC denial is the operator's to fix and fails the call.
      if (!(error instanceof IsletError && error.code === "forbidden" && !/cannot create resource/.test(error.message))) throw error;
      const reason = error.message.replace(/^kubernetes RBAC denied POST [^:]+: /, "");
      await annotate(envId, { [ANNOTATION.podError]: reason });
    }
  };

  /** An exclusive (ReadWriteOnce) shared volume takes one running environment at a time. */
  const assertVolumeFree = async (claim: string, envId: string) => {
    const users = (await listBy(paths.pods(ns), `${LABEL.volume}=${claim}`)).filter(
      (p) => p.metadata.labels?.[LABEL.envId] !== envId && !p.metadata.deletionTimestamp && !isPodDone(p),
    );
    const other = users[0]?.metadata.labels?.[LABEL.envId];
    if (other) throw new IsletError("conflict", `storage volume ${claim} is exclusive and environment ${other} is using it; stop that environment first, or ask the operator for a shared volume`);
  };

  /** Shared volumes are not deleted with an environment: a short pod removes the environment's directory from it. */
  const cleanUpShared = async (envId: string, claim: string) => {
    const done = (await listBy(paths.pods(ns), `${LABEL.role}=cleanup`)).filter(isPodDone);
    await Promise.all(done.filter((p) => (p.status as { phase?: string }).phase === "Succeeded").map((p) => remove(`${paths.pods(ns)}/${p.metadata.name}`)));
    await createOrKeep(paths.pods(ns), cleanupPod(envId, claim, config));
  };

  /** Keep `replicas` warm pods of this template and shape; drop those of an older shape and any that finished. */
  const fillPool = async (template: string, shape: string, spec: ResolvedSpec, replicas: number, persistent: boolean) => {
    const pool = poolName(template, shape);
    await createOrKeep(paths.networkPolicies(ns), poolNetworkPolicy(pool, spec, config));
    const members = (await listBy(paths.pods(ns), `${LABEL.managed}=true,${LABEL.role}=pool`)).filter((p) => p.metadata.annotations?.["islet.dev/template"] === template);
    const drop = members.filter((p) => p.metadata.labels?.[LABEL.shape] !== shape || isPodDone(p));
    await Promise.all(drop.flatMap((p) => [remove(`${paths.pods(ns)}/${p.metadata.name}`), remove(`${paths.pvcs(ns)}/${diskName(p.metadata.name)}`)]));
    const live = members.filter((p) => !drop.includes(p) && !p.metadata.deletionTimestamp).length;
    for (let i = live; i < replicas; i++) {
      const name = `${pool}-${randomBytes(3).toString("hex")}`;
      if (persistent) await createOrKeep(paths.pvcs(ns), { ...diskClaim(diskName(name), spec, config, { [LABEL.managed]: "true", [LABEL.pool]: pool }) });
      await createOrKeep(paths.pods(ns), warmPod(name, pool, shape, template, spec, config, persistent));
    }
  };

  /**
   * Take a ready warm pod for this environment by relabelling it (and its disk). The patch carries the
   * pod's resourceVersion, so two creates racing for one pod cannot both win.
   */
  const claimWarm = async (pool: string, envId: string, owner: string, persistent: boolean): Promise<string | undefined> => {
    const candidates = (await listBy(paths.pods(ns), `${LABEL.pool}=${pool}`))
      .filter((p) => !p.metadata.deletionTimestamp && isReady(p) && !isPodDone(p))
      .sort((a, b) => (a.metadata.creationTimestamp ?? "").localeCompare(b.metadata.creationTimestamp ?? ""));
    const labels = { ...envLabels(envId, owner), [LABEL.pool]: null, [LABEL.role]: "environment" };
    const claimable = (p: KubeObject | undefined): p is KubeObject => !!p && p.metadata.labels?.[LABEL.pool] === pool && !p.metadata.deletionTimestamp && isReady(p) && !isPodDone(p);
    for (const first of candidates) {
      // Status writes bump resourceVersion too: on a conflict, re-read and try again while the pod is still unclaimed.
      let candidate: KubeObject | undefined = first;
      let won = false;
      for (let attempt = 0; attempt < 3 && claimable(candidate); attempt++) {
        try {
          await kube.request("PATCH", `${paths.pods(ns)}/${candidate.metadata.name}`, { metadata: { resourceVersion: candidate.metadata.resourceVersion, labels } }, MERGE);
          won = true;
          break;
        } catch (error) {
          if (!(error instanceof IsletError && (error.code === "conflict" || error.code === "not_found"))) throw error;
          candidate = await get(`${paths.pods(ns)}/${candidate.metadata.name}`);
        }
      }
      if (!won || !candidate) continue;
      if (persistent) {
        await kube.request("PATCH", `${paths.pvcs(ns)}/${diskName(candidate.metadata.name)}`, { metadata: { labels: { ...labels, [LABEL.role]: "disk" } } }, MERGE);
      }
      return candidate.metadata.name;
    }
    return undefined;
  };

  const zonesOn = config.zones.dynamic !== "off" || config.zones.fixedNamespaces.length > 0;

  const capabilities = (): Capabilities => ({
    provider: { name: "kubernetes", version: VERSION },
    protocols: ["islet/1"],
    supportedFields: SUPPORTED,
    connectKinds: ["ws"],
    maxResources: {},
    persistentDisk: true,
    adoptsEnvId: true,
    envIds: ENV_IDS,
    // Restricted (OpenShift's SCC, Pod Security restricted): the image's or the assigned user, never root.
    root: !config.restricted,
    pause: PAUSE,
    // One cluster: its region and the architectures its operator says its nodes have.
    placement: { regions: config.region ? [config.region] : [], arch: config.architectures, capacity: ["on-demand"] },
    ...(config.directNetwork ? { network: { direct: [config.directNetwork] } } : {}),
    zoneKinds: [],
    zoneTargets: [],
    zoneKindInfo: {},
    // What a cluster may allow; probe says what this identity, namespace and storage class actually can.
    fork: { methods: ["volume-clone", "volume-snapshot"] },
    snapshots: { disk: true },
    ...(zonesOn ? { zoneKindInfo: { namespace: { description: "A Kubernetes namespace", apps: true, format: "Kubernetes manifests (YAML)", units: [], options: {} } }, zoneKinds: ["namespace"], zoneTargets: [...(config.zones.dynamic !== "off" ? ["dynamic" as const] : []), ...(config.zones.fixedNamespaces.length ? ["fixed" as const] : [])] } : {}),
  });

  return defineProvider("kubernetes", {
    capabilities,

    ...(zonesOn ? zoneHandlers({ kube, config, now }) : {}),

    probe: ({ scope }) => probeDisks(disks, scope),

    // Crash-consistent when the environment runs: the claim is snapshotted with the pod up, with no sync or
    // filesystem freeze first (docs/architecture.md, Kubernetes disks).
    async snapshotCreate({ envId, snapshotId }) {
      const env = await mustFind(envId);
      const disk = ownDisk(env);
      if (!disk) throw new IsletError("unsupported", `environment ${envId} has no disk of its own to snapshot (it is on a shared volume, or not persistent)`, { retryable: false });
      const name = `islet-disk-${sha256(snapshotId).slice(0, 20)}`;
      const taken = await snapshotOf(disks, disk, name, { [LABEL.managed]: "true", [LABEL.role]: "disk-snapshot" });
      const ready = taken.ready ? { ready: true } : await snapshotReady(disks, name, diskWaitMs);
      if ("error" in ready && ready.error) {
        await kube.request("DELETE", `${volumeSnapshots(ns)}/${name}`, undefined, { allow404: true }).catch(() => undefined);
        throw new IsletError("backend_unavailable", `the disk snapshot failed: ${ready.error}`);
      }
      const size = "size" in ready && ready.size ? Math.round(quantityBytes(ready.size)) : taken.size ? Math.round(quantityBytes(taken.size)) : undefined;
      return { handle: name, state: ready.ready ? ("ready" as const) : ("pending" as const), ...(size !== undefined ? { size } : {}) };
    },

    async snapshotStatus({ handle }) {
      const vs = await kube.request<KubeObject | undefined>("GET", `${volumeSnapshots(ns)}/${handle}`, undefined, { allow404: true });
      if (!vs) throw new IsletError("not_found", `disk snapshot ${handle} not found`);
      const state = vs.status as { readyToUse?: boolean; restoreSize?: string; error?: { message?: string } } | undefined;
      if (state?.readyToUse) return { state: "ready" as const, ...(state.restoreSize ? { size: Math.round(quantityBytes(state.restoreSize)) } : {}) };
      // The snapshot controller retries some errors itself, but one it reports is what the user sees.
      if (state?.error?.message) return { state: "failed" as const, reason: state.error.message.slice(0, 500) };
      return { state: "pending" as const };
    },

    async snapshotDelete({ handle }) {
      await kube.request("DELETE", `${volumeSnapshots(ns)}/${handle}`, undefined, { allow404: true });
      return { state: "deleted" as const };
    },

    async snapshotRestore({ envId, handle }) {
      const env = await mustFind(envId);
      if (env.anchor.metadata.annotations?.[ANNOTATION.desired] !== "paused") throw new IsletError("conflict", `environment ${envId} must be paused before its disk is replaced`);
      const disk = ownDisk(env);
      if (!disk) throw new IsletError("unsupported", `environment ${envId} has no disk of its own to restore onto`, { retryable: false });
      const from = await prepareSource(disks, { method: "volume-snapshot", handle }, envId, async () => disk, objectName(envId));
      await untilPodGone(env);
      // The restored disk is a new claim under a new name; the environment points at it only once it exists,
      // and the old one goes after that. A claim the cluster refuses (a quota, a webhook) leaves the old disk.
      const restored = `${diskName(objectName(envId))}-r${randomBytes(3).toString("hex")}`;
      await createOrKeep(paths.pvcs(ns), diskClaim(restored, specOf(env), config, envLabels(envId, identity(env).owner), from));
      try {
        await annotate(envId, { [ANNOTATION.disk]: restored });
      } catch (error) {
        // The patch may have applied with its answer lost: what the Secret says now decides. Pointed at, the
        // restore went through; not pointed at, the new claim goes again and the old disk stays the
        // environment's; not known (the read fails too), both stay, since either may be the one it uses.
        const now = await get(`${paths.secrets(ns)}/${inputsSecretName(envId)}`).then(
          (secret) => secret?.metadata.annotations?.[ANNOTATION.disk] ?? disk,
          () => undefined,
        );
        if (now !== restored) {
          if (now !== undefined) await remove(`${paths.pvcs(ns)}/${restored}`).catch(() => undefined);
          throw error;
        }
      }
      await remove(`${paths.pvcs(ns)}/${disk}`);
      return { state: (await status(envId)).state };
    },

    async create({ requestId, envId: reuse, owner, spec, specHash, labels, runtimes, secrets, assertion, git, islet, telemetry, context, source }) {
      for (const field of OPTIONAL_FIELDS) {
        if (spec[field] !== undefined) throw new IsletError("unsupported_field", `the kubernetes provider does not support ${field}`, { path: field });
      }
      const requested = spec as ResolvedSpec;
      if (!requested.customizations?.islet) throw new IsletError("invalid_spec", "create needs a resolved spec with customizations.islet");
      refuseUnmet(requested, capabilities());
      const placement = placementFor(requested, capabilities());
      // The pod ships only the components of the runtimes this request names, and is held (a node selector)
      // to the architecture status reports: the spec's, or the cluster's one when the spec names none.
      const resolved: ResolvedSpec = {
        ...requested,
        customizations: {
          ...requested.customizations,
          islet: { ...requested.customizations.islet, runtimes: runtimes.map((r) => r.name), ...(placement.arch ? { arch: placement.arch } : {}) },
        },
      };
      if (reuse !== undefined && !envIdAdoptable(ENV_IDS, reuse)) throw new IsletError("invalid_spec", `envId ${reuse} is not one this provider gives`, { path: "envId" });
      const envId = reuse ?? `env-${sha256(`${owner}\n${requestId}`).slice(0, 12)}`;
      const existing = await findEnv(envId);
      if (existing) {
        if (existing.anchor.metadata.annotations?.[ANNOTATION.requestId] !== requestId) throw new IsletError("conflict", `${envId} belongs to another request`);
        return { envId, state: (await observeEnv(existing)).observed.state };
      }
      if (reuse !== undefined) await untilLeftoversGone(envId);
      const { persistent } = podInputs(resolved, config);
      const plan = diskPlan(resolved, objectName(envId), envId);
      // A copy of another disk: checked (and a source snapshot taken) before anything else is made, so a method
      // that does not work here is `unsupported` with nothing left behind.
      let from: PreparedSource | undefined;
      if (source) {
        if (plan?.shared || !persistent) throw new IsletError("unsupported", "a disk copy needs a disk of its own, and this environment's spec puts it on a shared volume or none", { retryable: false });
        from = await prepareSource(disks, source, envId, async () => {
          const of = await findEnv(source.envId!);
          if (!of) throw new IsletError("not_found", `environment ${source.envId} not found`);
          return ownDisk(of);
        }, objectName(envId));
      }
      const id: EnvIdentity = { envId, owner, requestId, specHash, labels, runtimes };
      const childLabels = envLabels(envId, owner);
      const trace = inputsTelemetry(telemetry);
      const about = inputsContext(context, placement);
      const inputs: InputsFile = { envId, owner, spec: resolved, runtimes, secrets, ...(assertion ? { assertion } : {}), ...(git ? { git } : {}), ...(islet ? { islet } : {}), ...(trace ? { telemetry: trace } : {}), ...(about ? { context: about } : {}) };

      // The policy comes first: a claimed warm pod leaves its pool's policy the moment it is relabelled.
      await createOrKeep(paths.networkPolicies(ns), networkPolicy(envId, resolved, config, { labels: childLabels }));

      const template = resolved.customizations.islet.template;
      const pool = template === undefined ? undefined : config.warmPools[template];
      const shape = shapeHash(resolved, config);
      // Warm pods bring a disk of their own: a template on a shared volume always starts cold.
      const warm = template !== undefined && pool !== undefined && !plan?.shared && !from;
      if (plan?.shared) {
        await createOrKeep(paths.pvcs(ns), volumeClaim(plan.claim, resolved, config));
        if (plan.exclusive) await assertVolumeFree(plan.claim, envId);
      }
      const claimed = warm ? await claimWarm(poolName(template, shape), envId, owner, persistent) : undefined;
      const podName = claimed ?? objectName(envId);
      const disk: DiskMount | undefined = plan?.shared ? { claimName: plan.claim, subPathPrefix: plan.prefix! } : persistent ? { claimName: diskName(podName) } : undefined;
      const annotations: Record<string, string> = {
        [ANNOTATION.pod]: podName,
        [ANNOTATION.desired]: "running",
        [ANNOTATION.placement]: JSON.stringify(placement),
        ...(disk ? { [ANNOTATION.disk]: disk.claimName } : {}),
        ...(disk?.subPathPrefix ? { [ANNOTATION.diskPrefix]: disk.subPathPrefix } : {}),
        ...(claimed ? { [ANNOTATION.delivery]: "exec" } : {}),
      };

      const secretPath = `${paths.secrets(ns)}/${inputsSecretName(envId)}`;
      const secret = inputsSecret(id, inputs, config, annotations);
      if (!(await createOrKeep(paths.secrets(ns), secret))) await kube.request("PUT", `${secretPath}?fieldValidation=Strict`, secret);

      if (!claimed) {
        if (disk && !disk.subPathPrefix) await createOrKeep(paths.pvcs(ns), diskClaim(disk.claimName, resolved, config, childLabels, from));
        await createEnvPod(envId, owner, resolved, disk);
      }
      // Top the pool up, replacing the pod just claimed (or warming it for the next create after a miss).
      // Best effort: a full quota or a slow API must not fail the create the pool exists to speed up.
      if (warm) await fillPool(template, shape, resolved, pool.replicas, persistent).catch(() => undefined);
      return { envId, state: "pending" };
    },

    async resume({ envId, secrets, assertion, git, islet, telemetry, context }) {
      const env = await mustFind(envId);
      const about = context ? inputsContext(context, placementOf(env).placement) : undefined;
      const inputs = JSON.parse(Buffer.from(env.anchor.data?.["inputs.json"] ?? "", "base64").toString("utf8") || "{}") as InputsFile;
      // A context keeps each field this resume does not give (a rename changes only the name).
      const fresh = { ...(secrets ? { secrets } : {}), ...(assertion ? { assertion } : {}), ...(git ? { git } : {}), ...(islet ? { islet } : {}), ...(about ? { context: { ...inputs.context, ...about } } : {}) };
      const path = `${paths.secrets(ns)}/${inputsSecretName(envId)}`;
      // This start's trace replaces the create's; none at all when this call has none.
      const trace = inputsTelemetry(telemetry);
      if (Object.keys(fresh).length || trace || inputs.telemetry) {
        const { telemetry: _, ...kept } = inputs;
        await kube.request("PATCH", path, { data: { "inputs.json": Buffer.from(JSON.stringify({ ...kept, ...fresh, ...(trace ? { telemetry: trace } : {}) })).toString("base64") } }, MERGE);
      }
      const running = env.pod && !env.pod.metadata.deletionTimestamp && !isPodDone(env.pod) && env.anchor.metadata.annotations?.[ANNOTATION.desired] !== "paused";
      if (!running) {
        // A finished pod, or one still shutting down after a stop: it goes first, so the new pod reads fresh inputs.
        if (env.pod && !env.pod.metadata.deletionTimestamp) await remove(`${paths.pods(ns)}/${env.podName}`);
        await untilPodGone(env);
        const owner = identity(env).owner;
        const prefix = env.anchor.metadata.annotations?.[ANNOTATION.diskPrefix];
        const spec = specOf(env);
        if (env.disk && prefix && spec.customizations.islet.volume?.access === "exclusive") await assertVolumeFree(env.disk, envId);
        await annotate(envId, { [ANNOTATION.pod]: objectName(envId), [ANNOTATION.desired]: "running", [ANNOTATION.delivery]: null, [ANNOTATION.podError]: null });
        await createEnvPod(envId, owner, spec, env.disk ? { claimName: env.disk, ...(prefix ? { subPathPrefix: prefix } : {}) } : undefined);
      }
      return { state: (await status(envId)).state };
    },

    async pause({ envId, level }) {
      pauseLevel(level, PAUSE, "kubernetes");
      const env = await mustFind(envId);
      await annotate(envId, { [ANNOTATION.desired]: "paused" });
      if (env.pod) await remove(`${paths.pods(ns)}/${env.podName}`);
      return { state: (await status(envId)).state };
    },

    async delete({ envId, keepDisk }) {
      const env = await findEnv(envId);
      const selector = `${LABEL.envId}=${envId}`;
      const [pods, disks] = await Promise.all([listBy(paths.pods(ns), selector), listBy(paths.pvcs(ns), selector)]);
      const sharedDisk = env?.anchor.metadata.annotations?.[ANNOTATION.diskPrefix] ? env.disk : undefined;
      // A shared volume is never the environment's to delete: only its directory goes, unless the disk is kept.
      const kept = keepDisk && !sharedDisk ? env?.disk : undefined;
      if (kept) {
        // Kept disks leave the environment: no env-id label, so nothing sweeps them, but still marked as Islet's.
        await kube.request("PATCH", `${paths.pvcs(ns)}/${kept}`, { metadata: { labels: { [LABEL.envId]: null, "islet.dev/kept-from": envId } } }, MERGE).catch((error: unknown) => {
          if (!(error instanceof IsletError && error.code === "not_found")) throw error;
        });
      }
      await Promise.all([
        ...pods.map((p) => remove(`${paths.pods(ns)}/${p.metadata.name}`)),
        ...disks.filter((d) => d.metadata.name !== kept).map((d) => remove(`${paths.pvcs(ns)}/${d.metadata.name}`)),
        remove(`${paths.secrets(ns)}/${inputsSecretName(envId)}`),
        remove(`${paths.services(ns)}/${objectName(envId)}`),
        remove(`${paths.networkPolicies(ns)}/${objectName(envId)}`),
      ]);
      if (sharedDisk && !keepDisk) await cleanUpShared(envId, sharedDisk);
      // The snapshot a disk fork was made from goes with the fork. A cluster without the API has none.
      const forkSources = await listBy(volumeSnapshots(ns), selector).catch((error: unknown) => {
        if (error instanceof IsletError && (error.code === "not_found" || error.code === "forbidden")) return [];
        throw error;
      });
      await Promise.all(forkSources.map((s) => remove(`${volumeSnapshots(ns)}/${s.metadata.name}`)));
      return { state: "deleted" as const };
    },

    status: ({ envId }) => status(envId),

    async connect({ envId }) {
      const env = await mustFind(envId);
      const { observed, report: seen } = await observeEnv(env);
      if (observed.state !== "ready") throw new IsletError("conflict", `environment ${envId} is ${observed.state}, not ready`);
      const report = seen ?? (env.pod ? await readBootstrap(env.pod).catch(() => undefined) : undefined);
      const { runtimes } = identity(env);
      const ports = new Map<string, number>();
      for (const runtime of report?.runtimes ?? []) if (runtime.kind === "ws" && runtime.port) ports.set(runtime.name, runtime.port);
      for (const runtime of runtimes) {
        const fallback = config.runtimePorts[runtime.name];
        if (!ports.has(runtime.name) && fallback && runtime.name !== "agents") ports.set(runtime.name, fallback);
      }
      if (ports.size === 0) return { endpoints: [] };

      const selector: Record<string, string> = { [LABEL.envId]: envId };
      const labels = { [LABEL.managed]: "true", [LABEL.envId]: envId };
      const desired = serviceManifest(envId, selector, [...ports.values()], config, labels);
      const path = `${paths.services(ns)}/${objectName(envId)}`;
      const current = await get(path);
      if (!current) await createOrKeep(paths.services(ns), desired);
      else if (JSON.stringify((current.spec?.ports as { port: number }[]).map((p) => p.port)) !== JSON.stringify((desired.spec!.ports as { port: number }[]).map((p) => p.port))) {
        await kube.request("PATCH", path, { spec: { ports: desired.spec!.ports, selector } }, MERGE);
      }
      const host = `${objectName(envId)}.${ns}.svc.cluster.local`;
      // The pod turned Ready a moment ago, or the Service was made just now: the node's proxy rules follow the
      // endpoints a little later, and until then the Service refuses connections. Inside the cluster, where the
      // gateway dials from too, wait (briefly) until the control port takes one.
      if (process.env.KUBERNETES_SERVICE_HOST) await serviceAnswers(host, ports.get(CONTROL_RUNTIME) ?? [...ports.values()][0]!, 15_000);
      return {
        endpoints: [...ports].map(([runtime, port]) => ({
          runtime,
          kind: "ws" as const,
          url: `http://${host}:${port}`,
          // Another environment in the cluster reaches it at its Service, which its NetworkPolicy lets in.
          ...(runtime === CONTROL_RUNTIME && config.directNetwork ? { direct: [`ws://${host}:${port}/`] } : {}),
        })),
      };
    },

    async list({ owner, labels }) {
      const selector = [`${LABEL.managed}=true`, `${LABEL.role}=environment`, `${LABEL.envId}`, ...(owner ? [`${LABEL.ownerHash}=${ownerHash(owner)}`] : [])].join(",");
      const anchors = await listBy(paths.secrets(ns), selector);
      const envIds = anchors.map((o) => o.metadata.labels?.[LABEL.envId]!).filter(Boolean);
      const items = await Promise.all(
        [...new Set(envIds)].map((envId) =>
          status(envId).catch((error: unknown) => {
            if (error instanceof IsletError && error.code === "not_found") return undefined;
            throw error;
          }),
        ),
      );
      return {
        items: items
          .filter((item): item is Status => item !== undefined && item.state !== "deleted")
          .filter((item) => !owner || item.owner === owner)
          .filter((item) => Object.entries(labels ?? {}).every(([k, v]) => item.labels[k] === v)),
      };
    },
  });
}

/** Whether a TCP connection to host:port opens within `within` ms, retried while it is refused. */
async function serviceAnswers(host: string, port: number, within: number): Promise<boolean> {
  const until = Date.now() + within;
  for (;;) {
    const opened = await new Promise<boolean>((resolve) => {
      const socket = tcpConnect({ host, port, timeout: 2000 });
      const done = (ok: boolean) => (socket.destroy(), resolve(ok));
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    });
    if (opened || Date.now() >= until) return opened;
    await sleep(250);
  }
}
