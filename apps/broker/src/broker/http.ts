import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { EnvRow } from "./store.ts";
import { IsletError, type Environment, type PendingAnswer } from "@islet/protocol";
import { addContext, addEnvironmentNames, addImageReferences, addPersonal, addSecrets, context, contextFromCarrier, HTTP_METHODS, redactSecrets, SpanKind, telemetryKey, withContext, withoutTracing, withSpan, type Logger } from "@islet/telemetry";
import type { Principal } from "./auth.ts";
import type { Broker } from "./broker.ts";
import { OAUTH_CALLBACK_PATH, oauthCookieName } from "./forges.ts";
import { CONSOLE_SESSION_PREFIX, OIDC_CALLBACK_PATH, oidcCookieName, sessionCookieName, type StartedSession } from "./accounts.ts";
import type { StaticHandler } from "./static.ts";
import { statusClass } from "./metrics.ts";
import { runUpgrade, streamRun } from "./run.ts";
import { RestoreGone } from "./snapshots.ts";
import { actingAs } from "./audit.ts";
import { requiredScope, requireScope } from "./scopes.ts";
import { orgOwner } from "./orgs.ts";
import { pipeline, Transform, type Duplex } from "node:stream";
import { openApiDocument } from "../openapi/spec.ts";
import { routeAuth } from "./route-auth.ts";
import { AGENT_ONLY_CUSTODY } from "./providers.ts";
import { AUTHJS_CALLBACK_PREFIX, AUTHJS_CALLBACK_ROUTE } from "./authjs.ts";

export interface HttpOptions {
  /** How often the events stream polls the provider. */
  eventPollMs?: number;
  /** Serves the web console for non-API paths. */
  ui?: StaticHandler | undefined;
  /** The access log and failed requests; defaults to the broker's. */
  logger?: Logger;
  /**
   * The longest an event stream stays open, in ms: under a function's maximum duration (the hosted profile), so
   * the stream ends on its own and the client reconnects (EventSource does, and so do the console and CLI)
   * instead of the platform cutting it. Unset: as long as the client watches.
   */
  streamMaxMs?: number;
  /**
   * Aborted when the process starts shutting down (SIGTERM): /readyz answers 503 at once, held agent polls answer
   * at once (the agent polls again, at another replica), and event streams end with `retry: 1000` so clients
   * reconnect at once instead of on a cut connection.
   */
  drain?: AbortSignal;
  /** Whether the gateway running in this process still listens (RunningBroker.attachGateway); it fails /readyz. */
  gateway?: { listening?: () => boolean };
}

/**
 * Ends an event stream at `maxMs` (HttpOptions.streamMaxMs), or when the process drains (HttpOptions.drain),
 * telling the client to reconnect at once.
 */
function streamDeadline(abort: AbortController, res: ServerResponse, maxMs: number | undefined, drain?: AbortSignal): void {
  const end = () => {
    if (!res.writableEnded) res.write("retry: 1000\n\n");
    abort.abort();
  };
  if (drain) {
    if (drain.aborted) return end();
    drain.addEventListener("abort", end, { once: true });
    abort.signal.addEventListener("abort", () => drain.removeEventListener("abort", end), { once: true });
  }
  if (!maxMs) return;
  const timer = setTimeout(end, maxMs);
  timer.unref?.();
  abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

/** A bounded lifecycle request's answer (Broker.bounded): its result, or 202 with the operation pending and when to ask again. */
function answerBounded(res: ServerResponse, status: number, out: { done: unknown } | { pending: PendingAnswer }): void {
  if ("done" in out) return sendJson(res, status, out.done);
  sendJson(res, 202, out.pending, { "retry-after": String(out.pending.pending.retryAfterSeconds) });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** The largest JSON request body the API reads: far past any it takes (a template, a provider's kubeconfig). */
export const JSON_BODY_LIMIT = 1024 * 1024;
/**
 * A zone deploy's body, the one route whose schema takes more: a manifest of up to 1,000,000 characters, each at
 * most six bytes as JSON writes it (`\u0001`, or a lone surrogate), with room for the rest of the body.
 */
export const ZONE_DEPLOY_BODY_LIMIT = 6 * 1_000_000 + 64 * 1024;

/**
 * A JSON request body. Only with Content-Type application/json (or `+json`): a cross-site form can send
 * text/plain, form-urlencoded or multipart without a CORS preflight, never JSON, so a body a form could have
 * sent is never taken for one (login CSRF).
 */
async function readJson(req: IncomingMessage, limit = JSON_BODY_LIMIT): Promise<unknown> {
  // Past the limit: 413, the rest unread (a sign-in's body, say, before anyone is signed in).
  const raw = (await readBody(req, limit)).toString("utf8");
  if (!raw.trim()) return {};
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json" && !/^application\/[\w.-]+\+json$/.test(type)) {
    throw new IsletError("unsupported_protocol", "send the request body as JSON, with Content-Type: application/json");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new IsletError("invalid_spec", "request body is not JSON");
  }
  // Names chosen in the body may come back in an error message: they stay out of this request's telemetry.
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const labels = record.labels && typeof record.labels === "object" ? Object.values(record.labels as Record<string, unknown>) : [];
    addPersonal([record.name, record.username, record.author, ...labels].filter((value): value is string => typeof value === "string"));
    // A template or provider named like an id before that was refused is still someone's name.
    addPersonal([record.template, record.provider].filter((value): value is string => typeof value === "string"), { idShaped: true });
    // An environment's name can be as short as `ml`: scrubbed as an exact token at any length.
    if (typeof record.name === "string") addEnvironmentNames([record.name]);
    // An image named in the body (a spec's, a catalog entry's) is someone's: scrubbed exactly, with its parts.
    const spec = record.spec && typeof record.spec === "object" ? (record.spec as { image?: unknown }) : undefined;
    addImageReferences([spec?.image, record.ref].filter((value): value is string => typeof value === "string"));
  }
  return body;
}

/** Routes that are not worth a log line per request. */
const QUIET_ROUTES = new Set(["/healthz", "/readyz", "/v1/internal/revocations", "ui"]);

/** The request's URL; a request line that is not a path (`//`, `*`) still parses, as a path that matches no route. */
function requestUrl(req: IncomingMessage): URL {
  const raw = req.url ?? "/";
  try {
    return new URL(`http://broker${raw.startsWith("/") ? raw : `/${raw}`}`);
  } catch {
    return new URL("http://broker/");
  }
}

/** A path segment decoded; a malformed escape is the caller's mistake, not a server error. */
function decodeSegment(segment: string, what = "the path"): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new IsletError("invalid_spec", `${what} has a malformed percent-escape`);
  }
}

/** A raw body, refused with 413 past `limit` bytes without reading the rest. */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? "NaN");
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new IsletError("quota_exceeded", `the body is larger than ${limit} bytes`), { statusOverride: 413 });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new IsletError("quota_exceeded", `the body is larger than ${limit} bytes`), { statusOverride: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Each request's connection address, as it was when the request started. */
const directAddresses = new WeakMap<IncomingMessage, string>();

/**
 * The address of the connection a request came on, noted the first time it is asked for, which handlers do as the
 * request starts: once the request is over (a response's close handler) Bun's node:http may have let go of
 * `req.socket`, and then the address is the one noted.
 */
export function directAddress(req: IncomingMessage): string {
  let address = directAddresses.get(req);
  if (address === undefined) {
    address = (req.socket as IncomingMessage["socket"] | null | undefined)?.remoteAddress ?? "";
    directAddresses.set(req, address);
  }
  return address;
}

/**
 * The client's address: the connection's, or with `hops` trusted proxies in front, the entry they appended
 * to X-Forwarded-For (`hops` from the right). Entries further left are the client's own claim and never used.
 */
export function clientAddress(req: IncomingMessage, hops: number): string {
  const direct = directAddress(req);
  if (hops <= 0) return direct;
  const header = req.headers["x-forwarded-for"];
  const entries = (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",").map((entry) => entry.trim()).filter(Boolean);
  return entries[entries.length - hops] ?? direct;
}

function secretMatches(header: string | undefined, secret: string): boolean {
  const presented = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(secret);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

const ENV_ROUTE = /^\/v1\/environments\/([^/:]+)(?::(pause|connect|resume|recreate|run|takeover|fork|restore|move)|\/(events|snapshots|shares|cost))?$/;
/** A budget: `/v1/budgets/{user|org|template}/{subject}`. */
const BUDGET_ROUTE = /^\/v1\/budgets\/([^/]+)\/([^/]+)$/;
/** An org, its members, one member: `/v1/orgs/{slug}[/members[/{user}]]`. */
/** A registered gateway: `/v1/gateways/{id}[:check]`. */
const GATEWAY_ROUTE = /^\/v1\/gateways\/([^/:]+)(?::(check))?$/;
/** One of the caller's agents: `/v1/agents/{id}`. */
const AGENT_ROUTE = /^\/v1\/agents\/([^/:]+)$/;
/** An agent's answer to one call: `/v1/agent/calls/{id}/result`. */
const AGENT_RESULT_ROUTE = /^\/v1\/agent\/calls\/([^/]+)\/result$/;
const ORG_ROUTE = /^\/v1\/orgs\/([^/]+)(?:\/(members|retention|currency)(?:\/([^/]+))?)?$/;
/** One share of an environment: `/v1/environments/{id}/shares/{user or org:slug}`. */
const SHARE_ROUTE = /^\/v1\/environments\/([^/:]+)\/shares\/([^/]+)$/;
const SNAPSHOT_ROUTE = /^\/v1\/snapshots\/([^/]+)$/;
/** An environment's exposed ports, one port, and its share links. */
const PORT_ROUTE = /^\/v1\/environments\/([^/:]+)\/ports(?:\/([0-9]{1,5})(\/links)?)?$/;
/** A network (by id, name, or `org/name` with the slash encoded), its members, one member. */
const NETWORK_ROUTE = /^\/v1\/networks\/([^/:]+)(?:\/(members)(?:\/([^/]+))?)?$/;
/** The ports an environment publishes to its networks, and one of them. */
const NETWORK_PORT_ROUTE = /^\/v1\/environments\/([^/:]+)\/network-ports(?:\/([0-9]{1,5}))?$/;
/** The environment credential's own zones: list/request, one zone, its verbs, its credentials. */
const ENV_ZONE_ROUTE = /^\/v1\/environment\/zones(?:\/(z-[a-z0-9]+)(?::(resize|extend|touch)|\/(credentials))?)?$/;
/** A zone's apps, the same for an environment's credential and for its owner. */
const APP_ROUTE = /^\/v1\/(?:environment|environments\/([^/:]+))\/zones\/(z-[a-z0-9]+)\/apps(?:\/([a-z0-9-]+)(\/logs)?)?$/;
const USER_ZONE_ROUTE = /^\/v1\/environments\/([^/:]+)\/zones(?:\/(z-[a-z0-9]+)(?::(extend|touch))?)?$/;
const ZONE_REQUEST_ROUTE = /^\/v1\/zone-requests(?:\/([^/:]+):(approve|deny))?$/;
const CREDENTIAL_ROUTE = /^\/v1\/me\/credentials\/([^/]+)$/;
const TOKEN_ROUTE = /^\/v1\/me\/tokens\/([^/]+)$/;
const TEMPLATE_ROUTE = /^\/v1\/templates\/([^/:]+)$/;
const CATALOG_ROUTE = /^\/v1\/catalog\/templates\/([^/]+)\/([^/:]+)(:copy)?$/;
const IMAGE_ROUTE = /^\/v1\/images\/([^/]+)$/;
const STORE_ROUTE = /^\/v1\/stores\/([^/:]+)$/;
const PROVIDER_ROUTE = /^\/v1\/providers\/([^/:]+)(:test|:check)?$/;
const FORGE_ROUTE = /^\/v1\/forges\/([^/]+?)(\/oauth:start|\/token)?$/;
const OIDC_START_ROUTE = /^\/v1\/auth\/oidc\/([^/]+)\/start$/;
/** A webhook, its verbs, its delivery log and one delivery: `/v1/webhooks/{id}[:test|:rotate][/deliveries[/{id}:redeliver]]`. */
const WEBHOOK_ROUTE = /^\/v1\/webhooks\/([^/:]+)(?::(test|rotate)|\/(deliveries)(?:\/([^/:]+):(redeliver))?)?$/;
/** An org's plan and billing (cloud mode): the view, a checkout, the portal, its invoices and one invoice's PDF. */
const BILLING_ROUTE = /^\/v1\/orgs\/([^/]+)\/billing(?::(checkout|portal)|\/(invoices)(?:\/([^/]+))?)?$/;
/** A payment provider's webhooks: unauthenticated but for the provider's signature, which the billing module checks. */
const BILLING_WEBHOOK_PATH = "/v1/billing/paddle";
/** Paddle's default payment link: the page Paddle.js opens a checkout on (`?_ptxn=`), served with its own CSP. */
const BILLING_PAY_PATH = "/v1/billing/paddle/pay";
/** Operator admins (cloud mode with payments): the subscriptions Islet's records refused, to look into. */
const BILLING_CONFLICTS_PATH = "/v1/billing/conflicts";
/** Operator admins: one conflict marked looked into, or a subscription bound to an org. */
const BILLING_ADMIN_ROUTE = /^\/v1\/billing\/(?:conflicts\/([^/:]+):resolve|subscriptions\/([^/:]+):bind)$/;
/** An agent's answer to one call: a provider's answer (a status with diagnostics) or a run's bounded output. */
const AGENT_RESULT_LIMIT = 8 << 20;
/** A webhook's largest body: Paddle's events are a few kilobytes. */
const BILLING_WEBHOOK_LIMIT = 256 * 1024;

function cookie(req: IncomingMessage, name: string): string | undefined {
  const found = cookies(req, name);
  // Two of one name: one was set by someone else (another path, or a sibling host), and which is this browser's own
  // cannot be told, so neither is taken.
  if (found.length > 1) throw new IsletError("unauthorized", `this browser sent more than one ${name} cookie, so which is its own cannot be told; clear this site's cookies and sign in again`);
  return found[0];
}

/** Every cookie named `name` the request carries, in order: a browser sends one per path and domain it was set for. */
function cookies(req: IncomingMessage, name: string): string[] {
  const found: string[] = [];
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) found.push(decodeSegment(value.join("="), `the ${name} cookie`));
  }
  return found;
}

