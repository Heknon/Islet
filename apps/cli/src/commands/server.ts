import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { permissivePolicy } from "@islet/core";
import { IsletError, Policy } from "@islet/protocol";
import { parse, positionals } from "../args.ts";
import { configPath, updateConfig } from "../config.ts";
import { embeddedConsoleDir } from "../console.ts";
import { next, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { localOwner } from "./project.ts";

/**
 * What the slim environment build leaves out (next.md section 16): running the broker and gateway, running a
 * provider, and carrying a release across an air gap. Each loads its code only when it runs.
 */

/** The argv that runs this same CLI: the compiled binary itself, or Bun with this checkout's entry point. */
export function selfCommand(): string[] {
  const compiled = import.meta.path.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN[\\/]/.test(import.meta.path);
  return compiled ? [process.execPath] : [process.execPath, join(import.meta.dirname, "..", "bin.ts")];
}

const serverStartUsage = `usage: islet server start --config <broker.yaml> [--no-gateway]
       islet server start --local [--port <n>] [--data <dir>] [--bundle <b>]

Run the broker (the API, the console and background work) with the gateway
in the same process when broker.yaml has a gateway section.

--local runs Islet on this machine for one person: the broker and gateway on
localhost, the Docker provider, and an embedded Postgres (PGlite) in the data
directory. It signs this CLI in as you, so islet new works at once.

  --config <file>   broker.yaml
  --no-gateway      run the broker alone; run islet gateway start elsewhere
  --local           the quickstart on this machine (needs Docker)
  --port <n>        --local: the API's port (default 7080; the gateway's is
                    the next one)
  --data <dir>      --local: where its data lives (default
                    ~/.local/share/islet/local)
  --bundle <b>      --local: the environment bundle, a directory or an image
                    (default: this checkout's packages/bundle/dist, else the
                    published bundle image)
`;

interface Running {
  close(): Promise<void>;
}

/**
 * A provider whose cli starts with `islet` (`["islet", "provider", "serve", "docker"]`) is this same binary, so
 * broker.yaml works whether islet is compiled, run from source, or not on the broker's PATH.
 */
export function selfProviders<P extends Record<string, { cli: string[] } | { http: string }>>(providers: P): P {
  return Object.fromEntries(Object.entries(providers).map(([name, p]) => [name, "cli" in p && p.cli[0] === "islet" ? { ...p, cli: [...selfCommand(), ...p.cli.slice(1)] } : p])) as P;
}

/** Stop cleanly on Ctrl-C or SIGTERM, then exit 0. A second signal while stopping does not stop twice. */
function untilSignal(running: Running[], shutdown: () => Promise<void> = async () => {}): Promise<number> {
  return new Promise((done) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void Promise.allSettled(running.map((r) => r.close()))
        .then(shutdown)
        .then(() => done(0));
    };
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
  });
}

async function serverStart(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { config: { type: "string" }, "no-gateway": { type: "boolean" }, local: { type: "boolean" }, port: { type: "string" }, data: { type: "string" }, bundle: { type: "string" }, json: { type: "boolean" } },
    serverStartUsage,
  );
  positionals(rest, [], serverStartUsage);
  if (values.local) {
    if (values.config) throw new UsageError("--local writes its own configuration; pass --config or --local, not both", serverStartUsage);
    return startLocal(ctx, values);
  }
  const localOnly = (["port", "data", "bundle"] as const).find((flag) => values[flag] !== undefined);
  if (localOnly) throw new UsageError(`--${localOnly} goes with --local`, serverStartUsage);
  if (!values.config) throw new UsageError("missing --config <broker.yaml> (or --local, to run Islet on this machine)", serverStartUsage);
  const { defaultUiDir, guardProcess, loadBrokerConfig, startBroker, startGateway } = await import("@islet/broker");
  const { createLogger, initTracing } = await import("@islet/telemetry");
  guardProcess(createLogger({ service: "islet-broker" }));
  const loaded = loadBrokerConfig(resolve(ctx.cwd, values.config));
  // The compiled binary carries the console: written out under dataDir, unless broker.yaml names one.
  const ui = loaded.ui.dir ?? defaultUiDir() ?? (await embeddedConsoleDir(loaded.dataDir));
  const config = { ...loaded, ...(ui ? { ui: { dir: ui } } : {}), providers: selfProviders(loaded.providers), zoneProviders: selfProviders(loaded.zoneProviders) };
  // Exports only when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise tracing does nothing.
  const tracing = await initTracing({ service: "islet-broker" });
  const broker = await startBroker(config);
  const running: Running[] = [broker];
  createLogger({ service: "islet-broker" }).info("Listening", { url: broker.url });
  if (config.gateway && !values["no-gateway"]) {
    // One metrics listener per process: the gateway's instruments go on the broker's. A gateway that cannot listen
    // stops the start, broker included, with a non-zero exit: a process half up would pass its probes.
    const gateway = await startGateway({ ...config, gateway: config.gateway }, { brokerMetrics: broker.broker.metrics.metrics }).catch(async (error: unknown) => {
      await broker.close().catch(() => undefined);
      await tracing.shutdown().catch(() => undefined);
      throw error;
    });
    running.push(gateway);
    broker.attachGateway(() => gateway.gateway.server.listening);
    createLogger({ service: "islet-gateway" }).info("Listening", { url: gateway.url });
  }
  return untilSignal(running, () => tracing.shutdown());
}

