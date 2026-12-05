import { z } from "zod";
import { EnvironmentCost, Estimate } from "./cost.ts";
import { ForkPlan, SnapshotKind } from "./fork.ts";
import { Note, PauseDescriptor, PauseLevel } from "./pause.ts";
import { Placement, UnmetField } from "./placement.ts";
import { Endpoint, Labels, RuntimeRequest, State, Status } from "./provider.ts";
import { Spec } from "./spec.ts";

/** GET /.well-known/islet */
export const WellKnown = z.object({
  name: z.literal("islet"),
  instanceName: z.string(),
  protocols: z.array(z.string()),
  apiBase: z.string(),
  auth: z.object({
    /** "oidc" for real deployments, "token" for static bearer tokens (dev, single user). */
    kind: z.enum(["oidc", "token"]),
    issuer: z.string().optional(),
    clientId: z.string().optional(),
  }),
  /** `cloud` for the hosted service, `self-hosted` otherwise. */
  mode: z.enum(["self-hosted", "cloud"]).optional(),
  /** Cloud mode only: `none` while the hosted service is a free beta, else the payment provider. */
  billing: z.object({ payments: z.enum(["none", "paddle"]) }).optional(),
});
export type WellKnown = z.infer<typeof WellKnown>;

/** POST /v1/hello */
export const HelloRequest = z.object({
  client: z.object({ name: z.string(), version: z.string() }),
  protocols: z.array(z.string()).min(1),
  runtimes: z.array(z.string()).default([]),
});
export const HelloResponse = z.object({
  protocol: z.string(),
  user: z.object({ id: z.string(), name: z.string().optional() }),
  quotas: z.object({ running: z.number(), total: z.number(), used: z.object({ running: z.number(), total: z.number() }) }),
  /**
   * `hidden` runtimes (test runtimes like echo) stay requestable, but consoles don't offer them. `always` ones
   * (control) run in every environment; `default` ones run when nothing chooses runtimes; `root` ones start only
   * where the entrypoint is root. `size`: the bytes its own components add to an environment whose image lacks them.
   */
  runtimes: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      kind: z.enum(["ws", "ssh", "none"]),
      description: z.string().optional(),
      hidden: z.boolean().optional(),
      always: z.boolean().optional(),
      default: z.boolean().optional(),
      root: z.boolean().optional(),
      size: z.number().int().nonnegative().optional(),
      /** Runtimes it starts with it (t3-server: agents); their `size` is theirs, so a sum counts each once. */
      requires: z.array(z.string()).optional(),
    }),
  ),
});
export type HelloResponse = z.infer<typeof HelloResponse>;

/** GET /v1/templates */
export const Template = z.object({
  name: z.string(),
  description: z.string().optional(),
  spec: Spec,
});
export type Template = z.infer<typeof Template>;

/**
 * An environment's name: unique per owner among environments that are not deleted, addressed by others as
 * `owner/name`. Lowercase letters, digits and single hyphens, at most 39 characters, and never shaped like an
 * id (`env-…`, `snap-…`, `z-…`), so a name and an id cannot be confused.
 */
export const EnvironmentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}$/, "a name is 1 to 39 lowercase letters, digits and hyphens, starting with a letter or digit")
  .refine((name) => !name.includes("--"), "a name cannot contain --")
  .refine((name) => !name.endsWith("-"), "a name cannot end with -")
  .refine((name) => !/^(env|snap|z)-/.test(name), "a name cannot start with env-, snap- or z-, which is how ids start");
export type EnvironmentName = z.infer<typeof EnvironmentName>;

/** PATCH /v1/environments/{id}: rename. Share links use the envId, so they keep working. */
export const RenameEnvironmentRequest = z.object({ name: EnvironmentName });
export type RenameEnvironmentRequest = z.infer<typeof RenameEnvironmentRequest>;