/**
 * A flow's cookie (OIDC sign-in, accounts.ts OIDC_COOKIES; a forge connection, forges.ts OAUTH_COOKIES), set and
 * cleared alike: `__Host-`, Path=/ and Secure on https; on plain http, on its callback's path.
 */
function flowCookie(broker: Broker, flow: "oidc" | "oauth", value: string | undefined): string {
  const https = broker.config.publicUrl.startsWith("https:");
  const oidcCallback = broker.config.auth.authjs ? AUTHJS_CALLBACK_PREFIX.replace(/\/$/, "") : OIDC_CALLBACK_PATH;
  const [name, callback] = flow === "oidc" ? [oidcCookieName(broker.config.publicUrl), oidcCallback] : [oauthCookieName(broker.config.publicUrl), OAUTH_CALLBACK_PATH];
  const attributes = `${https ? "Path=/" : `Path=${callback}`}; ${value === undefined ? "Max-Age=0" : "Max-Age=600"}; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`;
  return `${name}=${value ?? ""}; ${attributes}`;
}

const isApiPath = (path: string) => path.startsWith(AUTHJS_CALLBACK_PREFIX) || path === "/v1" || path.startsWith("/v1/") || path.startsWith("/.well-known/") || path.startsWith("/internal/") || path === "/healthz" || path === "/readyz";

/** An agent's light snapshot calls, each with its credential and the environment's (docs/agent.md, "Snapshots"). */
const AGENT_SNAPSHOT_PATHS = ["/v1/agent/snapshots:begin", "/v1/agent/snapshots", "/v1/agent/snapshots:restore", "/v1/agent/snapshots:restored"];

/** A scheduler's tick for one background job (next.md section 11). */
const TICK_ROUTE = /^\/internal\/tick\/([^/]+)$/;

/** Every path the API answers that has no variable part. */
const STATIC_PATHS = new Set([
  "/.well-known/islet", "/.well-known/jwks.json", "/healthz", "/readyz", "/v1/internal/activity", "/v1/internal/revocations", "/v1/internal/preview-links", "/v1/environment/credentials",
  "/v1/environment/snapshot", "/v1/environment/zones:kinds", "/v1/environment/forge-tokens", "/v1/oauth/callback", "/v1/auth/login",
  "/v1/auth/logout", "/v1/me", "/v1/me/tokens", "/v1/forges", "/v1/artifactory", "/v1/artifactory/token", "/v1/artifactory/repositories",
  "/v1/secrets", "/v1/network-profiles", "/v1/storage-volumes", "/v1/environments/events", "/v1/zone-requests/events", "/v1/hello",
  "/v1/specs:preview", "/v1/specs:check", "/v1/templates", "/v1/catalog/templates", "/v1/images", "/v1/providers", "/v1/providers:test", "/v1/provider-kinds", "/v1/stores", "/v1/stores:test", "/v1/storage",
  "/v1/environments:resumable", "/v1/environments", "/v1/me/overrides", "/v1/me/credentials", "/v1/me/retention", "/v1/me/currency", "/v1/currency",
  "/v1/orgs", "/v1/costs", "/v1/budgets", "/v1/networks", "/v1/environment/network", "/v1/environment/network/paths", "/v1/environment/identity-token",
  "/.well-known/openid-configuration", "/.well-known/identity-jwks.json", "/v1/gateways", "/v1/gateway/self", "/v1/internal/telemetry-key", "/v1/auth/providers", "/v1/auth/session", OIDC_CALLBACK_PATH, "/v1/auth/invites", "/v1/auth/invites:accept", "/v1/me/password",
  BILLING_WEBHOOK_PATH, BILLING_PAY_PATH, BILLING_CONFLICTS_PATH, "/v1/webhooks", "/v1/openapi.json", "/v1/exchange-rates",
  "/v1/agents", "/v1/agents/enrollments", "/v1/agent/enroll", "/v1/agent/register", "/v1/agent/poll", "/v1/agent/credential:rotate",
  ...AGENT_SNAPSHOT_PATHS,
]);
/** Every route with variable parts, and its template. */
const ROUTE_TEMPLATES: [RegExp, (match: RegExpExecArray) => string][] = [
  [ENV_ROUTE, (m) => `/v1/environments/{id}${m[2] ? `:${m[2]}` : m[3] ? `/${m[3]}` : ""}`],
  [SNAPSHOT_ROUTE, () => "/v1/snapshots/{id}"],
  [SHARE_ROUTE, () => "/v1/environments/{id}/shares/{id}"],
  [PORT_ROUTE, (m) => `/v1/environments/{id}/ports${m[2] ? "/{port}" : ""}${m[3] ?? ""}`],
  [ENV_ZONE_ROUTE, (m) => `/v1/environment/zones${m[1] ? "/{id}" : ""}${m[2] ? `:${m[2]}` : m[3] ? `/${m[3]}` : ""}`],
  [APP_ROUTE, (m) => `/v1/${m[1] ? "environments/{id}" : "environment"}/zones/{id}/apps${m[3] ? "/{id}" : ""}${m[4] ? "/logs" : ""}`],
  [USER_ZONE_ROUTE, (m) => `/v1/environments/{id}/zones${m[2] ? "/{id}" : ""}${m[3] ? `:${m[3]}` : ""}`],
  [ZONE_REQUEST_ROUTE, (m) => `/v1/zone-requests${m[1] ? `/{id}:${m[2]}` : ""}`],
  [CREDENTIAL_ROUTE, () => "/v1/me/credentials/{id}"],
  [TOKEN_ROUTE, () => "/v1/me/tokens/{id}"],
  [TEMPLATE_ROUTE, () => "/v1/templates/{id}"],
  [CATALOG_ROUTE, (m) => `/v1/catalog/templates/{id}/{id}${m[3] ?? ""}`],
  [IMAGE_ROUTE, () => "/v1/images/{id}"],
  [STORE_ROUTE, () => "/v1/stores/{id}"],
  [PROVIDER_ROUTE, (m) => `/v1/providers/{id}${m[2] ?? ""}`],
  [FORGE_ROUTE, (m) => `/v1/forges/{id}${m[2] ?? ""}`],
  [TICK_ROUTE, () => "/internal/tick/{id}"],
  [GATEWAY_ROUTE, (m) => `/v1/gateways/{id}${m[2] ? ":check" : ""}`],
  [AGENT_ROUTE, () => "/v1/agents/{id}"],
  [AGENT_RESULT_ROUTE, () => "/v1/agent/calls/{id}/result"],
  [NETWORK_ROUTE, (m) => `/v1/networks/{id}${m[2] ? "/members" : ""}${m[3] ? "/{id}" : ""}`],
  [NETWORK_PORT_ROUTE, (m) => `/v1/environments/{id}/network-ports${m[2] ? "/{port}" : ""}`],
  [BUDGET_ROUTE, () => "/v1/budgets/{id}/{id}"],
  [ORG_ROUTE, (m) => `/v1/orgs/{id}${m[2] ? `/${m[2]}` : ""}${m[3] ? "/{id}" : ""}`],
  [OIDC_START_ROUTE, () => "/v1/auth/oidc/{id}/start"],
  [AUTHJS_CALLBACK_ROUTE, () => "/api/auth/callback/{id}"],
  [WEBHOOK_ROUTE, (m) => `/v1/webhooks/{id}${m[2] ? `:${m[2]}` : m[3] ? `/deliveries${m[4] ? "/{id}:redeliver" : ""}` : ""}`],
  [BILLING_ROUTE, (m) => `/v1/orgs/{id}/billing${m[2] ? `:${m[2]}` : m[3] ? `/invoices${m[4] ? "/{id}" : ""}` : ""}`],
  [BILLING_ADMIN_ROUTE, (m) => (m[1] !== undefined ? "/v1/billing/conflicts/{id}:resolve" : "/v1/billing/subscriptions/{id}:bind")],
];

/**
 * The template of the route a path matches (`/v1/templates/{id}`): what spans, logs and metrics carry
 * instead of the raw path, which holds names users chose. A path no route matches is `unmatched`, so
 * junk requests cannot create new metric series; the console's files are `ui`.
 */
export function routeTemplate(path: string): string {
  if (!isApiPath(path)) return "ui";
  if (STATIC_PATHS.has(path)) return path;
  for (const [pattern, template] of ROUTE_TEMPLATES) {
    const match = pattern.exec(path);
    if (match) return template(match);
  }
  return "unmatched";
}

/**
 * Every route the API answers, as `METHOD template` (`routeTemplate`). The router answers nothing else (not found,
 * before it authenticates), and the authorization matrix (authz.test.ts) has a row for each: a route added here
 * without one fails that test, and one handled below but missing here is never reached.
 */