/** The Docker bridge's gateway address: environments reach the broker there. */
function dockerBridge(): string | undefined {
  const r = spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
}

/** The published bundle image, for a CLI that is not in a checkout and is given no --bundle. */
const PUBLISHED_BUNDLE = "ghcr.io/heknon/islet-bundle:0.1.0";
const BUILD_ONE = "build one with bun packages/bundle/src/build.ts (a directory), adding --image for an image";

/**
 * The bundle --local mounts: the one given (a directory, else an image), this checkout's, else the published
 * image. An image must be on this machine or pullable before anything starts: a create would fail without it.
 */
function bundleSource(ctx: Ctx, given: string | undefined): { env: Record<string, string>; says: string } {
  const image = (ref: string, why: string) => {
    const present = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", ref], { stdio: "ignore" }).status === 0;
    if (!present) {
      ctx.err(`pulling the bundle image ${ref}…\n`);
      const pulled = spawnSync("docker", ["pull", "-q", ref], { encoding: "utf8" });
      if (pulled.status !== 0) {
        const tail = (pulled.stderr || pulled.stdout).trim().split("\n").at(-1) ?? "";
        throw new IsletError("backend_unavailable", `the bundle image ${ref} (${why}) is not on this machine and cannot be pulled (${tail}); pass --bundle <dir|image>, or ${BUILD_ONE}`);
      }
    }
    return { env: { ISLET_DOCKER_BUNDLE_IMAGE: ref }, says: `${ref} (image, ${why})` };
  };
  if (given) {
    const dir = resolve(ctx.cwd, given);
    if (existsSync(join(dir, "bin", "islet"))) return { env: { ISLET_DOCKER_BUNDLE_DIR: dir }, says: `${dir} (--bundle)` };
    if (existsSync(dir) || given.startsWith(".") || given.startsWith("/")) throw new UsageError(`${dir} is not a bundle (it has no bin/islet); ${BUILD_ONE}`, serverStartUsage);
    return image(given, "--bundle");
  }
  // The checkout this runs from (from source), or the one it is run in (the compiled binary, from the repository root).
  for (const dir of [resolve(import.meta.dirname, "../../../../packages/bundle/dist/opt/islet"), resolve(ctx.cwd, "packages/bundle/dist/opt/islet")]) {
    if (existsSync(join(dir, "bin", "islet"))) return { env: { ISLET_DOCKER_BUNDLE_DIR: dir }, says: `${dir} (this checkout's)` };
  }
  return image(PUBLISHED_BUNDLE, "the published one");
}

/** The local server's own admin token, kept in its data directory's local.json. */
export const LOCAL_TOKEN_PREFIX = "islo_";

interface LocalState {
  token: string;
  gatewaySecret: string;
}

/** Whether a port on 127.0.0.1 can be listened on now. */
function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createNetServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

/** What the provider child gets of this shell's environment: what docker needs, and nothing else (no tokens, no cloud keys). */
const PROVIDER_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "TZ", "TMPDIR", "XDG_RUNTIME_DIR",
  "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "ISLET_LOG_LEVEL",
  // A proxy and the CAs that trust it, as the docker CLI and the daemon's clients read them, in either case.
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);
/** The docker provider's own settings (Podman's bin, the publish host, allowed runArgs, the pull policy); never its token, nor what --local sets itself (the bundle, the name prefix, the networks). */
const DOCKER_SETTING = /^ISLET_DOCKER_(?!TOKEN$|BUNDLE_|NAME_PREFIX$|NETWORKS$)[A-Z_]+$/;
/** The default template's image for --local: Debian with git, so `islet new --repo` can clone. */
export const LOCAL_DEFAULT_IMAGE = "mirror.gcr.io/library/buildpack-deps:bookworm-scm";

