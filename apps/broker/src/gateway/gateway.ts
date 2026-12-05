import { createHash } from "node:crypto";
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { IsletError, PREVIEW_CONTROL_SCOPE, PREVIEW_LINK_PARAM, previewPort } from "@islet/protocol";
import { addContext, context, contextFromCarrier, createLogger, currentCarrier, SpanKind, withContext, withSpan, type Logger, type Span } from "@islet/telemetry";
import { ENV_ID } from "../broker/broker.ts";
import { gatewayMetrics, type GatewayMetrics } from "../broker/metrics.ts";
import { CHECK_AUDIENCE, CHECK_PATH, checkProof } from "../broker/gateways.ts";
import { OIDC_COOKIES, SESSION_COOKIES } from "../broker/accounts.ts";
import { OAUTH_COOKIES } from "../broker/forges.ts";
import { ChannelError, linkRedeemer, previewChannel, type ChannelStream } from "./preview.ts";
import { directAddress, guarded } from "../broker/http.ts";

export const TOKEN_COOKIE = "islet_token";
const TOKEN_PARAM = "islet_token";
/** A share link's secret, in the query of its URL and then in a cookie on the preview's own origin. */
export const LINK_COOKIE = PREVIEW_LINK_PARAM;
/**
 * Cookies never passed to an app, and never set by one: the gateway's own, and the console's session cookie
 * (should the gateway share a host name with the console, which it must not: accounts.ts, SESSION_COOKIES).
 */
const OWN_COOKIES: readonly string[] = [TOKEN_COOKIE, LINK_COOKIE, ...SESSION_COOKIES, ...OIDC_COOKIES, ...OAUTH_COOKIES];
const ownCookie = (name: string) => OWN_COOKIES.includes(name) || name.startsWith("__Host-islet_") || name.startsWith("__Secure-islet_");
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const CLIENT_STRIPPED = ["x-islet-assertion", "x-islet-user", "x-islet-token"];

export interface GatewayOptions {
  /** Where the broker serves `/.well-known/jwks.json` and `/v1/internal/activity`. */
  brokerUrl: string;
  /** Expected `iss`: the broker's public URL. */
  issuer: string;
  /** The operator's gateway: the deployment's gateway secret, for its activity reports. */
  gatewaySecret?: string;
  /**
   * A registered gateway (`islet gateway start --broker`): its id and its `islw_` token. It accepts only
   * tokens minted for it (`gw` claim), answers the broker's check, and reports activity with the token.
   */
  registered?: { id: string; token: string };
  /** Route `<envId>--<runtime>.<hostSuffix>` hosts without path rewriting. */
  hostSuffix?: string | undefined;
  /**
   * The gateway's public address (the broker's gatewayUrl). A page there is the gateway's own origin for the
   * cross-origin check even when a proxy in front rewrites the Host header. The client's X-Forwarded-Host is
   * never trusted for that: a page could send any.
   */
  publicUrl?: string | undefined;
  idleTimeoutMs?: number;
  activityIntervalMs?: number;
  fetch?: typeof fetch;
  /** Defaults to JSON lines on stderr as `islet-gateway`. */
  logger?: Logger;
  /** Defaults to a fresh set, pushed over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set. */
  metrics?: GatewayMetrics;
  /**
   * How long a share link's answer from the broker is reused, and how often a link visitor's open WebSocket or
   * response is checked again: revoking a link, making its port private or closing it takes about this long.
   */
  linkCheckMs?: number;
  /** The longest a preview's WebSocket (or streamed response) may stay open, whoever opened it. Default 12 h. */
  previewTunnelMaxMs?: number;
  /** How long a runtime or a preview's app has to answer a WebSocket upgrade before the gateway gives up. Default 30 s. */
  upgradeTimeoutMs?: number;
  /**
   * Requests and WebSockets share links' visitors may have open through this gateway to one environment, all links
   * together, before it refuses more without asking the environment (whose own pools they would crowd). Default 16.
   */
  linkChannels?: number;
  /**
   * How often the gateway asks the broker whose access to an environment was taken away (unshared, made a viewer,
   * out of the org it came through): their open tunnels are cut and the tokens they hold refused. Default 10 s.
   */
  revocationCheckMs?: number;
  /**
   * Its revocations come from elsewhere (an agent's polls, through `revocations.apply`): it asks the broker itself
   * only when none came for this long. Default: it always asks itself.
   */
  revocationsFedMs?: number;
}

/** Someone's access taken away, as GET /v1/internal/revocations answers it. */
interface Revocation {
  envId: string;
  user: string;
  scope: "connect" | "all";
  at: string;
}

/** How long a revocation is remembered: as long as a token the broker issued before it lives (15 minutes), and a minute more. */
const HELD_TOKEN_MS = 16 * 60_000;

/** How many revocations the broker gives per answer: a full page means there may be more. */
const REVOCATION_PAGE = 1000;

/** An open tunnel or response: whose, through which token, and what cuts it. */
interface Live {
  envId: string;
  user: string;
  preview: boolean;
  issuedAt: number;
  cut: () => void;
}

interface Route {
  envId: string;
  runtime: string;
  /** Path and query after the route prefix. */
  rest: string;
  cookiePath: string;
  /** For a preview (`p<port>`): the port inside the environment. */
  preview?: number | undefined;
  /** At `<envId>--<runtime>.<hostSuffix>`, an origin of its own; otherwise at a path of the gateway's origin. */
  hostRouted: boolean;
  /**
   * Whether a browser may open it, with a token in the query or a cookie. Not at a path of the gateway's origin
   * when runtimes have hostnames of their own: that origin is the public host, the same site as every runtime's
   * hostname, and a page there (any environment's, opened with its owner's token) could change any of them with
   * the visitor's cookie. A program sends its token in a header and is served there all the same.
   */
  browser: boolean;
}

type TokenSource = "authorization" | "header" | "query" | "cookie" | "link-query" | "link-cookie";

interface Verified {
  token: string;
  source: TokenSource;
  user: string;
  upstream: URL;
  expiresAt: number;
  /** When the broker issued the token (ms, to the second). */
  issuedAt: number;
  /** The request path with `islet_token` (and `islet_link`) removed. */
  rest: string;
  /** A share link's secret and when the link expires, when that is what let the request in. */
  link?: { secret: string; expiresAt: number } | undefined;
}