/** POST /v1/environments */
export const CreateEnvironmentRequest = z.object({
  requestId: z.string().min(1).optional(),
  /** Unique among the caller's environments; without one the broker picks one like `brisk-otter`. */
  name: EnvironmentName.optional(),
  template: z.string().optional(),
  /** A spec supplied directly (e.g. a repo's devcontainer.json read by the harness). */
  spec: Spec.optional(),
  repo: z.object({ url: z.string(), ref: z.string().optional() }).optional(),
  /** Read the repo's own devcontainer file at `ref` (default true when `repo` is set). */
  useRepoConfig: z.boolean().optional(),
  /**
   * The runtimes to run, in place of what the template and repo choose. Empty (unlike `[]` in a spec, which is
   * control alone) chooses nothing: the template and repo decide, and the default set (`agents`) runs when neither
   * does. The control runtime always runs, so `["control"]` asks for nothing else.
   */
  runtimes: z.array(z.union([z.string(), RuntimeRequest])).default([]),
  labels: Labels.default({}),
  provider: z.string().optional(),
  /** A snapshot (from GET /v1/environments/{id}/snapshots) to restore into the new environment's fresh disk. */
  restoreFrom: z.string().optional(),
  /** Create it owned by this org (its slug), which the caller is a member of; others then address it as `slug/name`. */
  org: z.string().optional(),
  /**
   * With `restoreFrom` a snapshot of an org's environment: make it the caller's own rather than the org's. An
   * org's data stays in the org by default; taking it out needs that org's admin role (or its owner's).
   */
  personal: z.boolean().optional(),
});
export type CreateEnvironmentRequest = z.input<typeof CreateEnvironmentRequest>;

export const Environment = Status.extend({
  /** Always set: given at create, or picked by the broker. Others address it as `owner/name`. */
  name: z.string(),
  provider: z.string(),
  template: z.string().optional(),
  /** The repo it works on, when it has one: what people recognize it by. */
  repo: z.object({ url: z.string(), ref: z.string().optional() }).optional(),
  /** Its zones at a glance: live ones, and requests waiting for an approver. */
  zones: z.object({ live: z.number().int(), pending: z.number().int() }).optional(),
  /** Recently deleted environments only (`?deleted=1`). */
  deletedAt: z.string().optional(),
  /** The user who deleted it, or `system` (ttl, or the provider lost it). */
  deletedBy: z.string().optional(),
  deletedReason: z.enum(["user", "ttl", "gone"]).optional(),
  /**
   * The levels this environment can pause at: its provider's, plus `archive` when snapshots are on, with
   * the broker's notes for this environment. Clients build the pause menu from these alone.
   */
  pauseLevels: z.array(PauseDescriptor).default([]),
  /** What the caller may do with it: `owner`, or the role a share (or the org) gives. Clients offer only what it allows. */
  access: z.enum(["owner", "admin", "user", "viewer"]).optional(),
  /** The org that owns it, when an org does (`owner` is then the org's slug). */
  org: z.string().optional(),
  /** What it costs now and has cost so far (an estimate), when its provider or a rate card prices it. */
  cost: EnvironmentCost.optional(),
  /** Why nothing prices it, when nothing does: `its provider does not price environments`, `priced in USD; policy is EUR`. */
  unpriced: z.string().optional(),
  /** The agent its provider runs on, when it runs on one (docs/agent.md): offline means calls to it wait or fail. */
  agent: z.object({ id: z.string(), name: z.string(), online: z.boolean(), lastSeenAt: z.string().optional(), revoked: z.boolean().optional() }).optional(),
});
export type Environment = z.infer<typeof Environment>;

/**
 * A create, recreate, fork, pause, resume, delete or move the control plane answered (202) before the agent
 * running it was done, which a control plane with a bounded request time does (the hosted one). Send the same
 * request again after `retryAfterSeconds` (a create, recreate or fork with this `requestId`) to take the answer;
 * nobody coming back, the control plane finishes it on its own once the agent answers.
 */
export const PendingOperation = z.object({
  operation: z.enum(["create", "recreate", "fork", "pause", "resume", "delete", "move"]),
  requestId: z.string().optional(),
  retryAfterSeconds: z.number().int().positive(),
  message: z.string(),
});
export type PendingOperation = z.infer<typeof PendingOperation>;

/** The answer to a request still under way: the operation, and the environment as it is now when there is one. */
export const PendingAnswer = z.object({ pending: PendingOperation, environment: Environment.optional() });
export type PendingAnswer = z.infer<typeof PendingAnswer>;

/**
 * POST /v1/specs:check: resolve what a create would (template, repo, spec, runtimes) and check it against one
 * provider (`provider`) or every provider the caller can use, before anything is created. `islet spec`.
 */
export const SpecCheckRequest = CreateEnvironmentRequest.omit({ requestId: true, name: true, labels: true, restoreFrom: true });
export type SpecCheckRequest = z.input<typeof SpecCheckRequest>;

/** One provider's answer: whether it can meet the spec, what it cannot meet and why, and where it would place it. */
export const SpecCheckProvider = z.object({
  provider: z.string(),
  scope: z.enum(["shared", "user"]),
  ok: z.boolean(),
  unsupported: z.array(UnmetField).default([]),
  placement: Placement.optional(),
  /** The provider could not be asked (its backend is down): neither a yes nor a no. */
  error: z.string().optional(),
  /** What it would cost there, when the provider or a rate card prices it. */
  estimate: Estimate.optional(),
  /** Why it would not be priced there, when it runs it but nothing prices it. */
  unpriced: z.string().optional(),
  /** The provider a create that names none would use. */
  default: z.boolean().optional(),
});
export type SpecCheckProvider = z.infer<typeof SpecCheckProvider>;