export const API_ROUTES: ReadonlySet<string> = new Set([
  // Public, or with credentials of their own (a gateway's, the scheduler's, an environment's, a sign-in flow's).
  "GET /.well-known/islet",
  "GET /.well-known/jwks.json",
  // The workload identity issuer's discovery and keys, for clouds (next.md section 19).
  "GET /.well-known/openid-configuration",
  "GET /.well-known/identity-jwks.json",
  "GET /healthz",
  "GET /readyz",
  "GET /v1/openapi.json",
  // The exchange rates in force, for the public site's cost calculator (no one is signed in there).
  "GET /v1/exchange-rates",
  "GET /internal/tick/{id}",
  "POST /internal/tick/{id}",
  "POST /v1/internal/activity",
  "GET /v1/internal/revocations",
  "GET /v1/gateway/self",
  // An agent's own calls (docs/agent.md): the enrollment token, then its isla_ credential.
  "POST /v1/agent/enroll",
  "POST /v1/agent/register",
  "POST /v1/agent/poll",
  "POST /v1/agent/calls/{id}/result",
  "POST /v1/agent/credential:rotate",
  "POST /v1/agent/snapshots:begin",
  "POST /v1/agent/snapshots",
  "POST /v1/agent/snapshots:restore",
  "POST /v1/agent/snapshots:restored",
  "GET /v1/internal/telemetry-key",
  "POST /v1/internal/preview-links",
  "GET /v1/environment/credentials",
  "GET /v1/environment/snapshot",
  "PUT /v1/environment/snapshot",
  "GET /v1/environment/forge-tokens",
  "GET /v1/environment/zones:kinds",
  "GET /v1/environment/zones",
  "POST /v1/environment/zones",
  "GET /v1/environment/zones/{id}",
  "DELETE /v1/environment/zones/{id}",
  "GET /v1/environment/zones/{id}/credentials",
  "POST /v1/environment/zones/{id}:resize",
  "POST /v1/environment/zones/{id}:extend",
  "POST /v1/environment/zones/{id}:touch",
  "GET /v1/environment/zones/{id}/apps",
  "POST /v1/environment/zones/{id}/apps",
  "DELETE /v1/environment/zones/{id}/apps/{id}",
  "GET /v1/environment/zones/{id}/apps/{id}/logs",
  "GET /v1/environment/network",
  "PUT /v1/environment/network",
  "POST /v1/environment/network/paths",
  "POST /v1/environment/identity-token",
  "GET /v1/oauth/callback",
  "POST /v1/auth/login",
  "GET /v1/auth/providers",
  "POST /v1/auth/session",
  "POST /v1/auth/invites:accept",
  "GET /v1/auth/oidc/{id}/start",
  `GET ${OIDC_CALLBACK_PATH}`,
  // The same callback where the project-kit contract puts it (auth.authjs), which also forwards a preview's sign-in.
  "GET /api/auth/callback/{id}",
  // Billing (cloud mode, with a payment provider): the provider's signature is its only credential.
  `POST ${BILLING_WEBHOOK_PATH}`,
  // The checkout page a payer's browser lands on (Paddle's default payment link): public, it holds no account data.
  `GET ${BILLING_PAY_PATH}`,
  // A signed-in caller's.
  "POST /v1/auth/logout",
  "GET /v1/auth/session",
  "DELETE /v1/auth/session",
  "POST /v1/auth/invites",
  "PUT /v1/me/password",
  "GET /v1/me",
  "GET /v1/me/retention",
  "PUT /v1/me/retention",
  "GET /v1/me/tokens",
  "POST /v1/me/tokens",
  "DELETE /v1/me/tokens/{id}",
  "GET /v1/me/overrides",
  "PUT /v1/me/overrides",
  "DELETE /v1/me/overrides",
  "GET /v1/me/credentials",
  "PUT /v1/me/credentials/{id}",
  "DELETE /v1/me/credentials/{id}",
  "GET /v1/gateways",
  "POST /v1/gateways",
  "DELETE /v1/gateways/{id}",
  "POST /v1/gateways/{id}:check",
  "GET /v1/agents",
  "POST /v1/agents/enrollments",
  "GET /v1/agents/{id}",
  "DELETE /v1/agents/{id}",
  "GET /v1/orgs",
  "POST /v1/orgs",
  "GET /v1/orgs/{id}",
  "PATCH /v1/orgs/{id}",
  "DELETE /v1/orgs/{id}",
  "GET /v1/orgs/{id}/retention",
  "PUT /v1/orgs/{id}/retention",
  // Currencies (phase 6c): what amounts are shown in, and the rates to convert them with.
  "GET /v1/currency",
  "PUT /v1/me/currency",
  "PUT /v1/orgs/{id}/currency",
  // Cost (phase 7): an owner's month, budgets, and an environment's ledger.
  "GET /v1/costs",
  "GET /v1/budgets",
  "PUT /v1/budgets/{id}/{id}",
  "DELETE /v1/budgets/{id}/{id}",
  "GET /v1/environments/{id}/cost",
  "POST /v1/orgs/{id}/members",
  "DELETE /v1/orgs/{id}/members/{id}",
  "GET /v1/networks",
  "POST /v1/networks",
  "GET /v1/networks/{id}",
  "DELETE /v1/networks/{id}",
  "POST /v1/networks/{id}/members",
  "DELETE /v1/networks/{id}/members/{id}",
  // Billing (cloud mode): the org's owners and admins.
  "GET /v1/orgs/{id}/billing",
  "POST /v1/orgs/{id}/billing:checkout",
  "POST /v1/orgs/{id}/billing:portal",
  "GET /v1/orgs/{id}/billing/invoices",
  "GET /v1/orgs/{id}/billing/invoices/{id}",
  // Billing conflicts (cloud mode with payments): operator admins.
  "GET /v1/billing/conflicts",
  "POST /v1/billing/conflicts/{id}:resolve",
  "POST /v1/billing/subscriptions/{id}:bind",
  "GET /v1/forges",
  "POST /v1/forges/{id}/oauth:start",
  "PUT /v1/forges/{id}/token",
  "DELETE /v1/forges/{id}",
  "GET /v1/artifactory",
  "DELETE /v1/artifactory",
  "PUT /v1/artifactory/token",
  "GET /v1/artifactory/repositories",
  "GET /v1/secrets",
  "GET /v1/network-profiles",
  "GET /v1/storage-volumes",
  "GET /v1/environments/events",
  "GET /v1/zone-requests/events",
  "POST /v1/hello",
  "POST /v1/specs:preview",
  "POST /v1/specs:check",
  "GET /v1/templates",
  "POST /v1/templates",
  "GET /v1/templates/{id}",
  "PUT /v1/templates/{id}",
  "DELETE /v1/templates/{id}",
  "GET /v1/catalog/templates",
  "GET /v1/catalog/templates/{id}/{id}",
  "POST /v1/catalog/templates/{id}/{id}:copy",
  "GET /v1/images",
  "POST /v1/images",
  "DELETE /v1/images/{id}",
  "GET /v1/provider-kinds",
  "GET /v1/providers",
  "POST /v1/providers",
  "POST /v1/providers:test",
  "GET /v1/providers/{id}",
  "PUT /v1/providers/{id}",
  "DELETE /v1/providers/{id}",
  "POST /v1/providers/{id}:test",
  "POST /v1/providers/{id}:check",
  "GET /v1/stores",
  "POST /v1/stores",
  "POST /v1/stores:test",
  "DELETE /v1/stores/{id}",
  "PATCH /v1/stores/{id}",
  "GET /v1/storage",
  "GET /v1/zone-requests",
  "POST /v1/zone-requests/{id}:approve",
  "POST /v1/zone-requests/{id}:deny",
  "GET /v1/environments",
  "POST /v1/environments",
  "GET /v1/environments:resumable",
  // One environment's: each by the caller's role on it (roles.ts).
  "GET /v1/environments/{id}",
  "PATCH /v1/environments/{id}",
  "DELETE /v1/environments/{id}",
  "GET /v1/environments/{id}/events",
  "GET /v1/environments/{id}/snapshots",
  "POST /v1/environments/{id}/snapshots",
  "GET /v1/environments/{id}/shares",
  "POST /v1/environments/{id}/shares",
  "DELETE /v1/environments/{id}/shares/{id}",
  "POST /v1/environments/{id}:pause",
  "POST /v1/environments/{id}:resume",
  "POST /v1/environments/{id}:connect",
  "POST /v1/environments/{id}:run",
  // The WebSocket upgrade (createUpgradeHandler); a plain GET finds nothing there.
  "GET /v1/environments/{id}:run",
  "POST /v1/environments/{id}:recreate",
  "POST /v1/environments/{id}:takeover",
  "POST /v1/environments/{id}:fork",
  "POST /v1/environments/{id}:restore",
  "POST /v1/environments/{id}:move",
  "GET /v1/environments/{id}/ports",
  "POST /v1/environments/{id}/ports",
  "DELETE /v1/environments/{id}/ports/{port}",
  "POST /v1/environments/{id}/ports/{port}/links",
  "DELETE /v1/environments/{id}/ports/{port}/links",
  "GET /v1/environments/{id}/network-ports",
  "POST /v1/environments/{id}/network-ports",
  "DELETE /v1/environments/{id}/network-ports/{port}",
  "GET /v1/environments/{id}/zones",
  "DELETE /v1/environments/{id}/zones/{id}",
  "POST /v1/environments/{id}/zones/{id}:extend",
  "POST /v1/environments/{id}/zones/{id}:touch",
  "GET /v1/environments/{id}/zones/{id}/apps",
  "POST /v1/environments/{id}/zones/{id}/apps",
  "DELETE /v1/environments/{id}/zones/{id}/apps/{id}",
  "GET /v1/environments/{id}/zones/{id}/apps/{id}/logs",
  "DELETE /v1/snapshots/{id}",
  // Webhooks: the caller's own, or an org's they administer (webhooks.ts).
  "GET /v1/webhooks",
  "POST /v1/webhooks",
  "GET /v1/webhooks/{id}",
  "PATCH /v1/webhooks/{id}",
  "DELETE /v1/webhooks/{id}",
  "POST /v1/webhooks/{id}:test",
  "POST /v1/webhooks/{id}:rotate",
  "GET /v1/webhooks/{id}/deliveries",
  "POST /v1/webhooks/{id}/deliveries/{id}:redeliver",
]);

/** Words that are part of routes, never something a user named. */
const ROUTE_WORDS = new Set([...STATIC_PATHS].flatMap((path) => path.split("/")).concat(["api", "callback", "internal", "tick", "oidc", "start", "shares", "orgs", "members", "retention", "currency", "gateways", "gateway", "self", "telemetry-key", "check", "zones", "apps", "logs", "snapshots", "credentials", "tokens", "templates", "catalog", "images", "providers", "forges", "zone-requests", "environment", "environments", "events", "oauth:start", "token", "ports", "links", "networks", "network-ports", "network", "paths", "identity-token", "openid-configuration", "identity-jwks.json", "cost", "costs", "budgets", "user", "org", "template", "billing", "invoices", "subscriptions", "webhooks", "deliveries"]));

/** Ids Islet gave (environments, snapshots, zones, networks, webhooks and their deliveries): never something a user chose, and what errors name. */
const ISLET_ID = /^(env|snap|z|net|wh|whd)-[a-z0-9-]+$/;

/**
 * The names a user chose in a path (a template, a provider, a credential, an environment), decoded; they
 * stay out of this request's telemetry. Route words and Islet's own ids are not names, so "environment
 * env-abc123 not found" keeps its envId.
 */
export function pathNames(path: string): string[] {
  const segments = path.split("/").map((segment) => (segment.includes(":") ? segment.slice(0, segment.lastIndexOf(":")) : segment));
  return segments
    // An id only where the route puts ids (after environments, snapshots, zones): a template or provider
    // named like one before that was refused is still a name.
    .filter((segment, i) => segment && !ROUTE_WORDS.has(segment) && !(ISLET_ID.test(segment) && ID_ROUTES.has(segments[i - 1] ?? "")) && !((segments[i - 1] === "ports" || segments[i - 1] === "network-ports") && /^[0-9]+$/.test(segment)))
    .flatMap((segment) => {
      try {
        const decoded = decodeURIComponent(segment);
        // `owner/name` arrives as one segment: each part is a name too.
        return [segment, decoded, ...(decoded.includes("/") ? decoded.split("/") : [])];
      } catch {
        return [segment];
      }
    })
    .filter((value) => !ROUTE_WORDS.has(value));
}

/** Route words an id follows. */
const ID_ROUTES = new Set(["environments", "snapshots", "zones", "apps", "zone-requests", "networks", "webhooks", "deliveries"]);

/** Where a failed request's error code is kept for its log line, span and metric. */
const ERROR_CODE = Symbol("islet error code");
type WithCode = ServerResponse & { [ERROR_CODE]?: string };

/** Methods that change nothing: a cookie-authenticated request needs no CSRF token for them. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The console's session cookie: host-only, Path=/, HttpOnly, SameSite=Lax, and persistent only when asked to be. On
 * https it is `__Host-islet_session` and Secure (accounts.ts, SESSION_COOKIES).
 */
function sessionCookie(broker: Broker, session: { token: string; expiresAt: string; remember: boolean } | undefined): string {
  const name = sessionCookieName(broker.config.publicUrl);
  const secure = broker.config.publicUrl.startsWith("https:") ? "; Secure" : "";
  if (!session) return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
  const maxAge = session.remember ? `; Max-Age=${Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000))}` : "";
  return `${name}=${session.token}; Path=/${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * A request that sets the console's session cookie without one (sign-in, accepting an invite) comes from the
 * console's own pages: another site's page must not sign the visitor's browser in as someone else (login CSRF).
 * A browser says where a request comes from by Origin, and by Sec-Fetch-Site; a script that sends neither is not
 * a browser, and has no one's cookies to set. Origins `corsOrigins` lists (not `*`) count as the console's too
 * (a development server in front of the broker).
 */
/**
 * The origin the browser addressed: publicUrl's scheme with the Host header, or behind trusted proxies the
 * x-forwarded-host they set. Only compared against this deployment's own origins, never trusted as one by itself.
 */
function requestOrigin(req: IncomingMessage, broker: Broker): string | undefined {
  const forwarded = broker.config.trustedProxyHops > 0 ? req.headers["x-forwarded-host"] : undefined;
  const host = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() || req.headers.host;
  if (!host || !/^[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(host)) return undefined;
  return `${new URL(broker.config.publicUrl).protocol}//${host.toLowerCase()}`;
}

