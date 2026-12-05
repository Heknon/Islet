import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { startFakeIdp, type FakeIdp } from "../apps/broker/src/fake-idp.ts";
import { postgresDb } from "../apps/broker/src/broker/db.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { unusedPort } from "../packages/core/src/test-ports.ts";

/**
 * The control-plane chart (deploy/helm/islet) on a real cluster, end to end (docs/operations/kubernetes.md):
 *
 * - installed with the bundled Postgres and with an external one, two replicas each: people sign in through an
 *   OpenID Connect provider (the fake one, on the node's address), and a real `islet agent` on this host, enrolled
 *   against the release, creates, shells into, pauses and deletes a Docker environment;
 * - the in-cluster Kubernetes provider (broker custody), with metrics on: an environment in a namespace of its own,
 *   where alone the release's service account has rights (kubectl auth can-i), a shell through the control plane's
 *   own gateway, one replica killed under that shell and one drained gracefully: the CLI reconnects through the other;
 * - rolling updates under steady requests, counting every 5xx and every failed connection: a restart with the drain
 *   off (shutdownGraceSeconds 0, no preStop), then an upgrade with it on to an image that carries one more
 *   migration, which must be applied exactly once;
 * - the all-in-one example (examples/all-in-one.yaml) as the docs install it, one Secret and one helm install: the
 *   bundled Postgres and MinIO and the in-cluster provider; sign-in with the admin token, an environment, a snapshot
 *   to MinIO, a restore from it, delete;
 * - the air gap: release:manifest pushes this build's image and chart to a registry standing in for the public one,
 *   with the environment bundle image pushed beside them and the bundled services' images pinned from the chart;
 *   `islet airgap mirror` fetches them over the registry API, `islet airgap import` pushes them into a second
 *   registry (no Docker), and the all-in-one install runs from there, every image pinned by digest, the in-cluster
 *   provider's environments included.
 *
 * Opt-in; it needs k3s (or another single-node cluster whose node can reach this host at ISLET_CHART_E2E_HOST),
 * helm, Docker and the image from `bun run build:image`:
 *   ISLET_CHART_E2E_KUBECONFIG=/etc/rancher/k3s/k3s.yaml ISLET_HELM=…/helm \
 *   ISLET_CHART_E2E_IMAGE=deploy/image/dist/islet-0.1.0.oci.tar bun test --timeout 0 test/kubernetes.e2e.test.ts
 * Images go into the cluster with `k3s ctr images import`; everything it makes is removed at the end
 * (ISLET_CHART_E2E_KEEP=1 keeps the namespace and logs).
 */

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "apps/cli/src/bin.ts");
const KUBECONFIG = process.env.ISLET_CHART_E2E_KUBECONFIG;
const HELM = process.env.ISLET_HELM ?? "helm";
const IMAGE_TAR = process.env.ISLET_CHART_E2E_IMAGE;
const HOST = process.env.ISLET_CHART_E2E_HOST ?? "192.0.2.2";
const POD_CIDR = process.env.ISLET_CHART_E2E_POD_CIDR ?? "10.42.0.0/16";
const enabled = !!KUBECONFIG && !!IMAGE_TAR && existsSync(IMAGE_TAR);

const HEX = randomBytes(3).toString("hex");
const NS = `islet-chart-e2e-${HEX}`;
/** Where the "islet" release's environments run, and the namespace the all-in-one installs go in. */
const ENV_NS = `${NS}-envs`;
const AIO_NS = `${NS}-aio`;
const AIO = `aio-${HEX}`;
const GAP = `gap-${HEX}`;
const EXAMPLE = join(ROOT, "deploy/helm/islet/examples/all-in-one.yaml");
const PREFIX = `islet-chart-e2e-${HEX}`;
const PG = `${PREFIX}-pg`;
const REGISTRIES = [`${PREFIX}-public`, `${PREFIX}-airgap`];
const ADMIN_TOKEN = `islet-e2e-admin-${randomBytes(16).toString("hex")}`;
const VERSION = "0.1.0";
const NEXT = `0.1.1-e2e-${HEX}`;
const BUNDLE_TAG = `islet-bundle:chart-e2e-${HEX}`;
const ENV_IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const PERSON = { sub: "k-e2e-1", email: "ada@example.test", email_verified: true, name: "Ada" };
const OIDC = { clientId: "islet-e2e", clientSecret: "e2e-client-secret-0123456789" };

const env = { ...process.env, KUBECONFIG, NO_PROXY: `${process.env.NO_PROXY ?? ""},${HOST},192.0.2.0/24,10.0.0.0/8`, no_proxy: `${process.env.no_proxy ?? ""},${HOST},192.0.2.0/24,10.0.0.0/8` };
const sh = (cmd: string, args: string[], input?: string | Buffer) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, input, maxBuffer: 256 * 2 ** 20 });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const must = (cmd: string, args: string[], input?: string) => {
  const r = sh(cmd, args, input);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.err || r.out}`);
  return r.out;
};
const kubectl = (...args: string[]) => sh("kubectl", ["-n", NS, ...args]);
const docker = (...args: string[]) => sh("docker", args);

let dir = "";
let idp: FakeIdp | undefined;
let bundleDir = "";
const children: ChildProcess[] = [];
const imported: string[] = [];
let pgUrl = "";
let nodePort = 0;
let gatewayNodePort = 0;
let aioPorts: [number, number] = [0, 0];

class GiveUp extends Error {}
async function until<T>(what: string, check: () => Promise<T | undefined> | T | undefined, ms = 180_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch((error: unknown) => {
      if (error instanceof GiveUp) throw error;
      return undefined;
    });
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(1000);
  }
}

const base = () => `http://${HOST}:${nodePort}`;
const aioBase = () => `http://${HOST}:${aioPorts[0]}`;