/**
 * --local's policy: everything allowed, as with no policy file, and snapshots on (kept in `<data>/snapshots`), so
 * fork works and a deleted environment can be resumed.
 */
export function localPolicy(): Policy {
  return Policy.parse({ ...permissivePolicy(), snapshots: { enabled: true } });
}

export function providerEnv(env: Record<string, string | undefined>): Record<string, string> {
  const allowed = (name: string) => PROVIDER_ENV.has(name) || PROVIDER_ENV.has(name.toUpperCase()) && /proxy$/i.test(name) || name.startsWith("OTEL_EXPORTER_OTLP_") || DOCKER_SETTING.test(name);
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && allowed(entry[0])));
}

/**
 * Whether `pid` is a live `islet server start --local`. On Linux its command line says so (a reused pid is some
 * other program); elsewhere, without /proc, a live pid is taken to be one.
 */
function isLocalServer(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: it lives, as another user's process: not ours to judge, so it holds the directory.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    const at = argv.indexOf("server");
    return at !== -1 && argv[at + 1] === "start" && argv.includes("--local");
  } catch {
    return !existsSync("/proc/self");
  }
}

const createExclusive = (path: string): boolean => {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
};

const readPid = (path: string): number | undefined => {
  try {
    return Number(readFileSync(path, "utf8").trim());
  } catch {
    return undefined;
  }
};

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * One `--local` per data directory. `local.pid` is created exclusively (O_EXCL), so two servers starting at once
 * cannot both take it. A pid file whose process is gone, or is no longer a local server (the pid was reused), is
 * stale: it is removed only by the one server holding `local.pid.takeover` (also O_EXCL), after it checks the file
 * still names that pid, so two servers finding the same stale file cannot both remove it and both start. The
 * release removes it.
 */
export function lockDataDir(dataDir: string): () => void {
  const path = join(dataDir, "local.pid");
  const takeover = `${path}.takeover`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (createExclusive(path)) return () => rmSync(path, { force: true });
    const pid = readPid(path);
    if (pid === undefined) continue;
    if (isLocalServer(pid)) throw new IsletError("conflict", `${dataDir} is in use by another islet server start --local (pid ${pid}); stop it, or pass --data <dir> for a second one`);
    if (createExclusive(takeover)) {
      try {
        if (readPid(path) === pid) rmSync(path, { force: true });
      } finally {
        rmSync(takeover, { force: true });
      }
      continue;
    }
    // Another server is taking the stale file over; a takeover left by one that crashed goes after a while.
    if (Date.now() > deadline) rmSync(takeover, { force: true });
    pause(10);
  }
}

