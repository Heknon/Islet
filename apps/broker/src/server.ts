import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import type { BrokerConfig, GatewayFileConfig } from "./config.ts";
import { createBroker, metricsToken, type Broker, type BrokerOptions } from "./broker/broker.ts";
import { createBrokerServer, drainServer, listen } from "./broker/http.ts";
import { SESSION_COOKIES } from "./broker/accounts.ts";
import { defaultUiDir, staticHandler } from "./broker/static.ts";
import { createGateway, type Gateway } from "./gateway/gateway.ts";
import { gatewayMetrics } from "./broker/metrics.ts";
import { createLogger, registerSecret, setTelemetryKey, telemetryKeyConfigured, type Logger } from "@islet/telemetry";
import type { Metrics } from "@islet/telemetry/metrics";

export interface RunningBroker {
  broker: Broker;
  server: Server;
  url: string;
  /** The metrics listener's URL, when `telemetry.metrics.listen` is set. */
  metricsUrl?: string;
  /** Makes /readyz fail while the gateway started in this process (`islet server start`) is not listening. */
  attachGateway(listening: () => boolean): void;
  close(): Promise<void>;
}

const bearerMatches = (header: string | undefined, token: string) => {
  const presented = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
};

/** GET /metrics on a listener of its own, behind the bearer token when one is configured. */
async function startMetricsListener(metrics: Metrics, listenAt: { host: string; port: number }, token: string | undefined): Promise<Server> {
  const server = createServer((req, res) => {
    if (token && !bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, { "content-type": "text/plain" }).end("GET /metrics needs the bearer token named by telemetry.metrics.tokenEnv\n");
      return;
    }
    if ((req.url ?? "").split("?")[0] !== "/metrics" || req.method !== "GET") {
      res.writeHead(404, { "content-type": "text/plain" }).end("only GET /metrics is served here\n");
      return;
    }
    metrics.handler(req, res);
  });
  return listen(server, listenAt.port, listenAt.host);
}

export interface StartBrokerOptions extends Omit<BrokerOptions, "config"> {
  eventPollMs?: number;
  /** Disable the background timers (tests call `broker.reap()` and `broker.recover()`, or tick, directly). */
  reaper?: boolean;
}

const urlOf = (server: Server, host: string) => {
  const { port } = server.address() as AddressInfo;
  return `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;
};

/** The host name publicUrl and gatewayUrl share, if they do: cookies are per host name, whatever the port. */
export function sharedCookieHost(publicUrl: string, gatewayUrl: string | undefined): string | undefined {
  if (!gatewayUrl) return undefined;
  try {
    const host = new URL(publicUrl).hostname.toLowerCase();
    return new URL(gatewayUrl).hostname.toLowerCase() === host ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * On a plain-http publicUrl, the domain that the console's host and the preview hosts (`<...>.<gatewayHostSuffix>`)
 * share, if any: a preview's page may set a cookie for it (Domain=, through document.cookie) that the console then
 * receives. On https the console's cookies are `__Host-`, which no other host can set. Without a public suffix list,
 * a shared domain is one of at least two labels, or the console's host itself (`localhost` under `localhost`).
 */
export function sharedCookieParent(publicUrl: string, hostSuffix: string | undefined): string | undefined {
  if (!hostSuffix) return undefined;
  // Both as a browser has them: punycode and lowercase (URL's hostname), without the trailing dot of a full name.
  const hostname = (name: string) => new URL(`http://${name}`).hostname.replace(/\.+$/, "");
  let host: string;
  let suffix: string;
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== "http:") return undefined;
    host = hostname(url.host);
    suffix = hostname(hostSuffix.replace(/^\.+/, ""));
  } catch {
    return undefined;
  }
  if (isIP(host.replace(/^\[|\]$/g, ""))) return undefined;
  const ours = host.split(".").reverse();
  const theirs = suffix.split(".").reverse();
  let common = 0;
  while (common < ours.length && common < theirs.length && ours[common] === theirs[common]) common++;
  if (!common || (common < 2 && common < ours.length)) return undefined;
  return ours.slice(0, common).reverse().join(".");
}

