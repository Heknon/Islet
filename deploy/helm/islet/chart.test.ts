import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { loadBrokerConfig } from "../../../apps/broker/src/config.ts";
import { parseConfig } from "../../../providers/kubernetes/src/config.ts";
import { Policy } from "../../../packages/protocol/src/index.ts";
import { LOCK_CONNECTIONS, PROBE_CONNECTIONS } from "../../../apps/broker/src/broker/db.ts";

/**
 * The control-plane chart, rendered with `helm template`. Needs helm (ISLET_HELM or on PATH) and, for the schema
 * check against the Kubernetes API, kubeconform (ISLET_KUBECONFORM or on PATH); each part is skipped without its tool.
 */

const CHART = import.meta.dir;
const TMP = mkdtempSync(join(tmpdir(), "islet-chart-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
const scratch = (name: string) => mkdtempSync(join(TMP, `${name}-`));
const which = (name: string, env?: string) => {
  const given = env ? process.env[env] : undefined;
  if (given) return existsSync(given) ? given : undefined;
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
};
const HELM = which("helm", "ISLET_HELM");
const KUBECONFORM = which("kubeconform", "ISLET_KUBECONFORM");
const withHelm = HELM && existsSync(join(CHART, "charts")) ? describe : describe.skip;

const SIGN_IN = { providers: [{ kind: "oidc", id: "company", label: "Company", issuer: "https://login.example.com", clientId: "islet", clientSecretEnv: "ISLET_OIDC_SECRET" }] };
const REQUIRED = { publicUrl: "https://islet.example.com", gatewayUrl: "wss://gw.example.com", keys: { existingSecret: "islet-keys" }, auth: SIGN_IN };
const DB_PASSWORD = "pw-4f1c9e2b7a";

type Doc = { kind: string; apiVersion: string; metadata: { name: string; namespace?: string }; data?: Record<string, string>; stringData?: Record<string, string>; spec?: any };

function render(values: Record<string, unknown>): { ok: true; docs: Doc[]; text: string } | { ok: false; error: string } {
  const dir = scratch("render");
  const file = join(dir, "values.json");
  writeFileSync(file, JSON.stringify(values));
  const run = spawnSync(HELM!, ["template", "t", CHART, "--namespace", "islet", "-f", file], { encoding: "utf8" });
  if (run.status !== 0) return { ok: false, error: run.stderr };
  const parsed = Bun.YAML.parse(run.stdout);
  const docs = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as Doc[];
  return { ok: true, docs, text: run.stdout };
}

function rendered(values: Record<string, unknown>): Doc[] {
  const out = render(values);
  if (!out.ok) throw new Error(out.error);
  return out.docs;
}
const refused = (values: Record<string, unknown>) => {
  const out = render(values);
  return out.ok ? "" : out.error;
};
const one = (docs: Doc[], kind: string, name?: string) => docs.find((d) => d.kind === kind && (!name || d.metadata.name === name))!;

/** Every option on at once, for the checks that look at everything. */
const EVERYTHING = {
  ...REQUIRED,
  database: { url: `postgres://islet:${DB_PASSWORD}@db.example.com:5432/islet` },
  kubernetesProvider: { enabled: true },
  ingress: { enabled: true, className: "nginx" },
  httpRoute: { enabled: true, parentRefs: [{ name: "public" }] },
  metrics: { enabled: true, serviceMonitor: { enabled: true } },
  autoscaling: { enabled: true, maxReplicas: 4 },
  networkPolicy: { egress: { restrict: true } },
  snapshots: { store: "s3", s3: { endpoint: "https://s3.example.com", bucket: "islet", existingSecret: "islet-s3" } },
  secretEnv: [{ name: "ISLET_OIDC_SECRET", secretName: "islet-oidc", key: "client-secret" }],
};
const BUNDLED = { ...REQUIRED, postgres: { bundled: { enabled: true } }, minio: { bundled: { enabled: true } } };

withHelm("the islet chart", () => {
  it("runs the control plane as a restricted, read-only, non-root pod", () => {
    for (const values of [EVERYTHING, BUNDLED]) {
      const docs = rendered(values);
      for (const workload of docs.filter((d) => d.kind === "Deployment" || d.kind === "StatefulSet")) {
        const pod = workload.spec.template.spec;
        expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
        for (const container of [...pod.containers, ...(pod.initContainers ?? [])]) {
          expect(container.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
          expect(container.securityContext.privileged ?? false).toBe(false);
        }
      }
      const deployment = one(docs, "Deployment");
      expect(deployment.spec.template.spec.securityContext.runAsUser).toBe(65532);
      expect(deployment.spec.strategy.rollingUpdate).toEqual({ maxSurge: 1, maxUnavailable: 0 });
      const container = deployment.spec.template.spec.containers[0];
      expect(container.readinessProbe.httpGet.path).toBe("/readyz");
      expect(container.livenessProbe.httpGet.path).toBe("/healthz");
      // The pod outlives the broker's own drain: preStop sleep, then shutdownGraceSeconds, then margin.
      expect(deployment.spec.template.spec.terminationGracePeriodSeconds).toBeGreaterThan(25);
    }
  });

  it("keeps secrets out of ConfigMaps, and takes the keys from a Secret it does not make", () => {
    const docs = rendered(EVERYTHING);
    for (const map of docs.filter((d) => d.kind === "ConfigMap")) {
      const text = JSON.stringify(map.data ?? {});
      expect(text).not.toContain(DB_PASSWORD);
      expect(text).not.toMatch(/encryptionKey|gatewaySecret|secretAccessKey|clientSecret:/);
    }
    // The only Secret the chart makes holds the database URL; the keys Secret is referenced, never rendered.
    const secrets = docs.filter((d) => d.kind === "Secret");
    expect(secrets.map((s) => Object.keys(s.stringData ?? s.data ?? {}))).toEqual([["url"]]);
    const env = one(docs, "Deployment").spec.template.spec.containers[0].env as { name: string; valueFrom?: any }[];
    const from = (name: string) => env.find((e) => e.name === name)?.valueFrom?.secretKeyRef;
    expect(from("ISLET_ENCRYPTION_KEY")).toEqual({ name: "islet-keys", key: "encryption-key" });
    expect(from("ISLET_GATEWAY_SECRET")).toEqual({ name: "islet-keys", key: "gateway-secret" });
    expect(from("ISLET_DATABASE_URL")).toEqual({ name: "t-islet-database", key: "url" });
    expect(from("ISLET_OIDC_SECRET")).toEqual({ name: "islet-oidc", key: "client-secret" });
    // Rendering twice gives the same manifests: nothing is generated per render.
    expect(render(EVERYTHING)).toEqual(render(EVERYTHING));
  });

  it("renders a broker.yaml and kubernetes.yaml the broker and the provider accept", () => {
    for (const values of [EVERYTHING, BUNDLED, { ...REQUIRED, database: { existingSecret: "db" }, snapshots: { store: "pvc", pvc: { accessMode: "ReadWriteMany" } } }]) {
      const map = one(rendered(values), "ConfigMap", "t-islet");
      const dir = scratch("config");
      for (const [name, text] of Object.entries(map.data!)) writeFileSync(join(dir, name), text);
      const config = loadBrokerConfig(join(dir, "broker.yaml"), { ISLET_GATEWAY_SECRET: "g".repeat(32), ISLET_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), ISLET_DATABASE_URL: "postgres://x@db/islet" });
      expect(config.listen).toEqual({ host: "0.0.0.0", port: 8080 });
      expect(config.background).toMatchObject({ mode: "in-process" });
      expect(config.agents.custody).toBe(values === EVERYTHING ? "broker" : "agent-only");
      if (values === EVERYTHING) {
        expect(Object.keys(config.providers)).toEqual(["cluster"]);
        const kube = parseConfig(Bun.YAML.parse(map.data!["kubernetes.yaml"]!));
        expect(kube.namespace).toBe("t-environments");
      }
      // The policy file parses as YAML; the broker validates it at start.
      expect(Bun.YAML.parse(map.data!["policy.yaml"]!)).toBeTruthy();
    }
  });

  it("renders the example values files, which the broker loads", () => {
    for (const [file, extra] of [
      ["production.yaml", {}],
      ["air-gap.yaml", { digest: `sha256:${"0".repeat(64)}` }],
      ["all-in-one.yaml", {}],
    ] as const) {
      const values = Bun.YAML.parse(readFileSync(join(CHART, "examples", file), "utf8")) as Record<string, any>;
      Object.assign(values.image ?? {}, extra);
      const docs = rendered(values);
      const map = one(docs, "ConfigMap", "t-islet");
      const dir = scratch("example");
      for (const [name, text] of Object.entries(map.data!)) writeFileSync(join(dir, name), text);
      const config = loadBrokerConfig(join(dir, "broker.yaml"), { ISLET_GATEWAY_SECRET: "g".repeat(32) });
      if (file === "all-in-one.yaml") {
        // Snapshots go to the bundled MinIO, with its root credentials from the keys Secret; the policy is valid.
        expect(config.snapshots.store).toMatchObject({ kind: "s3", endpoint: "http://t-islet-minio:9000", bucket: "islet-snapshots", forcePathStyle: true });
        expect(Policy.parse(Bun.YAML.parse(map.data!["policy.yaml"]!)).snapshots.enabled).toBe(true);
        const env = one(docs, "Deployment").spec.template.spec.containers[0].env as { name: string; valueFrom?: any }[];
        expect(env.find((e) => e.name === "AWS_ACCESS_KEY_ID")?.valueFrom?.secretKeyRef).toEqual({ name: "islet-keys", key: "minio-root-user" });
        expect(env.find((e) => e.name === "ISLET_AUTH_TOKENS")?.valueFrom?.secretKeyRef).toEqual({ name: "islet-keys", key: "admin-tokens" });
        const minio = one(docs, "StatefulSet", "t-islet-minio").spec.template.spec;
        expect(minio.containers[0].image).toMatch(/@sha256:[0-9a-f]{64}$/);
        expect(one(docs, "StatefulSet", "t-islet-postgres").spec.template.spec.containers[0].image).toMatch(/@sha256:[0-9a-f]{64}$/);
        expect(docs.filter((d) => d.kind === "Namespace").map((d) => d.metadata.name)).toEqual(["t-environments"]);
      }
      if (file === "air-gap.yaml") {
        // Nothing reaches the internet on the broker's own initiative: no exchange-rate fetch.
        expect(config.cost.exchangeRates.source).toBe("fixed");
        expect(one(docs, "Deployment").spec.template.spec.containers[0].image).toBe(`registry.internal/islet/islet/islet@sha256:${"0".repeat(64)}`);
        // Every image is one airgap import pushed (<registry>/<artifact name>), the bundled services' too when the
        // example's commented all-in-one block is used, at the digests the release manifest takes from values.yaml.
        const text = readFileSync(join(CHART, "examples", file), "utf8");
        const allInOne = Bun.YAML.parse(text.slice(text.indexOf("# postgres:")).replace(/^# ?/gm, "")) as Record<string, any>;
        const defaults = Bun.YAML.parse(readFileSync(join(CHART, "values.yaml"), "utf8")) as Record<string, any>;
        for (const service of ["postgres", "minio"]) expect(allInOne[service].bundled.image.split("@")[1]).toBe(defaults[service].bundled.image.split("@")[1]);
        const inside = rendered({ ...values, ...allInOne, database: {}, kubernetesProvider: { ...values.kubernetesProvider, bundleImage: `${values.kubernetesProvider.bundleImage}@sha256:${"1".repeat(64)}` } });
        const images = inside.flatMap((d) => [...(d.spec?.template?.spec?.containers ?? []), ...(d.spec?.template?.spec?.initContainers ?? [])].map((c: { image: string }) => c.image));
        expect(images.length).toBeGreaterThanOrEqual(3);
        for (const image of images) expect(image).toMatch(/^registry\.internal\/islet\/islet\/(islet|postgres|minio)[:@]/);
        const kubernetesYaml = Bun.YAML.parse(one(inside, "ConfigMap", "t-islet").data!["kubernetes.yaml"]!) as { bundleImage: string };
        expect(kubernetesYaml.bundleImage).toBe(`registry.internal/islet/islet/islet-bundle:0.1.0@sha256:${"1".repeat(64)}`);
      }
    }
  });

  it("validates values before rendering", () => {
    expect(refused({})).toContain("is required");
    expect(refused({ ...REQUIRED, publicUrl: "islet.example.com", database: { url: "postgres://x" } })).toContain("publicUrl");
    expect(refused({ ...REQUIRED, replicaCount: 0, database: { url: "postgres://x" } })).toContain("replicaCount");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, config: { encryptionKey: "x" } })).toContain("config");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, config: { gatewaySecret: "x" } })).toContain("config");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, image: { digest: "latest" } })).toContain("digest");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, agents: { custody: "both" } })).toContain("custody");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, snapshots: { store: "gcs" } })).toContain("store");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, unknownTopLevel: true })).toContain("unknownTopLevel");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, exchangeRates: { source: "fixed" } })).toContain("perUsd");
    // Rules a JSON schema cannot say, from the chart's own checks.
    expect(refused({ ...REQUIRED })).toContain("database");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x", existingSecret: "db" } })).toContain("database");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, snapshots: { store: "pvc", pvc: { accessMode: "ReadWriteOnce" } } })).toContain("ReadWriteMany");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" }, snapshots: { store: "s3" } })).toContain("s3");
    expect(refused({ ...REQUIRED, auth: { providers: [] }, database: { url: "postgres://x" } })).toContain("auth.providers");
    expect(refused({ ...REQUIRED, keys: { existingSecret: "" }, database: { url: "postgres://x" } })).toContain("keys.existingSecret");
    expect(refused({ ...REQUIRED, database: { url: "postgres://x" } })).toBe("");
  });

  it("runs environments in a namespace of their own, where alone the control plane's account has the provider's rights", () => {
    const docs = rendered({ ...REQUIRED, database: { existingSecret: "db" }, kubernetesProvider: { enabled: true }, networkPolicy: { ingressFrom: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } } }] } });
    expect(docs.filter((d) => d.kind === "Namespace").map((d) => d.metadata.name)).toEqual(["t-environments"]);
    // Every Role and RoleBinding is in the environments' namespace; the islet-kubernetes chart makes no account.
    for (const d of docs.filter((d) => d.kind === "Role" || d.kind === "RoleBinding")) expect(d.metadata.namespace).toBe("t-environments");
    expect(docs.filter((d) => d.kind === "ServiceAccount").map((d) => d.metadata.name)).toEqual(["t-islet"]);
    expect(docs.filter((d) => d.kind === "Secret" && (d as any).type === "kubernetes.io/service-account-token")).toEqual([]);
    // Environments reach the broker and the gateway whatever ingressFrom admits.
    const ingress = one(docs, "NetworkPolicy").spec.ingress as unknown[];
    expect(ingress).toContainEqual({ ports: [{ port: "http", protocol: "TCP" }, { port: "gateway", protocol: "TCP" }], from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "t-environments" } } }] });
    // The release's own namespace only when asked for.
    const own = { ...REQUIRED, database: { existingSecret: "db" }, kubernetesProvider: { enabled: true }, kubernetes: { namespace: { name: "islet", create: false } } };
    expect(refused(own)).toContain("allowReleaseNamespace");
    expect(refused({ ...own, kubernetesProvider: { enabled: true, allowReleaseNamespace: true } })).toBe("");
  });

  it("rolls the pods when a ConfigMap or Secret it makes changes", () => {
    const annotations = (values: Record<string, unknown>) => one(rendered(values), "Deployment").spec.template.metadata.annotations as Record<string, string>;
    const a = annotations({ ...REQUIRED, database: { url: "postgres://islet:one@db/islet" } });
    const b = annotations({ ...REQUIRED, database: { url: "postgres://islet:two@db/islet" } });
    const c = annotations({ ...REQUIRED, database: { url: "postgres://islet:one@db/islet" }, policy: { limits: { running: 9 } } });
    expect(a["checksum/secret"]).not.toBe(b["checksum/secret"]);
    expect(a["checksum/config"]).toBe(b["checksum/config"]);
    expect(a["checksum/config"]).not.toBe(c["checksum/config"]);
  });

  it("refuses a secret anywhere in broker.yaml, which goes in a ConfigMap", () => {
    const base = { ...REQUIRED, database: { existingSecret: "db" } };
    const cases: [Record<string, unknown>, string][] = [
      [{ config: { auth: { tokens: { "SUPERSECRETTOKEN-0123456789": { user: "ops", admin: true } } } } }, "ISLET_AUTH_TOKENS"],
      [{ auth: { providers: [{ kind: "oidc", id: "c", issuer: "https://x.example.com", clientId: "a", clientSecret: "OIDC-CLIENT-SECRET-VALUE" }] } }, "auth.providers[0].clientSecret"],
      [{ auth: { providers: [{ kind: "ldap", id: "l", url: "ldaps://x.example.com", bindDN: "cn=a", bindPassword: "LDAP-BIND-PASSWORD", userSearchBase: "o=x" }] } }, "auth.providers[0].bindPassword"],
      [{ config: { database: { url: "postgres://u:DBPASSWORD@h/db" } } }, "config.database.url"],
      [{ config: { telemetry: { hashKey: "0123456789abcdef0123" } } }, "telemetry.hashKey"],
      [{ config: { audit: { sinks: [{ kind: "http", url: "https://u:p@x.example.com/a" }] } } }, "audit.sinks[0].url"],
    ];
    for (const [values, says] of cases) {
      const error = refused({ ...base, ...values });
      expect(error).toContain(says);
      expect(error).toContain("ConfigMap");
    }
    // Named by variable, the same settings render.
    expect(refused({ ...base, secretEnv: [{ name: "ISLET_AUTH_TOKENS", secretName: "islet-tokens", key: "tokens" }], auth: { providers: [] } })).toBe("");
    expect(refused({ ...base, auth: { providers: [{ kind: "ldap", id: "l", url: "ldaps://x.example.com", bindDN: "cn=a", bindPasswordEnv: "LDAP_PW", userSearchBase: "o=x" }] } })).toBe("");
  });

  it("is valid against the Kubernetes API schemas (kubeconform)", () => {
    if (!KUBECONFORM) return console.warn("kubeconform not found: skipped (set ISLET_KUBECONFORM)");
    for (const values of [EVERYTHING, BUNDLED]) {
      const out = render(values);
      if (!out.ok) throw new Error(out.error);
      const file = join(scratch("kc"), "all.yaml");
      writeFileSync(file, out.text);
      const crds = "https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json";
      const result = execFileSync(KUBECONFORM, ["-strict", "-summary", "-kubernetes-version", "1.30.0", "-schema-location", "default", "-schema-location", crds, file], { encoding: "utf8" });
      expect(result).toMatch(/Invalid: 0, Errors: 0, Skipped: 0/);
    }
  }, 120_000);
});