export interface Gateway {
  readonly server: Server;
  readonly metrics: GatewayMetrics;
  flushActivity(): Promise<void>;
  /** Revocations from elsewhere (an agent's poll): the cursor they start after, and a page of them to act on. */
  readonly revocations: { cursor(): string | undefined; apply(page: { items: Revocation[]; cursor: string }): void };
  close(): Promise<void>;
}

function routeOf(req: IncomingMessage, hostSuffix: string | undefined): Route | undefined {
  const url = req.url ?? "/";
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (hostSuffix && host.endsWith(`.${hostSuffix.toLowerCase()}`)) {
    const label = host.slice(0, -(hostSuffix.length + 1));
    const parts = label.split("--");
    if (!label.includes(".") && parts.length === 2 && ENV_ID.test(parts[0]!) && parts[1]) {
      return { envId: parts[0]!, runtime: parts[1], rest: url, cookiePath: "/", preview: previewPort(parts[1]), hostRouted: true, browser: true };
    }
    return undefined;
  }
  const match = /^\/e\/([^/?]+)\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(url);
  if (!match || !ENV_ID.test(match[1]!)) return undefined;
  // With host routing, a preview is served at its own hostname only, never on the gateway's shared origin.
  if (hostSuffix && previewPort(match[2]!) !== undefined) return undefined;
  const preview = previewPort(match[2]!);
  return { envId: match[1]!, runtime: match[2]!, rest: `${match[3] ?? "/"}${match[4] ?? ""}`, cookiePath: `/e/${match[1]}/${match[2]}/`, preview, hostRouted: false, browser: !hostSuffix };
}

/**
 * Every value of a cookie, in the order sent: a page on a sibling host can set a cookie of the same name for the
 * whole domain (a preview's app, say), and it must not shadow the one the gateway set.
 */
function readCookies(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name && value.join("=")) out.push(value.join("="));
  }
  return out;
}

function withoutCookies(header: string | undefined, drop: (name: string) => boolean): string | undefined {
  const kept = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !drop(part.split("=")[0]!));
  return kept.length ? kept.join("; ") : undefined;
}

/** Token candidates in precedence order (a preview's share links last), and the request path without them. */
function findTokens(req: IncomingMessage, route: Route): { candidates: { token: string; source: TokenSource }[]; rest: string } {
  const url = new URL(route.rest, "http://gateway");
  const query = url.searchParams.get(TOKEN_PARAM);
  url.searchParams.delete(TOKEN_PARAM);
  // Share links only open a preview on its own origin: at a path, its cookie would be the gateway origin's.
  const links = route.preview !== undefined && route.hostRouted;
  const link = links ? url.searchParams.get(PREVIEW_LINK_PARAM) : null;
  if (route.preview !== undefined) url.searchParams.delete(PREVIEW_LINK_PARAM);
  const header = req.headers["x-islet-token"];
  const found: [string | undefined, TokenSource][] = [
    [/^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1], "authorization"],
    [typeof header === "string" ? header : undefined, "header"],
    ...(route.browser ? [[query ?? undefined, "query"] as [string | undefined, TokenSource], ...readCookies(req.headers.cookie, TOKEN_COOKIE).map((token): [string, TokenSource] => [token, "cookie"])] : []),
    ...(links
      ? [[link ?? undefined, "link-query"] as [string | undefined, TokenSource], ...readCookies(req.headers.cookie, LINK_COOKIE).map((secret): [string, TokenSource] => [secret, "link-cookie"])]
      : []),
  ];
  return {
    candidates: found.filter((c): c is [string, TokenSource] => !!c[0]).map(([token, source]) => ({ token, source })),
    rest: `${url.pathname}${url.search}`,
  };
}

const isLink = (source: TokenSource) => source === "link-query" || source === "link-cookie";
const fromCookie = (source: TokenSource) => source === "cookie" || source === "link-cookie";

function upstreamHeaders(req: IncomingMessage, verified: Verified, target: URL, upgrade: boolean): IncomingHttpHeaders {
  const headers: IncomingHttpHeaders = { ...req.headers };
  // The app sees the gateway's span as its parent (or the client's context when the gateway does not trace).
  Object.assign(headers, currentCarrier());
  for (const name of CLIENT_STRIPPED) delete headers[name];
  if (!upgrade) for (const name of HOP_BY_HOP) delete headers[name];
  if (verified.source === "authorization") delete headers.authorization;
  const cookie = withoutCookies(req.headers.cookie, ownCookie);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;
  headers.host = target.host;
  headers["x-forwarded-host"] = req.headers.host;
  headers["x-forwarded-proto"] = forwardedProto(req);
  headers["x-forwarded-for"] = [req.headers["x-forwarded-for"], directAddress(req)].filter(Boolean).join(", ");
  // A share link's visitor is nobody the environment knows: the app gets no identity for them.
  if (!isLink(verified.source)) {
    headers["x-islet-assertion"] = verified.token;
    headers["x-islet-user"] = verified.user;
  }
  return headers;
}

/**
 * An app's response headers, as the client gets them: never the gateway's own verdict header (an app must not
 * pass for the gateway). From a preview, also no gateway cookie, and every cookie host-only: an app on
 * `<envId>--p3000.<suffix>` could otherwise set one for the whole suffix, over every other environment's.
 */
function downstreamHeaders(headers: IncomingHttpHeaders, preview: boolean): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = { ...headers };
  delete out[GATEWAY_HEADER];
  if (out["set-cookie"]) out["set-cookie"] = appCookies(out["set-cookie"], preview);
  return out;
}

/** An app's Set-Cookie values: none of the gateway's or the console's names, and from a preview, every one host-only. */
const appCookies = (cookies: string[], preview: boolean) =>
  cookies
    .filter((cookie) => !ownCookie(cookie.split("=")[0]!.trim()))
    .map((cookie) => (preview ? cookie.split(";").filter((attribute, i) => i === 0 || !/^\s*domain\s*=/i.test(attribute)).join(";") : cookie));