let processGuarded = false;

/**
 * The server process's last resort: an exception nothing caught, or a rejection nothing handled, is logged and the
 * process keeps serving everyone else, instead of exiting on one request's failure. Each request's own handling
 * catches its failures first (process.test.ts checks none gets here); this is for the one that slips through.
 * `islet server start` and `islet gateway start` install it once, for the process; a library leaves it alone.
 */
export function guardProcess(logger: Logger): void {
  if (processGuarded) return;
  processGuarded = true;
  process.on("uncaughtException", (error) => logger.error("Uncaught exception; the server keeps serving", { error }));
  process.on("unhandledRejection", (error) => logger.error("Uncaught rejection; the server keeps serving", { error }));
}

export async function startBroker(config: BrokerConfig, options: StartBrokerOptions = {}): Promise<RunningBroker> {
  const { eventPollMs, reaper, ...brokerOptions } = options;
  const logger = brokerOptions.logger ?? createLogger({ service: "islet-broker" });
  // Cookies ignore ports: an environment's app at the gateway would be sent the console's session cookie, and could
  // act as whoever opened it. A refusal, not a warning, which is easy to miss in a log.
  const shared = sharedCookieHost(config.publicUrl, config.gatewayUrl);
  if (shared && !config.allowSharedHost) {
    throw new Error(
      `the gateway (gatewayUrl) and the console (publicUrl) share the host name ${shared}, and cookies ignore ports: an environment's app could be sent the console's session cookie. Give the gateway its own host name, as examples/local does with localhost against 127.0.0.1, or set allowSharedHost: true if nobody signs in to the console`,
    );
  }
  const parent = sharedCookieParent(config.publicUrl, config.gatewayHostSuffix);
  if (parent && !config.allowSharedHost) {
    throw new Error(
      `on plain http, the preview hosts (gatewayHostSuffix ${config.gatewayHostSuffix}) and the console (publicUrl) are both under ${parent}: an environment's page could set a cookie for ${parent} that the console takes as its own. Serve the console over https (its cookies are then __Host-, which no other host can set), give the previews a domain of their own, or set allowSharedHost: true if nobody signs in to the console`,
    );
  }
  const broker = await createBroker({ ...brokerOptions, logger, config });
  if (parent) logger.warn("On plain http, the preview hosts share a parent domain with the console, allowed by allowSharedHost: an environment's page could set cookies the console takes as its own", { host: parent });
  if (shared) logger.warn("The gateway shares a host name with the console (publicUrl), allowed by allowSharedHost: an environment's app could be sent the console's session cookie", { host: shared });
  const uiDir = config.ui.dir ?? defaultUiDir();
  // Cloud mode shows the public landing page at / to a browser that is not signed in; self-hosted, / is the console.
  const landing = config.mode === "cloud" ? { sessionCookies: SESSION_COOKIES } : undefined;
  // Aborted at the start of close(): readiness fails, held polls and event streams end so their clients come back
  // at once (to another replica), and the servers drain (drainServer).
  const drain = new AbortController();
  const gatewayCheck: { listening?: () => boolean } = {};
  const httpOptions = { eventPollMs, drain: drain.signal, gateway: gatewayCheck, ui: uiDir ? staticHandler(uiDir, landing ? { landing } : {}) : undefined };
  const server = createBrokerServer(broker, httpOptions);
  try {
    await listen(server, config.listen.port, config.listen.host);
  } catch (error) {
    await broker.close();
    throw error;
  }
  const extra: Server[] = [];
  let metricsServer: Server | undefined;
  let stopTimers = () => {};
  const graceMs = config.shutdownGraceSeconds * 1000;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= closeOnce());
  const closeOnce = async () => {
    drain.abort();
    stopTimers();
    await Promise.all([server, ...extra].map((each) => drainServer(each, graceMs)));
    if (metricsServer?.listening) {
      metricsServer.closeAllConnections();
      await new Promise<void>((resolve) => metricsServer!.close(() => resolve()));
    }
    await broker.close();
  };
  const metricsAt = config.telemetry.metrics.listen;
  try {
    for (const address of config.alsoListen) {
      const port = address.port ?? (server.address() as AddressInfo).port;
      try {
        extra.push(await listen(createBrokerServer(broker, httpOptions), port, address.host));
      } catch (error) {
        logger.warn("Not listening on an extra address (alsoListen) because it is not available here", { address: `${address.host}:${port}`, error });
      }
    }
    // A metrics port that is taken fails the start, and closes everything already open.
    metricsServer = metricsAt ? await startMetricsListener(broker.metrics.metrics, metricsAt, broker.metricsToken) : undefined;
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  // In external mode nothing runs until a scheduler calls POST /internal/tick/<job>. Exchange rates are each
  // broker's own (held in memory), so each refreshes them on its own schedule; in external mode, signed-in
  // requests that need rates refresh them.
  if (reaper !== false && config.background.mode === "in-process") {
    const stopJobs = broker.jobs.startTimers();
    const stopRates = broker.currencies.startRefresh();
    stopTimers = () => (stopJobs(), stopRates());
  } else stopTimers = () => {};
  return {
    broker,
    server,
    url: urlOf(server, config.listen.host),
    ...(metricsServer && metricsAt ? { metricsUrl: urlOf(metricsServer, metricsAt.host) } : {}),
    attachGateway: (listening) => void (gatewayCheck.listening = listening),
    close,
  };
}