async function startLocal(ctx: Ctx, options: { port?: string | undefined; data?: string | undefined; bundle?: string | undefined }): Promise<number> {
  const port = options.port === undefined ? 7080 : Number(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65534) throw new UsageError("--port is a port number", serverStartUsage);
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    throw new IsletError("backend_unavailable", "islet server start --local runs environments on Docker, and docker info failed; start Docker and try again");
  }
  for (const [p, what] of [[port, "API"], [port + 1, "gateway"]] as const) {
    if (!(await portFree(p))) throw new IsletError("conflict", `port ${p} (the ${what}) is in use; --local uses --port and the port after it, so pass --port <n> with two free ports`);
  }
  const defaultData = join(ctx.env.XDG_DATA_HOME || join(ctx.env.HOME || homedir(), ".local", "share"), "islet", "local");
  const dataDir = resolve(ctx.cwd, options.data ?? defaultData);
  // Postgres's files (pg_hba.conf among them) and the token are the owner's alone.
  process.umask(0o077);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const bundle = bundleSource(ctx, options.bundle);
  const unlock = lockDataDir(dataDir);
  const running: Running[] = [];
  const stop = async () => {
    await Promise.allSettled(running.map((r) => r.close()));
    unlock();
  };
  try {
    const statePath = join(dataDir, "local.json");
    const state: LocalState = existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, "utf8")) as LocalState)
      : { token: `${LOCAL_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`, gatewaySecret: randomBytes(24).toString("hex") };
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    const templates = join(dataDir, "templates");
    if (!existsSync(templates)) {
      mkdirSync(templates, { recursive: true });
      writeFileSync(join(templates, "default.jsonc"), `// Debian with git, curl and ssh: what islet new starts from when no template is named.\n${JSON.stringify({ image: LOCAL_DEFAULT_IMAGE, remoteUser: "dev" }, null, 2)}\n`);
    }
    const user = localOwner(ctx.env);
    const bridge = dockerBridge();
    const publicUrl = `http://127.0.0.1:${port}`;
    const { BrokerConfig, adaptPglite, defaultUiDir, guardProcess, startBroker, startGateway } = await import("@islet/broker");
    const { createLogger, initTracing } = await import("@islet/telemetry");
    guardProcess(createLogger({ service: "islet-broker" }));
    const { openLocalDb } = await import("./local-db.ts");
    const uiDir = defaultUiDir() ?? (await embeddedConsoleDir(dataDir));
    const config = BrokerConfig.parse({
      instanceName: "Islet on this machine",
      publicUrl,
      gatewayUrl: `ws://127.0.0.1:${port + 1}`,
      // One host name for both: nobody signs in to this console (its static token is the CLI's), so no session
      // cookie exists for an environment's app to be sent.
      allowSharedHost: true,
      listen: { host: "127.0.0.1", port },
      // Environments reach the broker on Docker's bridge, for their forge tokens.
      ...(bridge ? { alsoListen: [{ host: bridge }], environmentBrokerUrl: `http://${bridge}:${port}` } : {}),
      dataDir,
      auth: { tokens: { [state.token]: { user, admin: true } } },
      providers: {
        docker: {
          cli: [...selfCommand(), "provider", "serve", "docker"],
          env: { ...providerEnv(process.env), ...bundle.env, ISLET_DOCKER_NAME_PREFIX: ctx.env.ISLET_DOCKER_NAME_PREFIX || "islet-local", ISLET_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }) },
          inheritEnv: false,
        },
      },
      templates,
      gatewaySecret: state.gatewaySecret,
      gateway: { listen: { host: "127.0.0.1", port: port + 1 } },
      ...(uiDir ? { ui: { dir: uiDir } } : {}),
    });
    const tracing = await initTracing({ service: "islet-broker" });
    running.push({ close: () => tracing.shutdown() });
    const db = adaptPglite(await openLocalDb(join(dataDir, "postgres")));
    const broker = await startBroker(config, { db, policy: localPolicy() });
    running.unshift(broker);
    const gateway = await startGateway({ ...config, gateway: config.gateway! }, { brokerMetrics: broker.broker.metrics.metrics });
    running.unshift(gateway);
    broker.attachGateway(() => gateway.gateway.server.listening);
    // The data directory is a path in the person's home: it goes to their terminal below, never into a log.
    createLogger({ service: "islet-broker" }).info("Listening", { url: broker.url });
    createLogger({ service: "islet-gateway" }).info("Listening", { url: gateway.url });

    // One instance entry per local server: `local` for the default port and data, `local-<port>` otherwise.
    const name = port === 7080 && dataDir === resolve(defaultData) ? "local" : `local-${port}`;
    const path = configPath(ctx.env);
    const before = updateConfig(path, (cli) => {
      const before = cli.current;
      cli.instances[name] = { url: publicUrl, token: state.token };
      cli.current = name;
      return before;
    });
    const switched = before && before !== name ? `, instead of ${before} (islet instance use ${before} goes back)` : "";
    ctx.err(
      [
        "Islet is running on this machine:",
        `  ${uiDir ? "API and console" : "API            "}  ${publicUrl}`,
        `  gateway          ws://127.0.0.1:${port + 1}`,
        `  data             ${dataDir}`,
        `  bundle           ${bundle.says}`,
        ...(uiDir ? [] : ["  console          not built: bun run --filter @islet/web build, then start again"]),
        `This CLI now uses it (instance ${name}${switched}).`,
        "Ctrl-C stops it; environments keep their disks.",
        next("islet new my-app, in another terminal").trimEnd(),
        "",
      ].join("\n"),
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return untilSignal([{ close: stop }]);
}

const gatewayStartUsage = `usage: islet gateway start --config <gateway.yaml>
       islet gateway start --broker <url> [--listen <host:port>]

Run a gateway on its own: it checks the broker's tokens and carries traffic
to environments. With --config it is the operator's: the file needs
publicUrl, gatewaySecret and a gateway section; a broker.yaml works too.
With --broker it is one you registered (the console's Gateways page): its
token is read from ISLET_GATEWAY_TOKEN, and it serves only the
environments of the providers you attach it to.

Options:
  --listen <host:port>   where a registered one listens (default 0.0.0.0:8081)
`;

