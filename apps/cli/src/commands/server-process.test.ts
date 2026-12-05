import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { removeContainers, startPostgresContainer } from "../../../broker/src/testkit.ts";

/**
 * `islet server start` as a process, the way the chart runs it: broker, gateway and metrics listener in one process
 * (the chart's metrics.enabled). Every listener starts or the process exits non-zero; SIGTERM stops all of them.
 */
const ROOT = resolve(import.meta.dir, "../../../..");
const CLI = join(ROOT, "apps/cli/src/bin.ts");
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("server-process.test.ts: Docker is unavailable, skipping (it needs a real Postgres)");
const NAME = `islet-test-server-process-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "islet-server-process-"));
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const GATEWAY_SECRET = "0123456789abcdef".repeat(4);
const TOKEN = "islet-server-process-token-0123456789";

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });

const hold = (port: number) => new Promise<Server>((done) => { const s = createServer().listen(port, "127.0.0.1", () => done(s)); });

let url: string;
beforeAll(async () => {
  if (dockerOk) url = await startPostgresContainer(NAME);
}, 120_000);
afterAll(() => {
  removeContainers(NAME);
  rmSync(dir, { recursive: true, force: true });
});

async function start(ports: { api: number; gateway: number; metrics: number }, databaseUrl = url): Promise<{ child: ChildProcess; exited: Promise<number | null>; log: () => string }> {
  const config = join(dir, `broker-${ports.api}.yaml`);
  writeFileSync(
    config,
    Bun.YAML.stringify({
      instanceName: "islet",
      publicUrl: `http://localhost:${ports.api}`,
      gatewayUrl: `ws://127.0.0.1:${ports.gateway}`,
      listen: { host: "127.0.0.1", port: ports.api },
      dataDir: join(dir, `data-${ports.api}`),
      auth: { tokens: { [TOKEN]: { user: "ada", admin: true } } },
      gateway: { brokerUrl: `http://127.0.0.1:${ports.api}`, listen: { host: "127.0.0.1", port: ports.gateway } },
      telemetry: { metrics: { listen: { host: "127.0.0.1", port: ports.metrics } } },
      cost: { exchangeRates: { source: "none" } },
      shutdownGraceSeconds: 2,
    }),
  );
  let out = "";
  const child = spawn(process.execPath, [CLI, "server", "start", "--config", config], {
    env: { ...process.env, ISLET_DATABASE_URL: databaseUrl, ISLET_ENCRYPTION_KEY: ENCRYPTION_KEY, ISLET_GATEWAY_SECRET: GATEWAY_SECRET, OTEL_EXPORTER_OTLP_ENDPOINT: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (b: Buffer) => (out += b));
  child.stderr!.on("data", (b: Buffer) => (out += b));
  const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  return { child, exited, log: () => out };
}

const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, Bun.sleep(ms).then(() => "timeout" as const)]);

describe.skipIf(!dockerOk)("islet server start with a gateway and metrics in one process", () => {
  it("serves the API, the gateway and one metrics listener with both's metrics, is ready, and stops at SIGTERM", async () => {
    const ports = { api: await freePort(), gateway: await freePort(), metrics: await freePort() };
    const server = await start(ports);
    try {
      let ready: Response | undefined;
      for (let i = 0; i < 120 && !ready?.ok; i++) {
        ready = await fetch(`http://127.0.0.1:${ports.api}/readyz`).catch(() => undefined);
        if (!ready?.ok) await Bun.sleep(500);
      }
      expect(ready?.status, server.log()).toBe(200);
      expect(((await ready!.json()) as { checks: Record<string, string> }).checks.gateway).toBe("ok");
      expect((await fetch(`http://127.0.0.1:${ports.gateway}/`)).status).toBe(404);
      const metrics = await (await fetch(`http://127.0.0.1:${ports.metrics}/metrics`)).text();
      expect(metrics).toContain("islet_gateway_request_duration_seconds");
      expect(metrics).toContain("islet_http_request_duration_seconds");
      server.child.kill("SIGTERM");
      expect(await within(server.exited, 15_000)).toBe(0);
    } finally {
      server.child.kill("SIGKILL");
    }
  }, 120_000);

  it("waits for a Postgres that starts after it, instead of exiting", async () => {
    // Nothing listens on the database port for the first 4 seconds (connections are refused); then a proxy to the
    // real Postgres does.
    const ports = { api: await freePort(), gateway: await freePort(), metrics: await freePort() };
    const real = new URL(url);
    const late = new URL(url);
    late.host = `127.0.0.1:${await freePort()}`;
    const server = await start(ports, late.toString());
    let proxy: Server | undefined;
    try {
      await Bun.sleep(4000);
      expect(server.child.exitCode, server.log()).toBe(null);
      proxy = createServer((socket) => {
        const upstream = connect(Number(real.port), real.hostname);
        socket.pipe(upstream).pipe(socket);
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
      }).listen(Number(late.port), "127.0.0.1");
      let ready: Response | undefined;
      for (let i = 0; i < 60 && !ready?.ok; i++) {
        ready = await fetch(`http://127.0.0.1:${ports.api}/readyz`).catch(() => undefined);
        if (!ready?.ok) await Bun.sleep(500);
      }
      expect(ready?.status, server.log()).toBe(200);
      expect(server.log()).toContain("Postgres is not reachable yet");
      server.child.kill("SIGTERM");
      expect(await within(server.exited, 15_000)).toBe(0);
    } finally {
      server.child.kill("SIGKILL");
      proxy?.close();
    }
  }, 120_000);

  it("exits non-zero, with nothing left listening, when the gateway cannot listen", async () => {
    const ports = { api: await freePort(), gateway: await freePort(), metrics: await freePort() };
    const taken = await hold(ports.gateway);
    const server = await start(ports);
    try {
      const code = await within(server.exited, 60_000);
      expect(code, server.log()).not.toBe("timeout");
      expect(code).not.toBe(0);
      expect(await fetch(`http://127.0.0.1:${ports.api}/healthz`).then(() => "answered", () => "refused")).toBe("refused");
    } finally {
      server.child.kill("SIGKILL");
      taken.close();
    }
  }, 120_000);
});