describe("the sizing the docs give", () => {
  it("matches the chart's defaults and the broker's connection pools", () => {
    const docs = readFileSync(join(CHART, "../../../docs/operations/kubernetes.md"), "utf8");
    const sizing = docs.slice(docs.indexOf("## Sizing and availability"), docs.indexOf("## Air-gapped install"));
    const values = Bun.YAML.parse(readFileSync(join(CHART, "values.yaml"), "utf8")) as Record<string, any>;
    const { requests, limits } = values.resources;
    expect(sizing).toContain(`\`cpu: ${requests.cpu}, memory: ${requests.memory}\``);
    expect(sizing).toContain(`\`memory: ${limits.memory}\``);
    for (const service of ["postgres", "minio"]) {
      const r = values[service].bundled.resources;
      expect(sizing).toContain(`\`${r.requests.cpu}, ${r.requests.memory}\``);
      expect(sizing).toContain(`\`${r.limits.memory}\``);
    }
    expect(sizing).toContain(`default to ${values.postgres.bundled.storage} and ${values.minio.bundled.storage}`);
    const perReplica = values.database.maxConnections + LOCK_CONNECTIONS + PROBE_CONNECTIONS;
    expect(sizing).toContain(`at most ${perReplica} Postgres connections`);
    expect(sizing).toContain(`\`database.maxConnections\` (${values.database.maxConnections}), up to ${LOCK_CONNECTIONS}`);
    expect(sizing).toContain(`and ${PROBE_CONNECTIONS} for health probes`);
  });
});