async function gatewayStart(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { config: { type: "string" }, broker: { type: "string" }, listen: { type: "string" } }, gatewayStartUsage);
  positionals(rest, [], gatewayStartUsage);
  if (!values.config === !values.broker) throw new UsageError("give either --config <gateway.yaml> or --broker <url>", gatewayStartUsage);
  const { guardProcess, loadGatewayConfig, startGateway, startRegisteredGateway } = await import("@islet/broker");
  const { createLogger, initTracing } = await import("@islet/telemetry");
  guardProcess(createLogger({ service: "islet-gateway" }));
  let listenAt = { host: "0.0.0.0", port: 8081 };
  if (values.listen !== undefined) {
    const match = /^(.*):(\d+)$/.exec(values.listen);
    if (!match || Number(match[2]) > 65535) throw new UsageError(`--listen wants host:port, not ${values.listen}`, gatewayStartUsage);
    listenAt = { host: match[1]!.replace(/^\[|\]$/g, "") || "0.0.0.0", port: Number(match[2]) };
  }
  const token = ctx.env.ISLET_GATEWAY_TOKEN;
  if (values.broker && !token) throw new UsageError("set ISLET_GATEWAY_TOKEN to the token shown when the gateway was registered", gatewayStartUsage);
  const tracing = await initTracing({ service: "islet-gateway" });
  const gateway = values.broker
    ? await startRegisteredGateway({ brokerUrl: values.broker, token: token!, listen: listenAt })
    : await startGateway(loadGatewayConfig(resolve(ctx.cwd, values.config!)));
  createLogger({ service: "islet-gateway" }).info("Listening", { url: gateway.url });
  return untilSignal([gateway], () => tracing.shutdown());
}

const KINDS = ["docker", "kubernetes", "ssh", "devpod", "aws", "hetzner", "memory"] as const;
type Kind = (typeof KINDS)[number];
const MAINS: Record<Kind, () => Promise<{ main(argv: string[], options?: { self?: string[] }): Promise<void> }>> = {
  docker: () => import("@islet/provider-docker/main"),
  kubernetes: () => import("@islet/provider-kubernetes/main"),
  ssh: () => import("@islet/provider-ssh/main"),
  devpod: () => import("@islet/provider-devpod/main"),
  aws: () => import("@islet/provider-aws/main"),
  hetzner: () => import("@islet/provider-hetzner/main"),
  memory: () => import("@islet/provider-memory/main"),
};

const providerServeUsage = `usage: islet provider serve <kind> [options] <verb> < request.json
       islet provider serve <kind> [options] --serve ...

Run one of Islet's providers on its own: as a CLI provider, one verb per
call with the request on stdin, or with --serve as an HTTP provider. In
broker.yaml, a provider's cli is this command, so it needs no install.

Kinds: ${KINDS.join(", ")} (memory is for
tests). Each takes its own options; see the provider guides at /docs on
any broker (docs/providers in the repository). A third-party provider is
any program that speaks the provider protocol.
`;

async function providerServe(argv: string[], ctx: Ctx): Promise<number> {
  const [kind, ...rest] = argv;
  if (!kind) throw new UsageError("missing <kind>", providerServeUsage);
  if (!KINDS.includes(kind as Kind)) throw new UsageError(`no provider kind ${kind}; the kinds are ${KINDS.join(", ")}`, providerServeUsage);
  void ctx;
  const { main } = await MAINS[kind as Kind]();
  // A provider that starts processes of its own (devpod's worker) starts this same binary.
  await main(rest, { self: selfCommand() });
  // A verb sets process.exitCode itself; --serve keeps running until it is stopped.
  return (process.exitCode as number | undefined) ?? 0;
}

const providerWorkerUsage = "usage: islet provider worker devpod < request.json\n\nThe devpod provider's detached worker (devpod up, then the inputs). The\nprovider starts it.\n";

async function providerWorker(argv: string[]): Promise<number> {
  const [kind] = positionals(argv, ["kind"], providerWorkerUsage);
  if (kind !== "devpod") throw new UsageError(`no worker for ${kind}; only devpod has one`, providerWorkerUsage);
  const { worker } = await import("@islet/provider-devpod/main");
  await worker();
  return 0;
}

export const serverGroups = {
  server: "run Islet: the broker, with its gateway",
  gateway: "run a gateway on its own",
};

export const serverCommands: Command[] = [
  { path: ["server", "start"], section: "Administration", summary: "run the broker and gateway (--local: here)", usage: serverStartUsage, run: serverStart },
  { path: ["gateway", "start"], section: "Administration", summary: "run a gateway on its own", usage: gatewayStartUsage, run: gatewayStart },
  { path: ["provider", "serve"], args: "<kind>", section: "Administration", summary: "run a built-in provider on its own", usage: providerServeUsage, run: providerServe },
  { path: ["provider", "worker"], args: "<kind>", section: "Administration", summary: "a provider's own background worker", usage: providerWorkerUsage, hidden: true, run: providerWorker },
];