function sameOriginOnly(req: IncomingMessage, broker: Broker): void {
  const refuse = () => {
    throw new IsletError("forbidden", "sign in from this Islet's own console page; a request from another site cannot sign anyone in");
  };
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const allowed = new Set([...broker.accounts.ownOrigins, ...broker.config.corsOrigins.filter((each) => each !== "*")]);
    if (!allowed.has(origin)) refuse();
    return;
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") refuse();
}

/** The answer to a console sign-in: the session (never its token) and the cookie that carries it. */
function sendSession(res: ServerResponse, broker: Broker, started: StartedSession): void {
  addSecrets([started.token]);
  sendJson(res, 200, { user: started.user, expiresAt: started.expiresAt, csrf: broker.accounts.csrf(started.token) }, { "set-cookie": sessionCookie(broker, started) });
}

/** Thin HTTP mapping of the Islet API onto `Broker` methods. */
export function createBrokerHandler(broker: Broker, options: HttpOptions) {
  /** Built on first ask: the routes do not change while the broker runs. */
  let openApi: ReturnType<typeof openApiDocument> | undefined;
  const route =async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const appRoutes = async (zones: Broker["zones"], env: EnvRow, zoneId: string, app: string | undefined, logs: string | undefined, actor: string) => {
      const method = req.method ?? "GET";
      if (!app && method === "GET") return sendJson(res, 200, { items: await zones.apps(env, zoneId) });
      if (!app && method === "POST") return sendJson(res, 200, await zones.deploy(env, zoneId, await readJson(req, ZONE_DEPLOY_BODY_LIMIT), actor));
      if (app && logs && method === "GET") return sendJson(res, 200, await zones.logs(env, zoneId, app, Number(requestUrl(req).searchParams.get("tail") ?? 200)));
      if (app && !logs && method === "DELETE") return sendJson(res, 200, await zones.removeApp(env, zoneId, app, actor));
      throw new IsletError("not_found", `no route ${method} ${req.url}`);
    };
    const url = requestUrl(req);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (!isApiPath(path) && options.ui) {
      if (options.ui(req, res)) return;
      throw new IsletError("not_found", `no file ${path}`);
    }
    if (!API_ROUTES.has(`${method} ${routeTemplate(path)}`)) throw new IsletError("not_found", `no route ${method} ${path}`);
    if (method === "GET" && path === "/.well-known/islet") return sendJson(res, 200, broker.wellKnown());
    if (method === "GET" && path === "/.well-known/jwks.json") return sendJson(res, 200, broker.signer.jwks);
    if (method === "GET" && path === "/.well-known/openid-configuration") return sendJson(res, 200, broker.identity.discovery(), { "cache-control": "public, max-age=300" });
    if (method === "GET" && path === "/.well-known/identity-jwks.json") return sendJson(res, 200, await broker.identity.jwks(), { "cache-control": "public, max-age=300" });
    if (method === "GET" && path === "/healthz") return sendJson(res, 200, { ok: true });
    // The API's own description, generated from these routes (openapi/spec.ts); public, like the docs it feeds.
    if (method === "GET" && path === "/v1/openapi.json") return sendJson(res, 200, (openApi ??= openApiDocument(API_ROUTES)));
    if (method === "GET" && path === "/v1/exchange-rates") {
      // Anyone may ask, so this never fetches: it serves what the broker's own refresh (or a signed-in request) got.
      const rates = broker.currencies.held();
      return sendJson(res, 200, rates ? { rates } : {}, { "cache-control": "public, max-age=3600" });
    }
    if (method === "GET" && path === "/readyz") {
      // A replica shutting down is unready at once, so the load balancer stops sending it requests.
      if (options.drain?.aborted) return sendJson(res, 503, { ready: false, draining: true, checks: { postgres: "skipped", encryptionKey: "skipped", snapshotStore: "skipped" } });
      // Details (which check, why) only for whoever holds the metrics token; everyone else gets ok or failed.
      const token = broker.metricsToken;
      const detailed = !!token && secretMatches(req.headers.authorization, token);
      const checked = await broker.readiness();
      const gatewayDown = options.gateway?.listening ? !options.gateway.listening() : undefined;
      const readiness = gatewayDown === undefined ? checked : { ...checked, ready: checked.ready && !gatewayDown, checks: { ...checked.checks, gateway: gatewayDown ? ("failed" as const) : ("ok" as const) } };
      return sendJson(res, readiness.ready ? 200 : 503, detailed ? readiness : { ready: readiness.ready, checks: readiness.checks, ...(readiness.ticks ? { ticks: readiness.ticks } : {}) });
    }
    const tick = TICK_ROUTE.exec(path);
    // GET too: Vercel Cron calls with GET and `Authorization: Bearer $CRON_SECRET`.
    if (tick && (method === "POST" || method === "GET")) {
      const secret = broker.cronSecret;
      if (!secret) throw new IsletError("not_found", `no route ${method} /internal/tick/{job}: set ${broker.config.background.cronSecretEnv} to enable ticks`);
      if (!secretMatches(req.headers.authorization, secret)) throw new IsletError("unauthorized", "invalid tick secret");
      return sendJson(res, 200, await broker.jobs.tick(decodeSegment(tick[1]!)));
    }
    if (method === "POST" && path === "/v1/internal/activity") {
      // The operator's gateway (the deployment's secret), or a registered one (its own token, its own environments).
      const registered = /^Bearer\s+islw_/i.test(req.headers.authorization ?? "") ? await broker.gateways.byToken(req.headers.authorization) : undefined;
      if (!registered && !secretMatches(req.headers.authorization, broker.config.gatewaySecret)) throw new IsletError("unauthorized", "invalid gateway secret");
      const body = (await readJson(req)) as { envIds?: unknown };
      const envIds = Array.isArray(body.envIds) ? body.envIds.filter((id): id is string => typeof id === "string") : [];
      if (registered) await broker.recordGatewayActivity(registered.id, envIds);
      else await broker.recordActivity(envIds);
      return sendJson(res, 200, { ok: true });
    }
    // Gateways ask every few seconds whose access was taken away, to cut their tunnels and refuse their tokens.
    if (method === "GET" && path === "/v1/internal/revocations") {
      const registered = /^Bearer\s+islw_/i.test(req.headers.authorization ?? "") ? await broker.gateways.byToken(req.headers.authorization) : undefined;
      if (!registered && !secretMatches(req.headers.authorization, broker.config.gatewaySecret)) throw new IsletError("unauthorized", "invalid gateway secret");
      return sendJson(res, 200, await broker.revocations(url.searchParams.get("after") ?? undefined, registered?.id));
    }
    // A registered gateway starting up: who it is and whose keys to trust.
    if (method === "GET" && path === "/v1/gateway/self") return sendJson(res, 200, await broker.gateways.self(req.headers.authorization));
    // An agent: enrolling with its one-time token, then everything else with its own credential.
    if (method === "POST" && path === "/v1/agent/enroll") return sendJson(res, 201, await broker.agents.enroll(await readJson(req)));
    if (method === "POST" && (path === "/v1/agent/register" || path === "/v1/agent/poll" || path === "/v1/agent/credential:rotate" || AGENT_RESULT_ROUTE.test(path))) {
      const agent = await broker.agents.authenticate(req.headers.authorization);
      if (path === "/v1/agent/register") return sendJson(res, 200, await broker.agents.register(agent, await readJson(req)));
      if (path === "/v1/agent/credential:rotate") return sendJson(res, 200, await broker.agents.rotate(agent));
      if (path === "/v1/agent/poll") {
        const body = await readJson(req);
        // A poll the agent gave up on (its connection closed) stops waiting.
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        // A replica shutting down answers a held poll at once; the agent's next poll reaches another replica.
        if (options.drain) {
          const drained = () => gone.abort();
          if (options.drain.aborted) gone.abort();
          else options.drain.addEventListener("abort", drained, { once: true });
          res.once("close", () => options.drain?.removeEventListener("abort", drained));
        }
        const polled = await broker.agents.poll(agent, body, gone.signal);
        // The agent's gateway's revocations ride on the poll, so the gateway does not ask every few seconds itself.
        const wanted = (body as { revocations?: { after?: string } } | null)?.revocations;
        const revocations = wanted && agent.gatewayId ? await broker.revocations(wanted.after, agent.gatewayId) : undefined;
        if (revocations) await broker.revocationsServed(revocations);
        return sendJson(res, 200, revocations ? { ...polled, revocations } : polled, { "cache-control": "no-store" });
      }
      return sendJson(res, 200, await broker.agents.result(agent, decodeSegment(AGENT_RESULT_ROUTE.exec(path)![1]!), await readJson(req, AGENT_RESULT_LIMIT)));
    }
    if (method === "POST" && AGENT_SNAPSHOT_PATHS.includes(path)) {
      const agent = await broker.agents.authenticate(req.headers.authorization);
      const body = await readJson(req);
      if (path === "/v1/agent/snapshots:begin") return sendJson(res, 200, await broker.snapshots.agentBegin(agent, body), { "cache-control": "no-store" });
      if (path === "/v1/agent/snapshots") return sendJson(res, 201, await broker.snapshots.agentRecord(agent, body));
      if (path === "/v1/agent/snapshots:restored") return (await broker.snapshots.agentRestored(agent, body), sendJson(res, 200, {}));
      const restoring = await broker.snapshots.agentRestore(agent, body).catch((error: unknown) => {
        if (!(error instanceof RestoreGone)) throw error;
        sendJson(res, 410, { error: { ...error.toBody(), message: redactSecrets(error.message) } }, { "cache-control": "no-store" });
        return null;
      });
      if (restoring) return sendJson(res, 200, restoring, { "cache-control": "no-store" });
      return;
    }
    // The operator's own standalone gateway, without telemetry.hashKey, takes the deployment's telemetry key from
    // here so its pseudonyms match the broker's. Never a registered gateway: their owners are not the operator.
    if (method === "GET" && path === "/v1/internal/telemetry-key") {
      if (!secretMatches(req.headers.authorization, broker.config.gatewaySecret)) throw new IsletError("unauthorized", "invalid gateway secret");
      return sendJson(res, 200, { key: (broker.telemetryKey ?? telemetryKey()).toString("base64url") });
    }
    if (method === "POST" && path === "/v1/internal/preview-links") {
      if (!secretMatches(req.headers.authorization, broker.config.gatewaySecret)) throw new IsletError("unauthorized", "invalid gateway secret");
      return sendJson(res, 200, await broker.redeemPreviewLink(await readJson(req)));
    }
    if (method === "POST" && path === BILLING_WEBHOOK_PATH) {
      // Mounted only with a payment provider (cloud mode): otherwise there is no such route.
      if (!broker.billing || broker.billing.payments === "none") throw new IsletError("not_found", `no route ${method} ${path}`);
      const body = await readBody(req, BILLING_WEBHOOK_LIMIT);
      return sendJson(res, 200, await broker.billing.webhook("paddle", req.headers, body));
    }
    if (method === "GET" && path === BILLING_PAY_PATH) {
      if (!broker.billing || broker.billing.payments === "none") throw new IsletError("not_found", `no route ${method} ${path}`);
      const page = broker.billing.payPage();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": page.csp, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      return void res.end(page.html);
    }
    if (method === "GET" && path === "/v1/environment/credentials") return sendJson(res, 200, await broker.environmentCredentials(req.headers.authorization));
    // Environment networks and workload identity: the environment's own credential, never a user's.
    if (method === "GET" && path === "/v1/environment/network") return sendJson(res, 200, await broker.environmentNetwork(req.headers.authorization), { "cache-control": "no-store" });
    if (method === "PUT" && path === "/v1/environment/network") return sendJson(res, 200, await broker.joinEnvironmentNetwork(req.headers.authorization, await readJson(req)));
    if (method === "POST" && path === "/v1/environment/network/paths") return sendJson(res, 200, await broker.reportEnvironmentPaths(req.headers.authorization, await readJson(req)));
    if (method === "POST" && path === "/v1/environment/identity-token") return sendJson(res, 200, await broker.environmentIdentityToken(req.headers.authorization, await readJson(req)), { "cache-control": "no-store" });
    if (path === "/v1/environment/snapshot") {
      // The environment's own credential, like forge-tokens: never a user's.
      if (method === "PUT") {
        const body = await readBody(req, broker.snapshots.maxBytes);
        return sendJson(res, 201, await broker.snapshots.upload(req.headers.authorization, url.searchParams.get("reason") ?? "manual", body));
      }
      if (method === "GET") {
        const archive = await broker.snapshots.restoreFor(req.headers.authorization).catch((error: unknown) => {
          if (!(error instanceof RestoreGone)) throw error;
          sendJson(res, 410, { error: { ...error.toBody(), message: redactSecrets(error.message) } }, { "cache-control": "no-store" });
          return null;
        });
        if (archive === null) return;
        if (!archive) return (res.writeHead(204, { "cache-control": "no-store" }), void res.end());
        res.writeHead(200, { "content-type": "application/gzip", ...(archive.size === undefined ? {} : { "content-length": String(archive.size) }), "cache-control": "no-store" });
        // As it is read (review 6a N9): the broker holds the streams' buffers, not the archive. A store that fails
        // partway cuts the answer short, which the environment's restore sees as a broken archive, and nothing is
        // recorded. The last chunk is held back until the store's stream has ended and the restore is recorded as
        // served: with content-length set, the environment has its archive at its last byte, not at the answer's
        // end, so an upload it makes right after must find the restore already recorded.
        let held: Buffer | undefined;
        const holdLast = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            const previous = held;
            held = chunk;
            done(null, previous);
          },
          flush(done) {
            void archive.served().catch(() => undefined).then(() => done(null, held));
          },
        });
        return void pipeline(archive.body, holdLast, res, () => undefined);
      }
    }
    const appRoute = APP_ROUTE.exec(path);
    if (appRoute && !appRoute[1]) {
      const { env, zones } = await broker.environmentZones(req.headers.authorization);
      return appRoutes(zones, env, appRoute[2]!, appRoute[3], appRoute[4], `env:${env.envId}`);
    }
    if (path === "/v1/environment/zones:kinds" && method === "GET") {
      const { env, zones } = await broker.environmentZones(req.headers.authorization);
      return sendJson(res, 200, { items: await zones.kinds(env) });
    }
    const envZone = ENV_ZONE_ROUTE.exec(path);
    if (envZone) {
      const { env, zones } = await broker.environmentZones(req.headers.authorization);
      const [, zoneId, verb, credentials] = envZone;
      if (!zoneId && method === "GET") return sendJson(res, 200, { items: await zones.list(env) });
      if (!zoneId && method === "POST") return sendJson(res, 201, await zones.request(env, await readJson(req)));
      if (zoneId && credentials && method === "GET") return sendJson(res, 200, await zones.credentials(env, zoneId));
      if (zoneId && verb === "resize" && method === "POST") return sendJson(res, 200, await zones.resize(env, zoneId, await readJson(req)));
      if (zoneId && verb === "extend" && method === "POST") return sendJson(res, 200, await zones.extend(env, zoneId, await readJson(req)));
      if (zoneId && verb === "touch" && method === "POST") return sendJson(res, 200, await zones.touch(env, zoneId, await readJson(req)));
      if (zoneId && !verb && !credentials && method === "GET") {
        // `?wait=25&state=pending`: answer once the zone is no longer in that state, or after `wait` seconds.
        const query = requestUrl(req).searchParams;
        const wait = Math.min(Number(query.get("wait") ?? 0) || 0, 30) * 1000;
        const from = query.get("state");
        let zone = await zones.get(env, zoneId);
        const deadline = Date.now() + wait;
        while (from && zone.state === from && Date.now() < deadline && !req.destroyed) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(options.eventPollMs ?? 1000, 1000)));
          zone = await zones.get(env, zoneId);
        }
        return sendJson(res, 200, zone);
      }
      if (zoneId && !verb && !credentials && method === "DELETE") return sendJson(res, 200, await zones.release(env, zoneId, `env:${env.envId}`, "released by its environment"));
    }
    if (method === "GET" && path === "/v1/environment/forge-tokens") {
      return sendJson(res, 200, { items: await broker.environmentForgeTokens(req.headers.authorization) });
    }
    if (method === "GET" && path === OAUTH_CALLBACK_PATH) {
      // A top-level redirect from the forge: no bearer token, so the state and this browser's cookie identify the flow.
      const location = await broker.forges.callback(url.searchParams, cookies(req, oauthCookieName(broker.config.publicUrl)));
      res.writeHead(302, { location, "cache-control": "no-store", "set-cookie": flowCookie(broker, "oauth", undefined) });
      res.end();
      return;
    }
    if (method === "POST" && path === "/v1/auth/login") {
      const body = await readJson(req);
      addSecrets([(body as { password?: unknown } | null)?.password as string | undefined]);
      return sendJson(res, 200, await broker.accounts.login(body, clientAddress(req, broker.config.trustedProxyHops)));
    }
    if (method === "GET" && path === "/v1/auth/providers") return sendJson(res, 200, { items: broker.accounts.providers() });
    if (method === "POST" && path === "/v1/auth/session") {
      sameOriginOnly(req, broker);
      const body = await readJson(req);
      addSecrets([(body as { password?: unknown } | null)?.password as string | undefined]);
      return sendSession(res, broker, await broker.accounts.consoleLogin(body, clientAddress(req, broker.config.trustedProxyHops)));
    }
    if (method === "POST" && path === "/v1/auth/invites:accept") {
      sameOriginOnly(req, broker);
      const body = (await readJson(req)) as { password?: unknown; token?: unknown } | null;
      addSecrets([body?.password as string | undefined, body?.token as string | undefined]);
      return sendSession(res, broker, await broker.accounts.acceptInvite(body));
    }
    const oidcStart = OIDC_START_ROUTE.exec(path);
    if (method === "GET" && oidcStart) {
      const remember = ["1", "true"].includes(url.searchParams.get("remember") ?? "");
      // A sign-in belongs to the host the browser is on, when that is one of this deployment's own; from any other
      // host it starts again on publicUrl, so the state, the flow cookie and the callback all name one host.
      const here = requestOrigin(req, broker);
      const origin = broker.accounts.signInOrigin(here);
      if (here !== undefined && here !== origin && broker.config.auth.authjs?.selfOrigins.length) {
        res.writeHead(302, { location: `${origin}${path}${url.search}`, "cache-control": "no-store" });
        return void res.end();
      }
      const { location, browserNonce } = await broker.accounts.oidcStart(decodeSegment(oidcStart[1]!), url.searchParams.get("return"), remember, here);
      res.writeHead(302, { location, "cache-control": "no-store", "set-cookie": flowCookie(broker, "oidc", browserNonce) });
      return void res.end();
    }
    const authjsCallback = AUTHJS_CALLBACK_ROUTE.exec(path);
    if (method === "GET" && (path === OIDC_CALLBACK_PATH || authjsCallback)) {
      if (authjsCallback ? !broker.config.auth.authjs : broker.config.auth.authjs) throw new IsletError("not_found", `no route ${method} ${path}`);
      // A top-level redirect from the identity provider: the state and this browser's flow cookie identify it.
      const clearFlow = flowCookie(broker, "oidc", undefined);
      try {
        const provider = authjsCallback ? decodeSegment(authjsCallback[1]!) : undefined;
        // The redirect proxy: a sign-in another deployment started goes back there, its query as it came.
        const forward = provider ? broker.accounts.authjsForward(provider, url.searchParams, url.search, requestOrigin(req, broker)) : undefined;
        if (forward) {
          res.writeHead(302, { location: forward, "cache-control": "no-store", "referrer-policy": "no-referrer" });
          return void res.end();
        }
        // Two flow cookies: one was set by someone else (another path, or a sibling host on plain http), and which
        // is this browser's own cannot be told, so neither is taken.
        const flows = cookies(req, oidcCookieName(broker.config.publicUrl));
        if (flows.length > 1) throw new IsletError("unauthorized", "the sign-in did not complete: this browser sent more than one sign-in cookie, so which flow is its own cannot be told; sign in again");
        const signedIn = await broker.accounts.oidcCallback(url.searchParams, flows[0], provider, requestOrigin(req, broker));
        addSecrets([signedIn.token]);
        res.writeHead(302, { location: signedIn.returnTo, "cache-control": "no-store", "set-cookie": [clearFlow, sessionCookie(broker, signedIn)] });
      } catch (cause) {
        // The console's sign-in page says what failed; the message is the broker's own, never the provider's text.
        const error = IsletError.wrap(cause);
        (res as WithCode)[ERROR_CODE] = error.code;
        res.writeHead(302, { location: `/?signin_error=${encodeURIComponent(redactSecrets(error.message))}`, "cache-control": "no-store", "set-cookie": clearFlow });
      }
      return void res.end();
    }

    // Every route route-auth.ts does not call `signed-in` was answered above, before asking who is calling.
    const template = routeTemplate(path);
    const who = routeAuth(`${method} ${template}`);
    if (who !== "signed-in") throw new IsletError("internal", `${method} ${template} is ${who} in route-auth.ts, but the router has no answer for it before sign-in`);
    // The console's session cookie stands in for a bearer token, only when there is none and only for an `islc_`
    // console session; a console session is never taken as a bearer token (accounts.ts, CONSOLE_SESSION_PREFIX).
    const fromCookie = req.headers.authorization ? undefined : cookie(req, sessionCookieName(broker.config.publicUrl));
    const cookieSession = fromCookie?.startsWith(CONSOLE_SESSION_PREFIX) ? fromCookie : undefined;
    const authorization = req.headers.authorization ?? (cookieSession ? `Bearer ${cookieSession}` : undefined);
    // The caller's own token is a secret of this request: redacted from everything it causes, its own error response included.
    addSecrets([/^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1]]);
    const user: Principal = cookieSession ? await broker.accounts.cookieSession(cookieSession) : await broker.accounts.authenticate(authorization);
    // A cookie is sent by the browser whoever made the request: anything that changes state needs the session's CSRF token too.
    if (cookieSession && !SAFE_METHODS.has(method)) {
      const header = req.headers["x-islet-csrf"];
      broker.accounts.checkCsrf(cookieSession, typeof header === "string" ? header : undefined);
    }
    // An API token does only what its scopes allow, here, before any route runs: a route nobody listed needs `admin`.
    requireScope(user, requiredScope(method, template), `${method} ${template}`);
    // Every audit entry this request causes names the token that acted.
    return actingAs(user.tokenId, async () => {
      // Telemetry carries a pseudonym of the id, never the id, name, email or User-Agent, not even inside an error message.
      addContext({ user_id: user.id });
      addPersonal([user.id, user.name, user.email, ...(user.name ? user.name.split(/\s+/) : [])]);
      const { accounts, providers, templates, images } = broker;
      if (method === "POST" && path === "/v1/auth/logout") return (await accounts.logout(user, authorization), sendJson(res, 200, {}));
      if (path === "/v1/auth/session") {
        const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1] ?? "";
        if (method === "GET") return sendJson(res, 200, accounts.consoleSession(user, token));
        if (method === "DELETE") return (await accounts.logout(user, authorization), sendJson(res, 200, {}, { "set-cookie": sessionCookie(broker, undefined) }));
      }
      if (method === "POST" && path === "/v1/auth/invites") return sendJson(res, 201, await accounts.createInvite(user, await readJson(req)));
      if (method === "PUT" && path === "/v1/me/password") {
        const body = (await readJson(req)) as { current?: unknown; password?: unknown } | null;
        addSecrets([body?.current as string | undefined, body?.password as string | undefined]);
        return (await accounts.changePassword(user, body, cookieSession ?? /^Bearer\s+(isls_\S+)$/i.exec(authorization ?? "")?.[1], clientAddress(req, broker.config.trustedProxyHops)), sendJson(res, 200, {}));
      }
      if (method === "GET" && path === "/v1/me") {
      const orgs = [...(await broker.orgs.memberships(user.id))].map(([slug, role]) => ({ slug, role }));
      return sendJson(res, 200, { ...accounts.me(user), ...(orgs.length ? { orgs } : {}) });
    }
    if (path === "/v1/currency" && method === "GET") {
      const org = new URL(req.url ?? "/", "http://broker").searchParams.get("org");
      return sendJson(res, 200, await broker.currencies.view(user, org || undefined));
    }
    if (path === "/v1/me/currency" && method === "PUT") return sendJson(res, 200, await broker.currencies.putUser(user, await readJson(req)));
    if (path === "/v1/me/retention") {
      if (method === "GET") return sendJson(res, 200, await broker.retention.view(user.id));
      if (method === "PUT") return sendJson(res, 200, await broker.retention.put(user.id, user.id, await readJson(req)));
    }
    if (path === "/v1/agents" && method === "GET") return sendJson(res, 200, { items: await broker.agents.list(user) });
    if (path === "/v1/agents/enrollments" && method === "POST") return sendJson(res, 201, await broker.agents.createEnrollment(user, await readJson(req)));
    const agentRoute = AGENT_ROUTE.exec(path);
    if (agentRoute) {
      const id = decodeSegment(agentRoute[1]!);
      if (method === "GET") return sendJson(res, 200, await broker.agents.get(user, id));
      if (method === "DELETE") return (await broker.agents.revoke(user, id), sendJson(res, 200, {}));
    }
    if (path === "/v1/gateways") {
      if (method === "GET") return sendJson(res, 200, { items: await broker.gateways.list(user) });
      if (method === "POST") return sendJson(res, 201, await broker.gateways.create(user, await readJson(req)));
    }
    const gw = GATEWAY_ROUTE.exec(path);
    if (gw) {
      const id = decodeSegment(gw[1]!);
      if (gw[2] === "check" && method === "POST") return sendJson(res, 200, await broker.gateways.check(user, id));
      if (!gw[2] && method === "DELETE") return (await broker.gateways.delete(user, id), sendJson(res, 200, {}));
    }
    if (path === "/v1/orgs") {
      if (method === "GET") return sendJson(res, 200, { items: await broker.orgs.list(user) });
      if (method === "POST") return sendJson(res, 201, await broker.orgs.create(user, await readJson(req)));
    }
    const billingAdmin = BILLING_ADMIN_ROUTE.exec(path);
    if (billingAdmin || path === BILLING_CONFLICTS_PATH) {
      // With a payment provider only: in the beta, and self-hosted, there is no such route.
      if (!broker.billing || broker.billing.payments === "none") throw new IsletError("not_found", `no route ${method} ${path}`);
      const [, conflict, subscription] = billingAdmin ?? [];
      if (path === BILLING_CONFLICTS_PATH && method === "GET") return sendJson(res, 200, { items: await broker.billing.conflicts(user, url.searchParams.get("all") === "true") });
      if (conflict !== undefined && method === "POST") return sendJson(res, 200, await broker.billing.resolveConflict(user, decodeSegment(conflict)));
      if (subscription !== undefined && method === "POST") return sendJson(res, 200, await broker.billing.bind(user, decodeSegment(subscription), await readJson(req)));
    }
    const billing = BILLING_ROUTE.exec(path);
    if (billing) {
      // Cloud mode only: a self-hosted broker has no billing, and no route here.
      if (!broker.billing) throw new IsletError("not_found", `no route ${method} ${path}: billing exists only on the hosted service (cloud mode)`);
      const [, slugRaw, verb, invoices, invoiceRaw] = billing;
      const slug = decodeSegment(slugRaw!);
      if (!verb && !invoices && method === "GET") return sendJson(res, 200, await broker.billing.view(user, slug));
      if (verb === "checkout" && method === "POST") return sendJson(res, 200, await broker.billing.checkout(user, slug, await readJson(req)));
      if (verb === "portal" && method === "POST") return sendJson(res, 200, await broker.billing.portal(user, slug));
      if (invoices && !invoiceRaw && method === "GET") return sendJson(res, 200, { items: await broker.billing.invoices(user, slug) });
      if (invoices && invoiceRaw && method === "GET") return sendJson(res, 200, await broker.billing.invoice(user, slug, decodeSegment(invoiceRaw)));
    }
    const org = ORG_ROUTE.exec(path);
    if (org) {
      const [, slugRaw, members, memberRaw] = org;
      const slug = decodeSegment(slugRaw!);
      if (members === "retention" && !memberRaw) {
        // Its members read it; its admins choose it.
        if (method === "GET") return (await broker.orgs.require(user, slug), sendJson(res, 200, await broker.retention.view(orgOwner(slug))));
        if (method === "PUT") return (await broker.orgs.require(user, slug, "admin"), sendJson(res, 200, await broker.retention.put(user.id, orgOwner(slug), await readJson(req))));
      }
      // Its admins choose the currency its members see its amounts in (GET /v1/currency?org= reads it).
      if (members === "currency" && !memberRaw && method === "PUT") return sendJson(res, 200, await broker.currencies.putOrg(user, slug, await readJson(req)));
      if (!members && method === "GET") return sendJson(res, 200, await broker.orgs.get(user, slug));
      if (!members && method === "PATCH") return sendJson(res, 200, await broker.orgs.rename(user, slug, await readJson(req)));
      if (!members && method === "DELETE") return (await broker.orgs.delete(user, slug), sendJson(res, 200, {}));
      if (members === "members" && !memberRaw && method === "POST") return sendJson(res, 200, await broker.orgs.putMember(user, slug, await readJson(req)));
      if (members === "members" && memberRaw && method === "DELETE") return (await broker.orgs.removeMember(user, slug, decodeSegment(memberRaw)), sendJson(res, 200, {}));
    }
      if (path === "/v1/me/tokens") {
        if (method === "GET") return sendJson(res, 200, { items: await accounts.listTokens(user) });
        if (method === "POST") return sendJson(res, 201, await accounts.createToken(user, await readJson(req)));
      }
      const token = TOKEN_ROUTE.exec(path);
      if (token && method === "DELETE") return (await accounts.deleteToken(user, decodeSegment(token[1]!)), sendJson(res, 200, {}));

      if (method === "GET" && path === "/v1/forges") return sendJson(res, 200, { items: await broker.forges.list(user) });
      const forge = FORGE_ROUTE.exec(path);
      if (forge) {
        const host = decodeSegment(forge[1]!);
        if (method === "POST" && forge[2] === "/oauth:start") {
          const { authorizeUrl, browserNonce } = await broker.forges.startOAuth(user, host);
          return sendJson(res, 200, { authorizeUrl }, { "set-cookie": flowCookie(broker, "oauth", browserNonce) });
        }
        if (method === "PUT" && forge[2] === "/token") return sendJson(res, 200, await broker.forges.putToken(user, host, await readJson(req)));
        if (method === "DELETE" && !forge[2]) return (await broker.forges.disconnect(user, host), sendJson(res, 200, {}));
      }
      if (path === "/v1/artifactory") {
        if (method === "GET") return sendJson(res, 200, await broker.artifactory.view(user));
        if (method === "DELETE") return (await broker.artifactory.disconnect(user), sendJson(res, 200, {}));
      }
      if (method === "PUT" && path === "/v1/artifactory/token") return sendJson(res, 200, await broker.artifactory.putToken(user, await readJson(req)));
      if (method === "GET" && path === "/v1/artifactory/repositories") return sendJson(res, 200, { items: await broker.artifactory.repositories(user, url.searchParams.get("type") ?? undefined) });
      if (method === "GET" && path === "/v1/secrets") return sendJson(res, 200, { items: broker.secrets(user) });
      if (method === "GET" && path === "/v1/network-profiles") return sendJson(res, 200, { items: broker.networkProfiles() });
      if (method === "GET" && path === "/v1/storage-volumes") return sendJson(res, 200, { items: broker.storageVolumes(user) });
      if (method === "GET" && path === "/v1/environments/events") return streamAll(broker, user, req, res, options.eventPollMs, options.streamMaxMs, options.drain);
      if (method === "GET" && path === "/v1/zone-requests/events") return streamApprovals(broker, user, req, res, options.eventPollMs, options.streamMaxMs, options.drain);
      if (method === "POST" && path === "/v1/hello") return sendJson(res, 200, await broker.hello(user, await readJson(req)));
      if (method === "POST" && path === "/v1/specs:preview") return sendJson(res, 200, await broker.previewSpec(user, await readJson(req)));
      if (method === "POST" && path === "/v1/specs:check") return sendJson(res, 200, await broker.checkSpec(user, await readJson(req)));

      if (path === "/v1/templates") {
        if (method === "GET") return sendJson(res, 200, { items: await templates.list(user) });
        if (method === "POST") return sendJson(res, 201, await templates.create(user, await readJson(req)));
      }
      const template = TEMPLATE_ROUTE.exec(path);
      if (template) {
        const name = decodeSegment(template[1]!);
        if (method === "GET") return sendJson(res, 200, await templates.get(user, name));
        if (method === "PUT") return sendJson(res, 200, await templates.update(user, name, await readJson(req)));
        if (method === "DELETE") return (await templates.delete(user, name), sendJson(res, 200, {}));
      }
      if (method === "GET" && path === "/v1/catalog/templates") return sendJson(res, 200, await templates.catalog(user, Object.fromEntries(url.searchParams)));
      const listed = CATALOG_ROUTE.exec(path);
      if (listed) {
        const [author, name] = [decodeSegment(listed[1]!), decodeSegment(listed[2]!)];
        if (method === "GET" && !listed[3]) return sendJson(res, 200, await templates.getPublic(user, author, name));
        if (method === "POST" && listed[3]) return sendJson(res, 201, await templates.copy(user, author, name, await readJson(req)));
      }

      if (path === "/v1/images") {
        if (method === "GET") return sendJson(res, 200, { items: await images.list(user) });
        if (method === "POST") return sendJson(res, 201, await images.create(user, await readJson(req)));
      }
      const image = IMAGE_ROUTE.exec(path);
      if (image && method === "DELETE") return (await images.delete(user, decodeSegment(image[1]!)), sendJson(res, 200, {}));

      if (method === "GET" && path === "/v1/provider-kinds") return sendJson(res, 200, { items: providers.kinds(user) });
      // Snapshot stores and what snapshots take (stores.ts).
      // Under agent-only custody a bucket's keys are an agent's to hold: none is taken here, nor changed.
      if (broker.custody === "agent-only" && ((path === "/v1/stores" && method === "POST") || path === "/v1/stores:test" || (STORE_ROUTE.test(path) && method === "PATCH"))) {
        throw new IsletError("policy_denied", AGENT_ONLY_CUSTODY);
      }
      if (path === "/v1/stores") {
        if (method === "GET") return sendJson(res, 200, { items: await broker.stores.list(user) });
        if (method === "POST") return sendJson(res, 201, await broker.stores.create(user, await readJson(req)));
      }
      if (method === "POST" && path === "/v1/stores:test") return sendJson(res, 200, await broker.stores.test(user, await readJson(req)));
      const storeRoute = STORE_ROUTE.exec(path);
      if (storeRoute && method === "DELETE") return (await broker.stores.delete(user, decodeSegment(storeRoute[1]!), url.searchParams.get("org") ?? undefined), sendJson(res, 200, {}));
      if (storeRoute && method === "PATCH") return sendJson(res, 200, await broker.stores.update(user, decodeSegment(storeRoute[1]!), url.searchParams.get("org") ?? undefined, await readJson(req)));
      if (method === "GET" && path === "/v1/storage") {
        const query = (name: string) => url.searchParams.get(name) ?? undefined;
        return sendJson(res, 200, await broker.stores.usage(user, { sort: query("sort"), limit: query("limit"), cursor: query("cursor") }));
      }
      if (path === "/v1/providers") {
        if (method === "GET") return sendJson(res, 200, { items: await providers.list(user) });
        if (method === "POST") return sendJson(res, 201, await providers.create(user, await readJson(req)));
      }
      if (method === "POST" && path === "/v1/providers:test") return sendJson(res, 200, await providers.testInput(user, await readJson(req)));
      const provider = PROVIDER_ROUTE.exec(path);
      if (provider) {
        const name = decodeSegment(provider[1]!);
        if (method === "POST" && provider[2] === ":test") return sendJson(res, 200, await providers.test(user, name, await readJson(req)));
        if (method === "POST" && provider[2] === ":check") return sendJson(res, 200, { probe: (await providers.check(user, name)) ?? null });
        if (method === "GET" && !provider[2]) return sendJson(res, 200, await providers.get(user, name));
        if (method === "PUT" && !provider[2]) return sendJson(res, 200, await providers.update(user, name, await readJson(req)));
        if (method === "DELETE" && !provider[2]) return (await providers.delete(user, name), sendJson(res, 200, {}));
      }

      if (method === "GET" && path === "/v1/environments:resumable") return sendJson(res, 200, { items: await broker.resumable(user) });
      if (path === "/v1/environments") {
        if (method === "POST") {
          const body = await readJson(req);
          const out = await broker.bounded(user, { operation: "create", body: (body ?? {}) as Record<string, unknown> }, async (op) => (await broker.withCost([await broker.create(user, op.operation === "create" ? op.body : body)]))[0]);
          return answerBounded(res, 202, out);
        }
        if (method === "GET") {
          // `label` and `state` may each be repeated; `state` also takes commas.
          const states = url.searchParams.getAll("state").join(",");
          const query = { ...Object.fromEntries(url.searchParams), label: url.searchParams.getAll("label"), ...(states ? { state: states } : {}) };
          const page = await broker.list(user, query);
          return sendJson(res, 200, { ...page, items: await broker.withCost(page.items) });
        }
      }
      if (method === "GET" && path === "/v1/costs") {
        const q = (name: string) => url.searchParams.get(name) ?? undefined;
        return sendJson(res, 200, await broker.costs.report(user, { owner: q("owner"), org: q("org"), month: q("month") }));
      }
      if (method === "GET" && path === "/v1/budgets") return sendJson(res, 200, { items: await broker.costs.list(user, user.admin ? new Map() : await broker.orgs.memberships(user.id)) });
      const budget = BUDGET_ROUTE.exec(path);
      if (budget) {
        const [kind, subject] = [decodeSegment(budget[1]!), decodeSegment(budget[2]!)];
        if (method === "PUT") return sendJson(res, 200, await broker.costs.put(user, kind, subject, await readJson(req)));
        if (method === "DELETE") return (await broker.costs.remove(user, kind, subject), sendJson(res, 200, {}));
      }
      if (path === "/v1/me/overrides") {
        if (method === "GET") return sendJson(res, 200, await broker.getOverrides(user));
        if (method === "PUT") return sendJson(res, 200, await broker.putOverrides(user, await readJson(req)));
        if (method === "DELETE") return (await broker.deleteOverrides(user), sendJson(res, 200, {}));
      }
      if (method === "GET" && path === "/v1/me/credentials") return sendJson(res, 200, { items: (await broker.credentialNames(user)).map((name) => ({ name })) });
      const credential = CREDENTIAL_ROUTE.exec(path);
      if (credential) {
        const name = decodeSegment(credential[1]!);
        if (method === "PUT") return (await broker.putCredential(user, name, await readJson(req)), sendJson(res, 200, { name }));
        if (method === "DELETE") return (await broker.deleteCredential(user, name), sendJson(res, 200, { name }));
      }

      const env = ENV_ROUTE.exec(path);
      if (env) {
        // An envId, a name, or owner/name (its slash percent-encoded): the broker resolves it.
        const envId = decodeSegment(env[1]!);
        const [, , action, sub] = env;
        const events = sub === "events" ? sub : undefined;
        if (method === "GET" && sub === "snapshots") return sendJson(res, 200, { items: await broker.listSnapshots(user, envId) });
        if (method === "GET" && sub === "cost") return sendJson(res, 200, await broker.envCost(user, envId));
        if (method === "GET" && sub === "shares") return sendJson(res, 200, await broker.shares(user, envId));
        if (method === "POST" && sub === "shares") return sendJson(res, 200, await broker.share(user, envId, await readJson(req)));
        if (method === "POST" && sub === "snapshots") return sendJson(res, 201, await broker.saveSnapshot(user, envId, await readJson(req)));
        if (method === "POST" && action === "fork") {
          const body = await readJson(req);
          const dryRun = (body as { dryRun?: unknown } | undefined)?.dryRun === true;
          const fork = async (op: { body?: unknown }) => {
            const forked = await broker.fork(user, envId, op.body ?? body);
            return forked.environment ? { ...forked, environment: (await broker.withCost([forked.environment]))[0] } : forked;
          };
          if (dryRun) return sendJson(res, 200, await fork({}));
          return answerBounded(res, 202, await broker.bounded(user, { operation: "fork", ref: envId, body: (body ?? {}) as Record<string, unknown> }, (op) => fork(op as { body?: unknown })));
        }
        if (method === "POST" && action === "restore") return sendJson(res, 202, await broker.restoreSnapshot(user, envId, await readJson(req)));
        if (method === "POST" && (action === "resume" || action === "pause")) {
          const body = await readJson(req);
          const verb = action === "pause" ? broker.pause.bind(broker) : broker.resume.bind(broker);
          return answerBounded(res, 202, await broker.bounded(user, { operation: action, ref: envId, body }, async () => (await broker.withCost([await verb(user, envId, body)]))[0]));
        }
        if (method === "POST" && action === "connect") return sendJson(res, 200, await broker.connect(user, envId, await readJson(req)));
        if (method === "POST" && action === "run") return streamRun(broker, user, envId, await readJson(req), req, res);
        if (method === "POST" && action === "recreate") {
          const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
          return answerBounded(res, 202, await broker.bounded(user, { operation: "recreate", ref: envId, body }, (op) => broker.recreate(user, envId, (op as { body?: unknown }).body)));
        }
        if (method === "POST" && action === "move") {
          const body = await readJson(req);
          return answerBounded(res, 200, await broker.bounded(user, { operation: "move", ref: envId, body }, () => broker.move(user, envId, body)));
        }
      if (method === "POST" && action === "takeover") return sendJson(res, 200, await broker.takeover(user, envId));
        if (method === "GET" && events) return streamEvents(broker, user, envId, req, res, options.eventPollMs, options.streamMaxMs, options.drain);
        if (method === "GET" && !action) return sendJson(res, 200, (await broker.withCost([await broker.get(user, envId)]))[0]);
        if (method === "PATCH" && !action && !sub) return sendJson(res, 200, await broker.rename(user, envId, await readJson(req)));
        if (method === "DELETE" && !action) {
          const keepDisk = ["1", "true"].includes(url.searchParams.get("keepDisk") ?? "");
          const keepSnapshots = ["1", "true"].includes(url.searchParams.get("keepSnapshots") ?? "");
          return answerBounded(res, 200, await broker.bounded(user, { operation: "delete", ref: envId, keepDisk, keepSnapshots }, () => broker.delete(user, envId, keepDisk, keepSnapshots)));
        }
      }
      const share = SHARE_ROUTE.exec(path);
      if (share && method === "DELETE") return sendJson(res, 200, await broker.unshare(user, decodeSegment(share[1]!), decodeSegment(share[2]!)));
      const networkPort = NETWORK_PORT_ROUTE.exec(path);
      if (networkPort) {
        const envId = decodeSegment(networkPort[1]!);
        if (networkPort[2] === undefined && method === "GET") return sendJson(res, 200, await broker.listNetworkPorts(user, envId));
        if (networkPort[2] === undefined && method === "POST") return sendJson(res, 200, await broker.publishNetworkPort(user, envId, await readJson(req)));
        if (networkPort[2] !== undefined && method === "DELETE") return sendJson(res, 200, await broker.unpublishNetworkPort(user, envId, Number(networkPort[2]), requestUrl(req).searchParams.get("network") ?? undefined));
      }
      if (path === "/v1/networks" && method === "GET") return sendJson(res, 200, await broker.listNetworks(user));
      if (path === "/v1/networks" && method === "POST") return sendJson(res, 201, await broker.createNetwork(user, await readJson(req)));
      const network = NETWORK_ROUTE.exec(path);
      if (network) {
        const ref = decodeSegment(network[1]!);
        if (!network[2] && method === "GET") return sendJson(res, 200, await broker.getNetwork(user, ref));
        if (!network[2] && method === "DELETE") return (await broker.deleteNetwork(user, ref), sendJson(res, 200, {}));
        if (network[2] && !network[3] && method === "POST") return sendJson(res, 200, await broker.addNetworkMember(user, ref, await readJson(req)));
        if (network[2] && network[3] && method === "DELETE") return (await broker.removeNetworkMember(user, ref, decodeSegment(network[3])), sendJson(res, 200, {}));
      }
      const portRoute = PORT_ROUTE.exec(path);
      if (portRoute) {
        const envId = decodeSegment(portRoute[1]!);
        const port = portRoute[2] === undefined ? undefined : Number(portRoute[2]);
        const links = !!portRoute[3];
        if (port === undefined && method === "GET") return sendJson(res, 200, { items: await broker.listPorts(user, envId) });
        if (port === undefined && method === "POST") return sendJson(res, 200, await broker.exposePort(user, envId, await readJson(req)));
        if (port !== undefined && !links && method === "DELETE") return (await broker.closePort(user, envId, port), sendJson(res, 200, {}));
        if (port !== undefined && links && method === "POST") return sendJson(res, 201, await broker.createPortLink(user, envId, port, await readJson(req)));
        if (port !== undefined && links && method === "DELETE") return sendJson(res, 200, await broker.revokePortLinks(user, envId, port));
      }
      if (appRoute && appRoute[1]) {
        const env = await broker.zoneEnvForUser(user, decodeSegment(appRoute[1]), method !== "GET");
        return appRoutes(broker.zones, env, appRoute[2]!, appRoute[3], appRoute[4], user.id);
      }
      const userZone = USER_ZONE_ROUTE.exec(path);
      if (userZone) {
        const [, envId, zoneId, zoneAction] = userZone;
        if (!zoneId && method === "GET") return sendJson(res, 200, { items: await broker.listZones(user, decodeSegment(envId!)) });
        if (zoneId && !zoneAction && method === "DELETE") return sendJson(res, 200, await broker.releaseZone(user, decodeSegment(envId!), zoneId));
        if (zoneId && zoneAction && method === "POST") return sendJson(res, 200, await broker.zoneAction(user, decodeSegment(envId!), zoneId, zoneAction as "extend" | "touch", await readJson(req)));
      }
      const zoneRequest = ZONE_REQUEST_ROUTE.exec(path);
      if (zoneRequest) {
        const [, requestId, decision] = zoneRequest;
        if (!requestId && method === "GET") return sendJson(res, 200, await broker.zoneApprovals(user));
        if (requestId && method === "POST") return sendJson(res, 200, await broker.decideZoneRequest(user, decodeSegment(requestId), decision === "approve", await readJson(req)));
      }
      const snapshot = SNAPSHOT_ROUTE.exec(path);
      if (snapshot && method === "DELETE") return sendJson(res, 200, await broker.deleteSnapshot(user, decodeSegment(snapshot[1]!), { forget: url.searchParams.get("forget") === "true" }));
      if (path === "/v1/webhooks") {
        if (method === "GET") return sendJson(res, 200, { items: await broker.webhooks.list(user) });
        if (method === "POST") return sendJson(res, 201, await broker.webhooks.create(user, await readJson(req)));
      }
      const webhook = WEBHOOK_ROUTE.exec(path);
      if (webhook) {
        const [, rawId, verb, deliveries, deliveryId] = webhook;
        const id = decodeSegment(rawId!);
        if (verb === "test" && method === "POST") return sendJson(res, 200, await broker.webhooks.test(user, id));
        if (verb === "rotate" && method === "POST") return sendJson(res, 200, await broker.webhooks.rotate(user, id));
        if (deliveries && !deliveryId && method === "GET") return sendJson(res, 200, { items: await broker.webhooks.deliveries(user, id) });
        if (deliveries && deliveryId && method === "POST") return sendJson(res, 200, await broker.webhooks.redeliver(user, id, decodeSegment(deliveryId)));
        if (!verb && !deliveries && method === "GET") return sendJson(res, 200, await broker.webhooks.get(user, id));
        if (!verb && !deliveries && method === "PATCH") return sendJson(res, 200, await broker.webhooks.update(user, id, await readJson(req)));
        if (!verb && !deliveries && method === "DELETE") return (await broker.webhooks.delete(user, id), sendJson(res, 200, {}));
      }
      throw new IsletError("not_found", `no route ${method} ${path}`);
    });
  };

  const origins = broker.config.corsOrigins;
  const logger = options.logger ?? broker.logger;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Harnesses running in a browser call the broker cross-origin. Auth is a bearer token, never a cookie.
    const origin = req.headers.origin;
    if (origin && (origins.includes("*") || origins.includes(origin))) {
      res.setHeader("access-control-allow-origin", origins.includes("*") ? "*" : origin);
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          // Clients add tracing headers (traceparent, b3, …); with bearer auth and no cookies, allowing what is asked is safe.
          "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "authorization, content-type",
          "access-control-max-age": "600",
        });
        res.end();
        return;
      }
    }
    try {
      await route(req, res);
    } catch (cause) {
      fail(res, cause);
    }
  };

  /** The error response; after the headers have gone (an event stream), only the end of the response. */
  const fail = (res: ServerResponse, cause: unknown) => {
    const error = IsletError.wrap(cause);
    const retryAfter = (cause as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    const status = (cause as { statusOverride?: number }).statusOverride ?? error.httpStatus;
    (res as WithCode)[ERROR_CODE] = error.code;
    if (status >= 500) logger.error("Request failed", { code: error.code, error });
    if (res.headersSent) {
      res.end();
      return;
    }
    // The caller sees the names it chose in the message, but never a secret: the deployment's, or its own.
    const body = { ...error.toBody(), message: redactSecrets(error.message) };
    res.setHeader("x-islet-error-code", error.code);
    sendJson(res, status, { error: body }, typeof retryAfter === "number" ? { "retry-after": String(retryAfter) } : {});
  };

  /**
   * Every request is a server span (continuing the caller's traceparent) with a request id, logged on
   * completion by route template, never by raw path: names users chose appear in paths.
   */
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // A method is whatever the request line says: anything but a standard one is OTHER, so it never names a span.
      const method = HTTP_METHODS.has(req.method ?? "GET") ? (req.method ?? "GET") : "OTHER";
      const route = routeTemplate(requestUrl(req).pathname);
      const requestId = randomUUID();
      res.setHeader("x-request-id", requestId);
      const chosen = [...pathNames(requestUrl(req).pathname), typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined];
      const header = (name: string) => (typeof req.headers[name] === "string" ? (req.headers[name] as string) : undefined);
      // Only the traceparent: a client's tracestate is data it chose, and never travels on.
      const traceparent = header("traceparent");
      const caller = contextFromCarrier(traceparent ? { traceparent } : undefined);
      const started = performance.now();
      // Now, while the connection is there: by the time the response closes it may not be.
      const clientIp = clientAddress(req, broker.config.trustedProxyHops);
      // "close" fires for every response, including event streams the client hangs up on. An exception thrown in
      // an event handler is nobody's to catch, and would end the process: this one keeps its own.
      res.once(
        "close",
        guarded((error) => logger.error("Logging a request failed", { error }), () => {
          const code = (res as WithCode)[ERROR_CODE];
          if (route !== "ui") broker.metrics.httpDuration.record((performance.now() - started) / 1000, { route, method, status_class: statusClass(res.statusCode), code: code ?? "ok" });
          if (QUIET_ROUTES.has(route)) return;
          context.with(caller, () => withContext({ request_id: requestId }, () => logger.info("Request", { method, route, status: res.statusCode, ...(code ? { code } : {}), duration_ms: Math.round(performance.now() - started), client_ip: clientIp })));
        }),
      );
      await context.with(caller, () =>
        withContext({ request_id: requestId }, () => {
          // Ids are already out (pathNames); what is left is names, id-shaped or not.
          addPersonal(chosen, { idShaped: true });
          // Any path segment may be an environment's name (`/v1/environments/ml`), however short.
          addEnvironmentNames(chosen.filter((value): value is string => typeof value === "string"));
          // An event stream lives as long as the client watches: it gets no span, and its polls none either.
          return route.endsWith("/events")
            ? withoutTracing(() => handle(req, res))
            : withSpan(`${method} ${route}`, { kind: SpanKind.SERVER, attributes: { "http.request.method": method, "http.route": route, "islet.request_id": requestId } }, async (span) => {
                await handle(req, res);
                span.setAttribute("http.response.status_code", res.statusCode);
                const code = (res as WithCode)[ERROR_CODE];
                if (code) span.setAttribute("error.type", code);
              });
        }),
      );
    } catch (cause) {
      // Nothing a request does may take the process down.
      try {
        fail(res, cause);
      } catch {
        res.destroy();
      }
    }
  };
}