/** The same, for a status line and raw headers written to a socket (an upgrade's answer, taken or refused). */
function rawDownstream(statusLine: string, raw: string[], preview: boolean): string {
  const lines = [statusLine];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase();
    if (name === GATEWAY_HEADER) continue;
    if (name === "set-cookie") {
      for (const cookie of appCookies([raw[i + 1]!], preview)) lines.push(`${raw[i]}: ${cookie}`);
      continue;
    }
    lines.push(`${raw[i]}: ${raw[i + 1]}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** The host a request came for, and the host its Origin names (a browser's page), lower case without a port. */
const hostOf = (value: string | undefined) => (value ?? "").replace(/:\d+$/, "").toLowerCase();
function originHost(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "null";
  }
}

function forwardedProto(req: IncomingMessage): string {
  const header = req.headers["x-forwarded-proto"];
  if (typeof header === "string" && header) return header.split(",")[0]!.trim();
  return (req.socket as TLSSocket).encrypted ? "https" : "http";
}

function targetUrl(upstream: URL, rest: string): URL {
  const target = new URL(upstream);
  target.protocol = upstream.protocol === "wss:" || upstream.protocol === "https:" ? "https:" : "http:";
  const restUrl = new URL(rest, "http://gateway");
  target.pathname = `${upstream.pathname.replace(/\/$/, "")}${restUrl.pathname}`;
  target.search = restUrl.search;
  return target;
}

const send = (url: URL) => (url.protocol === "https:" ? httpsRequest : httpRequest);

/** A request to a runtime at `target`, or over a preview's channel (`connection`: where it goes and how). */
function request(target: URL, connection: RequestOptions | undefined, options: RequestOptions, answer?: (res: IncomingMessage) => void): ClientRequest {
  return connection ? httpRequest({ ...connection, ...options }, answer) : send(target)(target, options, answer);
}

/**
 * Marks responses the gateway wrote itself, so clients can tell "renew the Islet token" (401
 * `token-rejected`) and "wake the environment" (502 `upstream-unavailable`) from the app's own errors.
 */
export const GATEWAY_HEADER = "x-islet-gateway";
/** `port-unavailable`: a preview's port has nothing listening inside the environment (the app is not started). */
export type GatewayVerdict = "token-rejected" | "upstream-unavailable" | "port-unavailable";

/** A preview whose port has nothing listening: the environment is up, its app is not. */
const PORT_CLOSED = Symbol("port closed");
const verdictOf = (error: IsletError): GatewayVerdict | undefined =>
  (error as { [PORT_CLOSED]?: boolean })[PORT_CLOSED] ? "port-unavailable" : error.code === "unauthorized" ? "token-rejected" : error.code === "backend_unavailable" ? "upstream-unavailable" : undefined;

/** Whether a person's browser is asking for a page (a navigation), which gets a page back instead of JSON. */
const wantsPage = (req: IncomingMessage) => (req.method === "GET" || req.method === "HEAD") && /text\/html/.test(String(req.headers.accept ?? ""));

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A plain page for a preview's visitor: what happened and what to do. No scripts, no outside resources. */
function previewPage(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#1f2328;background:#fff}@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}}h1{font-size:1.25rem}</style><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>`;
}

function gatewayHeaders(req: IncomingMessage, error: IsletError): { status: number; headers: Record<string, string> } {
  const verdict = verdictOf(error);
  const origin = req.headers.origin;
  return {
    status: verdict === "upstream-unavailable" || verdict === "port-unavailable" ? 502 : error.httpStatus,
    headers: {
      "content-type": "application/json",
      ...(verdict ? { [GATEWAY_HEADER]: verdict } : {}),
      // Readable from browser apps on other origins; the body is only the gateway's own error.
      "access-control-allow-origin": origin ?? "*",
      ...(origin ? { "access-control-allow-credentials": "true", vary: "Origin" } : {}),
      "access-control-expose-headers": "X-Islet-Gateway",
    },
  };
}

function errorResponse(req: IncomingMessage, res: ServerResponse, error: IsletError, page?: { title: string; body: string }): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const { status, headers } = gatewayHeaders(req, error);
  if (page && wantsPage(req)) {
    res.writeHead(status, { ...headers, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
    res.end(previewPage(page.title, page.body));
    return;
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error: error.toBody() }));
}

/** What a preview's visitor reads for each refusal. */
function previewPageFor(error: IsletError, route: Route): { title: string; body: string } {
  const verdict = verdictOf(error);
  if (verdict === "port-unavailable") return { title: `Nothing is listening on port ${route.preview}`, body: `The environment is running, but no app answers on port ${route.preview} inside it yet. Start the app (listening on 127.0.0.1 or 0.0.0.0), then reload this page.` };
  if (verdict === "token-rejected") return { title: "This preview needs access", body: `${error.message}. Open the preview again from Islet (islet port preview, or the environment's Ports in the console), or ask for a new share link.` };
  if (verdict === "upstream-unavailable") return { title: "The environment is not answering", body: `${error.message}. If it is paused, resume it (islet resume), then reload this page.` };
  return { title: "This preview cannot be opened", body: error.message };
}

function socketError(req: IncomingMessage, socket: Duplex, error: IsletError): void {
  const body = JSON.stringify({ error: error.toBody() });
  const { status, headers } = gatewayHeaders(req, error);
  const lines = Object.entries({ ...headers, "content-length": String(Buffer.byteLength(body)), connection: "close" }).map(([k, v]) => `${k}: ${v}`);
  socket.end(`HTTP/1.1 ${status} ${error.code}\r\n${lines.join("\r\n")}\r\n\r\n${body}`);
}