/** A node port nothing in the cluster uses yet. */
function freeNodePorts(n: number): number[] {
  const used = new Set(must("kubectl", ["get", "svc", "-A", "-o", "jsonpath={.items[*].spec.ports[*].nodePort}"]).split(/\s+/).filter(Boolean).map(Number));
  const out: number[] = [];
  for (let p = 30_000 + (parseInt(HEX, 16) % 2500); out.length < n; p++) if (!used.has(p)) out.push(p);
  return out;
}

/** Load an OCI image tar (bun run build:image) into the cluster's containerd, which then never pulls it. */
function importImage(tar: string, name: string) {
  must("k3s", ["ctr", "-n", "k8s.io", "images", "import", "--all-platforms", tar]);
  imported.push(name);
}

/** The chart's values for a release here: NodePort on the node's address, keys and the OIDC secret by reference. */
function values(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    replicaCount: 2,
    publicUrl: base(),
    // Another host name than publicUrl's (the broker refuses one shared with the console): the node port on loopback.
    gatewayUrl: `ws://127.0.0.1:${gatewayNodePort}`,
    trustedProxyHops: 0,
    image: { repository: "ghcr.io/heknon/islet", tag: VERSION, pullPolicy: "IfNotPresent" },
    keys: { existingSecret: "islet-keys" },
    service: { type: "NodePort", nodePort, gatewayNodePort },
    auth: { providers: [{ kind: "oidc", id: "company", label: "Company", issuer: idp!.issuer, clientId: OIDC.clientId, clientSecretEnv: "ISLET_OIDC_SECRET" }] },
    secretEnv: [{ name: "ISLET_OIDC_SECRET", secretName: "islet-oidc", key: "client-secret" }],
    exchangeRates: { source: "none" },
    resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "768Mi" } },
    ...extra,
  };
}

function helm(action: "install" | "upgrade", release: string, chart: string, vals: Record<string, unknown>, ...more: string[]) {
  const file = join(dir, `${release}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(vals));
  return sh(HELM, [action, release, chart, "-n", NS, "-f", file, "--wait", "--timeout", "10m", ...more]);
}

function rolledOut(release: string, ns = NS) {
  return must("kubectl", ["-n", ns, "rollout", "status", `deployment/${release === "islet" ? "islet" : `${release}-islet`}`, "--timeout=600s"]);
}

/**
 * An install from examples/all-in-one.yaml, as the docs give it, with what this cluster needs on top: node ports,
 * this build's image, smaller requests and volumes, the bundle image.
 */
function allInOne(release: string, overrides: Record<string, unknown>, chart = join(ROOT, "deploy/helm/islet"), ...more: string[]) {
  const file = join(dir, `${release}-${Date.now()}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      publicUrl: aioBase(),
      gatewayUrl: `ws://127.0.0.1:${aioPorts[1]}`,
      trustedProxyHops: 0,
      image: { repository: "ghcr.io/heknon/islet", tag: VERSION, pullPolicy: "IfNotPresent" },
      service: { type: "NodePort", nodePort: aioPorts[0], gatewayNodePort: aioPorts[1] },
      exchangeRates: { source: "none" },
      resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "768Mi" } },
      postgres: { bundled: { enabled: true, storage: "1Gi" } },
      minio: { bundled: { enabled: true, storage: "1Gi" } },
      kubernetesProvider: { enabled: true, bundleImage: BUNDLE_TAG, brokerEgress: [{ cidr: POD_CIDR, ports: [8080, 8081] }] },
      ...overrides,
    }),
  );
  return sh(HELM, ["install", release, chart, "-n", AIO_NS, "-f", EXAMPLE, "-f", file, "--wait", "--timeout", "15m", ...more]);
}

/** A GET to a control-plane pod's port, through kubectl port-forward. */
async function podGet(pod: string, port: number, path: string): Promise<string> {
  const forward = spawn("kubectl", ["-n", NS, "port-forward", `pod/${pod}`, `:${port}`], { env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const local = await new Promise<number>((done, fail) => {
      let out = "";
      forward.stdout!.on("data", (b: Buffer) => {
        out += b;
        const m = /127\.0\.0\.1:(\d+)/.exec(out);
        if (m) done(Number(m[1]));
      });
      forward.once("exit", () => fail(new Error(`kubectl port-forward exited: ${out}`)));
    });
    return await (await fetch(`http://127.0.0.1:${local}${path}`)).text();
  } finally {
    forward.kill();
  }
}

const cookieOf = (response: Response, match: RegExp) => {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const [key, ...value] = pair!.split("=");
    if (match.test(key!)) return { name: key!, value: value.join("=") };
  }
  return undefined;
};

/** A browser signing in through the identity provider; returns an API token made from that session. */
async function signIn(): Promise<string> {
  const begun = await fetch(`${base()}/v1/auth/oidc/company/start?return=/environments`, { redirect: "manual" });
  expect(begun.status).toBe(302);
  const flow = cookieOf(begun, /oidc/)!;
  const authorize = new URL(begun.headers.get("location")!);
  expect(authorize.origin).toBe(idp!.issuer);
  const back = new URL((await fetch(authorize, { redirect: "manual" })).headers.get("location")!);
  expect(back.origin).toBe(base());
  const done = await fetch(back, { redirect: "manual", headers: { cookie: `${flow.name}=${flow.value}` } });
  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toBe("/environments");
  const session = cookieOf(done, /session/)!;
  const asCookie = (method: string, path: string, csrf?: string, body?: unknown) =>
    fetch(`${base()}${path}`, { method, headers: { cookie: `${session.name}=${session.value}`, ...(csrf ? { "x-islet-csrf": csrf } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const view = (await (await asCookie("GET", "/v1/auth/session")).json()) as { csrf: string; user: { email: string } };
  expect(view.user.email).toBe(PERSON.email);
  const made = await asCookie("POST", "/v1/me/tokens", view.csrf, { name: "e2e" });
  expect(made.status).toBe(201);
  return ((await made.json()) as { token: string }).token;
}

function cliFor(token: string, name: string, url = base()) {
  const config = join(dir, `cli-${name}.json`);
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: { ...env, ISLET_CONFIG: config }, timeout: 10 * 60_000 });
    return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
  };
  expect(run("login", url, "--token", token).code).toBe(0);
  const api = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {}
    return { status: response.status, body: parsed as T };
  };
  return { run, api, config };
}