/**
 * Each environment a stream sends, with its cost so far, written in the order they came whatever each lookup
 * takes; without its cost if the ledger cannot be read just then.
 */
function costed(broker: Broker, write: (environment: Environment) => void): (environment: Environment) => void {
  let chain = Promise.resolve();
  return (environment) => {
    chain = chain.then(() => broker.withCost([environment]).then(([withCost]) => void write(withCost!), () => void write(environment)));
  };
}

async function streamEvents(broker: Broker, user: Principal, ref: string, req: IncomingMessage, res: ServerResponse, pollMs?: number, maxMs?: number, drain?: AbortSignal) {
  // A name resolves once: the stream follows that environment through a rename.
  const { envId } = await broker.get(user, ref);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  // The answer starts now, before the first event: a client (and a proxy) knows the stream is open.
  res.flushHeaders();
  const abort = new AbortController();
  req.on("close", () => abort.abort());
  res.on("close", () => abort.abort());
  streamDeadline(abort, res, maxMs, drain);
  // Clients that do not know `zones` events skip them: SSE consumers read only the events they name.
  await broker.watch(
    user,
    envId,
    costed(broker, (environment) => res.write(`event: status\ndata: ${JSON.stringify(environment)}\n\n`)),
    abort.signal,
    pollMs,
    (zones) => res.write(`event: zones\ndata: ${JSON.stringify({ items: zones })}\n\n`),
  );
  res.end();
}