/** A stateless reverse proxy for environment runtimes, authorized by the broker's short-lived JWTs. */
export function createGateway(options: GatewayOptions): Gateway {
  const brokerUrl = options.brokerUrl.replace(/\/$/, "");
  const jwks = createRemoteJWKSet(new URL(`${brokerUrl}/.well-known/jwks.json`));
  const idleTimeoutMs = options.idleTimeoutMs ?? 60 * 60_000;
  const fetchImpl = options.fetch ?? fetch;
  const active = new Set<string>();
  const tunnels = new Set<Duplex>();
  const logger = options.logger ?? createLogger({ service: "islet-gateway" });
  const metrics = options.metrics ?? gatewayMetrics();
  const publicHost = options.publicUrl ? new URL(options.publicUrl).hostname.toLowerCase() : undefined;
  const linkCheckMs = options.linkCheckMs ?? 30_000;
  const previewTunnelMaxMs = options.previewTunnelMaxMs ?? 12 * 3600_000;
  const upgradeTimeoutMs = options.upgradeTimeoutMs ?? 30_000;
  const linkChannels = options.linkChannels ?? 16;
  const linkChannelsHeld = new Map<string, number>();
  const revocationCheckMs = options.revocationCheckMs ?? 10_000;
  /** When each user lost access to each environment's runtimes, or previews: `<envId> <user> runtime|preview`. */
  const lostAt = new Map<string, number>();
  const lostKey = (envId: string, user: string, preview: boolean) => `${envId} ${user} ${preview ? "preview" : "runtime"}`;
  const live = new Set<Live>();
  /** Tracks an open tunnel or response until what it returns is called. */
  const opened = (route: Route, verified: Verified, cut: () => void): (() => void) => {
    const entry: Live = { envId: route.envId, user: verified.user, preview: route.preview !== undefined, issuedAt: verified.issuedAt, cut };
    live.add(entry);
    return () => live.delete(entry);
  };
  const revoke = (item: Revocation) => {
    const at = Date.parse(item.at);
    if (Number.isNaN(at)) return;
    const previews = item.scope === "all";
    for (const preview of previews ? [false, true] : [false]) {
      const key = lostKey(item.envId, item.user, preview);
      lostAt.set(key, Math.max(lostAt.get(key) ?? 0, at));
    }
    let cut = 0;
    for (const entry of [...live]) {
      if (entry.envId !== item.envId || entry.user !== item.user || entry.issuedAt >= at || (entry.preview && !previews)) continue;
      live.delete(entry);
      entry.cut();
      cut++;
    }
    if (cut) logger.info("Cut the connections of someone whose access to the environment was taken away", { env_id: item.envId, count: cut });
  };
  /** Where the next page of revocations starts; none until the first answer, which covers the last 16 minutes. */
  let cursor: string | undefined;
  let checking = false;
  let checkFailing = false;
  const revocationToken = options.registered?.token ?? options.gatewaySecret;
  /** When revocations last came from elsewhere (revocations.apply). */
  let fedAt = 0;
  const applyPage = (page: { items: Revocation[]; cursor: string }) => {
    for (const item of page.items) revoke(item);
    cursor = page.cursor;
  };
  const checkRevocations = async (timer = false) => {
    if (checking || !revocationToken) return;
    if (timer && options.revocationsFedMs !== undefined && Date.now() - fedAt < options.revocationsFedMs) return;
    checking = true;
    try {
      // Page after page while they come back full: many revoked at once (an org share removed) are all read now.
      for (let pages = 0; pages < 100; pages++) {
        const response = await fetchImpl(`${brokerUrl}/v1/internal/revocations${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`, {
          headers: { authorization: `Bearer ${revocationToken}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`broker returned ${response.status}`);
        const page = (await response.json()) as { items: Revocation[]; cursor: string };
        const moved = page.cursor !== cursor;
        applyPage(page);
        if (page.items.length < REVOCATION_PAGE || !moved) break;
      }
      checkFailing = false;
    } catch (error) {
      // Fails open, as a share link's check does: while the broker does not answer, open tunnels stay.
      if (!checkFailing) logger.warn("Asking the broker whose access was taken away failed; tunnels are cut once it answers again", { error });
      checkFailing = true;
    } finally {
      checking = false;
      const old = Date.now() - HELD_TOKEN_MS;
      for (const [key, at] of lostAt) if (at < old) lostAt.delete(key);
    }
  };
  /**
   * A share link visitor's place among the environment's link channels through this gateway, taken before a channel
   * is opened: what gives it back (once, whenever called), or the refusal. Anyone else needs none.
   */
  const linkPlace = (route: Route, verified: Verified): (() => void) | IsletError => {
    if (!verified.link) return () => {};
    const held = linkChannelsHeld.get(route.envId) ?? 0;
    if (held >= linkChannels) return new IsletError("quota_exceeded", `share links' visitors already have ${linkChannels} requests open to this environment through this gateway; try again in a moment`);
    linkChannelsHeld.set(route.envId, held + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const left = (linkChannelsHeld.get(route.envId) ?? 1) - 1;
      if (left > 0) linkChannelsHeld.set(route.envId, left);
      else linkChannelsHeld.delete(route.envId);
    };
  };
  // Share links are redeemed with the gateway secret, which only the operator's gateways hold; a registered
  // gateway (someone's own) opens previews with tokens only.
  const redeemLink: ReturnType<typeof linkRedeemer> = options.gatewaySecret
    ? linkRedeemer({ brokerUrl, gatewaySecret: options.gatewaySecret, fetch: fetchImpl, ...(options.linkCheckMs !== undefined ? { checkMs: options.linkCheckMs } : {}) })
    : () => Promise.reject(new IsletError("forbidden", "share links open only through the operator's gateway; this one is registered to its owner, so open the preview signed in"));
  /**
   * Keeps a preview's open connection honest: `cut` once it has lived previewTunnelMaxMs, and for a share link's
   * visitor once the link stops opening it (revoked, expired, its port private or closed), asked again every
   * linkCheckMs. Returns what stops the watch.
   */
  const watchPreview = (route: Route, verified: Verified, cut: () => void): (() => void) => {
    if (route.preview === undefined) return () => {};
    const timers: ReturnType<typeof setTimeout>[] = [setTimeout(cut, previewTunnelMaxMs)];
    const link = verified.link;
    let recheck: ReturnType<typeof setInterval> | undefined;
    if (link) {
      timers.push(setTimeout(cut, Math.max(0, Math.min(link.expiresAt - Date.now(), 2 ** 31 - 1))));
      recheck = setInterval(() => {
        redeemLink(route.envId, route.preview!, link.secret).then(
          (redeemed) => redeemed.expiresAt <= Date.now() && cut(),
          // A broker that does not answer is not the link's fault; a refusal is. So this fails open: while the
          // broker is unreachable an open connection stays, and it is cut on the first check after it answers.
          (error: unknown) => IsletError.wrap(error).code === "unauthorized" && cut(),
        );
      }, Math.max(linkCheckMs, 200));
    }
    for (const timer of timers) timer.unref();
    recheck?.unref();
    return () => {
      for (const timer of timers) clearTimeout(timer);
      clearInterval(recheck);
    };
  };

  /** Hosts of previews (`<envId>--p<port>.<suffix>`) and the envId each belongs to, for the cross-origin check. */
  const previewOf = (host: string): string | undefined => {
    const suffix = options.hostSuffix?.toLowerCase();
    if (!suffix || !host.endsWith(`.${suffix}`)) return undefined;
    const [envId, runtime, ...more] = host.slice(0, -(suffix.length + 1)).split("--");
    return !more.length && envId && ENV_ID.test(envId) && runtime && previewPort(runtime) !== undefined ? envId : undefined;
  };

  /** What happened to one request, for its span and metrics: `ok`, a verdict or an error code. */
  interface Call {
    span: Span;
    outcome: string;
  }

  /**
   * A server span for one proxied request or upgrade, under the client's traceparent; it ends when `fn`
   * settles, and its duration goes to islet_gateway_request_duration_seconds by kind and outcome.
   */
  const traced = (req: IncomingMessage, kind: "http" | "websocket", fn: (call: Call) => Promise<void>) => {
    const header = (name: string) => (typeof req.headers[name] === "string" ? (req.headers[name] as string) : undefined);
    // Only the traceparent: a client's tracestate is data it chose, and never travels on.
    const traceparent = header("traceparent");
    const caller = contextFromCarrier(traceparent ? { traceparent } : undefined);
    const started = performance.now();
    return context.with(caller, () =>
      withContext({}, () =>
        withSpan(`gateway ${kind}`, { kind: SpanKind.SERVER, attributes: { "islet.gateway.kind": kind } }, async (span) => {
          const call: Call = { span, outcome: "ok" };
          await fn(call);
          metrics.requestDuration.record((performance.now() - started) / 1000, { kind, outcome: call.outcome });
        }),
      ),
    );
  };

  /** The verdict on the span, and a log line saying what the client should do next. */
  const refused = (call: Call, route: Route | undefined, error: IsletError) => {
    const verdict = verdictOf(error);
    const span = call.span;
    call.outcome = verdict ?? error.code;
    span.setAttribute("error.type", verdict ?? error.code);
    // A preview's runtime is its port, which is the environment's own business: logs say `preview`.
    const runtime = route?.preview !== undefined ? "preview" : route?.runtime;
    if (verdict === "upstream-unavailable") logger.warn("Gateway could not reach the environment's runtime; the client should start the environment and connect again", { runtime, error });
    else if (verdict === "token-rejected") logger.info("Gateway rejected a token; the client should connect again for a fresh one", { runtime, error });
    else if (verdict === "port-unavailable") logger.info("Gateway found nothing listening on a preview's port; the app inside should be started", { runtime });
  };

  /** Ids once a route is known and its token verified: logs and spans then say which environment, and whose (as a pseudonym). */
  const identify = (span: Span, route: Route, user?: string) => {
    span.setAttribute("islet.runtime", route.preview !== undefined ? "preview" : route.runtime);
    // A share link's visitor has no user: the link's id is not anyone's.
    addContext({ env_id: route.envId, ...(user && !user.startsWith("link:") ? { user_id: user } : {}) });
  };

  const verifyOne = async (token: string, route: Route) => {
    const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer, audience: route.envId, algorithms: ["ES256"] });
    // A token minted for one gateway opens nothing on another: a registered gateway's owner holds its tokens.
    if ((payload.gw ?? undefined) !== options.registered?.id) throw new Error(payload.gw ? "token is for another gateway" : "token is for the broker's gateway");
    if (payload.runtime !== route.runtime) throw new Error(`token is for runtime ${String(payload.runtime)}`);
    if (typeof payload.upstream !== "string" || typeof payload.sub !== "string") throw new Error("token lacks upstream or sub");
    // A preview's upstream is the control runtime: only a token scoped to the preview's port is taken for one.
    if (route.preview !== undefined && payload.control !== PREVIEW_CONTROL_SCOPE) throw new Error("token is not a preview's");
    const issuedAt = (payload.iat ?? 0) * 1000;
    // Issued before its holder's access was taken away (to the second: one issued in that same second is refused too).
    if (issuedAt < (lostAt.get(lostKey(route.envId, payload.sub, route.preview !== undefined)) ?? 0)) throw new Error("access to this environment was taken away after the token was issued");
    const upstream = new URL(payload.upstream);
    if (!["ws:", "wss:", "http:", "https:"].includes(upstream.protocol)) throw new Error(`unsupported upstream ${upstream.protocol}`);
    return { user: payload.sub, upstream, expiresAt: (payload.exp ?? 0) * 1000, issuedAt };
  };

  /**
   * The first candidate that verifies wins, so an app's own `Authorization` header does not shadow
   * an `X-Islet-Token`, query or cookie token; it is then passed upstream untouched. A preview's share link
   * comes last: the gateway redeems it with the broker for a token the visitor never sees.
   */
  const verify = async (req: IncomingMessage, route: Route): Promise<Verified> => {
    const { candidates, rest } = findTokens(req, route);
    if (!candidates.length) {
      if (!route.browser) throw new IsletError("unauthorized", `missing token: at a path of this gateway a runtime takes a token in a header only; a browser opens it at ${route.envId}--${route.runtime}.${options.hostSuffix}`);
      throw new IsletError("unauthorized", "missing token");
    }
    let firstError: unknown;
    for (const candidate of candidates) {
      try {
        if (isLink(candidate.source)) {
          const redeemed = await redeemLink(route.envId, route.preview!, candidate.token);
          return { ...candidate, token: redeemed.token, rest, link: { secret: candidate.token, expiresAt: redeemed.expiresAt }, ...(await verifyOne(redeemed.token, route)) };
        }
        return { ...candidate, rest, ...(await verifyOne(candidate.token, route)) };
      } catch (error) {
        // An unreachable broker or a paused environment says so, ahead of a token that did not verify.
        if (error instanceof IsletError && error.code === "backend_unavailable") throw error;
        firstError ??= error;
      }
    }
    throw new IsletError("unauthorized", `invalid token: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
  };

  /** The broker's signed round trip: its token for this gateway, answered with the nonce keyed by this gateway's own token. */
  const answerCheck = async (req: IncomingMessage, res: ServerResponse) => {
    const registered = options.registered;
    const reply = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (!registered) return reply(404, { error: { code: "not_found", message: "this is the broker's own gateway; it is never checked" } });
    try {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer, audience: CHECK_AUDIENCE, algorithms: ["ES256"] });
      if (payload.gw !== registered.id || typeof payload.nonce !== "string") throw new Error("the check is for another gateway");
      reply(200, { gateway: registered.id, proof: checkProof(createHash("sha256").update(registered.token).digest("hex"), payload.nonce) });
    } catch (error) {
      logger.warn("Refused a check that the broker did not sign for this gateway", { error });
      reply(401, { error: { code: "unauthorized", message: "not a check the broker signed for this gateway" } });
    }
  };

  /**
   * A browser holds the gateway's cookie for every route it opened, and a page on another origin can make it
   * send one: a form post, a fetch with credentials, a WebSocket (which CORS never covers). A request the cookie
   * alone lets in is refused when it changes something (any method but GET, HEAD and OPTIONS, and every upgrade)
   * and comes from a page on another origin. Previews of one environment may call each other (an app's
   * front end on 3000 and its API on 8080); nothing else may call another route with its cookie.
   */
  const crossOrigin = (req: IncomingMessage, verified: Verified, upgrade: boolean): IsletError | undefined => {
    if (!fromCookie(verified.source) || (!upgrade && SAFE_METHODS.has(req.method ?? "GET"))) return undefined;
    const from = originHost(typeof req.headers.origin === "string" ? req.headers.origin : undefined);
    if (from === undefined || sameSite(req, from)) return undefined;
    return new IsletError("forbidden", "a page on another origin may not use this route's Islet cookie; open it from its own address, or send a token");
  };

  /**
   * Whether a page at `from` (an Origin's host) may use this request's cookie for a change: the host the browser
   * sent the request to (which a page cannot choose), another preview of the same environment, or, when every
   * route is at a path of the gateway's origin (no hostSuffix), its configured public host (a proxy in front may
   * send another Host). With hostnames of their own, the public host is never a runtime's origin: a page there
   * could be anyone's. Never the client's X-Forwarded-Host.
   */
  const sameSite = (req: IncomingMessage, from: string): boolean => {
    const to = hostOf(req.headers.host);
    if (from === to || (publicHost && !options.hostSuffix && from === publicHost)) return true;
    const fromEnv = previewOf(from);
    return !!fromEnv && fromEnv === previewOf(to);
  };

  /** How the gateway reaches the upstream: a socket to the runtime, or for a preview a tcp channel through the control runtime. */
  const upstreamFor = (route: Route, verified: Verified) => {
    if (route.preview === undefined) return { target: targetUrl(verified.upstream, verified.rest), connection: undefined, channel: () => undefined };
    // The app sees `localhost:<port>` as its host, as a dev server expects; the address the visitor used is in X-Forwarded-Host.
    const target = new URL(verified.rest, `http://localhost:${route.preview}`);
    const port = route.preview;
    const count = (direction: "to_client" | "to_environment", n: number) => (active.add(route.envId), metrics.bytes.add(n, { direction }));
    let opened: ChannelStream | undefined;
    const createConnection = () => (opened = previewChannel(verified.upstream, verified.token, port, count)) as unknown as Socket;
    // Never a socket of the gateway's own, and never one reused for another request: the hostname cannot resolve
    // (so only the channel can carry the request) and is new each time (so no pool keeps a channel for later).
    // Bun's client ignores createConnection when `agent` is false, so the agent is left as it is.
    const hostname = `${randomUUID()}.preview.islet.invalid`;
    return { target, connection: { protocol: "http:", hostname, port, path: `${target.pathname}${target.search}`, createConnection }, channel: () => opened };
  };

  /** A preview channel's failure as the gateway's answer: nothing listening, too busy, or the runtime not reached. */
  const channelFailure = (cause: Error, channel: ChannelStream | undefined): IsletError => {
    const error = channel?.failure ?? cause;
    if (!(error instanceof ChannelError)) return new IsletError("backend_unavailable", `upstream unreachable: ${error.message}`);
    if (error.reason === "port-closed") return Object.assign(new IsletError("backend_unavailable", error.message), { [PORT_CLOSED]: true });
    if (error.reason === "busy") return new IsletError("quota_exceeded", error.message);
    return new IsletError("backend_unavailable", error.message);
  };

  /** The cookie that keeps a visitor in: the token (asked for in the query), or a share link's secret, on the route's own path. */
  const sessionCookie = (req: IncomingMessage, route: Route, verified: Verified): string | undefined => {
    const secure = forwardedProto(req) === "https" ? "; Secure" : "";
    if (verified.source === "query") {
      const maxAge = Math.max(0, Math.floor((verified.expiresAt - Date.now()) / 1000));
      return `${TOKEN_COOKIE}=${verified.token}; Path=${route.cookiePath}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
    }
    if (verified.source === "link-query" && verified.link) {
      const maxAge = Math.max(0, Math.floor((verified.link.expiresAt - Date.now()) / 1000));
      return `${LINK_COOKIE}=${verified.link.secret}; Path=${route.cookiePath}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
    }
    return undefined;
  };

  /**
   * A private preview opened in a browser without a token goes to the console, which mints one for whoever is
   * signed in and sends them back; a preview URL is then a lasting address for everyone who may connect.
   */
  const consoleRedirect = (req: IncomingMessage, route: Route): string | undefined => {
    if (route.preview === undefined || !wantsPage(req) || findTokens(req, route).candidates.length) return undefined;
    const back = new URL(route.rest, "http://gateway");
    const url = new URL(`/open/${route.envId}/${route.runtime}`, options.issuer);
    url.searchParams.set("path", `${back.pathname}${back.search}`);
    return url.toString();
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    // Now, while the connection is there: a response's close handler may run after Bun has let go of it.
    directAddress(req);
    if (req.url === CHECK_PATH && !routeOf(req, options.hostSuffix)) return answerCheck(req, res);
    if (req.url === "/healthz" && !routeOf(req, options.hostSuffix)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return Promise.resolve();
    }
    return traced(req, "http", (call) => proxyRequest(req, res, call));
  };

  // The span and the latency end when the upstream answers (or fails), not when a long response body ends.
  const proxyRequest = async (req: IncomingMessage, res: ServerResponse, call: Call) => {
    const span = call.span;
    let answered: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      answered = resolve;
      res.once("close", resolve);
    });
    const route = routeOf(req, options.hostSuffix);
    if (!route) {
      call.outcome = "not_found";
      errorResponse(req, res, new IsletError("not_found", "no such route"));
      return;
    }
    // Browsers send preflights without credentials, so the gateway answers them; the real request still needs a
    // token. Credentials only for a request the cross-origin check could let through with the cookie: a read
    // from anywhere, a change from the route's own site. Anything else may still send a token of its own.
    if (req.method === "OPTIONS" && req.headers.origin && req.headers["access-control-request-method"]) {
      const method = String(req.headers["access-control-request-method"]).toUpperCase();
      const from = originHost(req.headers.origin);
      const credentials = SAFE_METHODS.has(method) || (from !== undefined && sameSite(req, from));
      res.writeHead(204, {
        "access-control-allow-origin": req.headers.origin,
        ...(credentials ? { "access-control-allow-credentials": "true" } : {}),
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      res.end();
      return;
    }
    identify(span, route);
    const page = (error: IsletError) => (route.preview !== undefined ? previewPageFor(error, route) : undefined);
    let verified: Verified;
    try {
      verified = await verify(req, route);
    } catch (error) {
      const redirect = consoleRedirect(req, route);
      if (redirect) {
        call.outcome = "redirected";
        res.writeHead(302, { location: redirect, "cache-control": "no-store" });
        res.end();
        return;
      }
      refused(call, route, IsletError.wrap(error));
      errorResponse(req, res, IsletError.wrap(error), page(IsletError.wrap(error)));
      return;
    }
    identify(span, route, verified.user);
    const forbidden = crossOrigin(req, verified, false);
    if (forbidden) {
      call.outcome = forbidden.code;
      errorResponse(req, res, forbidden);
      return;
    }
    const place = linkPlace(route, verified);
    if (place instanceof IsletError) {
      refused(call, route, place);
      errorResponse(req, res, place);
      return;
    }
    res.once("close", place);
    active.add(route.envId);
    const { target, connection, channel } = upstreamFor(route, verified);
    const preview = route.preview !== undefined;
    const headers = upstreamHeaders(req, verified, target, false);
    // One request per channel: the app closes the connection after answering.
    if (preview) headers.connection = "close";
    const upstreamReq = request(target, connection, { method: req.method, headers }, (upstreamRes) => {
      span.setAttribute("http.response.status_code", upstreamRes.statusCode ?? 502);
      answered();
      const headers = downstreamHeaders(upstreamRes.headers, preview);
      const cookie = sessionCookie(req, route, verified);
      if (cookie) headers["set-cookie"] = [...(headers["set-cookie"] ?? []), cookie];
      res.writeHead(upstreamRes.statusCode ?? 502, headers);
      // A preview's bytes are counted by its channel, both ways.
      if (!preview) upstreamRes.on("data", (chunk: Buffer) => metrics.bytes.add(chunk.length, { direction: "to_client" }));
      upstreamRes.pipe(res);
    });
    upstreamReq.on("error", (error) => {
      const failure = preview ? channelFailure(error, channel()) : new IsletError("backend_unavailable", `upstream unreachable: ${error.message}`);
      refused(call, route, failure);
      errorResponse(req, res, failure, page(failure));
      answered();
    });
    if (!preview) req.on("data", (chunk: Buffer) => metrics.bytes.add(chunk.length, { direction: "to_environment" }));
    // A client that goes away before the answer is done takes the upstream request with it: for a preview, its
    // channel (one of the environment's few), which would otherwise stay open as long as the app keeps writing.
    const cutResponse = () => (upstreamReq.destroy(), channel()?.destroy(), res.destroy());
    const unwatch = watchPreview(route, verified, cutResponse);
    const forget = opened(route, verified, cutResponse);
    res.once(
      "close",
      guarded((error) => logger.error("Ending a proxied request failed", { error }), () => {
        unwatch();
        forget();
        if (res.writableFinished) return;
        upstreamReq.destroy();
        channel()?.destroy();
      }),
    );
    req.pipe(upstreamReq);
    await done;
  };

  /** How long an upgrade may take to reach the runtime before its span gives up (the tunnel itself is not cut). */
  const UPGRADE_SPAN_MS = 30_000;

  // The upgrade's span covers verifying the token and reaching the runtime: it ends once the tunnel is up or refused.
  // It also settles when the client goes away or after a timeout, so no span or closure outlives the attempt.
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
    traced(
      req,
      "websocket",
      (call) =>
        new Promise<void>((resolve) => {
          let settled = false;
          const settle = (outcome?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (outcome) call.outcome = outcome;
            resolve();
          };
          const timer = setTimeout(() => settle("timeout"), UPGRADE_SPAN_MS);
          timer.unref();
          const left = () => settle(call.outcome === "ok" ? "client-closed" : undefined);
          socket.once("end", left);
          socket.once("close", left);
          void upgrade(req, socket, head, call, () => settle());
        }),
    );

  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer, call: Call, settled: () => void) => {
    const span = call.span;
    socket.on("error", () => socket.destroy());
    // A client gone before the runtime answers takes the attempt (and a preview's channel) with it. An upgrade's
    // socket is half-open: a client that goes away only ends it, and it never closes by itself.
    let tunnelled = false;
    let gone = false;
    let abandon = () => {};
    const leave = () => {
      if (tunnelled) return;
      gone = true;
      abandon();
      socket.destroy();
    };
    socket.once("end", leave);
    socket.once("close", leave);
    const route = routeOf(req, options.hostSuffix);
    if (!route) return ((call.outcome = "not_found"), socketError(req, socket, new IsletError("not_found", "no such route")), settled());
    identify(span, route);
    let verified: Verified;
    try {
      verified = await verify(req, route);
    } catch (error) {
      refused(call, route, IsletError.wrap(error));
      return (socketError(req, socket, IsletError.wrap(error)), settled());
    }
    identify(span, route, verified.user);
    if (gone) return ((call.outcome = "client-closed"), settled());
    const forbidden = crossOrigin(req, verified, true);
    if (forbidden) return ((call.outcome = forbidden.code), socketError(req, socket, forbidden), settled());
    const place = linkPlace(route, verified);
    if (place instanceof IsletError) return (refused(call, route, place), socketError(req, socket, place), settled());
    // Given back when the attempt ends without a tunnel, and with the tunnel otherwise.
    socket.once("close", place);
    active.add(route.envId);
    const { target, connection, channel } = upstreamFor(route, verified);
    const preview = route.preview !== undefined;
    const upstreamReq = request(target, connection, { method: req.method, headers: upstreamHeaders(req, verified, target, true) });
    abandon = () => {
      place();
      clearTimeout(waiting);
      upstreamReq.destroy();
      channel()?.destroy();
    };
    // An upstream that takes the upgrade and never answers it would hold the channel for as long as the client waits.
    const waiting = setTimeout(() => {
      const failure = new IsletError("backend_unavailable", `the ${preview ? "app" : "runtime"} did not answer the WebSocket upgrade within ${Math.round(upgradeTimeoutMs / 1000)} s`);
      abandon();
      refused(call, route, failure);
      socketError(req, socket, failure);
      settled();
    }, upgradeTimeoutMs);
    waiting.unref();
    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      clearTimeout(waiting);
      tunnelled = true;
      // Filtered as any answer of an app is: never the gateway's verdict, and from a preview no gateway cookie or Domain.
      socket.write(rawDownstream(`HTTP/1.1 101 ${upstreamRes.statusMessage ?? "Switching Protocols"}`, upstreamRes.rawHeaders, preview));
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      let unwatch = () => {};
      let forget = () => {};
      const close = () => {
        unwatch();
        forget();
        place();
        socket.destroy();
        upstreamSocket.destroy();
      };
      unwatch = watchPreview(route, verified, close);
      forget = opened(route, verified, close);
      tunnels.add(socket);
      metrics.websockets.add(1);
      upstreamSocket.on("error", close).on("close", close);
      socket.on("close", () => (tunnels.delete(socket) && metrics.websockets.add(-1), close()));
      // A preview's channel counts its own bytes (and its activity); a runtime's are counted here.
      if (!preview) {
        socket.on("data", (chunk: Buffer) => (active.add(route.envId), metrics.bytes.add(chunk.length, { direction: "to_environment" })));
        upstreamSocket.on("data", (chunk: Buffer) => (active.add(route.envId), metrics.bytes.add(chunk.length, { direction: "to_client" })));
      }
      (socket as Socket).setTimeout(idleTimeoutMs, close);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      span.setAttribute("http.response.status_code", 101);
      settled();
    });
    upstreamReq.on("response", (upstreamRes) => {
      clearTimeout(waiting);
      upstreamRes.once("close", place);
      socket.write(rawDownstream(`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage ?? ""}`, upstreamRes.rawHeaders, preview));
      upstreamRes.pipe(socket);
      span.setAttribute("http.response.status_code", upstreamRes.statusCode ?? 502);
      call.outcome = "not_upgraded";
      settled();
    });
    upstreamReq.on("error", (error) => {
      clearTimeout(waiting);
      place();
      if (gone) return settled();
      const failure = preview ? channelFailure(error, channel()) : new IsletError("backend_unavailable", `upstream unreachable: ${error.message}`);
      refused(call, route, failure);
      socketError(req, socket, failure);
      settled();
    });
    upstreamReq.end();
  };

  const flushActivity = async () => {
    if (!active.size) return;
    const envIds = [...active];
    active.clear();
    try {
      const response = await fetchImpl(`${brokerUrl}/v1/internal/activity`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.registered?.token ?? options.gatewaySecret ?? ""}` },
        body: JSON.stringify({ envIds }),
      });
      if (!response.ok) throw new Error(`broker returned ${response.status}`);
    } catch (error) {
      for (const envId of envIds) active.add(envId);
      logger.warn("Reporting activity to the broker failed; the next flush tries again", { error });
    }
  };

  // Nothing a request does may take the process down: a failure no handler caught is logged, and the request ends.
  const server = createServer((req, res) =>
    void onRequest(req, res).catch((error: unknown) => {
      logger.error("A gateway request failed", { error });
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end('{"error":{"code":"internal","message":"the request failed","retryable":true}}');
      else res.destroy();
    }),
  );
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) =>
    void Promise.resolve()
      .then(() => onUpgrade(req, socket, head))
      .catch((error: unknown) => {
        logger.error("A gateway upgrade failed", { error });
        socket.destroy();
      }),
  );
  const timer = setInterval(() => void flushActivity(), options.activityIntervalMs ?? 30_000);
  timer.unref();
  const revocationTimer = setInterval(() => void checkRevocations(true), revocationCheckMs);
  revocationTimer.unref();
  // A gateway that starts (or restarts) learns at once of the last minutes' revocations, for tokens still held.
  void checkRevocations();

  let closing: Promise<void> | undefined;
  return {
    server,
    metrics,
    flushActivity,
    revocations: {
      cursor: () => cursor,
      apply(page: { items: Revocation[]; cursor: string }) {
        fedAt = Date.now();
        applyPage(page);
      },
    },
    close: () => (closing ??= closeOnce()),
  };
  async function closeOnce() {
    clearInterval(timer);
    clearInterval(revocationTimer);
    // Stop accepting first, so nothing new starts on a gateway that is going away.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    await flushActivity();
    // A tunnel carries the client's WebSocket frames as they are, so the gateway cannot slip a close frame between
    // them; it ends each client connection with a FIN instead of a reset, and the client (islet shell, the console)
    // reconnects to another replica and resumes the session the environment kept.
    for (const socket of tunnels) socket.end();
    await new Promise((resolve) => setTimeout(resolve, tunnels.size ? 200 : 0));
    for (const socket of tunnels) socket.destroy();
    server.closeAllConnections();
    await closed;
    // Metrics given by the caller (the broker's, in its process) are the caller's to shut down.
    if (!options.metrics) await metrics.metrics.shutdown().catch(() => undefined);
  }
}