/** `islet shell` on a pseudo-terminal, as a person types into it. */
function terminal(config: string, args: string[]) {
  let output = "";
  const decoder = new TextDecoder();
  const pty = new Bun.Terminal({ cols: 100, rows: 30, data: (_t, data) => (output += decoder.decode(data)) });
  const proc = Bun.spawn(["setsid", "-c", process.execPath, CLI, ...args], { terminal: pty, env: { ...env, ISLET_CONFIG: config } });
  return {
    pty,
    proc,
    seen: () => output,
    async until(pattern: RegExp, what: string, ms = 30_000) {
      const deadline = Date.now() + ms;
      while (!pattern.test(output)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(output.slice(-600))}`);
        await Bun.sleep(50);
      }
    },
  };
}

/** Start `islet agent` on this host with the Docker provider, enrolled against the current release. */
async function startAgent(api: ReturnType<typeof cliFor>["api"], name: string): Promise<ChildProcess> {
  const enrollment = await api<{ token: string }>("POST", "/v1/agents/enrollments", {});
  expect(enrollment.status).toBe(201);
  const gatewayPort = await unusedPort();
  const config = join(dir, `agent-${name}.yaml`);
  writeFileSync(
    config,
    [
      "providers:",
      "  docker:",
      `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, docker]`,
      `    env: { ISLET_DOCKER_BUNDLE_DIR: ${JSON.stringify(bundleDir)}, ISLET_DOCKER_NAME_PREFIX: ${JSON.stringify(`${PREFIX}-${name}`)}, ISLET_DOCKER_NETWORKS: '{"open":"bridge"}', PATH: ${JSON.stringify(process.env.PATH ?? "")} }`,
      "gateway:",
      `  listen: { host: 127.0.0.1, port: ${gatewayPort} }`,
      "",
    ].join("\n"),
  );
  const out = createWriteStream(join(dir, `agent-${name}.log`), { flags: "a" });
  const agent = spawn(process.execPath, [CLI, "agent", "start", "--config", config, "--state-dir", join(dir, `agent-${name}-state`), "--control-plane", base(), "--enroll", enrollment.body.token, "--name", `${name}-agent`], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
  agent.stdout!.pipe(out);
  agent.stderr!.pipe(out);
  children.push(agent);
  await until("the agent to be online", async () => {
    const { items } = (await api<{ items: { online: boolean; name: string }[] }>("GET", "/v1/agents")).body;
    return items.some((a) => a.online && a.name === `${name}-agent`) ? true : undefined;
  });
  return agent;
}

type Env = { envId: string; name: string; state: string; provider: string };

async function createReady(api: ReturnType<typeof cliFor>["api"], name: string, provider: string, extra: Record<string, unknown> = {}) {
  const spec = { image: ENV_IMAGE, ...extra };
  let created = await api<Env & { pending?: { requestId?: string } }>("POST", "/v1/environments", { name, provider, spec, runtimes: ["control"] });
  while (created.status === 202 && created.body.pending) {
    await Bun.sleep(3000);
    created = await api("POST", "/v1/environments", { name, provider, spec, runtimes: ["control"], requestId: created.body.pending.requestId });
  }
  expect([201, 202], JSON.stringify(created.body)).toContain(created.status);
  await until(`${name} to be ready`, async () => {
    const { state } = (await api<Env>("GET", `/v1/environments/${name}`)).body;
    if (state === "failed") throw new GiveUp(`${name} failed`);
    return state === "ready" ? true : undefined;
  }, 8 * 60_000);
}

/** Create, shell into, pause and delete an environment on the agent: the whole path through this release. */
async function agentLifecycle(cli: ReturnType<typeof cliFor>, name: string) {
  await createReady(cli.api, name, "docker");
  const ran = cli.run("run", name, "--", "sh", "-c", "echo hello from $(hostname)");
  expect(ran.code, ran.err).toBe(0);
  expect(ran.out).toStartWith("hello from ");
  const t = terminal(cli.config, ["shell", name]);
  await t.until(/[$#] $/, "the prompt");
  t.pty.write("echo shell-$((6*7))\r");
  await t.until(/shell-42/, "the shell's answer");
  t.pty.write("exit\r");
  expect(await t.proc.exited).toBe(0);
  t.pty.close();
  const paused = cli.run("pause", name);
  expect(paused.code, paused.err).toBe(0);
  await until(`${name} to be paused`, async () => ((await cli.api<Env>("GET", `/v1/environments/${name}`)).body.state === "paused" ? true : undefined));
  expect((await cli.api("DELETE", `/v1/environments/${name}`)).status).toBeLessThan(300);
  await until(`${name} to be gone`, async () => ((await cli.api("GET", `/v1/environments/${name}`)).status === 404 ? true : undefined));
}

interface Tally {
  requests: number;
  ok: number;
  byStatus: Record<string, number>;
  failed: string[];
}
/** Steady requests while `during` runs: four workers, half API reads that use Postgres, half /healthz. */
async function underLoad(token: string, during: () => Promise<void>): Promise<Tally> {
  const tally: Tally = { requests: 0, ok: 0, byStatus: {}, failed: [] };
  let stop = false;
  const worker = async (i: number) => {
    while (!stop) {
      const path = i % 2 ? "/healthz" : "/v1/environments";
      tally.requests++;
      try {
        const response = await fetch(`${base()}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
        await response.arrayBuffer();
        tally.byStatus[response.status] = (tally.byStatus[response.status] ?? 0) + 1;
        if (response.status < 400) tally.ok++;
        else if (response.status >= 500) tally.failed.push(`${path} ${response.status}`);
      } catch (error) {
        tally.failed.push(`${path} ${(error as Error).message}`);
      }
      await Bun.sleep(20);
    }
  };
  const workers = [0, 1, 2, 3].map(worker);
  await Bun.sleep(2000);
  try {
    await during();
    await Bun.sleep(3000);
  } finally {
    stop = true;
    await Promise.all(workers);
  }
  return tally;
}

