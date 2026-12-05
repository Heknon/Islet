import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { IsletError, Policy, type Environment, type ErrorBody, type Template, type Verb } from "@islet/protocol";
import type { ProviderClient } from "@islet/provider-kit";
import { BrokerConfig } from "./config.ts";
import { adaptPglite, postgresDb, type Db } from "./broker/db.ts";
import { migrate } from "./broker/migrations.ts";
import type { RepoReader } from "./broker/repo.ts";
import type { AuditEntry } from "./broker/audit.ts";
import type { Principal } from "./broker/auth.ts";
import { startBroker, type RunningBroker, type StartBrokerOptions } from "./server.ts";
import { silentLogger } from "@islet/telemetry";
import { memoryProvider } from "@islet/provider-memory";
import type { ProviderKindDefinition } from "./broker/provider-kinds.ts";
import type { S3StoreOptions } from "./broker/snapshot-store.ts";

export const TOKENS = { alice: "alice-token-0123456789", bob: "bob-token-0123456789ab", root: "root-token-0123456789a" };
export const GATEWAY_SECRET = "gateway-secret-0123456789";

let seed: Promise<Blob> | undefined;

/** A fresh, migrated in-process Postgres (PGlite), so tests need no database server. Cloned from one seed per worker: booting is slow. */
export function testDb(): Db {
  seed ??= (async () => {
    const db = new PGlite();
    await migrate(adaptPglite(db));
    const dump = await db.dumpDataDir("none");
    await db.close();
    return dump;
  })();
  const db = seed.then(async (loadDataDir) => adaptPglite(await PGlite.create({ loadDataDir })));
  return {
    query: async (text, params) => (await db).query(text, params),
    transaction: async (fn) => (await db).transaction(fn),
    close: async () => (await db).close(),
  };
}

export const principal = (id: string, extra: Partial<Principal> = {}): Principal => ({ id, admin: false, via: "static-token", ...extra });

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "islet-broker-test-"));
}

export function testConfig(dataDir: string, extra: Record<string, unknown> = {}): BrokerConfig {
  return BrokerConfig.parse({
    instanceName: "test",
    publicUrl: "https://islet.test",
    gatewayUrl: "wss://envs.test",
    listen: { host: "127.0.0.1", port: 0 },
    dataDir,
    auth: {
      tokens: {
        [TOKENS.alice]: { user: "alice" },
        [TOKENS.bob]: { user: "bob" },
        [TOKENS.root]: { user: "root", admin: true },
      },
    },
    providers: { local: { cli: ["unused"] } },
    gatewaySecret: GATEWAY_SECRET,
    // Tests read the trail back with readAudit.
    audit: { sinks: [{ kind: "file" }] },
    // Closing a test broker cuts what it holds at once, as before the drain; drain.test.ts sets its own grace.
    shutdownGraceSeconds: 0,
    ...extra,
    // Tests never reach the ECB: no exchange rates unless a test sets its own.
    cost: { exchangeRates: { source: "none" }, ...(extra.cost as Record<string, unknown> | undefined) },
  });
}

export const testPolicy = (limits = { running: 2, total: 3 }): Policy =>
  Policy.parse({
    apiVersion: "islet/1",
    kind: "Policy",
    images: { allow: ["registry.internal/**"] },
    networkProfiles: { restricted: { egress: [], default: true }, open: { egress: ["**"] } },
    secrets: { "gitlab-token": { from: "user:gitlab" } },
    mcp: { allowHttp: ["https://mcp.internal/**"] },
    storage: { "user-home": { scope: "user", size: "5gb" }, "bob-only": { allow: ["bob"] } },
    limits: { perUser: limits },
  });

export const testTemplates = (): Map<string, Template> =>
  new Map([
    ["default", { name: "default", spec: { image: "registry.internal/base:1", customizations: { islet: { lifecycle: { idleTimeout: "1h" } } } } }],
    [
      "python",
      {
        name: "python",
        description: "Python 3.12",
        spec: { image: "registry.internal/python:3.12", postCreateCommand: "uv sync", customizations: { islet: { secrets: ["gitlab-token"] } } },
      },
    ],
  ]);

/** A repo reader serving fixed files by URL. */
export function fakeRepoReader(files: Record<string, string>): RepoReader & { credentials: (string | undefined)[] } {
  const credentials: (string | undefined)[] = [];
  return {
    credentials,
    async read({ url }, credential) {
      credentials.push(credential);
      const text = files[url];
      return text === undefined ? undefined : { path: ".islet/devcontainer.json", text };
    },
  };
}

/** Records every request a provider receives. */
export function spyClient(inner: ProviderClient): ProviderClient & { calls: { verb: Verb; request: unknown }[] } {
  const calls: { verb: Verb; request: unknown }[] = [];
  return {
    description: inner.description,
    calls,
    call(verb, request) {
      calls.push({ verb, request });
      return inner.call(verb, request);
    },
  };
}

export function readAudit(dataDir: string): AuditEntry[] {
  const path = join(dataDir, "audit.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditEntry);
}

export type ApiBody = Record<string, unknown> & { error?: ErrorBody };

export function api(baseUrl: string, token: string | undefined) {
  return async <T = ApiBody>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  };
}

/** Read server-sent events until `until` returns true for an event's data. */
export async function readEvents(url: string, token: string, until: (env: Environment) => boolean): Promise<Environment[]> {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok || !response.body) throw new Error(`events: HTTP ${response.status}`);
  const events: Environment[] = [];
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = block.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
      if (!data) continue;
      const event = JSON.parse(data) as Environment;
      events.push(event);
      if (until(event)) {
        await response.body.cancel().catch(() => undefined);
        return events;
      }
    }
  }
  return events;
}