export const SpecCheckResponse = z.object({
  /** The spec resolves and policy allows it; each provider's `ok` says whether that provider can run it. */
  ok: z.boolean(),
  error: z.object({ code: z.string(), message: z.string(), path: z.string().optional() }).optional(),
  resolved: z.record(z.string(), z.unknown()).optional(),
  specHash: z.string().optional(),
  /** About the spec as a whole: a provider's own region name, for one, makes it run only there. */
  notes: z.array(Note).default([]),
  providers: z.array(SpecCheckProvider).default([]),
});
export type SpecCheckResponse = z.infer<typeof SpecCheckResponse>;

/** POST /v1/environments/{id}:pause. Without `level`: policy's default, the provider's, then the cheapest that keeps the disk. */
export const PauseRequest = z.object({ level: PauseLevel.optional() });

/** POST /v1/environments/{id}:recreate. `requestId` makes it idempotent: the same one gets the same new environment. */
export const RecreateRequest = z.object({ requestId: z.string().min(1).optional() });
export type RecreateRequest = z.infer<typeof RecreateRequest>;
export type PauseRequest = z.infer<typeof PauseRequest>;

/** A stored snapshot of an environment's state. */
export const Snapshot = z.object({
  id: z.string(),
  envId: z.string(),
  owner: z.string(),
  createdAt: z.string(),
  /** Bytes: the compressed archive of a light snapshot; what the provider reports for a disk one (0 when it does not say). */
  size: z.number().int(),
  /** `pause` (taken as it paused), `periodic`, `manual` (a named one), or `fork` (the copy a light fork starts from). */
  reason: z.string(),
  /** A named snapshot's name: kept until deleted, never pruned. Automatic ones have none. */
  name: z.string().optional(),
  /** Absent: light. */
  kind: SnapshotKind.optional(),
  /** Where it is kept: the snapshot store (`filesystem`, `s3`), or `provider` for a disk snapshot. */
  store: z.string().optional(),
  /**
   * A disk snapshot the provider is still taking; a restore or a fork from it waits for it. The reaper asks
   * the provider (`snapshotStatus`) until it is ready or failed, and fails it after an hour.
   */
  pending: z.boolean().optional(),
  /** A disk snapshot the provider could not finish, and why: it is not restored or forked from; delete it. */
  failed: z.string().optional(),
  /**
   * Its store could not be reached when it was to be deleted (its bucket's keys stopped working, say), and why:
   * kept, not lost. Delete it again once the store works, or forget it (`DELETE /v1/snapshots/{id}?forget=true`),
   * which drops the record only and may leave the archive in that store.
   */
  unreachable: z.string().optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

/** POST /v1/environments/{id}:fork's answer: the plan, and (unless `dryRun`) the new environment. */
export const ForkResponse = ForkPlan.extend({
  envId: z.string().optional(),
  environment: z.lazy(() => Environment).optional(),
});
export type ForkResponse = z.infer<typeof ForkResponse>;

/** GET /v1/environments:resumable: deleted environments a snapshot can bring back. */
export const Resumable = z.object({
  environment: z.lazy(() => Environment),
  latest: Snapshot,
  snapshots: z.number().int(),
  /** A live environment already resumed from it, if any: its envId and its name. */
  resumedAs: z.string().optional(),
  resumedAsName: z.string().optional(),
});
export type Resumable = z.infer<typeof Resumable>;

const csv = (value: unknown) => (typeof value === "string" ? value.split(",").map((part) => part.trim()).filter(Boolean) : value);
const flag = z.preprocess((value) => value === "1" || value === "true" || value === true, z.boolean());

/** GET /v1/environments query. `label` is `key=value` and repeatable; `state` is comma-separated. */
export const ListEnvironmentsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Opaque: the previous page's `nextCursor`. */
  cursor: z.string().min(1).optional().describe("The previous page's nextCursor."),
  state: z.preprocess(csv, z.array(State)).default([]).describe("Only these states: repeat the parameter, or separate them with commas."),
  template: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  label: z
    .preprocess((v) => (typeof v === "string" ? [v] : v), z.array(z.string().regex(/^[^=]+=/, "label filters are key=value")))
    .default([])
    .describe("key=value; repeat the parameter for more than one (all must match)."),
  /** Substring of the name, the envId, a label key or value, or the template. */
  q: z.string().min(1).optional().describe("A substring of the name, the envId, a label key or value, or the template."),
  /** Everyone's environments (admins). */
  all: flag.default(false).describe("Everyone's environments (admins)."),
  /** `own`: the caller's and their orgs'; `shared`: those shared with the caller; `any` (default): both. */
  scope: z.enum(["own", "shared", "any"]).default("any").describe("own: yours and your orgs'; shared: those shared with you; any: both."),
  /** Recently deleted environments instead of live ones, newest deletion first. */
  deleted: flag.default(false).describe("Recently deleted environments instead of live ones, newest deletion first."),
});
export type ListEnvironmentsQuery = z.infer<typeof ListEnvironmentsQuery>;