/** The control plane image again, from a copy of this checkout with one more migration: what an upgrade brings. */
function buildNextImage(): string {
  const copy = join(dir, "next-src");
  mkdirSync(copy);
  const excludes = [".git", "deploy/image/dist", "deploy/release/dist", "packages/bundle/dist", "apps/web/dist"].map((p) => `--exclude=./${p}`);
  must("sh", ["-c", `tar -C "$1" ${excludes.join(" ")} -cf - . | tar -C "$2" -xf -`, "sh", ROOT, copy]);
  const file = join(copy, "apps/broker/src/broker/migrations.ts");
  const source = readFileSync(file, "utf8");
  const marker = "\n];\n\nconst LOCK";
  expect(source).toContain(marker);
  writeFileSync(file, source.replace(marker, `\n  [\`create table e2e_upgrade_marker (backend integer not null, at timestamptz not null default now())\`, \`insert into e2e_upgrade_marker (backend) values (pg_backend_pid())\`],${marker}`));
  const out = join(dir, "next-image");
  must(process.execPath, [join(copy, "apps/cli/src/build.ts"), "--target", "linux-x64", "--out", join(out, "bin")]);
  must(process.execPath, [join(copy, "deploy/image/build.ts"), "--binaries", join(out, "bin"), "--platform", "amd64", "--version", NEXT, "--out", out]);
  // Only the tar is needed: the disk is tight on a single-node cluster, and the kubelet evicts pods below 3% free.
  for (const d of [copy, join(out, "bin"), join(out, "oci"), join(out, "base")]) rmSync(d, { recursive: true, force: true });
  return join(out, `islet-${NEXT}.oci.tar`);
}