export interface RunningGateway {
  gateway: Gateway;
  url: string;
  metricsUrl?: string;
  close(): Promise<void>;
}

/**
 * A gateway someone runs for their own providers (`islet gateway start --broker <url>`), registered with
 * POST /v1/gateways: it learns its id and the broker's issuer with its token, accepts only tokens minted
 * for it, and reports activity with the token. It never has the deployment's telemetry key: its pseudonyms
 * are its own.
 */
export async function startRegisteredGateway(options: { brokerUrl: string; token: string; listen: { host: string; port: number }; hostSuffix?: string; fetch?: typeof fetch; logger?: Logger; agent?: boolean; revocationsFedMs?: number }): Promise<RunningGateway> {
  const logger = options.logger ?? createLogger({ service: "islet-gateway" });
  registerSecret(options.token);
  const brokerUrl = options.brokerUrl.replace(/\/$/, "");
  const response = await (options.fetch ?? fetch)(`${brokerUrl}/v1/gateway/self`, { headers: { authorization: `Bearer ${options.token}` }, signal: AbortSignal.timeout(10_000) });
  if (response.status === 401) throw new Error(`${brokerUrl} does not know this gateway token; register the gateway (the console's Gateways page, or POST /v1/gateways) and use the token it shows`);
  if (!response.ok) throw new Error(`${brokerUrl} answered ${response.status} when asked who this gateway is`);
  const self = (await response.json()) as { id: string; issuer: string; hostSuffix?: string };
  const gateway = createGateway({
    brokerUrl,
    issuer: self.issuer,
    registered: { id: self.id, token: options.token },
    hostSuffix: options.hostSuffix ?? self.hostSuffix,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.revocationsFedMs !== undefined ? { revocationsFedMs: options.revocationsFedMs } : {}),
    logger,
  });
  try {
    await listen(gateway.server, options.listen.port, options.listen.host);
  } catch (error) {
    await gateway.close().catch(() => undefined);
    throw error;
  }
  // An agent's gateway is trusted because the agent's credential registered it: the control plane never dials it.
  if (options.agent) logger.info("The agent's gateway is listening", { gateway_id: self.id });
  else logger.info("Registered gateway listening; check it from the broker before connect uses it", { gateway_id: self.id });
  return { gateway, url: urlOf(gateway.server, options.listen.host), close: () => gateway.close() };
}