async function streamApprovals(broker: Broker, user: Principal, req: IncomingMessage, res: ServerResponse, pollMs?: number, maxMs?: number, drain?: AbortSignal) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  // The answer starts now, before the first event: a client (and a proxy) knows the stream is open.
  res.flushHeaders();
  const abort = new AbortController();
  req.on("close", () => abort.abort());
  res.on("close", () => abort.abort());
  streamDeadline(abort, res, maxMs, drain);
  await broker.watchApprovals(user, (approvals) => res.write(`event: approvals\ndata: ${JSON.stringify(approvals)}\n\n`), abort.signal, pollMs);
  res.end();
}

async function streamAll(broker: Broker, user: Principal, req: IncomingMessage, res: ServerResponse, pollMs?: number, maxMs?: number, drain?: AbortSignal) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  // The answer starts now, before the first event: a client (and a proxy) knows the stream is open.
  res.flushHeaders();
  const abort = new AbortController();
  req.on("close", () => abort.abort());
  res.on("close", () => abort.abort());
  streamDeadline(abort, res, maxMs, drain);
  await broker.watchAll(user, costed(broker, (environment) => res.write(`event: status\ndata: ${JSON.stringify(environment)}\n\n`)), abort.signal, pollMs);
  res.end();
}

/**
 * An event handler that logs what it throws instead of throwing it: nothing catches an exception thrown in an
 * event handler, so it would end the process.
 */