describe.skipIf(!enabled)("the control-plane chart on Kubernetes", () => {
  /** The "islet" release: an external Postgres, the in-cluster provider with its own namespace, metrics on. */
  const isletValues = {
    database: { existingSecret: "islet-db" },
    kubernetesProvider: { enabled: true, bundleImage: BUNDLE_TAG, brokerEgress: [{ cidr: POD_CIDR, ports: [8080, 8081] }] },
    kubernetes: { namespace: { name: ENV_NS } },
    metrics: { enabled: true },
  };
  let token = "";
  let cli: ReturnType<typeof cliFor>;
  const measured: Record<string, unknown> = {};

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "islet-chart-e2e-"));
    // The islet-kubernetes dependency, packed from this checkout (charts/ is not committed).
    must(HELM, ["dependency", "build", join(ROOT, "deploy/helm/islet")]);
    must("kubectl", ["create", "namespace", NS]);
    const ports = freeNodePorts(4);
    [nodePort, gatewayNodePort] = ports as [number, number];
    aioPorts = [ports[2]!, ports[3]!];
    importImage(IMAGE_TAR!, `ghcr.io/heknon/islet:${VERSION}`);
    idp = await startFakeIdp({ ...OIDC, person: PERSON, host: HOST });
    const keys = ["--from-literal=encryption-key=" + randomBytes(32).toString("base64"), "--from-literal=gateway-secret=" + randomBytes(32).toString("hex"), "--from-literal=postgres-password=" + randomBytes(16).toString("hex")];
    must("kubectl", ["-n", NS, "create", "secret", "generic", "islet-keys", ...keys]);
    must("kubectl", ["-n", NS, "create", "secret", "generic", "islet-oidc", `--from-literal=client-secret=${OIDC.clientSecret}`]);
    // The all-in-one install's one Secret, with the keys docs/operations/kubernetes.md#all-in-one-install lists.
    must("kubectl", ["create", "namespace", AIO_NS]);
    const aioKeys = {
      "encryption-key": randomBytes(32).toString("base64"),
      "gateway-secret": randomBytes(32).toString("hex"),
      "postgres-password": randomBytes(24).toString("hex"),
      "minio-root-user": "islet",
      "minio-root-password": randomBytes(24).toString("hex"),
      "admin-tokens": JSON.stringify({ [ADMIN_TOKEN]: { user: "admin", admin: true } }),
    };
    must("kubectl", ["-n", AIO_NS, "create", "secret", "generic", "islet-keys", ...Object.entries(aioKeys).map(([k, v]) => `--from-literal=${k}=${v}`)]);
    bundleDir = (await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root;
  }, 15 * 60_000);

  afterAll(async () => {
    for (const child of children) child.kill("SIGKILL");
    await idp?.close();
    if (process.env.ISLET_CHART_E2E_KEEP) {
      console.log(`kept: namespace ${NS}, ${dir}`);
      return;
    }
    for (const release of ["bundled", "islet"]) sh(HELM, ["uninstall", release, "-n", NS, "--wait", "--timeout", "5m"]);
    for (const release of [AIO, GAP]) sh(HELM, ["uninstall", release, "-n", AIO_NS, "--wait", "--timeout", "5m"]);
    sh("kubectl", ["delete", "namespace", NS, AIO_NS, ENV_NS, `${AIO}-environments`, `${GAP}-environments`, "--ignore-not-found", "--wait=true", "--timeout=300s"]);
    // The islet-kubernetes chart's ClusterRole and binding are cluster-scoped and named after the namespace.
    for (const kind of ["clusterrolebinding", "clusterrole"]) {
      const names = sh("kubectl", ["get", kind, "-o", "name"]).out.split("\n").filter((n) => [NS, AIO, GAP].some((ours) => n.includes(ours)));
      if (names.length) sh("kubectl", ["delete", ...names]);
    }
    const ours = docker("ps", "-a", "--format", "{{.Names}}").out.split("\n").filter((n) => n.startsWith(PREFIX));
    if (ours.length) docker("rm", "-fv", ...ours);
    for (const image of imported) sh("k3s", ["ctr", "-n", "k8s.io", "images", "rm", image]);
    docker("rmi", BUNDLE_TAG);
    docker("rm", "-fv", ...REGISTRIES);
    rmSync(dir, { recursive: true, force: true });
  }, 10 * 60_000);

  it("installs with the bundled Postgres, two replicas: sign-in, and an agent's environment from create to delete", async () => {
    const installed = helm("install", "bundled", join(ROOT, "deploy/helm/islet"), values({ postgres: { bundled: { enabled: true, storage: "1Gi" } } }));
    expect(installed.code, installed.err).toBe(0);
    const pods = JSON.parse(kubectl("get", "pods", "-l", "app.kubernetes.io/instance=bundled,app.kubernetes.io/component=control-plane", "-o", "json").out) as { items: { status: { phase: string } }[] };
    expect(pods.items.filter((p) => p.status.phase === "Running")).toHaveLength(2);
    const ready = (await (await fetch(`${base()}/readyz`)).json()) as { ready: boolean };
    expect(ready.ready).toBe(true);
    const bundledCli = cliFor(await signIn(), "bundled");
    const agent = await startAgent(bundledCli.api, "bundled");
    await agentLifecycle(bundledCli, "b1");
    agent.kill("SIGTERM");
    expect(sh(HELM, ["uninstall", "bundled", "-n", NS, "--wait"]).code).toBe(0);
    // The bundled Postgres's volume claim goes with the namespace; the release is gone.
    await until("the bundled release's pods to go", () => (kubectl("get", "pods", "-l", "app.kubernetes.io/instance=bundled", "-o", "name").out.trim() === "" ? true : undefined));
  }, 20 * 60_000);

  it("installs against an external Postgres with the in-cluster provider: sign-in, an agent's environment, and one in the cluster", async () => {
    // Postgres in a container on this host, reached by the pods at the node's address.
    expect(docker("run", "-d", "--name", PG, "-p", `${HOST}::5432`, "-e", "POSTGRES_PASSWORD=islet", "-e", "POSTGRES_DB=islet", "mirror.gcr.io/library/postgres:16").code).toBe(0);
    pgUrl = `postgres://postgres:islet@${docker("port", PG, "5432").out.trim().split("\n")[0]}/islet`;
    await until("Postgres", async () => {
      if (!`${docker("logs", PG).out}${docker("logs", PG).err}`.includes("PostgreSQL init process complete")) return undefined;
      const db = postgresDb(pgUrl, { max: 1 });
      try {
        await db.query("select 1");
        return true;
      } finally {
        await db.close();
      }
    }, 120_000);
    must("kubectl", ["-n", NS, "create", "secret", "generic", "islet-db", `--from-literal=url=${pgUrl}`]);

    // The environment bundle image the provider's pods mount.
    await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle-image"), image: true, imageTag: BUNDLE_TAG });
    const saved = join(dir, "bundle-image.tar");
    must("docker", ["save", "-o", saved, BUNDLE_TAG]);
    importImage(saved, `docker.io/library/${BUNDLE_TAG}`);
    rmSync(saved);
    // Docker keeps BUNDLE_TAG for the air gap's release, which pushes it to a registry.
    rmSync(join(dir, "bundle-image"), { recursive: true, force: true });

    const installed = helm("install", "islet", join(ROOT, "deploy/helm/islet"), values(isletValues));
    expect(installed.code, installed.err).toBe(0);
    // One process serves the API, the gateway and one metrics listener with both's metrics (metrics.enabled); the
    // replica is ready only with its gateway listening.
    const ready = (await (await fetch(`${base()}/readyz`)).json()) as { checks: Record<string, string> };
    expect(ready.checks.gateway).toBe("ok");
    const pod = kubectl("get", "pods", "-l", "app.kubernetes.io/instance=islet,app.kubernetes.io/component=control-plane", "-o", "jsonpath={.items[0].metadata.name}").out;
    // A request to that pod's gateway, so it has a gateway metric to show.
    await podGet(pod, 8081, "/");
    const metrics = await podGet(pod, 9464, "/metrics");
    expect(metrics).toContain("islet_http_request_duration_seconds");
    expect(metrics).toContain("islet_gateway_request_duration_seconds");
    // The release's service account has the provider's rights in the environments' namespace and none in its own,
    // where its Secrets are.
    const account = `system:serviceaccount:${NS}:${kubectl("get", "deployment", "islet", "-o", "jsonpath={.spec.template.spec.serviceAccountName}").out}`;
    const can = (verb: string, resource: string, ns: string) => sh("kubectl", ["auth", "can-i", verb, resource, "-n", ns, "--as", account]).out.trim();
    expect([can("create", "pods", ENV_NS), can("delete", "pods", ENV_NS), can("create", "pods/exec", ENV_NS)]).toEqual(["yes", "yes", "yes"]);
    expect([can("create", "pods", NS), can("get", "secrets", NS), can("list", "secrets", NS), can("create", "pods/exec", NS)]).toEqual(["no", "no", "no", "no"]);
    token = await signIn();
    cli = cliFor(token, "islet");
    await startAgent(cli.api, "islet");
    await agentLifecycle(cli, "d1");

    // Broker custody: the provider runs in the control plane's pods with the release's service account.
    const providers = (await cli.api<{ items: { name: string }[] }>("GET", "/v1/providers")).body;
    expect(JSON.stringify(providers)).toContain("cluster");
    await createReady(cli.api, "k1", "cluster");
    const ran = cli.run("run", "k1", "--", "sh", "-c", "echo in-cluster $(cat /etc/hostname)");
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toStartWith("in-cluster ");
    // It ran in a pod of the environments' namespace: the pod's name is its hostname.
    expect(sh("kubectl", ["-n", ENV_NS, "get", "pods", "-o", "name"]).out).toContain(`pod/${ran.out.trim().slice("in-cluster ".length)}`);
  }, 30 * 60_000);

  it("keeps a shell through the control plane's gateway when the replica carrying it is killed", async () => {
    const t = terminal(cli.config, ["shell", "k1"]);
    await t.until(/[$#] $/, "the prompt", 60_000);
    t.pty.write("echo pid=$$\r");
    await t.until(/pid=\d+/, "the shell's pid");
    const pid = /pid=(\d+)/.exec(t.seen())![1];
    // The connection is on one of the two replicas: kill one, and if the shell did not notice, the other.
    const podNames = () => kubectl("get", "pods", "-l", "app.kubernetes.io/instance=islet,app.kubernetes.io/component=control-plane", "--field-selector=status.phase=Running", "-o", "jsonpath={.items[*].metadata.name}").out.split(/\s+/).filter(Boolean);
    const first = podNames();
    expect(first).toHaveLength(2);
    let killed = 0;
    for (const pod of first) {
      t.pty.write("sleep 1; echo tick-$((1+1))\r");
      expect(kubectl("delete", "pod", pod, "--grace-period=0", "--force").code).toBe(0);
      killed++;
      const noticed = await t.until(/connection lost; reconnecting/, "the CLI noticing", 8000).then(() => true, () => false);
      if (noticed) break;
      await until("the replacement replica to be ready", () => (rolledOut("islet") ? true : undefined), 300_000);
    }
    await t.until(/reconnected to k1/, "the reconnect", 120_000);
    t.pty.write("echo pid=$$\r");
    await t.until(new RegExp(`pid=${pid}[\\s\\S]*pid=${pid}`), "the same shell");
    t.pty.write("exit\r");
    expect(await t.proc.exited).toBe(0);
    t.pty.close();
    measured.killedReplicas = killed;
    rolledOut("islet");
  }, 10 * 60_000);

  it("keeps a shell through the control plane's gateway when the replica carrying it drains gracefully", async () => {
    const t = terminal(cli.config, ["shell", "k1"]);
    await t.until(/[$#] $/, "the prompt", 60_000);
    t.pty.write("echo pid=$$\r");
    await t.until(/pid=\d+/, "the shell's pid");
    const pid = /pid=(\d+)/.exec(t.seen())![1];
    const podNames = () => kubectl("get", "pods", "-l", "app.kubernetes.io/instance=islet,app.kubernetes.io/component=control-plane", "--field-selector=status.phase=Running", "-o", "jsonpath={.items[*].metadata.name}").out.split(/\s+/).filter(Boolean);
    const first = podNames();
    expect(first).toHaveLength(2);
    // A plain delete: preStop, then SIGTERM, whose drain closes the gateway's tunnels so shells move at once.
    let drained = 0;
    for (const pod of first) {
      expect(kubectl("delete", "pod", pod, "--wait=false").code).toBe(0);
      drained++;
      const noticed = await t.until(/connection lost; reconnecting/, "the CLI noticing", 45_000).then(() => true, () => false);
      if (noticed) break;
      await until("the replacement replica to be ready", () => (rolledOut("islet") ? true : undefined), 300_000);
    }
    await t.until(/reconnected to k1/, "the reconnect", 120_000);
    t.pty.write("echo pid=$$\r");
    await t.until(new RegExp(`pid=${pid}[\\s\\S]*pid=${pid}`), "the same shell");
    t.pty.write("exit\r");
    expect(await t.proc.exited).toBe(0);
    t.pty.close();
    measured.drainedReplicas = drained;
    rolledOut("islet");
  }, 10 * 60_000);

  it("rolls replicas under steady requests: counts with the drain off, then an upgrade with it on that applies a migration once", async () => {
    const chart = join(ROOT, "deploy/helm/islet");
    const vals = (extra: Record<string, unknown>) => values({ ...isletValues, ...extra });
    // Drain off: the replica stops at SIGTERM, cutting what it holds, and nothing waits for endpoints to update.
    expect(helm("upgrade", "islet", chart, vals({ shutdownGraceSeconds: 0, preStopSleepSeconds: 0 })).code).toBe(0);
    rolledOut("islet");
    const off = await underLoad(token, async () => {
      must("kubectl", ["-n", NS, "rollout", "restart", "deployment/islet"]);
      rolledOut("islet");
    });
    // Drain on (the chart's defaults) on every replica before the measured upgrade, since it is the replicas going
    // away whose drain counts.
    expect(helm("upgrade", "islet", chart, vals({})).code).toBe(0);
    rolledOut("islet");

    const next = buildNextImage();
    importImage(next, `ghcr.io/heknon/islet:${NEXT}`);
    rmSync(next);
    const before = Number(must("docker", ["exec", PG, "psql", "-U", "postgres", "-d", "islet", "-tAc", "select max(version) from schema_migrations"]).trim());
    const on = await underLoad(token, async () => {
      const upgraded = helm("upgrade", "islet", chart, vals({ image: { repository: "ghcr.io/heknon/islet", tag: NEXT, pullPolicy: "IfNotPresent" } }));
      expect(upgraded.code, upgraded.err).toBe(0);
      rolledOut("islet");
    });
    // The rollout is done when the new replicas are ready; the old ones may still be draining for a while.
    await until("only new replicas", async () => {
      const images = kubectl("get", "pods", "-l", "app.kubernetes.io/instance=islet,app.kubernetes.io/component=control-plane", "-o", "jsonpath={.items[*].spec.containers[0].image}").out.split(/\s+/).filter(Boolean);
      return images.length === 2 && images.every((i) => i.endsWith(NEXT)) ? true : undefined;
    }, 180_000);
    const psql = (q: string) => must("docker", ["exec", PG, "psql", "-U", "postgres", "-d", "islet", "-tAc", q]).trim();
    expect(Number(psql("select max(version) from schema_migrations"))).toBe(before + 1);
    expect(psql("select count(*) from e2e_upgrade_marker")).toBe("1");
    expect(psql(`select count(*) from schema_migrations where version = ${before + 1}`)).toBe("1");

    const summary = (t: Tally) => ({ requests: t.requests, ok: t.ok, failed: t.failed.length, byStatus: t.byStatus, examples: [...new Set(t.failed)].slice(0, 5) });
    measured.drainOff = summary(off);
    measured.drainOn = summary(on);
    console.log(`rolling updates: ${JSON.stringify(measured)}`);
    if (process.env.ISLET_CHART_E2E_REPORT) writeFileSync(process.env.ISLET_CHART_E2E_REPORT, JSON.stringify(measured, null, 2));
    // With the drain on, no request fails: every 5xx and every failed connection counts.
    expect(on.failed).toEqual([]);
    expect(on.ok).toBeGreaterThan(200);
    // The environment made before the upgrade still answers through the new replicas.
    const ran = cli.run("run", "k1", "--", "echo", "after-upgrade");
    expect(ran.code, ran.err).toBe(0);
    expect((await cli.api("DELETE", "/v1/environments/k1")).status).toBeLessThan(300);
    await until("k1 to be gone", async () => ((await cli.api("GET", "/v1/environments/k1")).status === 404 ? true : undefined), 300_000);
  }, 40 * 60_000);

  /** Sign in with the all-in-one Secret's admin token; an environment on the cluster provider; snapshot, restore, delete. */
  async function allInOneLifecycle(name: string) {
    const admin = cliFor(ADMIN_TOKEN, name, aioBase());
    const me = await admin.api<{ user: { id: string; admin?: boolean } }>("GET", "/v1/me");
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    await createReady(admin.api, name, "cluster", { customizations: { islet: { state: ["~/notes"] } } });
    const write = (text: string) => admin.run("run", name, "--", "sh", "-c", `echo ${text} > ~/notes`);
    const notes = () => admin.run("run", name, "--", "sh", "-c", "cat ~/notes");
    expect(write("kept-$((6*7))").code).toBe(0);
    const saved = admin.run("snapshot", "save", name, "first", "--json");
    expect(saved.code, saved.err).toBe(0);
    const snapshot = JSON.parse(saved.out) as { id: string; size: number; store?: string; kind: string };
    expect(snapshot.kind).toBe("light");
    expect(snapshot.size).toBeGreaterThan(0);
    expect(write("changed").code).toBe(0);
    expect(notes().out.trim()).toBe("changed");
    const restored = admin.run("snapshot", "restore", name, "first", "--yes");
    expect(restored.code, restored.err).toBe(0);
    expect(notes().out.trim()).toBe("kept-42");
    expect((await admin.api("DELETE", `/v1/environments/${name}`)).status).toBeLessThan(300);
    await until(`${name} to be gone`, async () => ((await admin.api("GET", `/v1/environments/${name}`)).status === 404 ? true : undefined), 300_000);
    return snapshot;
  }

  it("installs the all-in-one example with one Secret: admin sign-in, an environment in the cluster, a snapshot to the bundled MinIO, restore, delete", async () => {
    const installed = allInOne(AIO, {});
    expect(installed.code, installed.err).toBe(0);
    rolledOut(AIO, AIO_NS);
    const snapshot = await allInOneLifecycle("a1");
    // The archive is in the bundled MinIO's bucket, on its volume (as <bucket>/islet/snapshots/…/<archive>.tar.gz/).
    const objects = sh("kubectl", ["-n", AIO_NS, "exec", `${AIO}-islet-minio-0`, "--", "find", "/bitnami/minio/data/islet-snapshots", "-path", "*.tar.gz/*"]).out;
    expect(objects, `snapshot ${snapshot.id}`).toMatch(/islet-snapshots\/islet\/snapshots\/[^/]+\/env-[^/]+\/snap-[^/]+\.tar\.gz\//);
    expect(sh(HELM, ["uninstall", AIO, "-n", AIO_NS, "--wait"]).code).toBe(0);
    await until("the all-in-one release's pods to go", () => (sh("kubectl", ["-n", AIO_NS, "get", "pods", "-l", `app.kubernetes.io/instance=${AIO}`, "-o", "name"]).out.trim() === "" ? true : undefined));
  }, 30 * 60_000);

  it("installs the all-in-one example inside an air gap: release:manifest, airgap mirror and import without Docker, every image from there by digest", async () => {
    // Two registries: one stands in for the public one, one is inside the gap.
    const ports: number[] = [];
    for (const name of REGISTRIES) {
      const port = await unusedPort();
      expect(docker("run", "-d", "--name", name, "-p", `127.0.0.1:${port}:5000`, "mirror.gcr.io/library/registry:2").code).toBe(0);
      ports.push(port);
    }
    const [publicPort, gapPort] = ports as [number, number];
    for (const port of ports) await until(`registry ${port}`, async () => ((await fetch(`http://127.0.0.1:${port}/v2/`)).ok ? true : undefined), 60_000);

    // The release, as CI would publish it: the bundle image pushed first, then the image and chart, binaries next to
    // the manifest. The bundled Postgres and MinIO come from their public registry, as the chart pins them.
    const bundleRef = `localhost:${publicPort}/heknon/islet-bundle:${VERSION}`;
    must("docker", ["tag", BUNDLE_TAG, bundleRef]);
    must("docker", ["push", "-q", bundleRef]);
    docker("rmi", bundleRef);
    const release = join(dir, "release");
    const made = sh(process.execPath, [join(ROOT, "deploy/release/manifest.ts"), "--registry", `localhost:${publicPort}/heknon`, "--bundle-image", bundleRef, "--files-base", `file://${join(ROOT, "deploy/image/dist/bin")}`, "--base", join(dir, "no-third-party.yaml"), "--out", release, "--push", "--plain-http"]);
    expect(made.code, made.err).toBe(0);
    const manifest = join(release, "islet-release.yaml");
    const artifacts = (Bun.YAML.parse(readFileSync(manifest, "utf8")) as { artifacts: { name: string; ref: string; digest: string }[] }).artifacts;
    const pinned = (name: string) => artifacts.find((a) => a.name === name)!;
    for (const name of ["islet/islet", "islet/islet-bundle", "islet/postgres", "islet/minio"]) expect(pinned(name).ref).toEndWith(`@${pinned(name).digest}`);

    // The connected side: no Docker on PATH for mirror or import.
    const tools = join(dir, "no-docker-bin");
    mkdirSync(tools, { recursive: true });
    for (const tool of ["tar", "gzip", "sh"]) symlinkSync(Bun.which(tool)!, join(tools, tool));
    const noDocker = { ...env, PATH: tools };
    const islet = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: noDocker, timeout: 30 * 60_000 });
    const bundle = join(dir, "airgap.tar");
    // No --plain-http: it would apply to every registry in the manifest, the public ones too; localhost is plain
    // HTTP anyway.
    const mirrored = islet("airgap", "mirror", manifest, "--out", bundle);
    expect(mirrored.status, mirrored.stderr).toBe(0);
    // The public registry is gone from here on: only the gap's has anything.
    docker("rm", "-fv", REGISTRIES[0]!);
    // Inside the gap.
    const importedOut = islet("airgap", "import", bundle, "--registry", `localhost:${gapPort}/mirror`, "--manifest", manifest, "--out", join(dir, "files"), "--plain-http", "--json");
    expect(importedOut.status, importedOut.stderr).toBe(0);
    rmSync(bundle);
    expect(existsSync(join(dir, "files", "islet-linux-x64"))).toBe(true);

    // The all-in-one install from the gap's registry: Helm takes the chart from it, the cluster every image, by digest.
    const inside = (name: string) => `localhost:${gapPort}/mirror/${name}`;
    const tagged = (name: string) => `${inside(name)}:${pinned(name).ref.split("@")[0]!.split(":").pop()}@${pinned(name).digest}`;
    const installed = allInOne(
      GAP,
      {
        instanceName: "airgap",
        image: { repository: inside("islet/islet"), digest: pinned("islet/islet").digest, pullPolicy: "Always" },
        postgres: { bundled: { enabled: true, storage: "1Gi", image: tagged("islet/postgres") } },
        minio: { bundled: { enabled: true, storage: "1Gi", image: tagged("islet/minio") } },
        kubernetesProvider: { enabled: true, bundleImage: tagged("islet/islet-bundle"), brokerEgress: [{ cidr: POD_CIDR, ports: [8080, 8081] }] },
      },
      `oci://${inside("islet/charts/islet")}`,
      "--version",
      VERSION,
      "--plain-http",
    );
    expect(installed.code, installed.err).toBe(0);
    rolledOut(GAP, AIO_NS);
    const imageIds = (selector: string, ns = AIO_NS) => sh("kubectl", ["-n", ns, "get", "pods", "-l", selector, "-o", "jsonpath={.items[*].status.containerStatuses[*].imageID} {.items[*].status.initContainerStatuses[*].imageID}"]).out;
    expect(imageIds(`app.kubernetes.io/instance=${GAP},app.kubernetes.io/component=control-plane`)).toContain(pinned("islet/islet").digest);
    expect(sh("kubectl", ["-n", AIO_NS, "get", "pods", "-l", `app.kubernetes.io/instance=${GAP}`, "-o", "jsonpath={.items[*].spec.containers[*].image}"]).out.split(/\s+/).every((i) => i.startsWith(`localhost:${gapPort}/mirror/`))).toBe(true);
    expect(imageIds(`app.kubernetes.io/instance=${GAP}`)).toContain(pinned("islet/postgres").digest);
    expect(imageIds(`app.kubernetes.io/instance=${GAP}`)).toContain(pinned("islet/minio").digest);
    // An environment on the in-cluster provider mounts the bundle image from the gap's registry, and its snapshot
    // goes to the MinIO from there.
    const envPod = until("the environment's pod", () => {
      const images = sh("kubectl", ["-n", `${GAP}-environments`, "get", "pods", "-o", "jsonpath={..image}"]).out;
      return images.includes(inside("islet/islet-bundle")) ? images : undefined;
    }, 8 * 60_000);
    await allInOneLifecycle("g1");
    expect(await envPod).toContain(`${inside("islet/islet-bundle")}:${VERSION}@${pinned("islet/islet-bundle").digest}`);
    expect(sh(HELM, ["uninstall", GAP, "-n", AIO_NS, "--wait"]).code).toBe(0);
    docker("rm", "-fv", REGISTRIES[1]!);
    for (const name of ["islet/islet", "islet/islet-bundle", "islet/postgres", "islet/minio"]) sh("k3s", ["ctr", "-n", "k8s.io", "images", "rm", tagged(name), `${inside(name)}@${pinned(name).digest}`]);
  }, 60 * 60_000);
});