/** A plain node:http request, so tests can set the Host header. */
export function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: options.method ?? "GET", headers: options.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A broker on a fresh database with the test policy and templates; `config` is merged into testConfig. Close it with `close()`. */
export async function testBroker(options: StartBrokerOptions & { config?: Record<string, unknown> } = {}): Promise<
  RunningBroker & { dataDir: string; as: (token: string | undefined) => ReturnType<typeof api> }
> {
  const { config, ...rest } = options;
  const dataDir = tempDir();
  const running = await startBroker(testConfig(dataDir, config), {
    db: testDb(),
    policy: testPolicy(),
    templates: testTemplates(),
    reaper: false,
    failureFloorMs: 0,
    logger: silentLogger,
    ...rest,
  });
  return { ...running, dataDir, as: (token) => api(running.url, token) };
}

/** Shares an environment straight in the store (tests): `role` for each user, granted by its owner. */
export async function shareEnv(store: { putShare(row: { envId: string; kind: "user" | "org"; subject: string; role: "viewer" | "user" | "admin"; grantedBy: string }): Promise<void> }, envId: string, users: string[], role: "viewer" | "user" | "admin" = "user"): Promise<void> {
  for (const subject of users) await store.putShare({ envId, kind: "user", subject, role, grantedBy: "test" });
}

/** Removes test containers by name or id, with their anonymous volumes. */
export function removeContainers(...names: string[]): void {
  if (names.length) spawnSync("docker", ["rm", "-fv", ...names], { stdio: "ignore" });
}

/** Starts `mirror.gcr.io/library/postgres:16` as container `name` and returns its URL once it accepts connections. Remove it with `removeContainers(name)`. */
export async function startPostgresContainer(name: string): Promise<string> {
  const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
  removeContainers(name);
  const run = docker("run", "-d", "--name", name, "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=islet", "-e", "POSTGRES_DB=islet", "mirror.gcr.io/library/postgres:16");
  if (run.status !== 0) throw new Error(`could not start postgres: ${run.stderr}`);
  const url = `postgres://postgres:islet@${docker("port", name, "5432").stdout.trim().split("\n")[0]}/islet`;
  for (let i = 0; i < 120; i++) {
    // The image runs a temporary server while it initializes; wait for the real one.
    const logs = docker("logs", name);
    if (`${logs.stdout}${logs.stderr}`.includes("PostgreSQL init process complete")) {
      const db = postgresDb(url, { max: 1 });
      const ok = await db.query("select 1").then(() => true, () => false);
      await db.close();
      if (ok) return url;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("postgres never became ready");
}

/**
 * A provider kind the broker does not ship (tests): environments in memory, behind a "region" setting and an access
 * key. It is one entry passed as `providerKinds`, with no other change anywhere, which is what next.md section 9
 * asks of a kind. With `bucket`, its environments' snapshots go to that S3 bucket (snapshot store routing).
 */
export function sandboxKind(
  options: {
    /** Its environments' snapshot bucket: fixed, or from the provider's settings (a region of its own, say). */
    bucket?: Omit<S3StoreOptions, "fetch" | "now"> | ((settings: Record<string, unknown>) => Omit<S3StoreOptions, "fetch" | "now">);
    key?: string;
    onCreate?: (envId: string, token: string | undefined) => void;
  } = {},
): ProviderKindDefinition {
  const key = options.key ?? "open-sesame-0123456789";
  return {
    view: {
      kind: "sandbox",
      label: "Sandbox",
      description: "Environments in the broker's memory, for tests.",
      fields: [
        { key: "auth.accessKey", label: "Access key", type: "secret", required: true },
        { key: "region", label: "Region", type: "text", required: true, pattern: { regex: "^[a-z]+-[0-9]$", message: "A region like lab-1" } },
        { key: "zones", label: "Zones", type: "list", advanced: true },
      ],
      setup: { title: "Make a key", steps: [{ text: "Make a key for {{region}}.", code: "sandbox keys create --region {{region}}" }], defaults: { region: "lab-1" } },
      permissions: [{ name: "environments", need: "required", why: "Each environment is one.", scope: "namespace" }],
    },
    define(input, auth) {
      const region = typeof input.region === "string" ? input.region : "";
      if (!/^[a-z]+-[0-9]$/.test(region)) throw new IsletError("invalid_spec", `region ${region || "(none)"} is not a region like lab-1`, { path: "region" });
      if (typeof auth?.accessKey !== "string" || !auth.accessKey) throw new IsletError("invalid_spec", "an access key is needed", { path: "auth.accessKey" });
      return { settings: { region, zones: Array.isArray(input.zones) ? input.zones : [] }, auth: { accessKey: auth.accessKey } };
    },
    async test(definition) {
      const ok = definition.auth.accessKey === key;
      return { ok, testedAt: new Date().toISOString(), checks: [{ name: "credentials", ok, message: ok ? `signed in to ${String(definition.settings.region)}` : `region ${String(definition.settings.region)} refused the access key` }] };
    },
    provider: () => {
      const memory = memoryProvider({ readyAfterMs: 0 });
      return {
        ...memory,
        async create(request) {
          const out = await memory.create(request);
          options.onCreate?.(out.envId, request.islet?.token);
          return out;
        },
      };
    },
    ...(options.bucket ? { snapshotBucket: (row) => (typeof options.bucket === "function" ? options.bucket(row.settings) : options.bucket) } : {}),
  };
}