export function guarded<A extends unknown[]>(onError: (error: unknown) => void, handler: (...args: A) => void): (...args: A) => void {
  return (...args) => {
    try {
      handler(...args);
    } catch (error) {
      try {
        onError(error);
      } catch {
        // A logger that throws has nowhere left to say so.
      }
    }
  };
}

export function listen(server: Server, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/**
 * WebSocket upgrades: only `/v1/environments/{id}:run`, authenticated and authorized as any request, then
 * joined to the environment's control runtime (`runUpgrade`). Logged once, by route template, like a request.
 */
export function createUpgradeHandler(broker: Broker, options: HttpOptions) {
  const logger = options.logger ?? broker.logger;
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const path = requestUrl(req).pathname;
    const route = routeTemplate(path);
    const match = ENV_ROUTE.exec(path);
    const requestId = randomUUID();
    const started = performance.now();
    const clientIp = clientAddress(req, broker.config.trustedProxyHops);
    socket.on("error", () => socket.destroy());
    void withContext({ request_id: requestId }, async () => {
      const chosen = pathNames(path);
      addPersonal(chosen, { idShaped: true });
      addEnvironmentNames(chosen);
      let status = 101;
      let code: string | undefined;
      try {
        if (!match || match[2] !== "run") throw new IsletError("not_found", "only POST /v1/environments/{id}:run takes a WebSocket upgrade");
        addSecrets([/^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1]]);
        const user = await broker.accounts.authenticate(req.headers.authorization);
        requireScope(user, requiredScope("GET", route), `GET ${route}`);
        addContext({ user_id: user.id });
        addPersonal([user.id, user.name, user.email, ...(user.name ? user.name.split(/\s+/) : [])]);
        await actingAs(user.tokenId, () => runUpgrade(broker, user, decodeSegment(match[1]!), req, socket, head));
      } catch (cause) {
        const error = IsletError.wrap(cause);
        status = error.httpStatus;
        code = error.code;
        if (status >= 500) logger.error("Request failed", { code, error });
        const body = JSON.stringify({ error: { ...error.toBody(), message: redactSecrets(error.message) } });
        socket.end(`HTTP/1.1 ${status} ${code}\r\ncontent-type: application/json\r\nx-islet-error-code: ${code}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      }
      broker.metrics.httpDuration.record((performance.now() - started) / 1000, { route, method: "GET", status_class: statusClass(status), code: code ?? "ok" });
      logger.info("Request", { method: "GET", route, status, ...(code ? { code } : {}), duration_ms: Math.round(performance.now() - started), client_ip: clientIp });
    }).catch((error: unknown) => logger.error("An upgrade failed after its answer", { error }));
  };
}

/** Requests each server is in the middle of, for a graceful close (drainServer). */
const inFlight = new WeakMap<Server, Set<ServerResponse>>();
/** Connections each server handed to its upgrade handler (an interactive :run), which closing the server leaves open. */
const upgraded = new WeakMap<Server, Set<Duplex>>();

/** Keeps the sockets `server` upgrades, so drainServer can end them; call before adding the upgrade handler. */
export function trackUpgrades(server: Server): void {
  const open = new Set<Duplex>();
  upgraded.set(server, open);
  server.on("upgrade", (_req: IncomingMessage, socket: Duplex) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  });
}

export function createBrokerServer(broker: Broker, options: HttpOptions): Server {
  const handler = createBrokerHandler(broker, options);
  const open = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    open.add(res);
    res.once("close", () => open.delete(res));
    // While draining, a kept-alive connection is told to close after this answer, so the client's next request
    // opens a new connection, which the load balancer sends elsewhere.
    if (options.drain?.aborted) res.setHeader("connection", "close");
    return handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end('{"error":{"code":"internal","message":"the request failed","retryable":true}}');
      else res.end();
    });
  });
  inFlight.set(server, open);
  trackUpgrades(server);
  server.on("upgrade", createUpgradeHandler(broker, options));
  return server;
}

/**
 * Closes a server gracefully: it stops accepting connections, closes idle kept-alive ones, waits up to `graceMs`
 * for the requests in flight to answer and the upgraded connections (trackUpgrades) to finish, and only then cuts
 * whatever is left. An upgraded connection is a tunnel of the client's own WebSocket frames, so it is ended with a
 * FIN (the client reconnects, as from the gateway) rather than a frame slipped between them, then destroyed.
 */
export async function drainServer(server: Server, graceMs: number): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const open = inFlight.get(server);
  const tunnels = upgraded.get(server);
  const deadline = Date.now() + graceMs;
  while ((open?.size || tunnels?.size) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    server.closeIdleConnections();
  }
  server.closeAllConnections();
  for (const socket of tunnels ?? []) socket.end();
  if (tunnels?.size) await new Promise((resolve) => setTimeout(resolve, 200));
  for (const socket of tunnels ?? []) socket.destroy();
  // A connection upgraded on a server nobody tracked keeps close() waiting: the listener is closed already, so
  // stop waiting after a moment rather than hang the shutdown.
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
}