export interface StartGatewayOverrides {
  fetch?: typeof fetch;
  logger?: Logger;
  linkCheckMs?: number;
  previewTunnelMaxMs?: number;
  upgradeTimeoutMs?: number;
  linkChannels?: number;
  revocationCheckMs?: number;
  /**
   * The broker's metrics, for a gateway in the broker's process: its instruments go there and are served on the
   * broker's metrics listener, so the gateway opens no listener of its own on the same port.
   */
  brokerMetrics?: Metrics;
}

export async function startGateway(config: GatewayFileConfig, options: StartGatewayOverrides = {}): Promise<RunningGateway> {
  const { brokerMetrics, ...overrides } = options;
  const section = config.gateway;
  const logger = overrides.logger ?? createLogger({ service: "islet-gateway" });
  // A gateway in the broker's process uses the broker's key. A gateway of its own uses telemetry.hashKey when set,
  // else asks the broker for the deployment's key with the gateway secret, so its pseudonyms match the broker's;
  // if the broker cannot be asked it uses a key of its own and says so.
  registerSecret(config.gatewaySecret);
  if (config.telemetry.hashKey && !telemetryKeyConfigured()) setTelemetryKey(config.telemetry.hashKey);
  else if (!telemetryKeyConfigured()) {
    const brokerUrl = (section.brokerUrl ?? config.publicUrl).replace(/\/$/, "");
    try {
      const response = await (overrides.fetch ?? fetch)(`${brokerUrl}/v1/internal/telemetry-key`, { headers: { authorization: `Bearer ${config.gatewaySecret}` }, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`the broker answered ${response.status}`);
      const key = Buffer.from(((await response.json()) as { key: string }).key, "base64url");
      registerSecret(key.toString("base64url"));
      setTelemetryKey(key);
    } catch (error) {
      logger.warn("The gateway could not get the deployment's telemetry key from the broker, so its user pseudonyms do not match the broker's; set telemetry.hashKey here, or check brokerUrl and gatewaySecret", { error });
    }
  }
  const token = metricsToken(config.telemetry.metrics.tokenEnv, process.env);
  registerSecret(token);
  const gateway = createGateway({
    brokerUrl: section.brokerUrl ?? config.publicUrl,
    issuer: config.publicUrl,
    gatewaySecret: config.gatewaySecret,
    hostSuffix: section.hostSuffix ?? config.gatewayHostSuffix,
    publicUrl: config.gatewayUrl,
    idleTimeoutMs: section.idleTimeoutMinutes * 60_000,
    activityIntervalMs: section.activityIntervalSeconds * 1000,
    ...(brokerMetrics ? { metrics: gatewayMetrics(undefined, brokerMetrics) } : {}),
    ...overrides,
    logger,
  });
  try {
    await listen(gateway.server, section.listen.port, section.listen.host);
  } catch (error) {
    await gateway.close().catch(() => undefined);
    throw error;
  }
  const metricsAt = brokerMetrics ? undefined : config.telemetry.metrics.listen;
  let metricsServer: Server | undefined;
  try {
    metricsServer = metricsAt ? await startMetricsListener(gateway.metrics.metrics, metricsAt, token) : undefined;
  } catch (error) {
    // A metrics port that is taken fails the start, and closes the gateway already listening.
    await gateway.close().catch(() => undefined);
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    gateway,
    url: urlOf(gateway.server, section.listen.host),
    ...(metricsServer && metricsAt ? { metricsUrl: urlOf(metricsServer, metricsAt.host) } : {}),
    close: () =>
      (closing ??= (async () => {
        if (metricsServer) await new Promise<void>((resolve) => metricsServer!.close(() => resolve()));
        await gateway.close();
      })()),
  };
}