/** The query string for `GET /v1/environments`, omitting defaults. */
export function environmentsQueryString(query: Partial<z.input<typeof ListEnvironmentsQuery>>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === "" || value === false) continue;
    if (key === "label" && Array.isArray(value)) for (const label of value) params.append("label", String(label));
    else if (Array.isArray(value)) value.length && params.set(key, value.join(","));
    else params.set(key, value === true ? "1" : String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** A readiness check's result. `skipped`: it does not apply (snapshots are off). */
export const ReadinessState = z.enum(["ok", "failed", "skipped"]);
export type ReadinessState = z.infer<typeof ReadinessState>;

/**
 * GET /readyz: 200 when the broker can serve, 503 otherwise. `details` (each check's time and error) only
 * for a caller presenting the metrics token.
 */
export const Readiness = z.object({
  ready: z.boolean(),
  /** `gateway`: the gateway in the same process (`islet server start` with a gateway section) is listening. */
  checks: z.object({ postgres: ReadinessState, encryptionKey: ReadinessState, snapshotStore: ReadinessState, gateway: ReadinessState.optional() }),
  /**
   * Background jobs (`background.mode`), reported and never failing readiness: `in-process` runs them on timers;
   * in external mode `ok` means a scheduler calls the tick endpoint as often as each job needs, `stale` that some
   * job's last pass is older than twice its interval (named in `stale`: a cron missing, or a plan that runs crons
   * once a day), `idle` that they have not run because nothing needs them (the hosted control plane skips ticks while
   * no agent is online and no job has work due), and `off` that ticks are off, the tick secret unset (a dev or
   * preview deployment).
   */
  ticks: z.object({ state: z.enum(["in-process", "ok", "stale", "idle", "off"]), stale: z.array(z.string()).optional() }).optional(),
  details: z.record(z.string(), z.object({ ms: z.number(), error: z.string().optional() })).optional(),
  /** True while this replica shuts down: it answers 503 at once and runs no checks. */
  draining: z.boolean().optional(),
});
export type Readiness = z.infer<typeof Readiness>;

export const EnvironmentPage = z.object({ items: z.array(Environment), nextCursor: z.string().optional() });
export type EnvironmentPage = z.infer<typeof EnvironmentPage>;

/**
 * POST /v1/environments/{id}:connect. Without `runtime`, every runtime but the control runtime (which
 * `islet shell`, `run` and `ssh` ask for by name); with it, that runtime's endpoint only.
 */
export const ConnectRequest = z.object({ runtime: z.string().min(1).optional() });
export type ConnectRequest = z.infer<typeof ConnectRequest>;

export const ConnectResponse = z.object({
  endpoints: z.array(Endpoint),
  /** What the broker left out and why, in its own words, for clients to show as they are. */
  notes: z.array(z.string()).optional(),
});
export type ConnectResponse = z.infer<typeof ConnectResponse>;

/** One server-sent event on GET /v1/environments/{id}/events. */
export const EnvironmentEvent = z.object({ type: z.literal("status"), environment: Environment });
export type EnvironmentEvent = z.infer<typeof EnvironmentEvent>;

/** Parse "t3-server@>=0.0.40" into a runtime request. */
export function parseRuntimeRef(ref: string | RuntimeRequest): RuntimeRequest {
  if (typeof ref !== "string") return ref;
  const at = ref.indexOf("@", 1);
  return at === -1 ? { name: ref } : { name: ref.slice(0, at), version: ref.slice(at + 1) };
}

/** Collection responses are wrapped so they can grow fields (paging) without breaking clients. */
export const ListResponse = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

/** PUT /v1/me/credentials/{name} */
export const CredentialBody = z.object({ value: z.string().min(1) });

/** POST /v1/internal/activity (gateway → broker) */
export const ActivityReport = z.object({ envIds: z.array(z.string()) });
