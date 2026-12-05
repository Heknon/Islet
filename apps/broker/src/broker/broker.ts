import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ConnectRequest,
  CONTROL_RUNTIME,
  CreateEnvironmentRequest,
  EnvironmentName,
  ForkRequest,
  ForkMethod as ForkMethodSchema,
  IsletError,
  HelloRequest,
  ListEnvironmentsQuery,
  PauseRequest,
  PREVIEW_CONTROL_SCOPE,
  PEER_CONTROL_SCOPE,
  peerSubject,
  peerHost,
  CONTROL_PORT,
  CreateNetworkRequest,
  AddNetworkMemberRequest,
  PublishNetworkPortRequest,
  type NetworkPortList,
  EnvironmentNetworkJoin,
  EnvironmentPathReport,
  IdentityTokenRequest,
  durationMs,
  envIdAdoptable,
  envIdFormsText,
  identitySubject,
  MoveRequest,
  type MoveResult,
  type Network,
  type NetworkList,
  type EnvironmentNetwork,
  type EnvironmentPeer,
  type PeerRoute,
  type IdentityTokenResponse,
  PROTOCOL,
  previewPort,
  RedeemPreviewLinkRequest,
  RenameEnvironmentRequest,
  RestoreSnapshotRequest,
  RecreateRequest,
  SaveSnapshotRequest,
  parseRuntimeRef,
  SpecCheckRequest,
  SpecPreviewRequest,
  type ConnectResponse,
  type DiskSource,
  type Endpoint,
  type ForkMethod,
  type ForkResponse,
  type ProbeResult,
  type ProbeScope,
  type Snapshot,
  type ExposedPort,
  type PreviewLink,
  type RedeemPreviewLinkResponse,
  type EnvironmentCredentials,
  type EnvironmentForgeToken,
  type IsletAccess,
  type Environment,
  type PendingAnswer,
  type EnvironmentCostDetail,
  type EnvironmentPage,
  type HelloResponse,
  type PauseDescriptor,
  type PauseLevel,
  type PauseState,
  type Resumable,
  type Policy,
  type Problem,
  type ProblemCode,
  type Readiness,
  type ReadinessState,
  type Recovery,
  type ResolvedSpec,
  type RuntimeRequest,
  type Spec,
  type SpecCheckProvider,
  type SpecCheckResponse,
  type SpecPreviewResponse,
  type State,
  type Status,
  type WellKnown, type WebhookEventType, ShareRequest, type AccessRole, type Share, type ShareList, type ShareRole
} from "@islet/protocol";
import {
  checkPolicy,
  openControl,
  choosePauseLevel,
  chosenRuntimes,
  DEFAULT_RUNTIMES as DEFAULT_RUNTIME_SET,
  globAny,
  satisfies,
  isPortableRegion,
  placementFor,
  unmetFields,
  checkUserLayer,
  defaultNetworkProfile,
  fillPlaceholders,
  INSTRUCTIONS_TITLE,
  operatorInstructions,
  loadPolicy,
  parseDuration,
  parseOrThrow,
  parseSize,
  parseSpecText,
  permissivePolicy,
  resolveSecrets,
  resolveSpec,
  secretNames,
  sha256,
  specHash,
  validateSpec,
} from "@islet/core";
import { cliClient, httpClient, latest, type ProviderClient } from "@islet/provider-kit";
import type { KubeAuth, KubeClient } from "@islet/provider-kubernetes";
import { WebSocket as WsWebSocket } from "ws";
import { addEnvironmentNames, addImageReferences, addPersonal, addSecrets, createLogger, currentCarrier, deriveTelemetryKey, redactSecrets, registerSecret, setTelemetryKey, traceMethods, withContext, withSpanSync, type Attributes, type Logger } from "@islet/telemetry";
import { custodyOf, DEFAULT_RUNTIMES, runtimesFromBundle, type BrokerConfig, type RuntimeInfo } from "../config.ts";
import { Accounts } from "./accounts.ts";
import { AGENT_KIND, Agents, type AgentSignals } from "./agents.ts";
import { Artifactory } from "./artifactory.ts";
import { auditor, auditSinks, type Audited, type AuditEntry, type AuditLog } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { Images, Templates } from "./catalog.ts";
import { EnvRateLimiter, Forges } from "./forges.ts";
import { postgresDb, postgresFailure, tracedDb, waitForDatabase, type Db } from "./db.ts";
import { loadSigner, type Signer } from "./keys.ts";
import type { PasswordBackend } from "./ldap.ts";
import { Providers } from "./providers.ts";
import type { ProviderKindDefinition } from "./provider-kinds.ts";
import { holding, type HeldLease } from "./lease.ts";
import { Pending, stopWaitingIfDue, whileAdopting, withInlineWait } from "./pending.ts";
import { gitRepoReader, refuseRepoCredentials, repoHost, withoutUserinfo, type RepoReader } from "./repo.ts";
import { loadEncryptionKey, secretBox, sha256Hex } from "./secretbox.ts";
import { unstamp } from "./recreate.ts";
import { failedProbe, forkCapability, PROBE_MAX_AGE_MS, ProbeStore, probes, scopeKey, usableMethods, withoutSecrets, type ProbeKey } from "./probes.ts";
import { ACTIVE_STATES, NamedQuotaFull, settled, Store, type EnvRow, type MoveRecord, type Offboarding, type PauseRecord, type RecoveryRecord, type Revocation, type ShareRow, type SnapshotRow } from "./store.ts";
import { allows, doing, highest, requireRole, shareNote, type EnvAction } from "./roles.ts";
import { forRole } from "./viewer-spec.ts";
import { requireScope, withinLimits } from "./scopes.ts";
import { Orgs, orgOwner, orgSlugOf } from "./orgs.ts";
import { Retention } from "./retention.ts";
import { GATEWAY_UNREACHABLE, Gateways } from "./gateways.ts";
import { OutboundRefused, pinnedLookup, resolveAllowed } from "./outbound.ts";
import type { GatewayRow } from "./store.ts";
import { filesystemStore, s3Store, type S3Credentials, type SnapshotStore } from "./snapshot-store.ts";
import { newSnapshotId, SNAPSHOT_REASONS, snapshotView, Snapshots } from "./snapshots.ts";
import { SnapshotStores } from "./stores.ts";
import { Zones } from "./zones.ts";
import { checkForwardPorts, notExposed, Ports } from "./ports.ts";
import { Networks, type NetworkRow } from "./networks.ts";
import { IdentityIssuer } from "./identity.ts";
import { awsCredentialChain, guardedTransport, KmsSigner, kmsRegion } from "./identity-kms.ts";
import { awsClient } from "@islet/aws";
import { freeName } from "./names.ts";
import { brokerMetrics, type BrokerMetrics } from "./metrics.ts";
import { loadTemplates, type SharedTemplate } from "./templates.ts";
import { Jobs } from "./jobs.ts";
import { Webhooks } from "./webhooks.ts";
import { allowAll, planRequired, requireFeature, type BillingService, type Entitlements, type Subject } from "./entitlements.ts";
import { Costs, personalAmounts, providerSettingsDigest, type BudgetNotifier, type Priced } from "./costs.ts";
import { Currencies, ratesFromConfig } from "./currency.ts";
import type { ExchangeRates } from "@islet/pricing";
import { costExplorer, type BilledSource } from "./billed.ts";
import { allowList } from "./outbound.ts";

/** What a light fork brings over, and what it does not: said with every light fork. */
/**
 * What a light snapshot of an environment carries (packages/bundle, snapshot.ts): its repository's files with
 * uncommitted work, its agents' history, the paths it declares and those its runtimes keep. In words, with what it
 * leaves behind when there is no repository: anything else in /workspace.
 */
function carried(spec: ResolvedSpec, runtimes: readonly { name: string }[]): { carries: string; leaves?: string } {
  const islet = spec.customizations?.islet ?? {};
  const parts = [
    ...(islet.repo ? ["the repository's files with their uncommitted work"] : []),
    ...(islet.agents?.length ? [`the history of ${listText(islet.agents)}`] : []),
    ...(islet.state?.length ? [`the paths it declares (${islet.state.join(", ")})`] : []),
    ...(runtimes.some((runtime) => runtime.name !== "control") ? ["what its runtimes keep"] : []),
  ];
  const carries = parts.length ? listText(parts) : "no files: it has no repository, no agents and no declared state paths";
  return islet.repo ? { carries } : { carries, leaves: "It has no repository, so nothing else in /workspace is carried: files written there stay behind" };
}
const listText = (items: readonly string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const LIGHT_REBUILT = "Anything else on the disk (build output, installed packages) is rebuilt by the template's commands.";
const probeKey = (row: Pick<EnvRow, "providerScope" | "providerOwner" | "provider">): ProbeKey => ({ providerScope: row.providerScope, providerOwner: row.providerOwner, provider: row.provider });
const formatBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`);
const TOKEN_TTL_MS = 15 * 60_000;
/** Revocations per answer of GET /v1/internal/revocations. */
const REVOCATION_PAGE = 1000;

/** Where the broker dials an environment's control runtime: `pinned` for a registered gateway, the address checked. */
/** Where the control runtime is dialled, with what; `agent` when the environment's provider runs on an agent, which dials it itself. */
/**
 * Light snapshots under agent-only custody go to agents' own stores only: an environment on no agent (none run here
 * then, but one created before) has nowhere to put them.
 */
export const AGENT_ONLY_LIGHT_SNAPSHOTS = "light snapshots on this control plane go to agents' own stores (agents.custody: agent-only), and this environment's provider runs on no agent; run it on an agent whose agent.yaml has a snapshots section (docs/agent.md, \"Snapshots\")";

export type ControlAccess = { url: string; token: string; pinned?: { address: string; family: 4 | 6 }; agent?: { id: string; provider: string } };
/** A share link's visitors get a token this short-lived, so a revoked link stops working soon after (the gateway asks again). */
const LINK_TOKEN_TTL_MS = 5 * 60_000;
/** Asking the environments a list left out: how long a list waits for all of them, how many at once, and how long a failed one is not asked again. */
const GONE_TIMEOUT_MS = 3000;
const GONE_CONCURRENCY = 16;
const GONE_RETRY_MS = 60_000;

/** What one left-out environment's status said: its state (`deleted` for not_found), or why it said nothing. */
type GoneCheck = { state: Status["state"] } | { error: unknown };

/**
 * What a provider is asked to start: the runtimes requested, and the control runtime (`islet shell`, `run`,
 * `ssh`), which every environment has. The environment's own record keeps what was requested.
 */
/**
 * An environment whose provider gives no control runtime endpoint: one created before every environment had
 * one (its provider published only the ports it was created with), or with an older bundle. A pause and
 * resume does not add it; a new create does, which archiving and resuming is.
 */
const noControl = (ref: string) =>
  new IsletError(
    "not_found",
    `${ref} has no control runtime, which islet shell, run and ssh need: it was created before Islet had one, or with an older bundle. To add one, recreate it: islet pause ${ref} --level archive, then islet resume ${ref} (it keeps its snapshot's files), or create a new environment`,
  );


/**
 * The spec a provider is given: forwardPorts is Islet's (previews through the gateway, the same on every
 * provider), so no provider publishes those ports on a host of its own.
 */
function forProvider<S extends object>(spec: S): S {
  if (!("forwardPorts" in spec)) return spec;
  const { forwardPorts: _forwardPorts, ...rest } = spec as S & { forwardPorts?: unknown };
  return rest as S;
}

export const withControl = (runtimes: RuntimeRequest[]): RuntimeRequest[] =>
  runtimes.some((runtime) => runtime.name === CONTROL_RUNTIME) ? runtimes : [{ name: CONTROL_RUNTIME }, ...runtimes];
/** When recovery attempts happen, from the moment the environment was first seen down. */
/**
 * A provider's answer to a create that says it made nothing (it refused the request as such), as opposed to one
 * that leaves open whether it made something (unreachable, a timeout, an internal error).
 */
const REFUSALS: ReadonlySet<string> = new Set(["conflict", "invalid_spec", "unsupported", "forbidden", "policy_denied", "quota_exceeded", "not_found"]);
const createRefused = (error: unknown) => error instanceof IsletError && REFUSALS.has(error.code);
const RECOVERY_DELAYS_MS = [0, 30_000, 2 * 60_000, 10 * 60_000];
const RECOVERY_RESET_MS = 15 * 60_000;
const DEGRADED_GRACE_MS = 90_000;
const RESTART_GRACE_MS = 60_000;
/** Not retryable, but worth one restart: the cause may have been transient. */
const ONE_ATTEMPT: ReadonlySet<ProblemCode> = new Set(["out_of_memory", "environment_crashed", "unknown"]);
const recovering = (record: RecoveryRecord | undefined) => !!record && record.attempts.length > 0 && !record.gaveUp && !record.readySince;
const ACTIVE: ReadonlySet<State> = new Set(ACTIVE_STATES);
const DAY_MS = 86_400_000;
/** Lowercase DNS-label-safe, and no `--` so `<envId>--<runtime>` host routing splits unambiguously. */
export const ENV_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/**
 * What a provider may return as an envId: `env-` and the rest DNS-label-safe. Names can never start with `env-`,
 * so an envId can never be read as someone's name, nor shadow one (ids are resolved before names).
 */
export const PROVIDER_ENV_ID = /^env-[a-z0-9]+(-[a-z0-9]+)*$/;
const CREDENTIAL_NAME = /^[A-Za-z0-9_.-]+$/;
export const ENV_TOKEN_PREFIX = "islv_";

/** Agent call verbs metrics name; anything else counts as `other`. */
const AGENT_VERB_LABELS: ReadonlySet<string> = new Set(["create", "resume", "pause", "delete", "status", "connect", "list", "probe", "estimate", "snapshotCreate", "snapshotStatus", "snapshotDelete", "snapshotRestore", "control.run", "control.context"]);
/** Environments fetch tokens every few minutes; this leaves room for retries and restarts. */
const ENV_TOKEN_FETCHES_PER_MINUTE = 30;
/** A control runtime asks for its network this often; its peers' tokens last TOKEN_TTL_MS. */
const NETWORK_REFRESH_SECONDS = 15;
/** Each environment's network calls a minute (a refresh, its path reports, a retry or two). */
const NETWORK_CALLS_PER_MINUTE = 30;
/** How long a peer's control endpoint, asked of its provider, is reused for its peers' routes. */
const NETWORK_ENDPOINT_CACHE_MS = 30_000;

export interface BrokerOptions {
  config: BrokerConfig;
  /** Set by createBroker: the deployment's telemetry key, which the operator's own gateways may ask for. */
  telemetryKey?: Buffer;
  /** The key provider kinds derive their own secrets from (createBroker derives it from the encryption key). */
  kindKey?: Buffer;
  /** Defaults to a pool on `config.database.url`. */
  db?: Db;
  /** Shared provider clients by name; defaults to clients built from `config.providers`. */
  providers?: Record<string, ProviderClient>;
  /** Zone provider clients by name; defaults to clients built from `config.zoneProviders`. */
  zoneProviders?: Record<string, ProviderClient>;
  repoReader?: RepoReader;
  policy?: Policy;
  /**
   * Whether the ticks are skipped now because nothing needs them (the hosted idle marker, hosted/idle.ts): readiness
   * then reports jobs that have not run as `idle`, not `stale`.
   */
  ticksIdle?: () => Promise<boolean>;
  /** Adaptive polling's signals outside the database (the hosted profile's bucket), with agents.pollIdleSeconds. */
  agentSignals?: AgentSignals;
  templates?: Map<string, SharedTemplate>;
  audit?: AuditLog;
  now?: () => number;
  /** The lifecycle lease's length (tests make it short). */
  leaseMs?: number;
  /** How long a user's change waits for the lifecycle lease before it is a retryable conflict (default 3 s). */
  leaseWaitMs?: number;
  /** How long a move waits for its target to be ready before it is undone (default 10 min). */
  moveTimeoutMs?: number;
  /** How long one delete of a copy a move left behind may take before it counts as failed (default 2 min). */
  moveDeleteTimeoutMs?: number;
  /** For `env:` secrets and the LDAP service password. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the LDAP provider's directory (tests). */
  passwordBackend?: PasswordBackend;
  failureFloorMs?: number;
  /** Builds API clients for user-defined clusters. */
  kubeClient?: (auth: KubeAuth) => KubeClient;
  /** Provider kinds users may add beyond the built-in ones (tests; an embedder's own). */
  providerKinds?: readonly ProviderKindDefinition[];
  fetch?: typeof fetch;
  /** Defaults to JSON lines on stderr as `islet-broker`. */
  logger?: Logger;
  /** Overrides broker.yaml's `snapshots.store` (tests). */
  snapshotStore?: SnapshotStore;
  /** Overrides broker.yaml's `snapshots.hosted` (tests); used in cloud mode. */
  hostedStore?: SnapshotStore;
  /** The hosted quota per owner, in bytes (phase 8's entitlements); broker.yaml's `snapshots.hosted.quota` without it. */
  hostedLimit?: (owner: string) => Promise<number>;
  /** Replaces the configured payment provider in cloud mode (tests): a `PaymentProvider` from ../billing/provider.ts. */
  paymentProvider?: unknown;
  /** Delivers budget alerts (track 5's webhooks plug in here); without it they are a log line, a metric and the console's banner. */
  budgetNotifier?: BudgetNotifier;
  /** Overrides broker.yaml's `cost.billed` (tests). */
  billed?: BilledSource[];
  /** Overrides broker.yaml's `cost.exchangeRates` (tests). */
  exchangeRates?: () => Promise<ExchangeRates | undefined>;
  /**
   * Credentials for the operator's S3 snapshot stores (`snapshots.store` and `snapshots.hosted`) instead of the
   * variables they name: a function's temporary ones from its web identity (hosted/aws.ts).
   */
  snapshotCredentials?: () => Promise<S3Credentials>;
}

/** The hosted store (cloud mode, `snapshots.hosted`), its keys from the broker's environment. */
function hostedStoreFor(config: BrokerConfig, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch | undefined, given?: () => Promise<S3Credentials>): SnapshotStore | undefined {
  const hosted = config.snapshots.hosted;
  if (!hosted || config.mode !== "cloud") return undefined;
  const credential = (name: string) => {
    const value = env[name];
    if (!value) throw new IsletError("backend_unavailable", `the hosted snapshot store needs ${name} in the broker's environment`);
    return value;
  };
  const store = s3Store({
    endpoint: hosted.endpoint,
    region: hosted.region,
    bucket: hosted.bucket,
    prefix: hosted.prefix,
    forcePathStyle: hosted.forcePathStyle,
    credentials: given ?? (() => ({ accessKeyId: credential(hosted.accessKeyIdEnv), secretAccessKey: credential(hosted.secretAccessKeyEnv), sessionToken: env[hosted.sessionTokenEnv] })),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { ...store, kind: "hosted" };
}

/** broker.yaml's billing sources (`cost.billed`), each reading its credentials from the broker's environment when it syncs. */
function billedSources(config: BrokerConfig, env: NodeJS.ProcessEnv): BilledSource[] {
  return config.cost.billed.map((source) => {
    const credential = (name: string) => {
      const value = env[name];
      if (!value) throw new IsletError("backend_unavailable", `Cost Explorer needs ${name} in the broker's environment`);
      return value;
    };
    return costExplorer({
      provider: source.provider,
      endpoint: source.endpoint,
      region: source.region,
      allow: allowList(source.allowPrivate),
      credentials: () => ({ accessKeyId: credential(source.accessKeyIdEnv), secretAccessKey: credential(source.secretAccessKeyEnv), sessionToken: env[source.sessionTokenEnv] || undefined }),
    });
  });
}

function snapshotStoreFor(config: BrokerConfig, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch | undefined, given?: () => Promise<S3Credentials>): SnapshotStore {
  const store = config.snapshots.store;
  if (store.kind === "filesystem") return filesystemStore(store.dir ?? join(config.dataDir, "snapshots"));
  const credential = (name: string) => {
    const value = env[name];
    if (!value) throw new IsletError("backend_unavailable", `the snapshot store needs ${name} in the broker's environment`);
    return value;
  };
  return s3Store({
    endpoint: store.endpoint,
    region: store.region,
    bucket: store.bucket,
    prefix: store.prefix,
    forcePathStyle: store.forcePathStyle,
    credentials: given ?? (() => ({ accessKeyId: credential(store.accessKeyIdEnv), secretAccessKey: credential(store.secretAccessKeyEnv), sessionToken: env[store.sessionTokenEnv] })),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

/** A client per configured provider; a CLI one gets the broker's environment under its own `env`, or `env` alone (`inheritEnv: false`). */
export function providerClients(providers: BrokerConfig["providers"]): Record<string, ProviderClient> {
  return Object.fromEntries(
    Object.entries(providers).map(([name, p]) => [
      name,
      "cli" in p ? cliClient(p.cli, { env: p.inheritEnv === false ? { ...p.env } : { ...process.env, ...p.env } }) : httpClient(p.http, p.token),
    ]),
  );
}

export async function createBroker(options: BrokerOptions): Promise<Broker> {
  const { config } = options;
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const encryptionKey = loadEncryptionKey(config.encryptionKey, config.dataDir);
  const box = secretBox(encryptionKey);
  const telemetryKey = config.telemetry.hashKey ? Buffer.from(config.telemetry.hashKey, "utf8") : deriveTelemetryKey(encryptionKey);
  setTelemetryKey(telemetryKey);
  const env = options.env ?? process.env;
  registerConfiguredSecrets(config, env);
  metricsToken(config.telemetry.metrics.tokenEnv, env);
  let db = options.db;
  if (!db) {
    if (!config.database.url) throw new Error("the broker needs a Postgres database: set database.url or ISLET_DATABASE_URL");
    const { pooler, maxConnections } = config.database;
    // Behind a pooler (a function's instance among many): a few connections each, the lock and probe pools smallest.
    db = postgresDb(config.database.url, pooler === "transaction" ? { pooler, max: maxConnections ?? 3, probeConnections: 1, lockConnections: 2 } : { ...(maxConnections ? { max: maxConnections } : {}) });
  }
  try {
    if (!options.db) {
      const logger = options.logger ?? createLogger({ service: "islet-broker" });
      await waitForDatabase(db, (config.database.connectWaitSeconds ?? 60) * 1000, (error, delayMs) =>
        logger.warn("Postgres is not reachable yet; trying again", { ...postgresFailure(error), reason: (error as { code?: string }).code ?? "connection", retryInMs: delayMs }),
      );
    }
    const store = await Store.open(tracedDb(db), box, { migrate: config.database.migrate !== false });
    // Kinds' own keys (an AWS user's ExternalId) come from a secret of their own, kept in the database: every
    // replica agrees, and they do not change with the encryption key.
    const kindKey = await store.stableSecret("provider_kinds_key");
    const broker = new Broker({ ...options, telemetryKey, kindKey }, store, await loadSigner(store, config.publicUrl));
    await broker.accounts.init();
    // Billing exists only in cloud mode (billing.md): a self-hosted broker never evaluates the module.
    if (config.mode === "cloud") {
      const { loadBilling } = await import("../billing/index.ts");
      broker.attachBilling(
        await loadBilling({
          config,
          db: store.db,
          requireOrgRole: (user, slug, role) => broker.orgs.require(user, slug, role),
          audited: broker.audited,
          logger: broker.logger,
          env,
          now: options.now ?? Date.now,
          onTeamLost: (slug) => broker.cutTeamAccess(slug),
          ...(options.paymentProvider ? { provider: options.paymentProvider as never } : {}),
        }),
      );
    }
    return broker;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Every secret broker.yaml holds or names (static tokens, the gateway secret, LDAP and OAuth client
 * secrets, the snapshot store's and sinks' credentials, the database password), so the redactor knows
 * them even where they have no recognisable shape.
 */
function registerConfiguredSecrets(config: BrokerConfig, env: NodeJS.ProcessEnv): void {
  const fromEnv = (name: string | undefined) => (name ? env[name] : undefined);
  for (const token of Object.keys(config.auth.tokens ?? {})) registerSecret(token);
  registerSecret(config.gatewaySecret);
  registerSecret(config.encryptionKey);
  registerSecret(config.telemetry.hashKey);
  for (const provider of config.auth.providers) {
    if (provider.kind === "ldap") registerSecret(provider.bindPassword ?? fromEnv(provider.bindPasswordEnv));
    if (provider.kind === "oidc") registerSecret(provider.clientSecret ?? fromEnv(provider.clientSecretEnv));
  }
  for (const forge of config.forges) registerSecret(forge.oauth?.clientSecret ?? fromEnv(forge.oauth?.clientSecretEnv));
  const store = config.snapshots.store;
  if (store.kind === "s3") for (const name of [store.secretAccessKeyEnv, store.sessionTokenEnv]) registerSecret(fromEnv(name));
  const aws = config.userProviders.aws;
  for (const name of [aws.accessKeyIdEnv, aws.secretAccessKeyEnv, aws.sessionTokenEnv]) registerSecret(fromEnv(name));
  const kms = config.identitySigning?.kms;
  if (kms) for (const name of [kms.accessKeyIdEnv, kms.secretAccessKeyEnv, kms.sessionTokenEnv]) registerSecret(fromEnv(name));
  registerSecret(fromEnv(config.telemetry.metrics.tokenEnv));
  registerSecret(fromEnv(config.background.cronSecretEnv));
  for (const sink of config.audit.sinks) if (sink.kind === "http") registerSecret(fromEnv(sink.tokenEnv));
  const payments = config.billing.payments;
  if (payments.provider === "paddle") for (const name of [payments.paddle.apiKeyEnv, payments.paddle.webhookSecretEnv]) registerSecret(fromEnv(name));
  if (config.database.url && URL.canParse(config.database.url)) registerSecret(decodeURIComponent(new URL(config.database.url).password) || undefined);
}

/** The bearer token `tokenEnv` names; a setting that names an empty variable is refused at startup rather than leaving /metrics open. */
export function metricsToken(tokenEnv: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!tokenEnv) return undefined;
  const token = env[tokenEnv];
  if (!token) throw new Error(`telemetry.metrics.tokenEnv names ${tokenEnv}, but ${tokenEnv} is empty: set it, or remove tokenEnv to serve /metrics without a token`);
  return token;
}

/** How long /readyz reuses its last answer, and how long each check may take. */
const READINESS_CACHE_MS = 5000;
const READINESS_TIMEOUT_MS = 1000;
/** How often a missing snapshot-store probe is written again, at most. */
const PROBE_RETRY_MS = 30_000;
/** A disk snapshot still pending this long after it was saved is failed: the provider is not finishing it. */
const PENDING_SNAPSHOT_MS = 60 * 60 * 1000;
/** A failed disk snapshot is asked about again for this long after it was taken: a passing error may clear. */
const FAILED_SNAPSHOT_RECHECK_MS = 24 * 60 * 60 * 1000;
/** ...at most this often each, and at most FAILED_SNAPSHOT_RECHECKS of them in a reaper pass. */
const FAILED_SNAPSHOT_RECHECK_EVERY_MS = 60 * 60 * 1000;
const FAILED_SNAPSHOT_RECHECKS = 20;
/** A create or start not seen ready within this long records nothing: it was not waiting, someone was away. */
const READY_WAIT_MAX_MS = 60 * 60 * 1000;
/** How often the gauges that count rows in Postgres are refreshed. */
const GAUGE_REFRESH_MS = 30_000;

const GIT_SECRET = "islet-git";

/** The broker's own pause level, offered on every provider when snapshots are on. */
export const ARCHIVE: PauseDescriptor = {
  level: "archive",
  label: "Archive",
  billing: "storage",
  survives: "snapshot",
  resumeSeconds: { typical: 120 },
  notes: [
    {
      severity: "info",
      text: "A light snapshot keeps the repository's uncommitted work, agent sessions and the paths runtimes declare. The disk and everything else on it is deleted; resuming starts a fresh disk and restores the snapshot.",
    },
  ],
};
/** How long an archive waits for the snapshot the environment takes as it pauses, before keeping the disk instead. */
const ARCHIVE_WAIT_MS = 3 * 60_000;
/** How soon the reaper looks again at a pause step that is due while the environment is still pausing. */
const ESCALATION_RETRY_MS = 60_000;
/** A spec with any credential taken out of its repo URL (rows stored before such URLs were refused). */
function withoutRepoCredentials<S extends { customizations: { islet: { repo?: { url: string } | undefined } } }>(spec: S): S {
  const repo = spec.customizations.islet.repo;
  if (!repo || withoutUserinfo(repo.url) === repo.url) return spec;
  return { ...spec, customizations: { ...spec.customizations, islet: { ...spec.customizations.islet, repo: { ...repo, url: withoutUserinfo(repo.url) } } } };
}

/** How long the lifecycle lease lasts unless its holder renews it (every third of it, while it works). */
const LEASE_MS = 2 * 60_000;
/**
 * The longest a holder renews its lease. Sized to the longest chain of provider calls a holder makes,
 * recovery's status, pause and resume, at the CLI client's 10 minutes each, with room to spare: work past
 * this is a dead holder's, and its lease is lost (`#withLease`).
 */
const LEASE_DEADLINE_MS = 40 * 60_000;
/**
 * How long a user's change waits for the lifecycle lease: recovery and the reaper take it for a look at every
 * environment (a provider's status), which a pause, resume or delete should wait out rather than be refused
 * for. A change that holds it longer (another pause, resume or archive) is still a retryable conflict.
 */
const LEASE_WAIT_MS = 3000;
/** How long an archive keeps trying a delete its provider keeps failing before it keeps the disk instead. */
const ARCHIVE_DELETE_GIVE_UP_MS = 15 * 60_000;

/** The Islet API as a service: HTTP handlers, the CLI and MCP tools all call these methods. */
/** Why a pair is relayed, for a network's members who are not its admins: the runtime's words name private addresses. */
const GENERIC_PATH_REASON = "the direct connection did not work, so the relay carries it; the network's admins see why";

/** Move phases that only have a copy left behind to delete: the environment itself is settled. */
const COPY_LEFT: ReadonlySet<MoveRecord["phase"]> = new Set(["source_delete", "target_delete"]);
/** Move phases in which the environment is where its row says, not on its way anywhere. */
const SETTLED: ReadonlySet<MoveRecord["phase"]> = new Set(["source_delete", "target_delete", "abandoned"]);

export class Broker {
  readonly config: BrokerConfig;
  readonly store: Store;
  readonly signer: Signer;
  readonly policy: Policy;
  readonly accounts: Accounts;
  readonly providers: Providers;
  readonly templates: Templates;
  readonly images: Images;
  readonly forges: Forges;
  readonly snapshots: Snapshots;
  /** Where snapshots go: the broker's own store, buckets people add, the hosted store (stores.ts). */
  readonly stores: SnapshotStores;
  readonly zones: Zones;
  readonly artifactory: Artifactory;
  readonly ports: Ports;
  readonly networks: Networks;
  /** The workload identity issuer (OIDC): its discovery, JWKS and environments' tokens. */
  readonly identity: IdentityIssuer;
  readonly #networkLimiter: EnvRateLimiter;
  /** Peers' control endpoints, by envId, for NETWORK_ENDPOINT_CACHE_MS while their generation holds. */
  readonly #peerEndpoints = new Map<string, { at: number; generation: number; endpoint: Extract<Endpoint, { kind: "ws" }> | undefined }>();
  /** The runtimes environments may ask for: the config's, else the bundle manifest's, else DEFAULT_RUNTIMES. */
  readonly runtimes: RuntimeInfo[];
  readonly #repoReader: RepoReader;
  readonly #envLimiter: EnvRateLimiter;
  readonly #audit: AuditLog;
  readonly #closeAudit: () => Promise<void>;
  readonly #audited: Audited;
  readonly #now: () => number;
  /** The lease's clock: the database's, unless a test drives the broker's clock (`now`). */
  readonly #leaseAt: (() => string) | undefined;
  readonly #leaseMs: number;
  readonly #leaseWaitMs: number;
  readonly #moveTimeoutMs: number;
  readonly #moveDeleteTimeoutMs: number;
  readonly #env: NodeJS.ProcessEnv;
  readonly logger: Logger;
  /** Environments a list left out whose status then failed, and until when not to ask again. */
  readonly #goneUnknownUntil = new Map<string, number>();
  /** The status call under way for each left-out environment, shared by every list that asks meanwhile. */
  readonly #goneInFlight = new Map<string, Promise<GoneCheck>>();
  readonly metrics: BrokerMetrics;
  /** Background work, run by timers or external ticks, at most once per interval across brokers. */
  readonly jobs: Jobs;
  readonly orgs: Orgs;
  readonly retention: Retention;
  readonly costs: Costs;
  readonly currencies: Currencies;
  readonly gateways: Gateways;
  /** Agents people run: their providers, gateways and the queue of calls they run (docs/agent.md). */
  readonly agents: Agents;
  /** Where provider credentials may live (`agents.custody`). */
  readonly custody: "broker" | "agent-only";
  /** Webhooks: who is told of which events, and the deliveries that tell them. */
  readonly webhooks: Webhooks;
  /** Plans and payments: cloud mode only (attachBilling); a self-hosted broker never loads them. */
  billing: BillingService | undefined;
  /** Every gated action asks this: `allowAll` unless cloud mode bound plan-based entitlements. */
  entitlements: Entitlements = allowAll;
  /** The deployment's telemetry key, for GET /v1/internal/telemetry-key (the operator's standalone gateways). */
  readonly telemetryKey: Buffer | undefined;
  /** The last /readyz answer and when it was asked for: one check run serves every caller for READINESS_CACHE_MS. */
  #readiness: { at: number; answer: Promise<Readiness> } | undefined;
  /** Whether the snapshot store's readiness probe is written; a write in flight; when one was last tried. */
  #probe: { written: boolean; writing?: Promise<void> | undefined; triedAt: number } = { written: false, triedAt: -Infinity };
  readonly #gaugeTimer: NodeJS.Timeout | undefined;
  readonly #ticksIdle: (() => Promise<boolean>) | undefined;

  constructor(options: BrokerOptions, store: Store, signer: Signer) {
    const { config } = options;
    this.#ticksIdle = options.ticksIdle;
    this.config = config;
    const offered = config.runtimes ?? (config.bundleManifest ? runtimesFromBundle(config.bundleManifest) : DEFAULT_RUNTIMES);
    // Every environment runs control, so the broker always offers it (always on): a list written without it gets it.
    this.runtimes = offered.some((r) => r.name === CONTROL_RUNTIME) ? offered : [DEFAULT_RUNTIMES.find((r) => r.name === CONTROL_RUNTIME)!, ...offered];
    this.store = store;
    this.signer = signer;
    this.policy = options.policy ?? (config.policy ? loadPolicy(config.policy) : permissivePolicy());
    this.#repoReader = options.repoReader ?? gitRepoReader();
    this.logger = options.logger ?? createLogger({ service: "islet-broker" });
    this.#now = options.now ?? Date.now;
    const driven = options.now;
    this.#leaseAt = driven ? () => new Date(driven()).toISOString() : undefined;
    this.#leaseMs = options.leaseMs ?? LEASE_MS;
    this.#leaseWaitMs = options.leaseWaitMs ?? LEASE_WAIT_MS;
    this.#moveTimeoutMs = options.moveTimeoutMs ?? 600_000;
    this.#moveDeleteTimeoutMs = options.moveDeleteTimeoutMs ?? 120_000;
    this.#env = options.env ?? process.env;
    const sinks = options.audit ? { log: options.audit, close: async () => {} } : auditSinks(config, { env: this.#env, logger: this.logger, store, onDrop: () => this.metrics.auditDropped.add(1), ...(options.fetch ? { fetch: options.fetch } : {}) });
    this.#audit = sinks.log;
    this.#closeAudit = sinks.close;
    this.metrics = brokerMetrics({ env: this.#env, db: store.db });
    this.#audited = auditor(this.#audit, this.#now);
    const common = { store, config, audited: this.#audited, now: this.#now };
    this.accounts = new Accounts({
      ...common,
      passwordBackend: options.passwordBackend,
      env: this.#env,
      policy: () => this.policy,
      ...(options.failureFloorMs === undefined ? {} : { failureFloorMs: options.failureFloorMs }),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.probes = new ProbeStore(store.db);
    this.custody = custodyOf(config);
    if (this.custody === "agent-only" && Object.keys(config.providers).length) {
      throw new Error(`agents.custody is agent-only, so this control plane keeps no provider credentials, but broker.yaml configures providers (${Object.keys(config.providers).join(", ")}): remove them and run them on an agent (docs/agent.md)`);
    }
    const signals = options.agentSignals;
    if (signals && config.agents.pollIdleSeconds) {
      store.onRevoking = async () => {
        try {
          return await signals.revoking().catch(() => signals.revoking());
        } catch (error) {
          this.logger.error("A revocation could not be marked in the agent signals, so it was not saved", { error });
          throw new IsletError("backend_unavailable", "the control plane could not reach its bucket to tell the gateways of a revocation; try again", { retryable: true });
        }
      };
      store.onRevoked = (top, startedAt) =>
        signals.revoked(top, startedAt).catch((error: unknown) => {
          // The pending mark stays: idle polls with a revocation cursor go to the database until a poll there
          // writes the newest id (Agents.revocationsServed).
          this.logger.error("The newest revocation could not be written to the agent signals; polls ask the database until it is", { error });
        });
    }
    this.agents = new Agents({
      store,
      config: config.agents,
      ...(signals && config.agents.pollIdleSeconds ? { signals } : {}),
      publicUrl: config.publicUrl,
      audited: this.#audited,
      now: this.#now,
      logger: this.logger,
      onCall: (verb, seconds, outcome) => this.metrics.agentCallDuration.record(seconds, { verb: AGENT_VERB_LABELS.has(verb) ? verb : "other", outcome }),
      sharedProviders: () => Object.keys(this.providers.shared),
    });
    this.providers = new Providers({
      agentClient: (row) => this.agents.client(row),
      custody: this.custody,
      ...common,
      onCall: (provider, verb, seconds, code) => this.metrics.providerDuration.record(seconds, { provider, verb, code }),
      beforeDelete: (owner, name) => this.stores.providerDeleting(owner, name),
      shared: options.providers ?? providerClients(config.providers),
      attachGateway: (user, id) => this.gateways.attachable(user, id),
      ...(options.kubeClient ? { kubeClient: options.kubeClient } : {}),
      ...(options.providerKinds ? { kinds: options.providerKinds } : {}),
      ...(options.kindKey ? { kindKey: options.kindKey } : {}),
      logger: this.logger,
      // Keyless sign-in to a user's cloud: a token from the workload identity issuer (made below; read when used).
      identity: {
        issuer: () => this.identity.issuer,
        token: async (subject, audience) => {
          const { token } = await this.identity.mint({ sub: subject }, audience);
          // Like an environment's token: never in a log line, an error or a trace.
          addSecrets([token]);
          return token;
        },
      },
      probes: {
        list: (key) => this.probes.list(key),
        run: (key, client) => (key ? this.probe(key, client) : this.#probeUnsaved(client)),
        forget: (key) => this.probes.forget(key),
      },
    });
    this.templates = new Templates({ store, shared: options.templates ?? loadTemplates(config.templates), audited: this.#audited, defaultTemplate: config.defaultTemplate });
    this.images = new Images({ store, shared: config.images, audited: this.#audited });
    this.orgs = new Orgs({
      store,
      audited: this.#audited,
      // Members are seats: in cloud mode the org's subscription follows them (billing.md).
      onLeave: async (slug, member) => (await this.#offboard(slug, member), await this.billing?.seatsChanged(slug)),
      onJoin: async (slug, member) => (await this.#onboard(slug, member), await this.billing?.seatsChanged(slug)),
      // A role lost or a member gone: their access goes, and so does a checkout they opened (billing.md).
      onChange: async (slug, users) => {
        const changed = await this.#orgChanging(slug, users);
        return async () => (await changed(), await this.billing?.rolesChanged(slug, users));
      },
      beforeDelete: async (slug) => this.billing?.beforeOrgDelete(slug),
      reserved: (id) => this.accounts.reserved(id),
    });
    this.telemetryKey = options.telemetryKey;
    this.gateways = new Gateways({ store, audited: this.#audited, orgs: this.orgs, signer, publicUrl: config.publicUrl, now: this.#now, logger: this.logger, allowPrivate: config.gateways.allowPrivate });
    this.webhooks = new Webhooks({
      store,
      audited: this.#audited,
      orgs: this.orgs,
      now: this.#now,
      logger: this.logger,
      allowPrivate: config.webhooks.allowPrivate,
      timeoutMs: config.webhooks.timeoutSeconds * 1000,
      maxPerOwner: config.webhooks.maxPerOwner,
      testsPerMinute: config.webhooks.testsPerMinute,
      rotationOverlapMs: config.webhooks.rotationOverlapHours * 3_600_000,
      disableAfterFailedEvents: config.webhooks.disableAfterFailedEvents,
      onAttempt: (result, reason) => this.metrics.webhookDeliveries.add(1, { result, reason }),
    });
    this.retention = new Retention({ store, policy: () => this.policy, audited: this.#audited, now: this.#now, deletedDaysDefault: config.retention?.deletedDays });
    const rates = options.exchangeRates ?? ratesFromConfig(config.cost.exchangeRates, this.logger);
    this.costs = new Costs({
      db: store.db,
      policy: () => this.policy,
      logger: this.logger,
      audited: this.#audited,
      requireOrg: (user, slug, role) => this.orgs.require(user, slug, role),
      archive: () => this.snapshots.enabled,
      notify: options.budgetNotifier,
      billed: options.billed ?? billedSources(config, this.#env),
      onAlert: (kind, level) => this.metrics.budgetAlerts.add(1, { kind, level }),
      onEstimate: (source) => this.metrics.estimates.add(1, { source }),
      onSync: (kind, result) => this.metrics.costSyncs.add(1, { kind, result }),
      pricingSettings: providerSettingsDigest(config.providers),
      ...(config.cost.exchangeRates.source === "none" ? {} : { rates }),
      ratesKey: JSON.stringify(config.cost.exchangeRates),
    });
    this.currencies = new Currencies({ db: store.db, rates, audited: this.#audited, requireOrg: (user, slug, role) => this.orgs.require(user, slug, role) });
    this.forges = new Forges({ ...common, policy: this.policy, audit: this.#audit, env: this.#env, logger: this.logger, ...(options.fetch ? { fetch: options.fetch } : {}) });
    this.artifactory = new Artifactory({ store, policy: this.policy, audited: this.#audited, now: this.#now, ...(options.fetch ? { fetch: options.fetch } : {}) });
    this.#envLimiter = new EnvRateLimiter(ENV_TOKEN_FETCHES_PER_MINUTE, 60_000, this.#now);
    const traced = (store: SnapshotStore) => traceMethods(store, "snapshot-store", store.open ? ["put", "get", "open", "delete"] : ["put", "get", "delete"]);
    const hosted = options.hostedStore ?? hostedStoreFor(config, this.#env, options.fetch, options.snapshotCredentials);
    this.stores = new SnapshotStores({
      store,
      config,
      audited: this.#audited,
      now: this.#now,
      own: traced(options.snapshotStore ?? snapshotStoreFor(config, this.#env, options.fetch, options.snapshotCredentials)),
      hosted: hosted && traced(hosted),
      providerBucket: (owner, name) => this.providers.snapshotBucket(owner, name),
      memberships: (user) => this.orgs.memberships(user),
      seats: async (slug) => {
        const org = await store.orgBySlug(slug);
        return org ? (await store.orgMembers(org.id)).length : 0;
      },
      ...(options.hostedLimit ? { hostedLimit: options.hostedLimit } : {}),
      wrap: traced,
      archiveMax: () => this.snapshots.maxBytes,
      agentOf: async (place) => {
        if (place.providerScope !== "user") return undefined;
        const provider = await store.getProvider(place.providerOwner, place.provider);
        const agent = provider && (await this.agents.ofProvider(provider));
        if (!agent) return undefined;
        return { id: agent.id, name: agent.name, ...(agent.snapshots ? { store: agent.snapshots.store, snapshotUrl: agent.snapshots.url } : {}) };
      },
      // An org's environments run on its members' agents, so an org row's archives are in one of theirs.
      agentStore: async (owner, location) => {
        const slug = orgSlugOf(owner);
        const org = slug ? await store.orgBySlug(slug) : undefined;
        const members = org && !org.deleted ? (await store.orgMembers(org.id)).map((member) => member.user) : [];
        return this.agents.storeAt([owner, ...members], location);
      },
      custody: this.custody,
      agentOnlyMessage: AGENT_ONLY_LIGHT_SNAPSHOTS,
    });
    this.snapshots = new Snapshots({
      store,
      stores: this.stores,
      policy: this.policy,
      now: this.#now,
      envFromToken: (authorization, opts) => this.#envFromToken(authorization, opts),
      audit: (actor, action, envId, result) => this.#audit({ ts: new Date(this.#now()).toISOString(), user: actor, action, envId, specHash: null, result }),
      deleteDisk: async (snapshot) => {
        const env = await this.store.getEnv(snapshot.envId);
        if (!env) throw new IsletError("internal", `the environment of disk snapshot ${snapshot.id} is gone, so its provider is unknown`);
        await (await this.providers.forKey(probeKey(env))).call("snapshotDelete", { handle: snapshot.handle! }).catch((error: unknown) => {
          if (!(error instanceof IsletError && error.code === "not_found")) throw error;
        });
      },
      deletedRule: () => this.retention.rule("deletedDays"),
      logger: this.logger,
    });
    this.ports = new Ports({ db: store.db, policy: this.policy, now: this.#now, gatewayUrl: (envId, runtime) => this.#servedAt(envId, runtime), hostRouting: !!config.gatewayHostSuffix });
    this.networks = new Networks({ db: store.db, now: this.#now });
    this.identity = new IdentityIssuer({ store, issuer: config.identityIssuer ?? config.publicUrl, now: this.#now, ...(config.identitySigning?.kms ? this.#kmsSigners(config.identitySigning.kms) : {}) });
    this.#networkLimiter = new EnvRateLimiter(NETWORK_CALLS_PER_MINUTE, 60_000, this.#now);
    this.zones = new Zones({
      store,
      policy: this.policy,
      now: this.#now,
      providerFor: (env) => this.providers.forEnv(env),
      // Plugins first by name; the operator's shared environment providers build zones for any environment too.
      zoneProviders: { ...this.providers.shared, ...(options.zoneProviders ?? providerClients(config.zoneProviders)) },
      // Zones follow their environment: in use while it is meant to run (a crash being recovered included).
      envActive: (env) => env.desiredState === "running",
      // Zones are a Team feature in cloud mode: checked when one is requested and when one is approved.
      entitled: (owner, createdBy) => requireFeature(this.entitlements, Broker.subjectOf(owner, createdBy), "zones"),
      onDecided: (seconds, decision) => this.metrics.approvalWait.record(seconds, { decision }),
      audit: (actor, action, envId, result) => {
        this.#audit({ ts: new Date(this.#now()).toISOString(), user: actor, action, envId, specHash: null, result });
        void this.#zoneEvent(action, envId, result);
      },
      logger: this.logger,
    });

    // Entry points that are not API requests (environments' own calls, background passes) are spans of their own.
    const zoneAttributes = (_method: string, args: unknown[]): Attributes => {
      const env = args[0] as { envId?: unknown } | undefined;
      return {
        ...(typeof env?.envId === "string" ? { "islet.env_id": env.envId } : {}),
        ...(typeof args[1] === "string" && args[1].startsWith("z-") ? { "islet.zone_id": args[1] } : {}),
      };
    };
    traceMethods(this.zones, "zone", ["request", "resize", "extend", "touch", "deploy", "removeApp", "release", "decide", "tick"], zoneAttributes);
    // The reason is set as an attribute only once it is known to be one of the reasons: before validation it is whatever the caller sent.
    traceMethods(this.snapshots, "snapshot", ["upload", "restoreFor", "prune"], (method, args) =>
      method === "upload" ? { "islet.snapshot.reason": SNAPSHOT_REASONS.has(String(args[1])) ? String(args[1]) : "invalid", "islet.snapshot.bytes": (args[2] as Buffer).length } : {},
    );
    traceMethods(this.forges, "forges", ["refreshDue"]);
    const { background } = config;
    if (background.mode === "external" && background.cronSecretRequired && !this.cronSecret) {
      throw new Error(`background.mode is external, so jobs run only when ticked, but ${background.cronSecretEnv} is not set (at least 16 characters): set it, or use in-process`);
    }
    this.jobs = new Jobs({ db: store.db, logger: this.logger, batch: background.batch, ...(this.#leaseAt ? { at: this.#leaseAt } : {}) });
    this.jobs.register({ name: "reap", everyMs: background.reapSeconds * 1000, run: async (batch) => ({ counts: { acted: (await this.reap(batch)).length } }) });
    this.jobs.register({
      name: "recover",
      everyMs: background.recoverSeconds * 1000,
      run: async (batch, after) => {
        const page: { after: string | undefined; limit: number; next?: string | undefined } = { after, limit: batch };
        const restarted = await this.recover(page);
        return { counts: { restarted: restarted.length }, next: page.next };
      },
    });
    this.jobs.register({ name: "forge-refresh", everyMs: background.forgeRefreshSeconds * 1000, run: async () => void (await this.forges.refreshDue()) });
    this.jobs.register({ name: "offboarding", everyMs: background.reapSeconds * 1000, run: async (batch) => ({ counts: await this.offboardingTick(batch) }) });
    this.jobs.register({ name: "retention", everyMs: background.retentionSeconds * 1000, run: async () => ({ counts: await this.prune() }) });
    this.jobs.register({ name: "webhooks", everyMs: background.webhookSeconds * 1000, run: async (batch) => ({ counts: await this.webhooks.deliverDue(batch) }) });
    // Cost (phase 7): budgets' thresholds and caps, prices for environments not priced yet or on live prices, and billed cost.
    this.jobs.register({ name: "budgets", everyMs: config.cost.budgetSeconds * 1000, run: async () => ({ counts: await this.budgetTick() }) });
    this.jobs.register({
      name: "cost-refresh",
      everyMs: config.cost.repriceSeconds * 1000,
      run: async (batch, after) => {
        const { due, next } = await this.costs.toReprice(batch, after, (provider) => this.#pricingKeyOf(provider));
        let priced = 0;
        for (const envId of due) priced += (await this.#price(envId).catch(() => false)) ? 1 : 0;
        return { counts: { priced }, next };
      },
    });
    // Pending operations first: one whose answer is in is finished (adopted) before the orphan pass looks at it.
    this.jobs.register({
      name: "agent-calls",
      everyMs: background.agentCallsSeconds * 1000,
      run: async () => {
        const counts = { ...prefixed("pending", await this.adoptPending()), ...(await this.agents.tick()) };
        if (config.telemetry.gaugeRefresh === "tick") await this.metrics.refresh().catch(() => undefined);
        return { counts };
      },
    });
    if (this.costs.billedSources.length) this.jobs.register({ name: "cost-sync", everyMs: config.cost.syncSeconds * 1000, run: async () => ({ counts: await this.costs.sync(this.#now()) }) });
    traceMethods(this as Broker, "broker", ["reap", "recover", "prune", "budgetTick"]);
    traceMethods(this.costs, "cost", ["estimate", "report", "tick", "sync"]);

    // Gauges that count rows are read from a cache refreshed in the background, so a scrape never waits on Postgres
    // (telemetry.gaugeRefresh `tick`: by the agent-calls job instead).
    if (config.telemetry.gaugeRefresh === "timer") {
      void this.metrics.refresh().catch(() => undefined);
      this.#gaugeTimer = setInterval(() => void this.metrics.refresh().catch(() => undefined), GAUGE_REFRESH_MS);
      this.#gaugeTimer.unref();
    }
    if (this.snapshots.enabled) void this.#writeProbe();
    if (!config.audit.sinks.length && !options.audit) this.logger.warn("audit.sinks is empty, so the audit trail is not written; remove the setting for the default file or add a sink");

    const upload = this.snapshots.upload.bind(this.snapshots);
    this.snapshots.upload = async (authorization, reason, body) => {
      const started = performance.now();
      const labels = { reason: SNAPSHOT_REASONS.has(reason) ? reason : "other" };
      try {
        const stored = await upload(authorization, reason, body);
        this.metrics.snapshotBytes.record(body.length, labels);
        this.metrics.snapshotDuration.record((performance.now() - started) / 1000, { ...labels, result: "ok" });
        return stored;
      } catch (error) {
        this.metrics.snapshotDuration.record((performance.now() - started) / 1000, { ...labels, result: IsletError.wrap(error).code });
        throw error;
      }
    };
  }

  /** The bearer token for /metrics and /readyz details, when `telemetry.metrics.tokenEnv` names one. */
  get metricsToken(): string | undefined {
    return metricsToken(this.config.telemetry.metrics.tokenEnv, this.#env);
  }

  /**
   * The bearer secret `POST /internal/tick/<job>` takes, from `background.cronSecretEnv`. Unset: the tick
   * endpoint answers not found. External mode without one is refused at startup (nothing would ever run).
   */
  get cronSecret(): string | undefined {
    const secret = this.#env[this.config.background.cronSecretEnv];
    return secret && secret.length >= 16 ? secret : undefined;
  }

  get issuer(): string {
    return this.config.publicUrl;
  }

  /** Where environments fetch the keys, so it is on the URL they can reach. */
  get jwksUrl(): string {
    return `${(this.config.environmentBrokerUrl ?? this.config.publicUrl).replace(/\/$/, "")}/.well-known/jwks.json`;
  }

  async close(): Promise<void> {
    clearInterval(this.#gaugeTimer);
    await this.metrics.metrics.shutdown().catch(() => undefined);
    await this.#closeAudit();
    await this.store.close();
  }

  /**
   * GET /readyz: Postgres answers, this replica's encryption key matches the database, and the snapshot
   * store answers a read (when policy enables snapshots). Each check has one second and is abandoned after
   * it; one answer serves every caller for five seconds. A failing snapshot store makes the broker unready
   * only with `readiness.snapshotStore: require`.
   */
  readiness(): Promise<Readiness> {
    const cached = this.#readiness;
    if (cached && this.#now() - cached.at < READINESS_CACHE_MS) return cached.answer;
    const answer = this.#checkReadiness();
    this.#readiness = { at: this.#now(), answer };
    // A check run that throws is not kept: the next caller runs the checks again.
    answer.catch(() => {
      if (this.#readiness?.answer === answer) this.#readiness = undefined;
    });
    return answer;
  }

  /**
   * Writes the snapshot store's readiness probe: at startup, and again (one write at a time, at most every
   * PROBE_RETRY_MS) while the probe is missing or its read fails, so a store that was down at boot recovers.
   */
  #writeProbe(): Promise<void> {
    const probe = this.#probe;
    if (probe.writing) return probe.writing;
    if (this.#now() - probe.triedAt < PROBE_RETRY_MS) return Promise.resolve();
    probe.triedAt = this.#now();
    probe.writing = this.snapshots
      .prepare()
      .then(
        () => {
          probe.written = true;
        },
        (error: unknown) => {
          probe.written = false;
          this.logger.warn("Writing the snapshot store's readiness probe failed; /readyz tries again", { error });
        },
      )
      .finally(() => {
        probe.writing = undefined;
      });
    return probe.writing;
  }

  async #checkSnapshotStore(timeoutMs: number): Promise<void> {
    if (!this.#probe.written) await this.#writeProbe();
    if (!this.#probe.written) throw new Error("the readiness probe is not written: writing it failed, and is tried again every 30 seconds");
    try {
      await this.snapshots.check(timeoutMs);
    } catch (error) {
      // The probe may be gone (a 404, an emptied bucket): write it again.
      this.#probe.written = false;
      void this.#writeProbe();
      throw error;
    }
  }

  async #checkReadiness(): Promise<Readiness> {
    const timeoutMs = READINESS_TIMEOUT_MS;
    const run = async (check: (timeoutMs: number) => Promise<unknown>): Promise<{ ok: boolean; ms: number; error?: string }> => {
      const started = performance.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([check(timeoutMs), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs)))]);
        return { ok: true, ms: Math.round(performance.now() - started) };
      } catch (error) {
        return { ok: false, ms: Math.round(performance.now() - started), error: redactSecrets(error instanceof Error ? error.message : String(error)) };
      } finally {
        clearTimeout(timer);
      }
    };
    const snapshotsOn = this.snapshots.enabled;
    const [postgres, encryptionKey, snapshotStore] = await Promise.all([
      run((ms) => this.store.ping(ms)),
      run((ms) => this.store.checkKey(ms)),
      snapshotsOn ? run((ms) => this.#checkSnapshotStore(ms)) : Promise.resolve(undefined),
    ]);
    const state = (check: { ok: boolean } | undefined): ReadinessState => (check === undefined ? "skipped" : check.ok ? "ok" : "failed");
    const checks = { postgres: state(postgres), encryptionKey: state(encryptionKey), snapshotStore: state(snapshotStore) };
    const required = [postgres, encryptionKey, ...(this.config.readiness.snapshotStore === "require" ? [snapshotStore] : [])];
    const ready = required.every((check) => check === undefined || check.ok);
    const details = Object.fromEntries(Object.entries({ postgres, encryptionKey, snapshotStore }).filter(([, check]) => check).map(([name, check]) => [name, { ms: check!.ms, ...(check!.error ? { error: check!.error } : {}) }]));
    const failed = Object.entries(checks).filter(([, value]) => value === "failed");
    if (failed.length) this.logger.warn("A readiness check failed", { failed_checks: failed.map(([name]) => name), error: failed.map(([name]) => `${name}: ${details[name]?.error}`).join("; ") });
    return { ready, checks, ticks: await this.#ticks(), details };
  }

  /** Readiness's report on background jobs (Readiness.ticks): whether a scheduler calls them as often as they need. */
  async #ticks(): Promise<NonNullable<Readiness["ticks"]>> {
    if (this.config.background.mode === "in-process") return { state: "in-process" };
    if (!this.cronSecret) return { state: "off" };
    const stale = await this.jobs.stale().catch(() => undefined);
    if (stale === undefined) return { state: "ok" };
    if (!stale.length) return { state: "ok" };
    if (await this.#ticksIdle?.().catch(() => false)) return { state: "idle", stale };
    this.logger.warn("Background jobs have not run for longer than twice their interval; is the scheduler calling /internal/tick?", { failed_checks: stale });
    return { state: "stale", stale };
  }

  /** `auth.password` (beyond the contract's fields) tells clients that POST /v1/auth/login works. */
  wellKnown(): WellKnown & { auth: { password: boolean } } {
    const oidc = this.accounts.cliOidc;
    const password = this.accounts.passwordLogin;
    return {
      name: "islet",
      instanceName: this.config.instanceName,
      protocols: [PROTOCOL],
      apiBase: `${this.config.publicUrl.replace(/\/$/, "")}/v1`,
      auth: oidc ? { kind: "oidc", issuer: oidc.issuer, clientId: oidc.clientId, password } : { kind: "token", password },
      mode: this.config.mode,
      ...(this.billing ? { billing: { payments: this.billing.payments } } : {}),
    };
  }

  /** The audit wrapper, for modules that live outside the broker (billing). */
  get audited(): Audited {
    return this.#audited;
  }

  /** Cloud mode: binds plan-based entitlements and, with a payment provider, the `billing-sync` job. */
  attachBilling(billing: BillingService): void {
    this.billing = billing;
    this.entitlements = billing.entitlements;
    if (billing.sync) {
      const sync = billing.sync;
      this.jobs.register({ name: "billing-sync", everyMs: sync.everyMs, run: (batch, cursor) => sync.run(batch, cursor) });
    }
  }

  /** Whose plan covers what `owner` (a user id, or `org:<slug>`) does. */
  static subjectOf(owner: string, userId: string = owner): Subject {
    const slug = orgSlugOf(owner);
    return slug ? { userId, org: slug } : { userId: owner };
  }

  async hello(user: Principal, body: unknown): Promise<HelloResponse> {
    const request = parseOrThrow(HelloRequest, body, "hello");
    if (!request.protocols.includes(PROTOCOL)) {
      throw new IsletError("unsupported_protocol", `this broker speaks ${PROTOCOL}; client offered ${request.protocols.join(", ")}`);
    }
    const wanted = request.runtimes.map((ref) => parseRuntimeRef(ref));
    const runtimes = wanted.length ? this.runtimes.filter((r) => wanted.some((w) => w.name === r.name && satisfies(r.version, w.version))) : this.runtimes;
    const defaults = this.#defaultRuntimes();
    return {
      protocol: PROTOCOL,
      user: { id: user.id, ...(user.name ? { name: user.name } : {}) },
      quotas: { ...this.policy.limits.perUser, used: await this.store.usage(user.id) },
      runtimes: runtimes.map(({ hidden, always, root, ...runtime }) => ({
        ...runtime,
        ...(hidden ? { hidden } : {}),
        ...(always ? { always } : {}),
        ...(defaults.includes(runtime.name) ? { default: true } : {}),
        ...(root ? { root } : {}),
      })),
    };
  }

  async create(user: Principal, body: unknown): Promise<Environment> {
    const request = this.#withinLimits(user, parseOrThrow(CreateEnvironmentRequest, body, "request"));
    const requestId = request.requestId ?? randomUUID();
    if (request.personal && request.org !== undefined) throw new IsletError("invalid_spec", "personal and org each say whose it is: give one", { path: "personal" });
    // Restoring a snapshot: one the caller may manage (`snapshots` on its environment), and the new environment
    // lands where that one's data may go (#landing): an org's stays in the org unless its admin takes it out.
    let restoreFrom: string | undefined;
    let owner: string;
    if (request.restoreFrom !== undefined) {
      if (!this.snapshots.enabled) throw new IsletError("policy_denied", this.snapshots.offReason, { path: "restoreFrom" });
      const snapshot = await this.#snapshotFor(user, request.restoreFrom, { path: "restoreFrom" });
      restoreFrom = snapshot.id;
      owner = await this.#landing(user, (await this.store.getEnv(snapshot.envId))!, request, "restore");
    } else {
      // In an org: the caller must be one of its members; anyone else is told there is no such org.
      owner = request.org === undefined ? user.id : await this.#orgOwnerFor(user, request.org);
    }
    const existing = await this.store.findByRequest(owner, requestId);
    if (existing) return this.#view(existing);

    let specHashForAudit: string | null = null;
    return this.#auditedEnv(user.id, "create", null, () => specHashForAudit, async () => {
      if (request.name !== undefined && (await this.store.nameTaken(owner, request.name))) {
        throw new IsletError("conflict", owner === user.id ? `you already have an environment named ${request.name}` : `${orgSlugOf(owner)} already has an environment named ${request.name}`, { path: "name" });
      }
      const name = request.name ?? (await this.#freeName(owner, user.limits?.name?.slice(0, -1)));
      const generatedName = request.name === undefined;
      const provider = await this.providers.resolve(user, request.provider);
      const { layers, spec, runtimes } = await this.#resolveRequest(user, request);
      const { template } = layers;
      specHashForAudit = specHash(spec);
      // What the provider cannot meet is refused here too, the same way for every provider, before it is asked.
      const unmet = unmetFields(spec, await this.providers.capabilities(provider.client), provider.name, this.#unmetOptions);
      if (unmet[0]) throw new IsletError("unsupported_field", unmet[0].reason, { path: unmet[0].field });
      // forwardPorts are Islet's to meet (previews), so Islet says what it cannot preview.
      checkForwardPorts(spec.forwardPorts);

      const row = await this.#provision(user, { name, generatedName, provider, spec, runtimes, labels: request.labels, template: template?.name, requestId, owner, ...(restoreFrom ? { restoreFrom } : {}) });
      if (request.repo && request.useRepoConfig === false) await this.store.setUseRepoConfig(row.envId, false);
      await this.templates.countUse(layers);
      return { result: this.#toEnvironment(row, { state: row.state }, await this.#pauseLevels(row)), envId: row.envId };
    });
  }

  /** The spec a create would give the provider: the template, the repo's file, the user's overrides and the request, through policy. */
  async #resolveRequest(
    user: Principal,
    request: { template?: string | undefined; spec?: Spec | undefined; repo?: { url: string; ref?: string | undefined } | undefined; useRepoConfig?: boolean | undefined; runtimes?: (string | RuntimeRequest)[] | undefined },
  ) {
    if (request.repo) refuseRepoCredentials(request.repo.url);
    const repoSpec = request.spec ?? (request.repo && request.useRepoConfig !== false ? await this.#readRepo(user.id, request.repo) : undefined);
    const layers = await this.templates.layers(user, request.template ?? repoSpec?.customizations?.islet?.template);
    const { defaults, template } = layers;
    const requestLayer: Spec = {
      customizations: {
        islet: {
          ...(request.repo ? { repo: { url: request.repo.url, ...(request.repo.ref ? { ref: request.repo.ref } : {}) } } : {}),
          ...(request.runtimes?.length ? { runtimes: request.runtimes.map((r) => runtimeRef(parseRuntimeRef(r))) } : {}),
        },
      },
    };
    const overrides = await this.store.getOverrides(user.id);
    const resolved = withSpanSync("resolve spec", {}, () => resolveSpec({ defaults, template, repo: repoSpec, user: overrides, request: requestLayer }));
    // Whichever layer named the repo (a template, the user's overrides, a spec given whole), not only the request.
    const resolvedRepo = resolved.spec.customizations?.islet?.repo?.url;
    if (resolvedRepo) refuseRepoCredentials(resolvedRepo);
    const runtimes = this.#runtimes(resolved.spec);
    const spec = withSpanSync("check policy", {}, () => checkPolicy(resolved.spec, this.policy, { user: user.id, runtimes }));
    return { layers, spec, runtimes };
  }

  /**
   * POST /v1/specs:check: what a create would resolve, checked against one provider or every provider the
   * caller can use, from their capabilities alone: whether each can meet it, what it cannot and why, and where
   * it would place it. Nothing is created. Spec and policy problems are reported in `error`, not thrown.
   */
  async checkSpec(user: Principal, body: unknown): Promise<SpecCheckResponse> {
    const request = parseOrThrow(SpecCheckRequest, body, "check");
    let spec: ResolvedSpec | undefined;
    let error: SpecCheckResponse["error"];
    try {
      spec = (await this.#resolveRequest(user, request)).spec;
      // What create refuses for every provider, as create does.
      checkForwardPorts(spec.forwardPorts);
    } catch (cause) {
      if (!(cause instanceof IsletError) || !["invalid_spec", "locked_field", "policy_denied", "forbidden", "unsupported_field", "not_found"].includes(cause.code)) throw cause;
      error = { code: cause.code, message: cause.message, ...(cause.path ? { path: cause.path } : {}) };
    }
    const targets = request.provider === undefined ? await this.#usableProviders(user) : [await this.providers.resolve(user, request.provider)];
    // What a create naming no provider would use: a token's own provider (its limits), or the default.
    const limited = user.limits?.provider ? await this.providers.resolve(user, user.limits.provider).catch(() => undefined) : undefined;
    const usedByDefault = (target: { name: string; scope: string }) => (limited ? target.name === limited.name && target.scope === limited.scope : target.scope === "shared" && target.name === this.providers.defaultName);
    const providers = spec
      ? await Promise.all(
          targets.map(async (target): Promise<SpecCheckProvider> => {
            const base = { provider: target.name, scope: target.scope };
            let capabilities;
            try {
              capabilities = await this.providers.capabilities(target.client);
            } catch (cause) {
              // The provider's own error text is the operator's business (hosts, credentials): logged, not returned.
              this.logger.warn("Spec check could not ask a provider for its capabilities", { error: cause });
              return { ...base, ok: false, unsupported: [], error: "Islet could not reach this provider to ask what it can run. Try again shortly, or pick another provider." };
            }
            const unsupported = unmetFields(spec!, capabilities, target.name, this.#unmetOptions);
            // Its price, from the first pricing source that answers: New Environment shows it per provider.
            const priced = unsupported.length ? {} : await this.#estimate(target, spec!).catch(() => ({}) as Priced);
            return {
              ...base,
              ok: unsupported.length === 0,
              unsupported,
              ...(unsupported.length ? {} : { placement: placementFor(spec!, capabilities) }),
              ...(priced.estimate ? { estimate: priced.estimate } : priced.unpriced ? { unpriced: priced.unpriced.reason } : {}),
              // What a create naming no provider would use: its estimate is the one to show.
              ...(usedByDefault(target) ? { default: true } : {}),
            };
          }),
        )
      : [];
    const region = spec?.customizations.islet.region;
    const notes = region && !isPortableRegion(region) ? [{ severity: "warning" as const, text: `${region} is not a portable region (eu, us, asia, or narrowed like eu-de), so only providers that know that location run this spec.` }] : [];
    return { ok: !error, ...(error ? { error } : {}), ...(spec ? { resolved: spec, specHash: specHash(spec) } : {}), notes, providers };
  }

  /** Every provider the caller can create on: the shared ones and their own. */
  async #usableProviders(user: Principal) {
    const listed = await this.providers.list(user);
    const resolved = await Promise.all(listed.map((item) => this.providers.resolve(user, item.name).then((p) => (p.scope === item.scope ? p : undefined), () => undefined)));
    return resolved.filter((p): p is NonNullable<typeof p> => !!p);
  }

  /**
   * POST /v1/environments/{id}:recreate: a new environment from a recently deleted one's resolved spec,
   * template, runtimes and labels, through today's policy, quotas and secrets.
   */
  async recreate(user: Principal, ref: string, body?: unknown): Promise<Environment> {
    const request = parseOrThrow(RecreateRequest, body ?? {}, "recreate");
    let specHashForAudit: string | null = null;
    const envId = ref.startsWith("env-") ? ref : null;
    return this.#auditedEnv(user.id, "recreate", envId, () => specHashForAudit, async () => {
      // An envId, or the caller's newest deleted environment of that name (or owner/name, their own).
      const slash = ref.indexOf("/");
      const [owner, wanted] = slash === -1 ? [user.id, ref] : [ref.slice(0, slash), ref.slice(slash + 1)];
      const missing = () => new IsletError("not_found", `no recently deleted environment ${ref}`);
      const candidate = (await this.store.getEnv(ref)) ?? (await this.store.deletedEnvByName(owner, wanted)) ?? (slash === -1 ? undefined : await this.store.deletedEnvByName(orgOwner(owner), wanted));
      if (!candidate) throw missing();
      // By the caller's role on it (owner: its owner, or an org's owners and admins and the member who made it)
      // and within a token's limits, as every environment route is.
      const found = await this.#access(user, candidate.envId, { includeDeleted: true, action: "restore" }).catch((error: unknown) => {
        throw error instanceof IsletError && error.code === "not_found" ? missing() : error;
      });
      // The same requestId gets the same new environment back (a retried or pending recreate), however it ended.
      const requestId = `recreate:${found.envId}:${request.requestId ?? randomUUID()}`;
      const made = await this.store.findByRequest(found.owner, requestId);
      if (made) return { result: await this.#view(made), envId: made.envId };
      return this.#leased(found.envId, async (row) => this.#recreateFrom(user, ref, row, requestId, (hash) => (specHashForAudit = hash)));
    }, { from: ref });
  }

  /** A recreate, holding the deleted environment's lease (so two recreates of it never run at once). */
  async #recreateFrom(user: Principal, ref: string, row: EnvRow, requestId: string, audit: (hash: string) => void): Promise<{ result: Environment; envId: string }> {
    {
      // Checked again under the lease: the row as it is now (the caller's role was checked on it by recreate).
      if (!row || row.state !== "deleted" || !row.deletedAt || (await this.retention.deletedUntil(row.owner, row.deletedAt)) <= this.#now()) {
        throw new IsletError("not_found", `no recently deleted environment ${ref}`);
      }
      const provider = await this.providers.resolve(user, row.provider);
      if (provider.scope !== row.providerScope) throw new IsletError("invalid_spec", `provider ${row.provider} is no longer available`, { path: "provider" });
      const resolved = withoutRepoCredentials(unstamp(row.spec, this.policy));
      const runtimes = this.#rowRuntimes(row);
      const spec = withSpanSync("check policy", {}, () => checkPolicy(resolved, this.policy, { user: user.id, runtimes }));
      audit(specHash(spec));
      // Its owner's again (a person's, or an org's), under the old name if nobody took it since.
      const owner = row.owner;
      const generatedName = await this.store.nameTaken(owner, row.name);
      const name = generatedName ? await this.#freeName(owner) : row.name;
      const created = await this.#provision(user, { name, generatedName, provider, spec, runtimes, labels: row.labels, template: row.template, requestId, owner });
      // Made as the deleted one was: a resume of this one reads the repo's own config only if that one did.
      if (row.useRepoConfig === false) await this.store.setUseRepoConfig(created.envId, false);
      return { result: this.#toEnvironment(created, { state: created.state }, await this.#pauseLevels(created)), envId: created.envId };
    }
  }

  /** Quotas, secrets, the provider's create, the row and its forwarded ports: what creating and recreating share once policy has passed. */
  async #provision(
    user: Principal,
    input: { name: string; generatedName?: boolean; provider: Awaited<ReturnType<Providers["resolve"]>>; spec: ResolvedSpec; runtimes: RuntimeRequest[]; labels: Record<string, string>; template: string | undefined; requestId: string; owner?: string; source?: DiskSource; restore?: SnapshotRow; restoreFrom?: string },
  ): Promise<EnvRow> {
    const { provider, spec, runtimes, labels, requestId } = input;
    // An org's environment is the org's (`org:<slug>`): its names, its quota; the member who made it is kept.
    const owner = input.owner ?? user.id;
    // The name (given, generated, or carried over from a deleted environment) and labels reach the provider in
    // this call, which may repeat them in an error: they are personal data of this call, whoever chose them.
    addPersonal([input.name, ...Object.values(labels)]);
    if (provider.scope === "user") addPersonal([provider.name], { idShaped: true });
    addEnvironmentNames([input.name]);
    // The resolved image (from the template, the repo or the request) may come back in the provider's error.
    addImageReferences([spec.image]);
    const used = await this.store.usage(owner);
    const limits = this.policy.limits.perUser;
    const who = owner === user.id ? `user ${user.id}` : `org ${orgSlugOf(owner)}`;
    if (used.total >= limits.total) throw new IsletError("quota_exceeded", `${who} already has ${used.total} of ${limits.total} environments`);
    if (used.running >= limits.running) throw new IsletError("quota_exceeded", `${who} already has ${used.running} of ${limits.running} running environments`);
    // A budget's hard cap refuses what would spend more in its scope (next.md section 10).
    await this.costs.refuseOverCap(user, { owner, template: input.template });
    const priced = await this.#estimate(provider, spec).catch((error: unknown) => (this.logger.warn("Pricing a new environment failed; the cost-refresh job tries again", { error }), {}) as Priced);
    const estimate = priced.estimate;

    const hash = specHash(spec);
    const { secrets, git } = await this.#secrets(user.id, spec);
    const place = { owner, providerScope: provider.scope as EnvRow["providerScope"], providerOwner: provider.owner, provider: provider.name };
    // A snapshot it starts from must be one an environment there can restore: refused up front, saying what to configure.
    if (input.restore) await this.snapshots.mustRestoreOn(input.restore, place);
    if (input.restoreFrom) {
      const from = await this.store.getSnapshot(input.restoreFrom);
      if (from) await this.snapshots.mustRestoreOn(from, place);
    }
    // Derived from the request: a retry, or the job finishing it, that attaches to the agent's create records the
    // credential that create was given.
    const access = await this.#envAccess(place, `create\0${owner}\0${requestId}`);
    // Starting from a snapshot: its restore step waits for the credential and the snapshot recorded below, which
    // can only be once the provider has said its envId, rather than start empty if it asks first.
    if (access && (input.restore || input.restoreFrom)) access.islet = { ...access.islet, restore: true };
    // Create-to-ready counts from before the provider's create, which can take most of it.
    const since = new Date(this.#now()).toISOString();
    const created = await provider.client.call("create", {
      requestId: sha256(`${owner}\0${requestId}`).slice(0, 32),
      owner: user.id,
      spec: forProvider(spec),
      specHash: hash,
      labels,
      runtimes: withControl(runtimes),
      secrets,
      assertion: this.#assertion(),
      ...(git ? { git } : {}),
      ...(access ? { islet: access.islet } : {}),
      ...this.#telemetry(),
      context: this.#context(input.name),
      ...(input.source ? { source: input.source } : {}),
    });
    if (!PROVIDER_ENV_ID.test(created.envId)) {
      await provider.client.call("delete", { envId: created.envId }).catch(() => undefined);
      throw new IsletError("internal", `provider ${provider.name} returned an envId that does not start with env-, which Islet refuses: ids and names must never look alike`);
    }
    const at = new Date(this.#now()).toISOString();
    const lifecycle = spec.customizations.islet.lifecycle;
    const insert = (name: string) => this.store.insertEnv({
      envId: created.envId,
      name,
      providerScope: provider.scope,
      providerOwner: provider.owner,
      provider: provider.name,
      owner,
      createdBy: user.id,
      template: input.template,
      requestId,
      specHash: hash,
      spec,
      runtimes,
      labels,
      state: created.state,
      createdAt: at,
      lastActiveAt: at,
      idleTimeout: lifecycle?.idleTimeout,
      ttl: lifecycle?.ttl,
      ...(estimate ? { cost: this.costs.stored(estimate) } : priced.unpriced ? { unpriced: priced.unpriced } : {}),
    });
    await insert(input.name);
    let row = await this.store.findByRequest(owner, requestId);
    // A name the broker picked that another create took meanwhile: pick another rather than refuse.
    for (let attempt = 0; !row && input.generatedName && attempt < 5; attempt++) {
      const name = await this.#freeName(owner);
      addEnvironmentNames([name]);
      await insert(name);
      row = await this.store.findByRequest(owner, requestId);
    }
    if (!row) {
      // Someone took the name while the provider created this: it goes again rather than linger unrecorded.
      await provider.client.call("delete", { envId: created.envId }).catch(() => undefined);
      throw new IsletError("conflict", `you already have an environment named ${input.name}`, { path: "name" });
    }
    // The snapshot to restore, before its credential works: a restore step that asks has its answer.
    if (input.restoreFrom) await this.store.setRestoreFrom(created.envId, input.restoreFrom);
    if (input.restore) {
      // Its own copy, likewise.
      try {
        // The fork's own, owned as the fork is (by the forker, whoever owns the source).
        const copy = await this.snapshots.copyTo(input.restore, created.envId, owner);
        await this.store.setRestoreFrom(created.envId, copy.id);
      } catch (error) {
        // It never came to be: deleted on its provider and forgotten, not listed as a deleted environment.
        await provider.client.call("delete", { envId: created.envId }).catch(() => undefined);
        await this.store.forgetEnv(created.envId);
        throw error;
      }
    }
    if (access) await this.store.setEnvToken(created.envId, access.hash);
    // devcontainer.json's forwardPorts: exposed privately, previewed through the gateway on every provider. Here,
    // so a recreate and a resume of a deleted environment get them as a create does.
    await this.ports.exposeForwarded(created.envId, user.id, spec.forwardPorts);
    await this.store.awaitReady(created.envId, "create", since);
    return (await this.store.findByRequest(owner, requestId))!;
  }

  /** A generated name (`brisk-otter`) the owner has no live environment by. */
  /** A generated name free among the owner's; with a token's name limit (`ci-*`), one that starts with its prefix. */
  #freeName(owner: string, prefix = ""): Promise<string> {
    if (!prefix) return freeName((name) => this.store.nameTaken(owner, name));
    return freeName((name) => this.store.nameTaken(owner, `${prefix}${name}`.slice(0, 39).replace(/-+$/, ""))).then((name) => `${prefix}${name}`.slice(0, 39).replace(/-+$/, ""));
  }

  /**
   * A create by a token with limits: only from its template, on its provider, named with its prefix. What the
   * request leaves out the limits fill in; what it asks for otherwise is refused, saying which limit.
   */
  #withinLimits<R extends { template?: string | undefined; provider?: string | undefined; name?: string | undefined; spec?: unknown; repo?: unknown; useRepoConfig?: boolean | undefined }>(user: Principal, request: R): R {
    const limits = user.limits;
    if (!limits) return request;
    const refuse = (what: string, path: string) => new IsletError("forbidden", `this token may only create environments ${what}`, { path });
    if (limits.template && request.template !== undefined && request.template !== limits.template) throw refuse(`from template ${limits.template}`, "template");
    // The template decides the image and the commands: a spec, or a repo's own devcontainer.json, would choose them instead.
    if (limits.template && request.spec !== undefined) throw refuse(`from template ${limits.template}, without a spec of their own`, "spec");
    if (limits.template && request.repo !== undefined && request.useRepoConfig !== false) throw refuse(`from template ${limits.template}: a repo only with useRepoConfig false, so its devcontainer.json is not used`, "useRepoConfig");
    if (limits.provider && request.provider !== undefined && request.provider !== limits.provider) throw refuse(`on provider ${limits.provider}`, "provider");
    if (limits.name && request.name !== undefined && !request.name.startsWith(limits.name.slice(0, -1))) throw refuse(`named ${limits.name}`, "name");
    return { ...request, ...(limits.template ? { template: limits.template } : {}), ...(limits.provider ? { provider: limits.provider } : {}) };
  }

  /** PATCH /v1/environments/{id}: a new name, unique among the owner's environments. The envId, and share links, stay. */
  async rename(user: Principal, ref: string, body: unknown): Promise<Environment> {
    const { name } = parseOrThrow(RenameEnvironmentRequest, body, "rename");
    return this.#verb(user, "rename", ref, async (found) => {
      // The name is the owner's to choose (the role check: rename needs the owner); others address it as owner/name.
      // Under the lifecycle lease, as every lifecycle change is: a delete (or recreate, resume) in progress reads
      // and keeps the name it started with, and a rename waits for it, then finds a deleted one not there.
      const renamed = await this.#leased(found.envId, async (row) => {
        if (row.state === "deleted") throw new IsletError("not_found", `environment ${ref} not found`);
        if (name === row.name) return undefined;
        await this.#namedInNetworks(row.envId, name);
        await this.store.rename(row.envId, name);
        // What the row says after the rename (another may have come between), with the version kept with it: the
        // row's counter grows past the database's clock, so neither a broker's clock nor a restore sets it back.
        return (await this.store.getEnv(row.envId)) ?? row;
      });
      // Told to the environment after the lease is let go: a slow answer holds up no pause or delete.
      if (renamed) await this.#pushName(renamed, renamed.name, renamed.renameVersion ?? 0);
      return this.#view((await this.store.getEnv(found.envId))!);
    });
  }

  /**
   * A rename reaches a running environment at once, through its control runtime, for the login shells and
   * commands started after it; one that is not running (or does not answer within 5 s) gets it at its next
   * start, with the rest of its context.
   */
  async #pushName(row: EnvRow, name: string, version: number): Promise<void> {
    if (!ACTIVE.has(row.state) || row.pause?.archived) return;
    try {
      const access = await this.#controlAccess(row, "system", "context");
      // Queued for the agent, which pushes it through its own gateway; a stopped agent's environment takes it at its next start.
      if (access.agent) return await this.agents.send(access.agent.id, access.agent.provider, "control.context", { envId: row.envId, token: access.token, open: { type: "context", name, version } });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => (connection.close(), reject(new IsletError("backend_unavailable", "the environment did not answer within 5 s"))), 5000);
        const connection = openControl({
          url: access.url,
          token: access.token,
          // A registered gateway at the address checked just now, never a second lookup.
          ...(access.pinned ? { WebSocket: WsWebSocket as unknown as typeof WebSocket, socketOptions: { lookup: pinnedLookup(access.pinned) } } : {}),
          open: { type: "context", name, version },
          handlers: { exit: () => (clearTimeout(timer), resolve()), error: (error) => (clearTimeout(timer), reject(error)) },
        });
      });
    } catch (error) {
      this.logger.info("A rename reaches the running environment at its next start, since pushing it now failed", { env_id: row.envId, error });
    }
  }

  /** GET /v1/environments: a page of what the caller may see, live from the providers (or recently deleted ones). */
  async list(user: Principal, input: unknown = {}): Promise<EnvironmentPage> {
    const query = parseOrThrow(ListEnvironmentsQuery, input, "query");
    const labels = Object.fromEntries(query.label.map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)]));
    const orgs = await this.orgs.memberships(user.id);
    const { rows: listed, nextCursor } = await this.store.listEnvs({
      viewer: query.all && user.admin ? undefined : user.id,
      scope: query.scope,
      limits: user.limits,
      orgs: { all: [...orgs.keys()], admin: [...orgs].filter(([, role]) => role !== "member").map(([slug]) => slug) },
      deleted: query.deleted,
      deletedKept: { now: new Date(this.#now()).toISOString(), rule: this.retention.rule("deletedDays") },
      states: query.state,
      template: query.template,
      provider: query.provider,
      labels,
      q: query.q,
      limit: query.limit,
      cursor: query.cursor,
    });
    // Where shares stay within orgs, one with a person who has since left every org they shared with the owner
    // gives nothing (#roleFor): such rows are left out here as they are refused there, and the role shown is that one.
    const counted = new Map<string, AccessRole>();
    const rows =
      this.policy.sharing.sameOrg || this.config.mode === "cloud"
        ? (
            await Promise.all(
              listed.map(async (row) => {
                if ((query.all && user.admin) || row.owner === user.id) return row;
                const role = await this.#roleFor(user, row);
                if (role) counted.set(row.envId, role);
                return role ? row : undefined;
              }),
            )
          ).filter((row): row is EnvRow => !!row)
        : listed;
    const zones = query.deleted ? undefined : await this.zones.summary();
    const items = query.deleted
      ? rows.map((row) => this.#toEnvironment(row, { state: "deleted" }))
      : (await this.#live(rows)).map((env) => (zones?.has(env.envId) ? { ...env, zones: zones.get(env.envId)! } : env));
    // What the caller may do with each: owner, or the role its shares give.
    const shared = await this.store.shareRoles(rows.filter((row) => row.owner !== user.id).map((row) => row.envId), user.id, [...orgs.keys()]);
    const byId = new Map(rows.map((row) => [row.envId, row]));
    const access = (env: Environment): AccessRole => {
      const row = byId.get(env.envId)!;
      const slug = orgSlugOf(row.owner);
      const inOrg = slug ? orgs.get(slug) : undefined;
      if (user.admin || row.owner === user.id || (inOrg && (inOrg !== "member" || row.createdBy === user.id))) return "owner";
      return counted.get(env.envId) ?? highest(shared.get(env.envId) ?? []) ?? "viewer";
    };
    // A viewer sees the spec's names, not its values (viewer-spec.ts).
    return { items: items.map((env) => ({ ...forRole(env, access(env)), access: access(env) })), ...(nextCursor ? { nextCursor } : {}) };
  }

  /** Each row with its provider's current status: one `list` call per provider. */
  async #live(rows: EnvRow[]): Promise<Environment[]> {
    return this.#withAgents(await this.#liveNow(rows), rows);
  }

  /**
   * Environments whose provider runs on an agent say which, and whether it is online: an offline agent's
   * environments show their last known state, and calls to them wait or fail (docs/agent.md).
   */
  async #withAgents<E extends Environment>(envs: E[], rows: readonly Pick<EnvRow, "envId" | "providerScope" | "providerOwner" | "provider">[]): Promise<E[]> {
    const seen = new Map<string, Promise<Environment["agent"]>>();
    const agentOf = (row: Pick<EnvRow, "providerScope" | "providerOwner" | "provider">) => {
      if (row.providerScope !== "user") return Promise.resolve(undefined);
      const key = `${row.providerOwner}\0${row.provider}`;
      let found = seen.get(key);
      if (!found) {
        found = this.store.getProvider(row.providerOwner, row.provider).then((provider) => (provider ? this.agents.forProvider(provider) : undefined));
        seen.set(key, found);
      }
      return found;
    };
    const byId = new Map(rows.map((row) => [row.envId, row]));
    return Promise.all(
      envs.map(async (env) => {
        const row = byId.get(env.envId);
        const agent = row ? await agentOf(row) : undefined;
        return agent ? { ...env, agent } : env;
      }),
    );
  }

  async #liveNow(rows: EnvRow[]): Promise<Environment[]> {
    const byProvider = new Map<string, EnvRow[]>();
    for (const row of rows) {
      const key = `${row.providerScope}/${row.providerOwner}/${row.provider}`;
      byProvider.set(key, [...(byProvider.get(key) ?? []), row]);
    }
    const statuses = new Map<string, Environment>();
    // Every row's names at once; then one client, one list and one set of levels per provider.
    this.providers.scope(rows);
    await Promise.all(
      [...byProvider.values()].map(async (group) => {
        const client = await this.providers.forEnv(group[0]!).catch(() => undefined);
        const items = client
          ? await client.call("list", {}).then(
              (r) => r.items,
              (error: unknown) => void this.logger.warn("Listing a provider's environments failed; they show their last known state", { error }),
            )
          : undefined;
        const offered = await this.#providerLevels(client);
        const reported = new Map(items?.map((s) => [s.envId, s]));
        // Missing from the list is not gone: a provider may list partially (a host that did not answer). Each is
        // asked its own status, briefly; only not_found makes it deleted, anything else keeps its last state.
        const missing = items && client ? group.filter((row) => !row.pause?.archived && row.state !== "deleted" && !reported.has(row.envId)) : [];
        const confirmed = client ? await this.#confirmGone(client, missing) : new Map<string, Pick<Status, "state">>();
        await Promise.all(
          group.map(async (row) => {
            // Per row only the notes: they depend on the environment's own spec (a disk wiped on pause).
            const levels = row.state === "deleted" ? [] : this.#rowLevels(row, offered);
            // An archived environment is not on its provider any more; what the broker knows is all there is.
            if (row.pause?.archived) return statuses.set(row.envId, this.#toEnvironment(row, { state: "paused" }, levels));
            const status = this.#archiving(row, reported.get(row.envId) ?? confirmed.get(row.envId));
            if (status) await this.#observe(row, status.state);
            statuses.set(row.envId, this.#toEnvironment(row, status ?? { state: row.state }, levels));
          }),
        );
      }),
    );
    return rows.map((row) => statuses.get(row.envId)!).filter((env) => env.state !== "deleted");
  }

  /** An environment its provider's list left out: what its own status says, `deleted` only for not_found, else unknown. */
  async #confirmGone(client: Awaited<ReturnType<Providers["forEnv"]>>, rows: EnvRow[]): Promise<Map<string, Pick<Status, "state">>> {
    const out = new Map<string, Pick<Status, "state">>();
    const now = this.#now();
    // One whose status just failed is not asked again for a while: a list never waits on the same blip twice.
    const due = rows.filter((row) => (this.#goneUnknownUntil.get(row.envId) ?? 0) <= now);
    let failed = 0;
    let lastError: unknown;
    let next = 0;
    // One budget for the whole list, not one per environment: past it, the rest keep their last state.
    const deadline = performance.now() + GONE_TIMEOUT_MS;
    const worker = async () => {
      while (next < due.length && performance.now() < deadline) {
        const row = due[next++]!;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<GoneCheck>((resolve) => {
          timer = setTimeout(() => resolve({ error: new IsletError("backend_unavailable", `status did not answer within ${GONE_TIMEOUT_MS / 1000} s`) }), Math.max(0, deadline - performance.now()));
        });
        const result = await Promise.race([this.#goneCheck(client, row.envId), late]);
        clearTimeout(timer);
        if ("error" in result) {
          failed++;
          lastError = result.error;
          // Marked now, not only when the call gives up a moment later: a list right after this one does not ask again.
          this.#goneUnknownUntil.set(row.envId, this.#now() + GONE_RETRY_MS);
        } else out.set(row.envId, result);
      }
    };
    await Promise.all(Array.from({ length: Math.min(GONE_CONCURRENCY, due.length) }, worker));
    // Those the budget ran out before: as unknown as a failed one, so the next list does not wait on them either.
    for (const row of due.slice(next)) {
      failed++;
      this.#goneUnknownUntil.set(row.envId, this.#now() + GONE_RETRY_MS);
    }
    if (failed) this.logger.warn("A provider's list left out environments whose status did not answer; they show their last known state", { count: failed, error: lastError });
    return out;
  }

  /**
   * One status call per left-out environment however many lists ask at once: a list that comes while one is under way
   * waits on that call. The call is given up (a CLI provider killed, an HTTP request aborted) once its budget is spent.
   */
  #goneCheck(client: Awaited<ReturnType<Providers["forEnv"]>>, envId: string): Promise<GoneCheck> {
    const running = this.#goneInFlight.get(envId);
    if (running) return running;
    // One that failed since this list looked: a list never waits on the same blip twice.
    if ((this.#goneUnknownUntil.get(envId) ?? 0) > this.#now()) return Promise.resolve({ error: new IsletError("backend_unavailable", "status failed a moment ago") });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), GONE_TIMEOUT_MS);
    // Settled at the budget even by a client that cannot stop its call, so the shared entry never outlives it.
    const given = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true }));
    const check = Promise.race([client.call("status", { envId }, { signal: abort.signal }), given])
      .then(
        (status): GoneCheck => {
          this.#goneUnknownUntil.delete(envId);
          return { state: status.state };
        },
        (error: unknown): GoneCheck => {
          if (error instanceof IsletError && error.code === "not_found") {
            this.#goneUnknownUntil.delete(envId);
            return { state: "deleted" };
          }
          this.#goneUnknownUntil.set(envId, this.#now() + GONE_RETRY_MS);
          return { error: abort.signal.aborted ? new IsletError("backend_unavailable", `status did not answer within ${GONE_TIMEOUT_MS / 1000} s`) : error };
        },
      )
      .finally(() => {
        clearTimeout(timer);
        this.#goneInFlight.delete(envId);
      });
    this.#goneInFlight.set(envId, check);
    return check;
  }

  /** Every environment `list` shows the caller, page by page. */
  async #everything(user: Principal): Promise<Environment[]> {
    const out: Environment[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.list(user, { limit: 200, ...(cursor ? { cursor } : {}) });
      out.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  /** GET /v1/environments:resumable: the caller's deleted environments that have snapshots. */
  async resumable(user: Principal): Promise<Resumable[]> {
    // Outside a token's limits reads as not there, deleted or not.
    const rows = (await this.store.resumableEnvsOf(user.id)).filter((row) => withinLimits(user.limits, row));
    const live = await this.store.liveEnvsOf(user.id);
    return Promise.all(
      rows.map(async (row) => {
        const snapshots = await this.snapshots.list(row.envId);
        const resumed = live.find((e) => e.requestId.startsWith(`resume:${row.envId}:`));
        return {
          environment: this.#toEnvironment(row, { state: "deleted" }),
          latest: snapshotView(snapshots[0]!),
          snapshots: snapshots.length,
          ...(resumed ? { resumedAs: resumed.envId, resumedAsName: resumed.name } : {}),
        };
      }),
    );
  }

  async get(user: Principal, envId: string): Promise<Environment> {
    const row = await this.#access(user, envId);
    const access = this.#roles.get(row)!;
    // A viewer sees the spec's names, not its values (viewer-spec.ts); the event streams show this view too.
    return { ...forRole(await this.#view(row), access), access };
  }

  /** Brings a paused (or failed) environment back on its provider; an archived one, from its snapshot. */
  async #resumePaused(user: Principal, ref: string): Promise<Environment> {
    return this.#verb(user, "resume", ref, (found) => this.#leased(found.envId, async (row) => {
      const envId = row.envId;
      if (!ACTIVE.has(row.state) || row.pause?.archived) await this.costs.refuseOverCap(user, { owner: row.owner, template: row.template });
      if (row.pause?.archived) return this.#resumeArchived(row, row.pause.archived.snapshot);
      // Its provider was asked to delete it, and the archive has not recorded the answer yet.
      if (row.pause?.archive?.deleting) throw new IsletError("conflict", `environment ${row.name} is being archived; resume it again in a moment`, { retryable: true });
      if (!ACTIVE.has(row.state)) {
        const used = await this.store.usage(row.owner);
        if (used.running >= this.policy.limits.perUser.running) {
          throw new IsletError("quota_exceeded", `user ${row.owner} already has ${used.running} running environments`);
        }
      }
      {
        const provider = await this.providers.forEnv(row);
        // A running environment keeps its inputs (start is a no-op there), so its credential must keep working.
        const live = await provider.call("status", { envId }).then((s) => s.state, () => row.state);
        const since = new Date(this.#now()).toISOString();
        const resumed = await provider.call("resume", await this.#startRequest(row, !ACTIVE.has(live), `resume\0${envId}\0${row.pause?.since ?? row.lastActiveAt}`)).catch((error: unknown) => {
          // Gone from its provider, with a snapshot an archive took before it kept the disk after all: restore that.
          if (error instanceof IsletError && error.code === "not_found" && row.pause?.snapshot) return undefined;
          throw error;
        });
        if (!resumed) return this.#resumeArchived(row, row.pause!.snapshot!);
        const { state } = resumed;
        if (!ACTIVE.has(live)) await this.store.awaitReady(envId, "resume", since);
        await this.store.setState(envId, state);
        await this.store.setDesired(envId, "running");
        await this.store.setRecovery(envId, undefined);
        // Resuming cancels an archive still waiting for its snapshot, and any escalation.
        await this.store.setPause(envId, undefined, undefined);
        await this.store.touch([envId], new Date(this.#now()).toISOString());
        const now = (await this.store.getEnv(envId))!;
        return this.#toEnvironment(now, { state }, await this.#pauseLevels(now));
      }
    }));
  }

  /**
   * An archived environment comes back under its own envId: the provider creates it again on a fresh disk,
   * which restores the snapshot taken when it was archived.
   */
  async #resumeArchived(row: EnvRow, snapshot: string): Promise<Environment> {
    const archived = { snapshot };
    const used = await this.store.usage(row.owner);
    if (used.running >= this.policy.limits.perUser.running) throw new IsletError("quota_exceeded", `user ${row.owner} already has ${used.running} running environments`);
    const provider = await this.providers.forEnv(row);
    const { secrets, git } = await this.#secrets(row.owner, row.spec);
    const access = await this.#envAccess(row);
    // The snapshot must be named before the environment's restore step asks for it.
    await this.store.setRestoreFrom(row.envId, archived.snapshot);
    if (access) await this.store.setEnvToken(row.envId, access.hash);
    const since = new Date(this.#now()).toISOString();
    const created = await provider.call("create", {
      requestId: sha256(`${row.owner}\0archive:${row.envId}:${row.pause!.since}`).slice(0, 32),
      envId: row.envId,
      owner: row.owner,
      spec: forProvider(row.spec),
      specHash: row.specHash,
      labels: row.labels,
      // The same environment coming back: what it ran, control included for a row from before every row stored it.
      runtimes: withControl(row.runtimes),
      secrets,
      assertion: this.#assertion(),
      ...(git ? { git } : {}),
      ...(access ? { islet: access.islet } : {}),
      ...this.#telemetry(),
      context: this.#context(row.name),
    });
    if (created.envId !== row.envId) {
      // A provider that ignores the envId it was given: what it made is not this environment.
      await provider.call("delete", { envId: created.envId }).catch(() => undefined);
      throw new IsletError("internal", `provider ${row.provider} did not keep envId ${row.envId} when resuming it from its archive`);
    }
    await this.store.awaitReady(row.envId, "resume", since);
    await this.store.setState(row.envId, created.state);
    await this.store.setDesired(row.envId, "running");
    await this.store.setRecovery(row.envId, undefined);
    await this.store.setPause(row.envId, undefined, undefined);
    await this.store.touch([row.envId], since);
    const resumed = (await this.store.getEnv(row.envId))!;
    return this.#toEnvironment(resumed, { state: created.state }, await this.#pauseLevels(resumed));
  }

  /** The levels an environment can pause at: its provider's, then `archive` when snapshots are on. */
  async #pauseLevels(row: EnvRow): Promise<PauseDescriptor[]> {
    if (row.state === "deleted") return [];
    const levels = await this.#providerLevels(await this.providers.forEnv(row).catch(() => undefined));
    // Archive only where this environment's light snapshots have somewhere to go (an agent's store, under agent-only custody).
    const archivable = !levels.some((level) => level.level === ARCHIVE.level) || (await this.snapshots.enabledFor(row).catch(() => false));
    return this.#rowLevels(row, archivable ? levels : levels.filter((level) => level.level !== ARCHIVE.level));
  }

  /** The levels a provider offers, plus archive when snapshots are on. */
  async #providerLevels(client: ProviderClient | undefined): Promise<PauseDescriptor[]> {
    const capabilities = client && (await this.providers.capabilities(client).catch(() => undefined));
    return [...(capabilities?.pause ?? []), ...(this.snapshots.enabled ? [ARCHIVE] : [])];
  }

  /** A provider's levels for one environment: a warning on those that keep a disk its spec wipes. */
  #rowLevels(row: EnvRow, offered: PauseDescriptor[]): PauseDescriptor[] {
    // What each costs an hour for this environment's spec (next.md section 5), carried into the pause record.
    const levels = this.costs.levelsWithCost(row.cost, offered);
    if (row.spec.customizations.islet.lifecycle?.persistent !== false) return levels;
    const wiped = { severity: "warning" as const, text: "This environment's disk is wiped when it pauses (lifecycle.persistent: false)." };
    return levels.map((level) => (level.survives === "disk" ? { ...level, notes: [...level.notes, wiped] } : level));
  }

  /** An estimate of `spec` on `provider` (policy's sources in order), with every level it can pause at. */
  async #estimate(provider: { name: string; scope: string; owner: string; client: ProviderClient }, spec: ResolvedSpec): Promise<Priced> {
    const capabilities = await this.providers.capabilities(provider.client);
    const levels = [...capabilities.pause, ...(this.snapshots.enabled ? [ARCHIVE] : [])];
    return this.costs.price({ key: `${provider.scope}:${provider.owner}:${provider.name}`, name: provider.name, client: provider.client }, capabilities, forProvider(spec), levels);
  }

  /**
   * Prices an environment again (the cost-refresh job): new prices start a new ledger interval. When nothing
   * prices it now (policy changed currency, or its sources), its old prices stop: the ledger's open interval
   * ends, and it says why, not asked again until the pricing settings change.
   */
  async #price(envId: string): Promise<boolean> {
    const row = await this.store.getEnv(envId);
    if (!row || row.state === "deleted") return false;
    const client = await this.providers.forEnv(row);
    const priced = await this.#estimate({ name: row.provider, scope: row.providerScope, owner: row.providerOwner, client }, row.spec);
    if (priced.unpriced) await this.store.setUnpriced(envId, priced.unpriced);
    if (!priced.estimate) return false;
    await this.store.setCost(envId, this.costs.stored(priced.estimate));
    return true;
  }

  /** The pricing settings an environment on this provider would be priced under now (`Costs.pricingKey`); undefined when it cannot say. */
  async #pricingKeyOf(provider: { scope: string; owner: string; name: string }): Promise<string | undefined> {
    return this.providers
      .forKey({ providerScope: provider.scope as ProbeKey["providerScope"], providerOwner: provider.owner, provider: provider.name })
      .then((client) => this.providers.capabilities(client))
      .then((capabilities) => this.costs.pricingKey(capabilities))
      .catch(() => undefined);
  }

  /** Environments, each with its cost so far (the ledger), for any response that shows them. */
  async withCost<E extends Environment>(environments: E[]): Promise<E[]> {
    if (!environments.length) return environments;
    const rows = await this.store.costsOf(environments.map((environment) => environment.envId));
    return this.costs.decorate(rows, environments);
  }

  /** GET /v1/environments/{id}/cost: its ledger and its estimate, for anyone who may see it (viewer and up). */
  async envCost(user: Principal, ref: string): Promise<EnvironmentCostDetail> {
    const row = await this.#access(user, ref, { includeDeleted: true });
    // Nothing priced it under today's pricing settings: asked again only by the cost-refresh job once they change.
    const settled = !row.cost && !!row.unpriced?.key && row.unpriced.key === (await this.#pricingKeyOf({ scope: row.providerScope, owner: row.providerOwner, name: row.provider }));
    const estimate =
      row.state === "deleted" || settled
        ? undefined
        : await this.providers
            .forEnv(row)
            .then((client) => this.#estimate({ name: row.provider, scope: row.providerScope, owner: row.providerOwner, client }, row.spec))
            .then((priced) => priced.estimate)
            .catch(() => undefined);
    const detail = await this.costs.detail(row, estimate);
    personalAmounts(detail.soFar, detail.month, detail.hourly);
    return detail;
  }

  /** The `budgets` job: alerts, and with policy's pauseAtCap, pausing what runs under a capped budget. */
  async budgetTick(): Promise<{ alerts: number; paused: number }> {
    const { alerts, toPause } = await this.costs.tick();
    let paused = 0;
    for (const envId of toPause) {
      await this.pause("system", envId).then(
        () => paused++,
        (error: unknown) => this.logger.warn("Pausing an environment at its budget's cap failed; the next pass tries again", { env_id: envId, error }),
      );
    }
    return { alerts, paused };
  }

  /**
   * POST /v1/environments/{id}:pause. The level is the one asked for, else policy's default, the provider's,
   * then the cheapest that keeps memory or the disk (next.md section 5). `step` is the `lifecycle.pause` step
   * the reaper is taking; a user's pause is the first step, so later steps still apply.
   */
  async pause(user: Principal | "system", envId: string, body: unknown = {}, options: { step?: number } = {}): Promise<Environment> {
    const request = parseOrThrow(PauseRequest, body ?? {}, "pause");
    return this.#verb(user, "pause", envId, (found) => this.#leased(found.envId, (row) => this.#pauseHeld(row, request.level, options.step ?? 0)));
  }

  /** A pause, holding the lease, from the row as it is then. */
  async #pauseHeld(row: EnvRow, requested: PauseLevel | undefined, step: number): Promise<Environment> {
    const envId = row.envId;
    const levels = await this.#pauseLevels(row);
    const chosen = choosePauseLevel(levels, { requested, policyDefault: this.policy.lifecycle.defaultPauseLevel });
    if (!chosen) {
      const offered = levels.map((level) => level.level).join(", ") || "none";
      throw new IsletError("unsupported_field", requested ? `environment ${envId} cannot pause at level ${requested}; its levels: ${offered}` : `environment ${envId} has no pause level`);
    }
    await this.#pauseTo(row, chosen, step);
    const paused = (await this.store.getEnv(envId))!;
    return this.#toEnvironment(paused, { state: paused.state }, levels);
  }

  /** Pause at `level`, as `lifecycle.pause` step `step`; an archive pauses first and finishes once its snapshot is in. */
  async #pauseTo(row: EnvRow, level: PauseDescriptor, step: number): Promise<void> {
    if (row.pause?.archived) {
      if (level.level === "archive") return;
      throw new IsletError("conflict", `environment ${row.envId} is archived; resume it first`);
    }
    // An archive already waiting for its snapshot: asking again changes nothing, its clock included. One left
    // over on an environment wanted running (a resume that failed half way) is no archive: a new one starts.
    if (row.pause?.archive && level.level === "archive" && row.desiredState === "paused") return;
    // Its snapshot is what an archive keeps: with the owner's hosted quota used up there is nowhere for it (next.md section 6).
    if (level.level === "archive") await this.snapshots.mustFit(row, `archiving ${row.name}`);
    const since = new Date(this.#now()).toISOString();
    const { default: _, ...descriptor } = level;
    // A snapshot an archive took before it kept the disk after all goes on with each later pause record,
    // so a resume can still restore it if the disk turns out gone.
    const carried = row.pause?.snapshot ? { snapshot: row.pause.snapshot } : {};
    const provider = await this.providers.forEnv(row);
    // Paused, or on its way there (Kubernetes reports pausing until the pod is gone): the pause in progress counts.
    const paused = (row.state === "paused" || row.state === "pausing") && row.pause && !row.pause.archive ? row.pause : undefined;
    if (level.level === "archive") {
      // Archiving pauses at a provider level first, which takes the snapshot archiving keeps; already paused,
      // the snapshot taken then is current. The level that ran is kept, to stay at if no snapshot comes.
      let under: PauseState;
      if (paused) {
        const { step: __, archive: ___, archived: ____, ...was } = paused;
        under = was;
      } else {
        const own = choosePauseLevel((await this.#pauseLevels(row)).filter((l) => l.level !== "archive"), { policyDefault: this.policy.lifecycle.defaultPauseLevel });
        if (!own) throw new IsletError("unsupported_field", `environment ${row.envId} has no pause level to archive from`);
        await this.store.setState(row.envId, (await provider.call("pause", { envId: row.envId, level: own.level })).state);
        const { default: ____, ...ran } = own;
        under = { ...ran, since };
      }
      const record: PauseRecord = { ...descriptor, since: paused?.since ?? since, step, ...carried, archive: { until: new Date(this.#now() + ARCHIVE_WAIT_MS).toISOString(), under: { ...under, ...carried } } };
      await this.#markPaused(row.envId, record, since);
      await this.#advanceArchive({ ...row, pause: record, desiredState: "paused" }).catch((error: unknown) => this.logger.warn("Archiving an environment is waiting; the reaper tries again", { env_id: row.envId, error }));
      return;
    }
    const { state } = await provider.call("pause", { envId: row.envId, level: level.level });
    await this.store.setState(row.envId, state);
    await this.#markPaused(row.envId, { ...descriptor, since, step, ...carried }, this.#nextStepAt(row, step, since));
  }

  async #markPaused(envId: string, record: PauseRecord, escalateAt: string | undefined): Promise<void> {
    const before = await this.store.getEnv(envId);
    await this.store.setPause(envId, record, escalateAt);
    await this.store.setDesired(envId, "paused");
    await this.store.setRecovery(envId, undefined);
    // An archive says so once its snapshot is kept (env.archived); a level escalating says the new one.
    const row = await this.store.getEnv(envId);
    if (row && record.level !== "archive" && before?.pause?.level !== record.level) await this.#event(row, "env.paused", { level: record.level });
  }

  /** When the `lifecycle.pause` step after `step` is due, from when this one began. */
  #nextStepAt(row: EnvRow, step: number, since: string): string | undefined {
    const after = row.spec.customizations.islet.lifecycle?.pause?.[step + 1]?.after;
    return after ? new Date(Date.parse(since) + parseDuration(after)).toISOString() : undefined;
  }

  /**
   * An archive in progress: once the provider reports the environment paused and its pause snapshot is in,
   * its compute and disk are deleted. The snapshot is recorded before the delete, so a delete whose answer is
   * lost finishes on the next pass, and a provider that no longer has the environment counts as done. Without
   * a snapshot by the deadline it stays paused at the level that ran, with its disk, and says why. Shared
   * storage volumes stay, as with any pause. Always called holding the lifecycle lease, with the row as it is
   * then: nothing else (a resume) changes it meanwhile.
   */
  async #advanceArchive(row: EnvRow): Promise<void> {
    const record = row.pause;
    if (!record?.archive || row.desiredState !== "paused") return;
    const provider = await this.providers.forEnv(row);
    let snapshotId = record.archive.snapshot;
    if (!snapshotId) {
      const reported = await provider.call("status", { envId: row.envId }).catch((error: unknown) => {
        if (error instanceof IsletError && error.code === "not_found") return { state: "deleted" as const };
        throw error;
      });
      const snapshot = (await this.snapshots.list(row.envId)).find((s) => s.createdAt >= record.since);
      if (snapshot && (reported.state === "paused" || reported.state === "deleted")) {
        snapshotId = snapshot.id;
        await this.store.setPause(row.envId, { ...record, archive: { ...record.archive, snapshot: snapshotId } }, new Date(this.#now()).toISOString());
      } else {
        if (this.#now() <= Date.parse(record.archive.until)) return;
        // No snapshot arrived: keep the disk at the level that actually ran rather than lose the work.
        const why = { severity: "warning" as const, text: "Archiving did not finish: no snapshot arrived, so the disk was kept." };
        const under = record.archive.under;
        await this.store.setPause(row.envId, { ...under, notes: [...under.notes, why], step: record.step }, this.#nextStepAt(row, record.step ?? 0, record.since));
        this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "archive", envId: row.envId, specHash: row.specHash, result: "no_snapshot" });
        return;
      }
    }
    // Recorded before the delete: a resume after a delete whose answer was lost waits for the archive to finish.
    const nowIso = new Date(this.#now()).toISOString();
    const deletingSince = record.archive.deletingSince ?? nowIso;
    await this.store.setPause(row.envId, { ...record, archive: { ...record.archive, snapshot: snapshotId, deleting: true, deletingSince } }, nowIso);
    const shared = row.spec.customizations.islet.volume?.scope;
    try {
      await provider.call("delete", { envId: row.envId, ...(shared && shared !== "environment" ? { keepDisk: true } : {}) }).catch((error: unknown) => {
        if (!(error instanceof IsletError && error.code === "not_found")) throw error;
      });
    } catch (error) {
      if (this.#now() - Date.parse(deletingSince) < ARCHIVE_DELETE_GIVE_UP_MS) throw error;
      // Its provider has failed this delete for a long while: keep the disk at the level that ran instead,
      // so the environment can be resumed rather than wait on a delete that does not come.
      const why = { severity: "warning" as const, text: "Archiving did not finish: the provider kept failing to delete the disk, so it was kept." };
      const under = record.archive.under;
      // The snapshot stays named: if the disk turns out gone after all, a resume restores it.
      await this.store.setPause(row.envId, { ...under, notes: [...under.notes, why], step: record.step, snapshot: snapshotId }, this.#nextStepAt(row, record.step ?? 0, record.since));
      this.logger.warn("Archiving gave up deleting an environment's disk; it stays paused with its disk", { env_id: row.envId, error });
      this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "archive", envId: row.envId, specHash: row.specHash, result: "delete_failed" });
      return;
    }
    await this.store.setEnvToken(row.envId, undefined);
    const { archive: _, ...rest } = record;
    await this.store.setPause(row.envId, { ...rest, archived: { snapshot: snapshotId } }, undefined);
    await this.store.setState(row.envId, "paused");
    await this.#event({ ...row, state: "paused" }, "env.archived", { snapshot: snapshotId });
    this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "archive", envId: row.envId, specHash: row.specHash, result: "ok" });
  }

  /**
   * Paused environments whose next `lifecycle.pause` step is due go deeper; archives in progress move on. Each
   * under the environment's lifecycle lease, from the row as it is then: one a user is resuming, or that
   * recovery is restarting, is left for the next pass.
   */
  async #escalate(now: number): Promise<string[]> {
    const acted: string[] = [];
    for (const candidate of await this.store.escalationCandidates(new Date(now).toISOString())) {
      try {
        await this.#withLease(candidate.envId, async (leased) => {
          let row = leased;
          // A pause still in progress may have finished: ask, since nobody may be looking at it. An archive whose
          // snapshot is recorded is past that: its environment may already be gone on purpose.
          if (row.state === "pausing" && !row.pause?.archived && !row.pause?.archive?.snapshot) {
            const reported = await (await this.providers.forEnv(row)).call("status", { envId: row.envId });
            await this.#observe(row, reported.state);
            row = (await this.store.getEnv(row.envId)) ?? row;
          }
          // Due when the reaper listed it; under the lease, whatever happened since (a resume) decides.
          if (!row.pause || row.state === "deleted") return;
          if (row.pause?.archive) {
            await this.#advanceArchive(row);
            if ((await this.store.getEnv(row.envId))?.pause?.archived) acted.push(row.envId), this.metrics.reaperActions.add(1, { action: "archive" });
            return;
          }
          const step = (row.pause?.step ?? 0) + 1;
          const next = row.spec.customizations.islet.lifecycle?.pause?.[step];
          // Nothing more to do: no later step, or the user resumed it.
          if (!next || row.desiredState !== "paused") {
            await this.store.setPause(row.envId, row.pause, undefined);
            return;
          }
          // Still on its way to paused (a pod shutting down): look again shortly, never give the step up.
          if (row.state === "pausing") {
            await this.store.setPause(row.envId, row.pause, new Date(now + ESCALATION_RETRY_MS).toISOString());
            return;
          }
          // Failed, or anything else but paused: no deeper step to take, and nothing to come back for.
          if (row.state !== "paused") {
            this.logger.warn("A paused environment is no longer paused; its next pause step is dropped", { env_id: row.envId, state: row.state });
            await this.store.setPause(row.envId, row.pause, undefined);
            return;
          }
          const levels = await this.#pauseLevels(row);
          const offered = next.level && levels.some((level) => level.level === next.level) ? next.level : undefined;
          const chosen = choosePauseLevel(levels, { requested: offered, policyDefault: this.policy.lifecycle.defaultPauseLevel });
          if (!chosen || chosen.level === row.pause?.level) {
            await this.store.setPause(row.envId, row.pause && { ...row.pause, step }, this.#nextStepAt(row, step, row.pause?.since ?? new Date(now).toISOString()));
            return;
          }
          await this.#verb("system", "pause", row.envId, () => this.#pauseTo(row, chosen, step));
          acted.push(row.envId);
          this.metrics.reaperActions.add(1, { action: chosen.level === "archive" ? "archive" : "pause" });
        }, { background: true });
      } catch (error) {
        this.logger.warn("Reaper could not take a paused environment's next pause step; the next pass tries again", { env_id: candidate.envId, error });
      }
    }
    return acted;
  }

  /**
   * DELETE /v1/environments/{id}. Its named snapshots go with it unless `keepSnapshots`; automatic ones stay for
   * the retention period either way, so the environment can be resumed meanwhile.
   */
  async delete(user: Principal, ref: string, keepDisk = false, keepSnapshots = false): Promise<Environment> {
    return this.#verb(user, "delete", ref, (found) => this.#leased(found.envId, async (row) => {
      const envId = row.envId;
      // Zones go with their environment, before it: nothing of theirs outlives it.
      await this.zones.releaseAll(row, user.id, "its environment was deleted");
      // Disk snapshots are the provider's: they go while the provider still knows the environment.
      const kept: string[] = [];
      if (!keepSnapshots) {
        for (const snapshot of (await this.snapshots.list(envId)).filter((s) => s.name)) if (!(await this.snapshots.removeWithEnv(snapshot))) kept.push(snapshot.id);
        // In a store not set up now, or one that could not be reached: kept, not lost, rather than the delete failing.
        if (kept.length) this.logger.warn("Named snapshots whose store is not set up or could not be reached are kept with their deleted environment; delete them once it works, or forget them", { env_id: envId, snapshot_ids: kept });
      }
      await (await this.providers.forEnv(row)).call("delete", { envId, ...(keepDisk ? { keepDisk } : {}) });
      await this.store.markDeleted(envId, user.id, "user", new Date(this.#now()).toISOString(), { keepToken: this.snapshots.enabled });
      // Its previews and share links go with it.
      await this.ports.forget(envId);
      // And its networks: memberships, published ports, key. (Ones deleted by the reaper are left out of every network view.)
      await this.networks.forget(envId);
      await this.#event({ ...row, state: "deleted" }, "env.deleted", { reason: "user" });
      const message = kept.length
        ? `deleted; ${kept.length} named snapshot${kept.length === 1 ? " is" : "s are"} kept, since ${kept.length === 1 ? "its" : "their"} store could not be reached: delete ${kept.length === 1 ? "it" : "them"} on the Storage page once it works, or forget ${kept.length === 1 ? "it" : "them"}`
        : undefined;
      return this.#toEnvironment(row, { state: "deleted", ...(message ? { message } : {}) });
    }));
  }

  /**
   * The environment's endpoints, each ws one behind the gateway with a token of its own. The control
   * runtime is left out unless asked for by name (`runtime`), which returns that runtime's endpoint only.
   */
  async connect(user: Principal, ref: string, body: unknown = {}): Promise<ConnectResponse> {
    const { runtime } = parseOrThrow(ConnectRequest, body ?? {}, "connect");
    // A port's preview (`p3000`): an exposed port, reached through the control runtime's tcp channel.
    const port = runtime ? previewPort(runtime) : undefined;
    if (port !== undefined) return this.#verb(user, "preview", ref, (row) => this.#previewAccess(user, ref, row, port));
    return this.#verb(user, "connect", ref, async (row) => {
      const envId = row.envId;
      if (row.pause?.archived) throw new IsletError("conflict", `environment ${envId} is archived; resume it first`);
      if (runtime === CONTROL_RUNTIME && row.desiredState === "paused") throw new IsletError("conflict", `${ref} is paused; resume it first: islet resume ${ref}`);
      // Before the provider: an unusable gateway of the owner's says so whatever the environment's state.
      const gateway = await this.#gatewayFor(row);
      const { endpoints } = await (await this.providers.forEnv(row)).call("connect", { envId });
      const expiresAt = new Date(this.#now() + TOKEN_TTL_MS);
      const out: Endpoint[] = [];
      const notes: string[] = [];
      // Always-on runtimes (control) are Islet's own: connect lists one only to a caller that names it (islet shell).
      const own = new Set([CONTROL_RUNTIME, ...this.runtimes.filter((r) => r.always).map((r) => r.name)]);
      for (const endpoint of endpoints) {
        if (runtime ? endpoint.runtime !== runtime : own.has(endpoint.runtime)) continue;
        if (endpoint.kind === "ssh") {
          // An ssh address is used on the caller's machine: its proxyCommand is a local command, its jump a host
          // to log in through. Only the operator's providers, or a user's own provider for that user, choose those.
          if (row.providerScope === "user" && row.providerOwner !== user.id && (endpoint.proxyCommand || endpoint.jump)) {
            notes.push(`the ssh address of ${ref} comes from its owner's own provider and needs a command run on this machine, so it is left out; islet ssh goes through Islet's gateway instead`);
            continue;
          }
          out.push(endpoint);
          continue;
        }
        const token = await this.signer.sign({ envId, user: user.id, upstream: endpoint.url, runtime: endpoint.runtime, ...(gateway ? { gw: gateway.id } : {}) }, expiresAt);
        out.push({ runtime: endpoint.runtime, kind: "ws", url: this.#gatewayUrl(envId, endpoint.runtime, gateway), token, expiresAt: expiresAt.toISOString() });
      }
      if (runtime && !out.length) {
        if (runtime === CONTROL_RUNTIME) throw noControl(ref);
        throw new IsletError("not_found", `environment ${ref} has no endpoint for runtime ${runtime}`);
      }
      await this.store.touch([envId], new Date(this.#now()).toISOString());
      return { endpoints: out, ...(notes.length ? { notes } : {}) };
    });
  }

  /**
   * POST /v1/environments/{id}:run: the control runtime's gateway URL and a token that may only run a
   * command, for the caller (who may connect to it) to run one as the environment's user. The broker
   * dials it itself; the command is never logged.
   */
  async runAccess(user: Principal, ref: string): Promise<{ envId: string } & ControlAccess> {
    return this.#verb(user, "run", ref, async (row) => {
      if (row.pause?.archived || row.desiredState === "paused") throw new IsletError("conflict", `${ref} is paused; resume it first: islet resume ${ref}`);
      const access = await this.#controlAccess(row, user.id, "run");
      await this.store.touch([row.envId], new Date(this.#now()).toISOString());
      return { envId: row.envId, ...access };
    });
  }

  /**
   * A private preview: a gateway token for `p<port>`, whose upstream is the control runtime and whose scope lets it
   * open a tcp channel to that port only. The port must be exposed; the caller may connect to the environment.
   */
  async #previewAccess(user: Principal, ref: string, row: EnvRow, port: number): Promise<ConnectResponse> {
    if (row.pause?.archived || row.desiredState === "paused") throw new IsletError("conflict", `${ref} is paused; resume it first: islet resume ${ref}`);
    if (!(await this.ports.get(row.envId, port))) throw notExposed(ref, port);
    const runtime = `p${port}`;
    // Through the gateway that serves the environment: a registered one, for its owner's providers.
    const gateway = await this.#gatewayFor(row);
    const expiresAt = new Date(this.#now() + TOKEN_TTL_MS);
    const token = await this.#previewToken(row, user.id, port, expiresAt, gateway);
    await this.store.touch([row.envId], new Date(this.#now()).toISOString());
    return { endpoints: [{ runtime, kind: "ws", url: this.#gatewayUrl(row.envId, runtime, gateway), token, expiresAt: expiresAt.toISOString() }] };
  }

  async #previewToken(row: EnvRow, sub: string, port: number, expiresAt: Date, gateway?: GatewayRow): Promise<string> {
    const { endpoints } = await (await this.providers.forEnv(row)).call("connect", { envId: row.envId });
    const control = endpoints.find((each): each is Extract<Endpoint, { kind: "ws" }> => each.runtime === CONTROL_RUNTIME && each.kind === "ws");
    if (!control) throw noControl(row.name);
    return this.signer.sign({ envId: row.envId, user: sub, upstream: control.url, runtime: `p${port}`, control: PREVIEW_CONTROL_SCOPE, ...(gateway ? { gw: gateway.id } : {}) }, expiresAt);
  }

  /** The id of the registered gateway the environment's provider names, if any (whether or not it is usable now). */
  async #registeredGateway(row: EnvRow): Promise<string | undefined> {
    if (row.providerScope !== "user") return undefined;
    return (await this.store.getProvider(row.providerOwner, row.provider))?.settings.gateway;
  }

  /** Where a runtime of `envId` is served: its registered gateway when its provider names one, else the operator's. */
  async #servedAt(envId: string, runtime: string): Promise<string> {
    const row = await this.store.getEnv(envId);
    const id = row && (await this.#registeredGateway(row));
    return this.#gatewayUrl(envId, runtime, (id && (await this.store.getGateway(id))) || undefined);
  }

  /**
   * Share links are redeemed by the operator's gateway with its secret; one registered to its owner serves its
   * previews only to people signed in. So an environment behind one takes no links.
   */
  async #linksServed(row: EnvRow): Promise<void> {
    if (await this.#registeredGateway(row)) {
      throw new IsletError("unsupported_field", "share links go through Islet's own gateway, and this environment is served by your own gateway; open its previews signed in instead", { path: "visibility" });
    }
  }

  /** GET /v1/environments/{id}/ports */
  async listPorts(user: Principal, ref: string): Promise<ExposedPort[]> {
    return this.#verb(user, "ports.list", ref, (row) => this.ports.list(row.envId));
  }

  /** POST /v1/environments/{id}/ports */
  async exposePort(user: Principal, ref: string, body: unknown): Promise<ExposedPort> {
    return this.#verb(user, "ports.expose", ref, async (row) => {
      if (row.state === "deleted") throw new IsletError("conflict", `${ref} is deleted`);
      // Opening a port to share links is the admin role's; exposing privately, or making a port private, a user's.
      if ((body as { visibility?: unknown } | null)?.visibility === "link") {
        this.#require(row, "links", ref);
        await this.#linksServed(row);
      }
      return this.ports.expose(row.envId, user.id, body);
    });
  }

  /** DELETE /v1/environments/{id}/ports/{port} */
  async closePort(user: Principal, ref: string, port: number): Promise<void> {
    return this.#verb(user, "ports.close", ref, (row) => this.ports.close(row.envId, port, ref));
  }

  /** POST /v1/environments/{id}/ports/{port}/links */
  async createPortLink(user: Principal, ref: string, port: number, body: unknown): Promise<PreviewLink> {
    return this.#verb(user, "ports.link", ref, async (row) => {
      await this.#linksServed(row);
      return this.ports.createLink(row.envId, user.id, port, body, ref);
    });
  }

  /** DELETE /v1/environments/{id}/ports/{port}/links */
  async revokePortLinks(user: Principal, ref: string, port: number): Promise<{ revoked: number }> {
    return this.#verb(user, "ports.revoke", ref, async (row) => {
      if (!(await this.ports.get(row.envId, port))) throw notExposed(ref, port);
      return { revoked: await this.ports.revokeLinks(row.envId, port) };
    });
  }

  // ---- Environment networks (next.md section 19; docs/architecture.md, "Environment networks") ----

  /** The owners whose networks the caller sees: themselves and each org they are in. */
  async #networkOwners(user: Principal): Promise<string[]> {
    return [user.id, ...[...(await this.orgs.memberships(user.id)).keys()].map(orgOwner)];
  }

  /**
   * A network by id, by the caller's name for it, or `org/name`; not found for anyone who cannot see it (its
   * owner, the members of the org that owns it). Changing one is its owner's, or for an org's, an org admin's.
   */
  async #network(user: Principal, ref: string, manage: boolean): Promise<NetworkRow> {
    const slash = ref.indexOf("/");
    const row =
      (/^net-[0-9a-f]{16}$/.test(ref) ? await this.networks.get(ref) : undefined) ??
      (slash === -1 ? await this.networks.byName(user.id, ref) : await this.networks.byName(orgOwner(ref.slice(0, slash)), ref.slice(slash + 1)));
    const role = row && (await this.#networkRole(user, row));
    if (!row || !role) throw new IsletError("not_found", `no network ${ref}`);
    addEnvironmentNames([row.name]);
    if (manage && role === "member") throw new IsletError("forbidden", `changing network ${row.name} needs the admin role in ${orgSlugOf(row.owner)}, and you are a member`);
    return row;
  }

  /** The caller's role on a network: its owner's (a person's own, or any platform admin), or their role in its org. */
  async #networkRole(user: Principal, row: NetworkRow): Promise<"owner" | "admin" | "member" | undefined> {
    const slug = orgSlugOf(row.owner);
    return user.admin ? "owner" : slug ? (await this.orgs.memberships(user.id)).get(slug) : row.owner === user.id ? "owner" : undefined;
  }

  /**
   * `admin`: the caller may change the network, and so sees why each pair is relayed in the runtime's own words,
   * which name the providers' private addresses. Its other members see that it is relayed, not where it tried.
   */
  async #networkView(network: NetworkRow, withPairs: boolean, admin = false): Promise<Network> {
    const members = await this.networks.members(network.id);
    const ids = members.map((m) => m.envId);
    const [rows, ports, keys] = await Promise.all([Promise.all(ids.map((id) => this.store.getEnv(id))), this.networks.portsIn([network.id]), this.networks.keys(ids)]);
    const slug = orgSlugOf(network.owner);
    const shown = members.flatMap((m, i) => {
      const env = rows[i];
      if (!env || env.state === "deleted") return [];
      const key = keys.get(m.envId);
      const owner = orgSlugOf(env.owner) ?? env.owner;
      return [{
        envId: m.envId,
        name: env.name,
        ref: env.owner === network.owner ? env.name : `${owner}/${env.name}`,
        host: peerHost(env.name, network.name),
        ports: ports.get(`${network.id} ${m.envId}`) ?? [],
        provider: env.provider,
        joined: !!key,
        ...(key ? { names: key.names } : {}),
        addedAt: m.addedAt,
      }];
    });
    addEnvironmentNames([network.name, ...shown.map((m) => m.name)]);
    return {
      id: network.id,
      name: network.name,
      owner: network.owner,
      ...(slug ? { org: slug } : {}),
      createdAt: network.createdAt,
      members: shown,
      ...(withPairs ? { pairs: (await this.networks.pairs(shown.map((m) => m.envId))).map((pair) => (admin || !pair.reason ? pair : { ...pair, reason: GENERIC_PATH_REASON })) } : {}),
    };
  }

  #networksOn(): void {
    if (!this.policy.networks.enabled) throw new IsletError("forbidden", "environment networks are turned off here (policy networks.enabled)");
  }

  /** GET /v1/networks */
  async listNetworks(user: Principal): Promise<NetworkList> {
    const rows = await this.networks.ownedBy(await this.#networkOwners(user));
    return { items: await Promise.all(rows.map((row) => this.#networkView(row, false))) };
  }

  /** GET /v1/networks/{id}: with each pair's path (why one is relayed, in full, for those who may change it). */
  async getNetwork(user: Principal, ref: string): Promise<Network> {
    const row = await this.#network(user, ref, false);
    return this.#networkView(row, true, (await this.#networkRole(user, row)) !== "member");
  }

  /** POST /v1/networks: the caller's, or with `org`, that org's (its admin role). */
  async createNetwork(user: Principal, body: unknown): Promise<Network> {
    this.#networksOn();
    const request = parseOrThrow(CreateNetworkRequest, body, "network");
    addEnvironmentNames([request.name]);
    return this.#audited(user.id, "networks.create", async () => {
      if (request.org !== undefined) await this.orgs.require(user, request.org, "admin");
      const owner = request.org !== undefined ? orgOwner(request.org) : user.id;
      return this.#networkView(await this.networks.create(owner, user.id, request.name), false);
    });
  }

  /** DELETE /v1/networks/{id}: its members stop reaching each other (gateways cut their relayed connections). */
  async deleteNetwork(user: Principal, ref: string): Promise<void> {
    return this.#audited(user.id, "networks.delete", async () => {
      const network = await this.#network(user, ref, true);
      await this.#revocationAhead();
      const members = await this.networks.delete(network.id);
      await this.#peersLost(members, members);
    });
  }

  /**
   * POST /v1/networks/{id}/members: the caller needs to be able to change the network and the admin role on the
   * environment. Org data stays in its org: an org's environment joins another owner's network only by an admin
   * of that org (policy `networks.sameOrg` refuses it outright), and `networks.crossProvider: false` keeps a
   * network to one provider.
   */
  async addNetworkMember(user: Principal, ref: string, body: unknown): Promise<Network> {
    this.#networksOn();
    const network = await this.#network(user, ref, true);
    const { env } = parseOrThrow(AddNetworkMemberRequest, body, "member");
    return this.#verb(user, "network.add", env, async (row) => {
      if (row.state === "deleted") throw new IsletError("conflict", `${env} is deleted`);
      const envSlug = orgSlugOf(row.owner);
      const netSlug = orgSlugOf(network.owner);
      if (this.policy.networks.sameOrg && envSlug !== netSlug) {
        throw new IsletError("forbidden", envSlug ? `${row.name} is org ${envSlug}'s, and policy keeps networks to one org's environments: add it to a network of ${envSlug}'s` : `policy keeps networks to one org's environments, and ${row.name} is not ${netSlug}'s`);
      }
      if (envSlug && row.owner !== network.owner) {
        const role = user.admin ? "owner" : (await this.orgs.memberships(user.id)).get(envSlug);
        if (role !== "admin" && role !== "owner") {
          throw new IsletError("forbidden", `${row.name} is org ${envSlug}'s, and org data stays in ${envSlug}: putting it in a network that is not ${envSlug}'s needs ${envSlug}'s admin role; ask an admin of ${envSlug}, or use a network of ${envSlug}'s`);
        }
      }
      await this.#namedInNetworks(row.envId, row.name, [network]);
      if (!this.policy.networks.crossProvider) {
        for (const other of await this.networks.members(network.id)) {
          const peer = await this.store.getEnv(other.envId);
          if (peer && peer.envId !== row.envId && peer.state !== "deleted" && `${peer.providerScope}/${peer.providerOwner}/${peer.provider}` !== `${row.providerScope}/${row.providerOwner}/${row.provider}`) {
            throw new IsletError("forbidden", `policy keeps each network to one provider (networks.crossProvider: false), and ${network.name}'s environments are on ${peer.provider}`);
          }
        }
      }
      await this.networks.add(network.id, row.envId, user.id);
      return this.#networkView(network, false);
    });
  }

  /**
   * DELETE /v1/networks/{id}/members/{env}: whoever may change the network, or anyone with the admin role on the
   * environment (taking one's own environment out). Pairs that no longer share a network are cut at the gateways.
   */
  async removeNetworkMember(user: Principal, ref: string, env: string): Promise<void> {
    const network = await this.#network(user, ref, false);
    const manage = await this.#network(user, ref, true).then(() => true, () => false);
    const members = await this.networks.members(network.id);
    const named = async () => {
      for (const m of members) {
        const row = await this.store.getEnv(m.envId);
        if (row && (m.envId === env || row.name === env || `${orgSlugOf(row.owner) ?? row.owner}/${row.name}` === env)) return row;
      }
      return undefined;
    };
    const remove = async (row: EnvRow) => {
      await this.#revocationAhead();
      if (!(await this.networks.remove(network.id, row.envId))) throw new IsletError("not_found", `${env} is not in network ${network.name}`);
      await this.#peersLost([row.envId], members.map((m) => m.envId));
      return { result: undefined, envId: row.envId };
    };
    if (manage) {
      const row = await named();
      if (!row) throw new IsletError("not_found", `${env} is not in network ${network.name}`);
      return this.#auditedEnv(user.id, "network.remove", row.envId, () => row.specHash, () => remove(row));
    }
    return this.#verb(user, "network.remove", env, async (row) => (await remove(row)).result);
  }

  /**
   * Pairs among `a` x `b` that share no network any more: their relayed connections are cut and their tokens
   * refused at the gateways (subject `env:<envId>`), as a person's are when they lose access. Each control runtime
   * cuts the pair's open direct connections at its next refresh (`refreshSeconds`), and refuses the key from then.
   */
  async #peersLost(a: readonly string[], b: readonly string[]): Promise<void> {
    const lost: Revocation[] = [];
    for (const x of new Set(a)) {
      const still = new Set((await this.networks.membersOf((await this.networks.of(x)).map((n) => n.id))).map((m) => m.envId));
      for (const y of new Set(b)) {
        if (x === y || still.has(y)) continue;
        lost.push({ envId: x, user: peerSubject(y), scope: "all" }, { envId: y, user: peerSubject(x), scope: "all" });
      }
    }
    if (lost.length) await this.store.addRevocations(lost);
  }

  /**
   * Refuses `name` for `envId` where another member of one of its networks (or of `networks`, joining) has it: both
   * would be `<name>.<network>.islet` to their peers, and the hosts file would give one of them.
   */
  async #namedInNetworks(envId: string, name: string, networks?: NetworkRow[]): Promise<void> {
    for (const network of networks ?? (await this.networks.of(envId))) {
      for (const member of await this.networks.members(network.id)) {
        if (member.envId === envId) continue;
        const other = await this.store.getEnv(member.envId);
        if (!other || other.state === "deleted" || other.name !== name) continue;
        const whose = other.owner === network.owner ? other.name : `${orgSlugOf(other.owner) ?? other.owner}/${other.name}`;
        throw new IsletError("conflict", `network ${network.name} already has a member named ${name} (${whose}), and both would be ${peerHost(name, network.name)} to their peers; rename one of them first (islet rename)`, { path: "env", retryable: false });
      }
    }
  }

  /** What `row` publishes, per network it is in. */
  async #portList(row: EnvRow): Promise<NetworkPortList> {
    const [networks, byNetwork] = await Promise.all([this.networks.of(row.envId), this.networks.portsByNetwork(row.envId)]);
    const items = [...new Set([...byNetwork.values()].flat())].sort((a, b) => a - b);
    return { items, networks: networks.map((n) => ({ id: n.id, name: n.name, ...(orgSlugOf(n.owner) ? { org: orgSlugOf(n.owner)! } : {}), ports: byNetwork.get(n.id) ?? [] })) };
  }

  /** One of `row`'s networks by name, `owner/name` or id; left out, its only one. */
  async #portNetwork(row: EnvRow, ref: string | undefined): Promise<NetworkRow> {
    const networks = await this.networks.of(row.envId);
    if (ref === undefined) {
      if (networks.length === 1) return networks[0]!;
      if (!networks.length) throw new IsletError("conflict", `${row.name} is in no network; add it to one first: islet network add <network> ${row.name}`, { retryable: false });
      throw new IsletError("invalid_spec", `${row.name} is in networks ${networks.map((n) => n.name).join(", ")}: say which one the port is for (--network)`, { path: "network" });
    }
    addEnvironmentNames([ref]);
    const found = networks.filter((n) => n.id === ref || n.name === ref || `${orgSlugOf(n.owner) ?? n.owner}/${n.name}` === ref);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new IsletError("invalid_spec", `${row.name} is in more than one network named ${ref}; give it as <owner>/${ref}`, { path: "network" });
    throw new IsletError("not_found", `${row.name} is not in a network ${ref}`, { path: "network" });
  }

  /** GET /v1/environments/{id}/network-ports */
  async listNetworkPorts(user: Principal, ref: string): Promise<NetworkPortList> {
    return this.#verb(user, "network.ports", ref, (row) => this.#portList(row));
  }

  /**
   * POST /v1/environments/{id}/network-ports: the other members of one of its networks may reach this port (admin
   * role); members of its other networks may not.
   */
  async publishNetworkPort(user: Principal, ref: string, body: unknown): Promise<NetworkPortList> {
    const { port, network } = parseOrThrow(PublishNetworkPortRequest, body, "port");
    return this.#verb(user, "network.publish", ref, async (row) => {
      if (row.state === "deleted") throw new IsletError("conflict", `${ref} is deleted`);
      if (port === CONTROL_PORT) throw new IsletError("invalid_spec", `port ${CONTROL_PORT} is the control runtime's own`, { path: "port" });
      await this.networks.publish((await this.#portNetwork(row, network)).id, row.envId, port, user.id);
      return this.#portList(row);
    });
  }

  /** DELETE /v1/environments/{id}/network-ports/{port}[?network=]: from that network, or from every one. */
  async unpublishNetworkPort(user: Principal, ref: string, port: number, network?: string): Promise<NetworkPortList> {
    return this.#verb(user, "network.publish", ref, async (row) => {
      const from = network === undefined ? undefined : await this.#portNetwork(row, network);
      if (!(await this.networks.unpublish(row.envId, port, from?.id))) throw new IsletError("not_found", `port ${port} of ${ref} is not published to ${from ? `network ${from.name}` : "its networks"}`);
      return this.#portList(row);
    });
  }

  /** The environment credential's environment, for its networks' calls: their own allowance, apart from tokens'. */
  async #networkEnv(authorization: string | undefined): Promise<EnvRow> {
    const row = await this.#envFromToken(authorization, {});
    const retryAfterSeconds = this.#networkLimiter.take(row.envId);
    if (retryAfterSeconds > 0) throw Object.assign(new IsletError("quota_exceeded", `too many network requests from ${row.envId}; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
    return row;
  }

  /** PUT /v1/environment/network: a starting control runtime's Noise key, and where it puts its peers' names. */
  async joinEnvironmentNetwork(authorization: string | undefined, body: unknown): Promise<{ ok: true }> {
    const row = await this.#networkEnv(authorization);
    const request = parseOrThrow(EnvironmentNetworkJoin, body, "network");
    await this.networks.join(row.envId, request.key, request.names);
    return { ok: true };
  }

  /**
   * GET /v1/environment/network: the environment's networks, its published ports, and each peer: its name, the
   * loopback address it has here, its published ports and key, and routes to its control runtime, each with a
   * token that opens only a peer channel, for this environment (subject `env:<envId>`).
   */
  async environmentNetwork(authorization: string | undefined): Promise<EnvironmentNetwork> {
    const row = await this.#networkEnv(authorization);
    const networks = this.policy.networks.enabled ? await this.networks.of(row.envId) : [];
    const byId = new Map(networks.map((n) => [n.id, n]));
    const members = (await this.networks.membersOf(networks.map((n) => n.id))).filter((m) => m.envId !== row.envId);
    const ids = [...new Set(members.map((m) => m.envId))];
    const [rows, ports, keys, addresses] = await Promise.all([
      Promise.all(ids.map((id) => this.store.getEnv(id))),
      this.networks.portsIn(networks.map((n) => n.id)),
      this.networks.keys(ids),
      this.networks.addresses(row.envId, members.map((m) => ({ peer: m.envId, network: m.networkId }))),
    ]);
    const envs = new Map(rows.filter((r): r is EnvRow => !!r && r.state !== "deleted").map((r) => [r.envId, r]));
    const scopes = await this.#directScopes(row);
    const routes = new Map(await Promise.all([...envs.values()].map(async (peer) => [peer.envId, await this.#peerRoutes(row, peer, scopes)] as const)));
    const peers: EnvironmentPeer[] = members.flatMap((m) => {
      const peer = envs.get(m.envId);
      const network = byId.get(m.networkId)!;
      if (!peer) return [];
      const key = keys.get(m.envId);
      return [{
        envId: m.envId,
        network: network.name,
        host: peerHost(peer.name, network.name),
        address: addresses.get(`${m.envId} ${m.networkId}`)!,
        ports: ports.get(`${m.networkId} ${m.envId}`) ?? [],
        allowed: ports.get(`${m.networkId} ${row.envId}`) ?? [],
        ...(key ? { key: key.key } : {}),
        ...routes.get(m.envId),
        direct: routes.get(m.envId)?.direct ?? [],
      }];
    });
    const published = [...new Set(networks.flatMap((n) => ports.get(`${n.id} ${row.envId}`) ?? []))].sort((a, b) => a - b);
    return { envId: row.envId, networks: networks.map((n) => n.name), published, peers, refreshSeconds: NETWORK_REFRESH_SECONDS };
  }

  /** POST /v1/environment/network/paths: how the environment reached each peer it dialed, kept for `network status`. */
  async reportEnvironmentPaths(authorization: string | undefined, body: unknown): Promise<{ ok: true }> {
    const row = await this.#networkEnv(authorization);
    const { items } = parseOrThrow(EnvironmentPathReport, body, "paths");
    const peers = new Set((await this.networks.membersOf((await this.networks.of(row.envId)).map((n) => n.id))).map((m) => m.envId));
    await this.networks.reportPaths(row.envId, items.filter((item) => item.envId !== row.envId && peers.has(item.envId)));
    return { ok: true };
  }

  /** The private networks the environment's provider says its environments are on (capabilities.network.direct). */
  async #directScopes(row: EnvRow): Promise<string[]> {
    try {
      return (await this.providers.capabilities(await this.providers.forEnv(row))).network?.direct ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Routes from `from` to `peer`'s control runtime: the relay through the gateway that serves the peer, and its
   * direct addresses when both providers name a private network in common. Only for a peer meant to be running;
   * its endpoints are asked of its provider at most every NETWORK_ENDPOINT_CACHE_MS.
   */
  async #peerRoutes(from: EnvRow, peer: EnvRow, fromScopes: readonly string[]): Promise<{ relay?: PeerRoute; direct: PeerRoute[] }> {
    if (peer.desiredState !== "running" || peer.pause?.archived) return { direct: [] };
    try {
      const control = await this.#peerEndpoint(peer);
      if (!control) return { direct: [] };
      const gateway = await this.#gatewayFor(peer).catch(() => undefined);
      const expiresAt = new Date(this.#now() + TOKEN_TTL_MS);
      const token = await this.signer.sign({ envId: peer.envId, user: peerSubject(from.envId), upstream: control.url, runtime: CONTROL_RUNTIME, control: PEER_CONTROL_SCOPE, ...(gateway ? { gw: gateway.id } : {}) }, expiresAt);
      const base = gateway ? undefined : this.config.environmentGatewayUrl;
      const relayUrl = base ? `${base.replace(/\/$/, "")}/e/${peer.envId}/${CONTROL_RUNTIME}/` : this.#gatewayUrl(peer.envId, CONTROL_RUNTIME, gateway);
      const at = expiresAt.toISOString();
      const shared = fromScopes.length && control.direct?.length ? (await this.#directScopes(peer)).some((scope) => fromScopes.includes(scope)) : false;
      return { relay: { url: relayUrl, token, expiresAt: at }, direct: shared ? control.direct!.map((url) => ({ url, token, expiresAt: at })) : [] };
    } catch (error) {
      this.logger.info("Could not give an environment a route to a peer; it asks again shortly", { env_id: from.envId, error });
      return { direct: [] };
    }
  }

  async #peerEndpoint(peer: EnvRow): Promise<Extract<Endpoint, { kind: "ws" }> | undefined> {
    const cached = this.#peerEndpoints.get(peer.envId);
    if (cached && cached.generation === peer.generation && this.#now() - cached.at < NETWORK_ENDPOINT_CACHE_MS) return cached.endpoint;
    const { endpoints } = await (await this.providers.forEnv(peer)).call("connect", { envId: peer.envId });
    const endpoint = endpoints.find((each): each is Extract<Endpoint, { kind: "ws" }> => each.runtime === CONTROL_RUNTIME && each.kind === "ws");
    if (this.#peerEndpoints.size > 10_000) this.#peerEndpoints.clear();
    this.#peerEndpoints.set(peer.envId, { at: this.#now(), generation: peer.generation, endpoint });
    return endpoint;
  }

  // ---- Workload identity (next.md section 19; docs/architecture.md, "Workload identity") ----

  /**
   * The issuer's key in AWS KMS, and the keys it replaced (published, never signing). The broker's credentials for
   * KMS: the variables broker.yaml names when they are set, otherwise AWS's default chain (environment, a web
   * identity such as EKS IRSA, the instance role), refreshed before they expire. Every call goes through the
   * outbound guard; the metadata service's one address is the only private one its guard allows.
   */
  #kmsSigners(kms: NonNullable<NonNullable<BrokerConfig["identitySigning"]>["kms"]>): { kms: KmsSigner; kmsPrevious: KmsSigner[] } {
    const transport = guardedTransport(kms.allowPrivate);
    const signer = (keyArn: string) => {
      const region = kmsRegion(keyArn);
      const chain = awsCredentialChain({ env: this.#env, region, transport, imdsTransport: guardedTransport(["169.254.169.254/32"]), now: this.#now });
      const credentials = () => {
        const accessKeyId = this.#env[kms.accessKeyIdEnv];
        const secretAccessKey = this.#env[kms.secretAccessKeyEnv];
        const sessionToken = this.#env[kms.sessionTokenEnv];
        if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
        return chain();
      };
      return new KmsSigner(keyArn, awsClient({ region, credentials, transport, ...(kms.endpoint ? { endpoints: { kms: kms.endpoint } } : {}), backoffMs: [300, 1000] }));
    };
    return { kms: signer(kms.keyArn), kmsPrevious: kms.previousKeyArns.map(signer) };
  }

  /**
   * POST /v1/environment/identity-token: a token for the environment, for `audience`, from the broker's OIDC
   * issuer. Its subject is `env:<owner>/<envId>`, which names no provider and no name (trust policies survive a
   * move and a rename) and is never another environment's (a new one given a deleted one's name differs in its
   * envId). Its name is the `env_name` claim.
   */
  async environmentIdentityToken(authorization: string | undefined, body: unknown): Promise<IdentityTokenResponse> {
    const row = await this.#environmentRow(authorization);
    if (!this.policy.identity.enabled) throw new IsletError("forbidden", "workload identity is turned off here (policy identity.enabled)");
    const { audience } = parseOrThrow(IdentityTokenRequest, body ?? {}, "identity");
    const slug = orgSlugOf(row.owner);
    const networks = (await this.networks.of(row.envId)).map((n) => n.name);
    const answer = await this.identity.mint(
      { sub: identitySubject(row.owner, row.envId), env_id: row.envId, env_name: row.name, owner: row.owner, ...(slug ? { org: slug } : {}), ...(row.template ? { template: row.template } : {}), networks },
      audience,
    );
    addSecrets([answer.token]);
    this.metrics.identityTokens.add(1);
    this.logger.debug("Issued an environment an identity token", { env_id: row.envId });
    return answer;
  }

  /**
   * POST /v1/internal/preview-links (the gateway): a share link's secret, for a short-lived token to its preview.
   * The visitor never holds the token: the gateway keeps it and asks again before it runs out, so a revoked link
   * or a closed port stops answering within the gateway's cache lifetime. Refused alike whatever is wrong with the
   * link, so a secret cannot be probed for which part failed.
   */
  async redeemPreviewLink(body: unknown): Promise<RedeemPreviewLinkResponse> {
    const request = parseOrThrow(RedeemPreviewLinkRequest, body, "request");
    addSecrets([request.link]);
    const link = await this.ports.redeem(request.envId, request.port, request.link);
    const row = link && (await this.store.getEnv(request.envId));
    if (!link || !row || row.state === "deleted" || (await this.#registeredGateway(row)) || !(await this.#linkMakerMay(row, link.createdBy))) throw new IsletError("unauthorized", "the share link is not valid: it expired, was revoked, or is for another preview");
    if (row.pause?.archived || row.desiredState === "paused") throw new IsletError("conflict", "the environment is paused; its owner can resume it");
    const tokenExpiresAt = new Date(Math.min(this.#now() + LINK_TOKEN_TTL_MS, Date.parse(link.expiresAt)));
    const token = await this.#previewToken(row, `link:${link.id}`, request.port, tokenExpiresAt);
    return { token, tokenExpiresAt: tokenExpiresAt.toISOString(), expiresAt: link.expiresAt };
  }

  /**
   * A share link opens its preview only while the person who made it may still make one: their role on the
   * environment (a share, an org role) allows links, and in an org without Team that role is not only an org's
   * (#lapsedOrgRole). Its owner's and maker's links always may.
   */
  async #linkMakerMay(row: EnvRow, maker: string): Promise<boolean> {
    if (maker === row.owner || maker === row.createdBy) return true;
    const person: Principal = { id: maker, admin: (await this.store.getUser(maker))?.admin ?? false, via: "session" };
    if (!allows(await this.#roleFor(person, row), "links")) return false;
    return !(await this.#lapsedOrgRole(person, row));
  }

  /**
   * An org lost Team (billing-sync, once per lapse): on each of its environments, what anyone but its maker opened
   * goes. Ports they exposed close, share links they made (or that open those ports) are revoked, and the gateways
   * cut the tunnels and refuse the tokens of every member but the maker (they reconnect if their role still lets
   * them). Its owners and admins keep what #lapsedOrgRole leaves them.
   */
  async cutTeamAccess(slug: string): Promise<number> {
    const org = await this.store.orgBySlug(slug);
    if (!org) return 0;
    await this.#revocationAhead();
    const members = await this.store.orgMembers(org.id);
    const lost: Revocation[] = [];
    for (const row of await this.store.liveEnvsOf(orgOwner(slug))) {
      for (const id of await this.ports.cutNotMadeBy(row.envId, row.createdBy)) lost.push({ envId: row.envId, user: `link:${id}`, scope: "all" });
      for (const member of members) if (member.user !== row.createdBy) lost.push({ envId: row.envId, user: member.user, scope: "all" });
    }
    await this.store.addRevocations(lost);
    return lost.length;
  }

  /**
   * The control runtime's gateway URL and a token for it, scoped to `scope` (`run`, `context` for the broker's own
   * rename push, or `snapshot` for a named snapshot it asks the environment to take). A registered gateway's name is its user's to point anywhere: it is resolved and checked here, as
   * when the gateway is checked, and `pinned` is the address every dial must use.
   */
  async #controlAccess(row: EnvRow, sub: string, scope: "run" | "context" | "snapshot"): Promise<ControlAccess> {
    const gateway = await this.#gatewayFor(row);
    const agentId = await this.#agentOf(row);
    if (agentId && !gateway) throw new IsletError("backend_unavailable", `${row.name} runs on an agent that runs no gateway, so nothing can reach its control runtime; give the agent a gateway (gateway: in agent.yaml) and restart it`);
    const { endpoints } = await (await this.providers.forEnv(row)).call("connect", { envId: row.envId });
    const endpoint = endpoints.find((each): each is Extract<Endpoint, { kind: "ws" }> => each.runtime === CONTROL_RUNTIME && each.kind === "ws");
    if (!endpoint) throw noControl(row.name);
    const token = await this.signer.sign({ envId: row.envId, user: sub, upstream: endpoint.url, runtime: CONTROL_RUNTIME, control: scope, ...(gateway ? { gw: gateway.id } : {}) }, new Date(this.#now() + TOKEN_TTL_MS));
    // The broker dials a registered gateway where its users do; the operator's, where it is nearest.
    const internal = gateway ? undefined : this.config.gatewayInternalUrl;
    const url = internal ? `${internal.replace(/\/$/, "")}/e/${row.envId}/${CONTROL_RUNTIME}/` : this.#gatewayUrl(row.envId, CONTROL_RUNTIME, gateway);
    if (!gateway) return { url, token };
    // An agent's gateway is never dialled from here: the agent takes the token and dials its own.
    if (agentId) return { url, token, agent: { id: agentId, provider: row.provider } };
    try {
      return { url, token, pinned: await resolveAllowed(new URL(url).hostname, this.gateways.allowPrivate) };
    } catch (error) {
      this.logger.warn("A registered gateway was not dialled: its name does not resolve to an address the broker may reach", { gateway_id: gateway.id, env_id: row.envId, reason: error instanceof OutboundRefused ? error.message : "lookup failed" });
      throw new IsletError("backend_unavailable", GATEWAY_UNREACHABLE);
    }
  }

  /** The agent the environment's provider runs on, if it runs on one. */
  async #agentOf(row: EnvRow): Promise<string | undefined> {
    if (row.providerScope !== "user") return undefined;
    const provider = await this.store.getProvider(row.providerOwner, row.provider);
    return provider?.kind === AGENT_KIND && typeof provider.settings.agent === "string" ? provider.settings.agent : undefined;
  }

  /** The registered gateway the environment's provider names, if any; refused (backend_unavailable) until it passes a check. */
  async #gatewayFor(row: EnvRow): Promise<GatewayRow | undefined> {
    if (row.providerScope !== "user") return undefined;
    const id = (await this.store.getProvider(row.providerOwner, row.provider))?.settings.gateway;
    return id ? this.gateways.usable(id, row.provider, row.providerOwner) : undefined;
  }

  /** What the environment needs to verify the gateway's assertion: the issuer, its JWKS URL and, so it need not fetch them, the keys. */
  #assertion() {
    return { issuer: this.issuer, jwksUrl: this.jwksUrl, keys: this.signer.jwks.keys as Record<string, unknown>[] };
  }

  /**
   * Calls `onChange` with the environment whenever it changes, polling the provider, until it is
   * deleted or `signal` aborts. Access is checked by the caller's preceding `get`.
   */
  /**
   * Emits the environment each time it changes, and (with `onZones`) its zones each time they or their
   * pending approvals change, until it is deleted or `signal` aborts.
   */
  async watch(user: Principal, envId: string, onChange: (env: Environment) => void, signal: AbortSignal, pollMs = 1000, onZones?: (zones: Awaited<ReturnType<Broker["listZones"]>>) => void): Promise<void> {
    let last = "";
    let lastZones = "";
    while (!signal.aborted) {
      let env: Environment;
      try {
        env = await this.get(user, envId);
      } catch {
        return;
      }
      const json = JSON.stringify(env);
      if (json !== last) {
        last = json;
        onChange(env);
      }
      if (onZones) {
        const zones = await this.listZones(user, envId).catch(() => undefined);
        const zonesJson = zones && JSON.stringify(zones);
        if (zones && zonesJson !== lastZones) {
          lastZones = zonesJson!;
          onZones(zones);
        }
      }
      if (env.state === "deleted") return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  /**
   * Like `watch`, for every environment `list` shows the user: emits each one when it changes, and
   * once more as `deleted` when it disappears.
   */
  async watchAll(user: Principal, onChange: (env: Environment) => void, signal: AbortSignal, pollMs = 1000): Promise<void> {
    const last = new Map<string, { json: string; env: Environment }>();
    while (!signal.aborted) {
      const envs = await this.#everything(user).catch(() => undefined);
      if (envs) {
        const seen = new Set<string>();
        for (const env of envs) {
          seen.add(env.envId);
          const json = JSON.stringify(env);
          if (last.get(env.envId)?.json !== json) onChange(env);
          last.set(env.envId, { json, env });
        }
        for (const [envId, { env }] of last) {
          if (seen.has(envId)) continue;
          last.delete(envId);
          onChange({ ...env, state: "deleted" });
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  /** Policy secrets this user may request: names and backend kinds only, never refs or values. */
  secrets(user: Principal): { name: string; from: string }[] {
    return Object.entries(this.policy.secrets)
      .filter(([, secret]) => secret.allow.includes("*") || secret.allow.includes(user.id))
      .map(([name, secret]) => ({ name, from: secret.from.split(":")[0]! }));
  }

  /** Storage volumes this user may name in `customizations.islet.storage`. */
  storageVolumes(user: Principal): { name: string; scope: string; access: string; size?: string }[] {
    return Object.entries(this.policy.storage)
      .filter(([, v]) => v.allow.includes("*") || v.allow.includes(user.id))
      .map(([name, v]) => ({ name, scope: v.scope, access: v.access, ...(v.size ? { size: v.size } : {}) }));
  }

  networkProfiles(): { name: string; default: boolean }[] {
    const fallback = defaultNetworkProfile(this.policy);
    return Object.keys(this.policy.networkProfiles).map((name) => ({ name, default: name === fallback }));
  }

  /**
   * Resolves `source` as the template layer over the operator defaults and the user's overrides,
   * then checks policy. Spec problems are reported in `error`, not thrown.
   */
  async previewSpec(user: Principal, body: unknown): Promise<SpecPreviewResponse> {
    const request = parseOrThrow(SpecPreviewRequest, body, "preview");
    let parsed: Spec | undefined;
    let out: SpecPreviewResponse;
    try {
      parsed = parseSpecText(request.source, "source");
      const overrides = await this.store.getOverrides(user.id);
      const source = parsed;
      const resolved = withSpanSync("resolve spec", {}, () => resolveSpec({ defaults: this.templates.operatorDefaults, template: { name: "(this template)", spec: source }, user: overrides }));
      delete resolved.spec.customizations.islet.template;
      const spec = withSpanSync("check policy", {}, () => checkPolicy(resolved.spec, this.policy, { user: user.id, runtimes: this.#runtimes(resolved.spec) }));
      out = { ok: true, resolved: spec, specHash: specHash(spec), unsupported: [], ...this.#previewExtras(spec) };
    } catch (error) {
      if (!(error instanceof IsletError) || !["invalid_spec", "locked_field", "policy_denied", "forbidden", "unsupported_field"].includes(error.code)) throw error;
      out = { ok: false, error: { code: error.code, message: error.message, ...(error.path ? { path: error.path } : {}) }, unsupported: [] };
    }
    const fields = out.resolved ?? parsed;
    if (request.provider !== undefined && fields) {
      let provider;
      try {
        provider = await this.providers.resolve(user, request.provider);
      } catch (error) {
        if (!(error instanceof IsletError) || out.error) throw error;
        return { ok: false, error: { code: error.code, message: error.message, path: "provider" }, unsupported: [] };
      }
      out.unsupported = unmetFields(fields, await this.providers.capabilities(provider.client), provider.name, this.#unmetOptions);
    }
    return out;
  }

  /** What the builder shows next to the spec: the instructions as agents will read them, and the operator's package defaults. */
  #previewExtras(spec: ResolvedSpec): Pick<SpecPreviewResponse, "instructions" | "artifactory"> {
    const islet = spec.customizations.islet;
    const artifactory = islet.operator?.artifactory;
    const describe = (value: { default: string | Record<string, string> } | undefined) =>
      !value ? "not configured" : typeof value.default === "string" ? value.default : Object.entries(value.default).map(([release, repo]) => `${repo} (${release})`).join(", ") || "chosen by the image's release";
    const placeholders: Record<string, string> = {
      "artifactory.url": artifactory?.url ?? "not configured",
      "network.profile": islet.network ?? "the default",
      forges: this.forges.allowedHosts({ spec }).join(", ") || "none connected",
      osPackages:
        islet.operator?.osPackages === "allow"
          ? "allowed with `sudo apt-get install` / `sudo dnf install` when the environment starts as root and the image has sudo; otherwise not available here, so OS packages must come with the image or the template"
          : "not allowed by policy here, so OS packages must come with the image or the template (ask your operator)",
      workspace: spec.workspaceFolder ?? "/workspace",
    };
    for (const ecosystem of ["pypi", "npm", "docker", "apt", "rpm", "maven", "go"] as const) placeholders[`artifactory.${ecosystem}.default`] = describe(artifactory?.ecosystems[ecosystem]);
    const text = typeof islet.instructions === "string" ? islet.instructions : undefined;
    const policyArtifactory = this.policy.artifactory;
    return {
      ...(text ? { instructions: { text: `${INSTRUCTIONS_TITLE}\n\n${fillPlaceholders(text, placeholders)}`, ...(operatorInstructions(this.policy) ? { operator: operatorInstructions(this.policy)! } : {}), placeholders } } : {}),
      ...(policyArtifactory
        ? {
            artifactory: {
              url: policyArtifactory.url.replace(/\/+$/, ""),
              defaults: Object.fromEntries(Object.entries(policyArtifactory.ecosystems).filter(([, value]) => value).map(([eco, value]) => [eco, (value as { default: string | Record<string, string> }).default])),
              allowRepos: policyArtifactory.allowRepos,
              osPackages: this.policy.osPackages,
            },
          }
        : {}),
    };
  }

  async getOverrides(user: Principal): Promise<Spec> {
    return (await this.store.getOverrides(user.id)) ?? {};
  }

  putOverrides(user: Principal, body: unknown): Promise<Spec> {
    return this.#audited(user.id, "overrides.put", async () => {
      const spec = validateSpec(body, "overrides");
      checkUserLayer(spec);
      await this.store.setOverrides(user.id, spec);
      return spec;
    });
  }

  deleteOverrides(user: Principal): Promise<void> {
    return this.#audited(user.id, "overrides.delete", () => this.store.setOverrides(user.id, undefined));
  }

  credentialNames(user: Principal): Promise<string[]> {
    return this.store.credentialNames(user.id);
  }

  putCredential(user: Principal, name: string, body: unknown): Promise<void> {
    return this.#audited(user.id, `credentials.put:${name}`, async () => {
      if (!CREDENTIAL_NAME.test(name)) throw new IsletError("invalid_spec", `invalid credential name ${name}`, { path: "name" });
      const value = (body as { value?: unknown } | null)?.value;
      if (typeof value !== "string" || !value) throw new IsletError("invalid_spec", "body must be { value: string }", { path: "value" });
      await this.store.setCredential(user.id, name, value);
    });
  }

  deleteCredential(user: Principal, name: string): Promise<void> {
    return this.#audited(user.id, `credentials.delete:${name}`, () => this.store.setCredential(user.id, name, undefined));
  }

  /**
   * GET /v1/environment/forge-tokens: an environment's own credential (never a user's) reads its
   * owner's tokens for the forges it may use.
   */
  async environmentForgeTokens(authorization: string | undefined): Promise<EnvironmentForgeToken[]> {
    const row = await this.#environmentRow(authorization);
    const items = await this.forges.tokensFor(row);
    this.logger.debug("Sent forge tokens to an environment", { env_id: row.envId, hosts: items.map((item) => item.host) });
    return items;
  }

  /** GET /v1/environment/credentials: the forge tokens and the owner's Artifactory token, for the credential agent's one fetch. */
  async environmentCredentials(authorization: string | undefined): Promise<EnvironmentCredentials> {
    const row = await this.#environmentRow(authorization);
    const [forges, artifactory] = await Promise.all([this.forges.tokensFor(row), this.artifactory.forEnvironment(row)]);
    this.logger.debug("Sent credentials to an environment", { env_id: row.envId, hosts: forges.map((item) => item.host), artifactory: !!artifactory });
    return { forges, ...(artifactory ? { artifactory } : {}) };
  }

  async #environmentRow(authorization: string | undefined): Promise<EnvRow> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    if (!token?.startsWith(ENV_TOKEN_PREFIX)) throw new IsletError("unauthorized", "this endpoint takes an environment credential");
    const row = await this.store.envByToken(sha256Hex(token));
    if (!row) throw new IsletError("unauthorized", "invalid or revoked environment credential");
    const retryAfterSeconds = this.#envLimiter.take(row.envId);
    if (retryAfterSeconds > 0) {
      throw Object.assign(new IsletError("quota_exceeded", `too many token requests from ${row.envId}; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
    }
    return row;
  }

  async #envFromToken(authorization: string | undefined, options: { includeDeleted?: boolean }): Promise<EnvRow> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    if (!token?.startsWith(ENV_TOKEN_PREFIX)) throw new IsletError("unauthorized", "this endpoint takes an environment credential");
    const row = await this.store.envByToken(sha256Hex(token), options);
    if (!row) throw new IsletError("unauthorized", "invalid or revoked environment credential");
    return row;
  }

  /**
   * GET /v1/environments/{id}/snapshots: newest first. Deleted environments too, by id, or by name while no live
   * one has it (its kept named snapshots, and what resume would restore): by name, those of every deleted
   * environment of that name, each with its envId, so none is hidden behind the newest.
   */
  async listSnapshots(user: Principal, envId: string) {
    const row = await this.#access(user, envId, { includeDeleted: true, resume: true });
    if (row.state !== "deleted" || envId === row.envId) return (await this.snapshots.list(row.envId)).map(snapshotView);
    const all = (await Promise.all((await this.store.deletedEnvsByName(row.owner, row.name)).map((env) => this.snapshots.list(env.envId)))).flat();
    return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).map(snapshotView);
  }

  /**
   * Someone left an org: what they made in it is paused at once, archived after policy's
   * `orgs.offboarding.archiveAfter` and deleted after `deleteAfter`, unless an admin takes it over first.
   */
  async #offboard(slug: string, member: string): Promise<void> {
    await this.gateways.left(slug, member);
    const { archiveAfter, deleteAfter } = this.policy.orgs.offboarding;
    const now = this.#now();
    for (const row of await this.store.envsMadeBy(orgOwner(slug), member)) {
      const archiveAt = new Date(now + parseDuration(archiveAfter)).toISOString();
      const off: Offboarding = { member, since: new Date(now).toISOString(), archiveAt, deleteAt: new Date(now + parseDuration(deleteAfter)).toISOString(), next: archiveAt };
      await this.store.setOffboarding(row.envId, off);
      if (row.desiredState === "running") await this.#offboardingPause(row.envId, off);
    }
  }

  /**
   * Pauses what someone who left made. One that fails is tried again by the offboarding job, a minute later,
   * then twice as long each time up to an hour, never later than its archive step (which pauses it too): it
   * should not run on for days as the work of someone who is gone.
   */
  async #offboardingPause(envId: string, off: Offboarding): Promise<boolean> {
    try {
      await this.pause("system", envId);
      if (off.pauseFailures) await this.store.setOffboarding(envId, { ...settled(off), next: off.archiveAt });
      return true;
    } catch (error) {
      const failures = (off.pauseFailures ?? 0) + 1;
      const retryAt = new Date(this.#now() + Math.min(60_000 * 2 ** (failures - 1), 3_600_000)).toISOString();
      this.logger.warn("Could not pause an environment whose maker left its org; the offboarding job tries again", { env_id: envId, error, attempt: failures });
      await this.store.setOffboarding(envId, { ...off, pauseFailures: failures, next: retryAt < off.archiveAt ? retryAt : off.archiveAt });
      return false;
    }
  }

  /**
   * Someone was added back to an org: what they made there, and was being offboarded since they left, is no
   * longer archived or deleted. It stays paused (as leaving left it) until someone resumes it.
   */
  async #onboard(slug: string, member: string): Promise<void> {
    for (const row of await this.store.envsMadeBy(orgOwner(slug), member)) {
      if (row.offboarding?.member === member) await this.store.setOffboarding(row.envId, undefined);
    }
  }

  /** The offboarding job: archive, then delete, what members who left made, when each step is due. */
  async offboardingTick(batch: number): Promise<{ archived: number; deleted: number }> {
    const counts = { archived: 0, deleted: 0 };
    const now = new Date(this.#now()).toISOString();
    for (const row of await this.store.offboardingDue(now, batch)) {
      const off = row.offboarding!;
      try {
        // A pause that failed, retried before the archive step is due.
        if (off.pauseFailures && off.archiveAt > now && off.deleteAt > now) {
          if (row.desiredState !== "running") await this.store.setOffboarding(row.envId, { ...settled(off), next: off.archiveAt });
          else await this.#offboardingPause(row.envId, off);
          continue;
        }
        if (off.deleteAt <= now) {
          await this.#verb("system", "offboard.delete", row.envId, async (held) =>
            this.#leased(held.envId, async (leased) => {
              await this.zones.releaseAll(leased, "system", "its maker left the org that owns it");
              await (await this.providers.forEnv(leased)).call("delete", { envId: leased.envId });
              await this.store.markDeleted(leased.envId, "system", "user", now, { keepToken: this.snapshots.enabled });
              await this.#event({ ...leased, state: "deleted" }, "env.deleted", { reason: "offboarding" });
            }),
          );
          counts.deleted++;
        } else {
          // Archived when this deployment can archive; otherwise it stays paused until it is deleted.
          const levels = await this.#pauseLevels(row);
          if (levels.some((level) => level.level === "archive") && !row.pause?.archived) await this.pause("system", row.envId, { level: "archive" });
          else if (row.desiredState === "running") await this.pause("system", row.envId);
          await this.store.setOffboarding(row.envId, { ...settled(off), next: off.deleteAt });
          counts.archived++;
        }
      } catch (error) {
        this.logger.warn("An offboarding step failed; the next tick tries again", { env_id: row.envId, error });
      }
    }
    return counts;
  }

  /**
   * POST /v1/environments/{id}:takeover: an org admin makes an environment whose maker left theirs, ending its
   * offboarding. Only then: while its maker is a member it stays theirs (the org's admins have it anyway).
   */
  async takeover(user: Principal, ref: string): Promise<Environment> {
    return this.#verb(user, "takeover", ref, async (row) => {
      const slug = orgSlugOf(row.owner);
      const role = slug ? (await this.orgs.memberships(user.id)).get(slug) : undefined;
      if (!slug || !(role === "owner" || role === "admin" || user.admin)) throw new IsletError("forbidden", `only an admin of the org that owns ${ref} can take it over`);
      if (!row.offboarding) throw new IsletError("conflict", `${ref} is not being offboarded: its maker is still a member of ${slug}, and it stays theirs`);
      await this.store.setOffboarding(row.envId, undefined, user.id);
      return { ...(await this.#view((await this.store.getEnv(row.envId))!)), access: "owner" as const };
    });
  }

  /** GET /v1/environments/{id}/shares: who it is shared with; anyone it is shared with may look. */
  async shares(user: Principal, ref: string): Promise<ShareList> {
    const row = await this.#access(user, ref);
    return { items: (await this.store.listShares(row.envId)).map(shareView), notes: [] };
  }

  /**
   * POST /v1/environments/{id}/shares: share with a user (or `org:<slug>`) at a role, or change the role.
   * Its owner may give any role policy allows; someone it is shared with as admin, up to `user`. The answer
   * says what the role lets them do, for clients to show as is.
   */
  async share(user: Principal, ref: string, body: unknown): Promise<ShareList> {
    const request = parseOrThrow(ShareRequest, body, "share");
    return this.#verb(user, "share", ref, async (row) => {
      const role = this.#roles.get(row) ?? "owner";
      this.#require(row, "share", ref);
      const sharing = this.policy.sharing;
      if (!sharing.enabled) throw new IsletError("policy_denied", "sharing is turned off by policy (sharing.enabled)");
      if (!atMost(request.role, sharing.maxRole)) {
        throw new IsletError("policy_denied", `policy lets environments be shared up to ${sharing.maxRole} (sharing.maxRole)`, { path: "role" });
      }
      if (role !== "owner" && request.role === "admin") throw new IsletError("forbidden", `as an admin of ${ref} you can share it up to user; its owner can make someone an admin`, { path: "role" });
      const target = await this.#shareTarget(request.with, row, { sharer: user });
      if (target.kind === "user" && target.subject === row.owner) throw new IsletError("invalid_spec", `${request.with} owns ${ref}`, { path: "with" });
      await this.#shareEntitled(user, row, target);
      // Sharing an org's environment with that org is how its plain members get a role in it: only its maker and
      // the org's owners and admins have one otherwise.
      if (role !== "owner") {
        // An admin may not lower or remove what the owner gave someone above them.
        const current = (await this.store.listShares(row.envId)).find((s) => s.kind === target.kind && s.subject === target.subject);
        if (current?.role === "admin") throw new IsletError("forbidden", `${request.with} is an admin of ${ref}; only its owner can change that`);
      }
      await this.#revocationAhead();
      await this.store.putShare({ envId: row.envId, kind: target.kind, subject: target.subject, role: request.role, grantedBy: user.id });
      // Made a viewer: their tunnels to its runtimes are cut.
      await this.#revokeLost([row.envId], await this.#people(target));
      const items = (await this.store.listShares(row.envId)).map(shareView);
      const who = target.kind === "org" ? `Every member of ${target.subject}` : request.with;
      return { items, notes: [shareNote(who, request.role, `${orgSlugOf(row.owner) ?? row.owner}/${row.name}`, row.spec.remoteUser)] };
    });
  }

  /** DELETE /v1/environments/{id}/shares/{with}: its owner removes anyone; an admin, shares up to user; anyone, their own. */
  async unshare(user: Principal, ref: string, subject: string): Promise<ShareList> {
    return this.#verb(user, "unshare", ref, async (row) => {
      const role = this.#roles.get(row) ?? "owner";
      const target = await this.#shareTarget(subject, row, { existing: true });
      const current = (await this.store.listShares(row.envId)).find((s) => s.kind === target.kind && s.subject === target.subject);
      if (!current) throw new IsletError("not_found", `${ref} is not shared with ${subject}`);
      const own = target.kind === "user" && target.subject === user.id;
      if (!own) {
        // By role alone, even in an org without Team (#lapsedOrgRole): taking a share away is offboarding.
        requireRole(role, "share", ref);
        if (role !== "owner" && current.role === "admin") throw new IsletError("forbidden", `${subject} is an admin of ${ref}; only its owner can remove that`);
      }
      await this.#revocationAhead();
      await this.store.deleteShare(row.envId, target.kind, target.subject);
      await this.#revokeLost([row.envId], await this.#people(target));
      return { items: (await this.store.listShares(row.envId)).map(shareView), notes: [] };
    });
  }

  /**
   * Cloud mode: a share goes through an org (the environment's, or one its owner and the person share), and one of
   * those orgs must have Team (`shared_envs`). Self-hosted: `allowAll`, nothing to look up.
   */
  async #shareEntitled(user: Principal, row: EnvRow, target: { kind: "user" | "org"; subject: string }): Promise<void> {
    if (this.entitlements === allowAll) return;
    const through = await this.#shareOrgs(row, target);
    for (const org of through) if ((await this.entitlements.check({ userId: user.id, org }, "shared_envs")).allowed) return;
    await requireFeature(this.entitlements, { userId: user.id, org: through[0] }, "shared_envs");
  }

  /** The orgs a share of `row` with `target` goes through. */
  async #shareOrgs(row: EnvRow, target: { kind: "user" | "org"; subject: string }): Promise<string[]> {
    const slug = orgSlugOf(row.owner);
    if (slug) return [slug];
    if (target.kind === "org") return [target.subject];
    const theirs = await this.orgs.memberships(target.subject);
    return [...(await this.orgs.memberships(row.owner)).keys()].filter((each) => theirs.has(each)).sort();
  }

  /**
   * Before a change that takes access away is saved: with adaptive polling, the gateways' signal in S3 says a
   * revocation is being written, so their polls ask Postgres until it is. If S3 refuses, this throws (503) and the
   * change is not made. Self-hosted, nothing to do.
   */
  async #revocationAhead(): Promise<void> {
    if (this.store.onRevoking) await this.store.onRevoking();
  }

  /** Who a share is with: the user, or the org's members. */
  async #people(target: { kind: "user" | "org"; subject: string }): Promise<string[]> {
    if (target.kind === "user") return [target.subject];
    const org = await this.store.orgBySlug(target.subject);
    return org ? (await this.store.orgMembers(org.id)).map((member) => member.user) : [];
  }

  /** Before `users`' membership of org `slug` changes: the environments they reach through it, checked once it has. */
  async #orgChanging(slug: string, users: string[]): Promise<() => Promise<void>> {
    await this.#revocationAhead();
    const envIds = await this.store.envsReachedThrough(slug, users);
    // Where shares stay within orgs, an owner who leaves one voids what they shared with its members: those people
    // lose access to the owner's environments, not the owner.
    const sharedByThem = await this.store.usersSharedWithEnvsOf(users);
    // And what they shared with the org itself: its members lose it once its owner is not one of them.
    const sharedWithOrg = await this.store.envsSharedWithOrgBy(slug, users);
    const members = sharedWithOrg.length ? await this.#people({ kind: "org", subject: slug }) : [];
    return async () => {
      await this.#revokeLost(envIds, users);
      for (const [envId, people] of sharedByThem) await this.#revokeLost([envId], people);
      if (sharedWithOrg.length) await this.#revokeLost(sharedWithOrg, members);
      // The org's webhooks they made send its events to a URL they chose: paused unless they are still its admins.
      for (const user of users) await this.webhooks.makerChanged(slug, user, (await this.store.membershipsOf(user)).get(slug));
    };
  }

  /**
   * Of `users`, those who may no longer connect to each of `envIds` (`connect` if they still may open its previews,
   * which no role allows today: `all`): every gateway
   * cuts their open tunnels and refuses the tokens they hold within its next check (GET /v1/internal/revocations).
   * A token lives 15 minutes, a tunnel as long as it is used; neither outlives the access that let it in. The share
   * links they made go too, once they may no longer make them (each recorded by its visitors' user, `link:<id>`).
   */
  async #revokeLost(envIds: Iterable<string>, users: Iterable<string>): Promise<void> {
    const people = await Promise.all([...new Set(users)].map(async (id): Promise<Principal> => ({ id, admin: (await this.store.getUser(id))?.admin ?? false, via: "session" })));
    const lost: Revocation[] = [];
    for (const envId of new Set(envIds)) {
      const row = await this.store.getEnv(envId);
      if (!row || row.state === "deleted") continue;
      for (const person of people) {
        const role = await this.#roleFor(person, row);
        if (!allows(role, "connect")) lost.push({ envId, user: person.id, scope: allows(role, "preview") ? "connect" : "all" });
        // A share link lets in whoever holds it for as long as its maker may make one: no longer. Its visitors'
        // user is the link, so the gateways cut and refuse them by it.
        if (!allows(role, "links")) for (const id of await this.ports.revokeLinksBy(envId, person.id)) lost.push({ envId, user: `link:${id}`, scope: "all" });
      }
    }
    await this.store.addRevocations(lost);
  }

  /**
   * GET /v1/internal/revocations?after=<cursor>: who lost access to which environment, a page of at most
   * REVOCATION_PAGE at a time, for the gateways; without a cursor, those of the last 16 minutes (all a held token
   * lives). A gateway asks again from `cursor` while pages come back full. A registered one learns only of its
   * providers'.
   */
  async revocations(after: string | undefined, gatewayId?: string): Promise<{ items: (Revocation & { at: string })[]; cursor: string }> {
    if (after !== undefined && !/^[0-9]{1,18}$/.test(after)) throw new IsletError("invalid_spec", "after must be the cursor an earlier answer gave", { path: "after" });
    const providers = gatewayId === undefined ? undefined : await this.store.providersOnGateway(gatewayId);
    const page = await this.store.revocationsAfter(after === undefined ? undefined : Number(after), providers, REVOCATION_PAGE);
    return { items: page.items, cursor: String(page.cursor) };
  }

  /**
   * A poll answered `page` of revocations: when it was the last page, its cursor is the newest revocation, which
   * adaptive polling's signals keep so an idle poll knows whether its gateway is up to date.
   */
  async revocationsServed(page: { items: unknown[]; cursor: string }): Promise<void> {
    if (page.items.length < REVOCATION_PAGE) await this.agents.revocationsServed(Number(page.cursor));
  }

  /** `alice` or `org:acme`: someone who has signed in at least once, so a typo never shares with nobody. */
  async #shareTarget(subject: string, row: EnvRow, options: { existing?: boolean; sharer?: Principal } = {}): Promise<{ kind: "user" | "org"; subject: string }> {
    // Sharing stays inside orgs when policy says so, and always in cloud mode (sharing is a Team feature there).
    const sameOrg = this.policy.sharing.sameOrg || this.config.mode === "cloud";
    const ownerOrgs = async () => {
      const slug = orgSlugOf(row.owner);
      return new Set(slug ? [slug] : (await this.orgs.memberships(row.owner)).keys());
    };
    if (subject.startsWith("org:")) {
      const slug = subject.slice(4);
      if (options.existing) return { kind: "org", subject: slug };
      // Only into an org the sharer is in: an org outside one's own is not to be found by guessing its slug.
      if (!options.sharer || !(await this.orgs.memberships(options.sharer.id)).has(slug)) throw new IsletError("not_found", `no org ${slug}`, { path: "with" });
      if (sameOrg && !(await ownerOrgs()).has(slug)) throw new IsletError("policy_denied", `${row.name} can only be shared within its owner's orgs here`, { path: "with" });
      return { kind: "org", subject: slug };
    }
    if (!options.existing && !(await this.store.getUser(subject))) {
      throw new IsletError("not_found", `nobody called ${subject} has signed in to this Islet yet; they need to sign in once before you can share with them`, { path: "with" });
    }
    if (!options.existing && sameOrg) {
      const theirs = await this.orgs.memberships(subject);
      const shared = [...(await ownerOrgs())].some((slug) => theirs.has(slug));
      if (!shared) {
        throw new IsletError("policy_denied", this.config.mode === "cloud" ? `sharing is between members of the same org: add ${subject} to one of yours first` : `policy shares environments only within an org (sharing.sameOrg): ${subject} is not in one with its owner`, { path: "with" });
      }
    }
    return { kind: "user", subject };
  }

  /**
   * A snapshot the caller may manage: by their role on its environment, live or deleted (`snapshots`, admin and
   * up), within a token's limits, as every environment route is. One they cannot see, or whose environment's row
   * is gone, is not found; one they can see without the role is refused.
   */
  async #snapshotFor(user: Principal, id: string, details: { path?: string } = {}, verb?: "snapshot.delete") {
    const snapshot = await this.snapshots.get(id);
    const missing = new IsletError("not_found", `snapshot ${id} not found`, details);
    if (!snapshot) throw missing;
    const row = await this.#access(user, snapshot.envId, { includeDeleted: true }).catch((error: unknown) => {
      throw error instanceof IsletError && error.code === "not_found" ? missing : error;
    });
    this.#require(row, "snapshots", snapshot.envId, verb);
    return snapshot;
  }

  /**
   * DELETE /v1/snapshots/{id}[?forget=true]. With `forget`, only the record goes: its archive is not reached, and
   * may stay in its store (for a snapshot whose store no longer works). Returns what was done, for a forget.
   */
  async deleteSnapshot(user: Principal, id: string, options: { forget?: boolean } = {}): Promise<{ message?: string }> {
    // In an org without Team its owners and admins may still delete others' snapshots: it only lowers cost.
    const snapshot = await this.#snapshotFor(user, id, {}, "snapshot.delete");
    // An environment starting from it has not restored it yet: deleting it now would leave it to start empty.
    const restoring = await this.store.restoringFrom(id);
    if (restoring) {
      // Named only to someone who can see it: a sharee may manage the snapshots of an environment whose owner
      // is restoring one into an environment of their own.
      const seen = withinLimits(user.limits, restoring) && !!(await this.#roleFor(user, restoring));
      const which = seen ? restoring.name : undefined;
      throw new IsletError(
        "conflict",
        which ? `${which} is starting and has not restored snapshot ${id} yet; delete it once ${which} is ready` : `an environment is starting and has not restored snapshot ${id} yet; delete it once that environment is ready`,
        { retryable: true },
      );
    }
    if (options.forget) {
      // Its archive may stay where it is, the owner's to clear up: only the owner (or their org's admins) decides that.
      const slug = orgSlugOf(snapshot.owner);
      const role = slug ? (await this.orgs.memberships(user.id)).get(slug) : undefined;
      if (!(snapshot.owner === user.id || role === "owner" || role === "admin")) {
        throw new IsletError("forbidden", `only ${slug ? `an admin of ${slug}` : "its owner"} can forget snapshot ${id}; delete it instead`);
      }
      return { message: await this.#audited(user.id, `snapshots.forget:${id}`, () => this.snapshots.forget(snapshot)) };
    }
    await this.#audited(user.id, `snapshots.delete:${id}`, () => this.snapshots.remove(snapshot));
    return {};
  }

  /**
   * POST /v1/environments/{id}:resume. A paused environment is brought back. A deleted one comes back as a new
   * environment with the same template, repo, runtimes, labels and provider, restoring its newest snapshot
   * (or `snapshot`) onto the fresh disk. Returns the environment to connect to.
   */
  async resume(user: Principal, ref: string, body: unknown): Promise<Environment> {
    const row = await this.#access(user, ref, { includeDeleted: true, resume: true });
    if (row.state !== "deleted") return this.#resumePaused(user, row.envId);
    // A deleted environment comes back as a new one of its owner's (a person's, or an org's), by whoever has the
    // owner role on it: its owner, or for an org's, the org's owners and admins and the member who made it.
    this.#require(row, "restore", ref);
    const owner = row.owner;
    requireScope(user, "envs:create", "bringing back a deleted environment");
    const envId = row.envId;
    const options = (body ?? {}) as { snapshot?: unknown };
    const snapshots = await this.snapshots.list(row.envId);
    const chosen = typeof options.snapshot === "string" ? snapshots.find((s) => s.id === options.snapshot) : snapshots[0];
    if (!chosen) throw new IsletError("not_found", typeof options.snapshot === "string" ? `snapshot ${options.snapshot} is not one of ${envId}'s` : `environment ${envId} has no snapshot to resume from`);
    // Its old name, unless a live environment has it now (then resume by name found that one instead).
    const name = !(await this.store.nameTaken(owner, row.name)) ? row.name : undefined;
    // The same request resumes once (a retry gets the same environment back); once that one is deleted
    // too, the snapshot can bring it back again, under the next free request id.
    let requestId = `resume:${row.envId}:${chosen.id}`;
    for (let n = 2; (await this.store.findByRequest(owner, requestId))?.state === "deleted"; n++) requestId = `resume:${row.envId}:${chosen.id}:${n}`;
    const existing = await this.store.findByRequest(owner, requestId);
    if (existing) return this.#view(existing);
    if (!this.snapshots.enabled) throw new IsletError("policy_denied", this.snapshots.offReason, { path: "restoreFrom" });
    let specHashForAudit: string | null = null;
    // Made from the deleted one's resolved spec and runtimes, as recreate is: not re-resolved through the template and
    // the request, which could change what it runs (a template that locks its runtimes, a default that moved).
    return this.#auditedEnv(user.id, "create", null, () => specHashForAudit, async () => {
      const provider = await this.providers.resolve(user, row.provider);
      if (provider.scope !== row.providerScope) throw new IsletError("invalid_spec", `provider ${row.provider} is no longer available`, { path: "provider" });
      const resolved = withoutRepoCredentials(unstamp(row.spec, this.policy));

      const runtimes = this.#rowRuntimes(row);
      const spec = withSpanSync("check policy", {}, () => checkPolicy(resolved, this.policy, { user: user.id, runtimes }));
      specHashForAudit = specHash(spec);
      const unmet = unmetFields(spec, await this.providers.capabilities(provider.client), provider.name, this.#unmetOptions);
      if (unmet[0]) throw new IsletError("unsupported_field", unmet[0].reason, { path: unmet[0].field });
      const created = await this.#provision(user, { name: name ?? (await this.#freeName(owner)), generatedName: !name, provider, spec, runtimes, labels: row.labels, template: row.template, requestId, owner, restoreFrom: chosen.id });
      // As the deleted one was made: without the repo's own config when it was made without.
      if (row.useRepoConfig === false) await this.store.setUseRepoConfig(created.envId, false);
      return { result: this.#toEnvironment(created, { state: created.state }, await this.#pauseLevels(created)), envId: created.envId };
    });
  }

  // ---- Pending operations (pending.ts) ----

  /** How long a user's lifecycle request waits on an agent before it is answered as pending; unset: as long as it takes. */
  get inlineWaitMs(): number | undefined {
    const seconds = this.config.agents.inlineWaitSeconds;
    return seconds === undefined ? undefined : seconds * 1000;
  }

  /**
   * Runs a user's create, pause, resume, delete or move, bounded by the inline wait when one is set. Still under
   * way then, it is recorded for the agent-calls job and answered as pending, with the environment as it is now.
   * A create gets a requestId here when it has none: the caller's retry and the job's both need it.
   */
  async bounded<T>(user: Principal, op: PendingRequest, run: (op: PendingRequest) => Promise<T>): Promise<{ done: T } | { pending: PendingAnswer }> {
    const ms = this.inlineWaitMs;
    if (ms === undefined) return { done: await run(op) };
    const fixed: PendingRequest = CREATES.has(op.operation) ? ({ ...op, body: withRequestId((op as { body: unknown }).body) } as PendingRequest) : op;
    try {
      return { done: await withInlineWait(ms, () => run(fixed)) };
    } catch (error) {
      if (!(error instanceof Pending)) throw error;
      return { pending: await this.#recordPending(user, fixed, error) };
    }
  }

  async #recordPending(user: Principal, op: PendingRequest, pending: Pending): Promise<PendingAnswer> {
    const at = new Date(this.#now()).toISOString();
    const next = new Date(this.#now() + PENDING_RETRY_SECONDS * 1000).toISOString();
    await this.store.db.query(
      "insert into pending_ops (id, call_id, operation, env_id, principal, request, created_at, next_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [`op-${randomBytes(9).toString("base64url")}`, pending.callId ?? null, op.operation, op.operation === "create" ? null : op.ref, this.store.seal(JSON.stringify(user)), this.store.seal(JSON.stringify(op)), at, next],
    );
    this.logger.info("A lifecycle request was answered as pending; the agent-calls job finishes it if the caller does not come back", { verb: op.operation, call_id: pending.callId });
    const doing = { create: "creating", recreate: "recreating", fork: "forking", pause: "pausing", resume: "resuming", delete: "deleting", move: "moving" }[op.operation];
    const message = `${pending.message}; send the same request again in a few seconds to take its answer, or watch the environment: Islet finishes ${doing} it either way`;
    const answer: PendingAnswer = {
      pending: { operation: op.operation, retryAfterSeconds: PENDING_RETRY_SECONDS, message, ...(CREATES.has(op.operation) ? { requestId: String(((op as { body: Record<string, unknown> }).body).requestId) } : {}) },
    };
    if (op.operation !== "create" && op.operation !== "recreate" && op.operation !== "fork") {
      const env = await this.get(user, op.ref).catch(() => undefined);
      if (env) answer.environment = { ...env, ...(op.operation === "pause" ? { state: "pausing" as const } : op.operation === "resume" ? { state: "provisioning" as const } : {}), phase: doing, message };
    }
    return answer;
  }

  /**
   * The agent-calls job's part: finishes each pending operation whose call the agent answered and nobody took, as
   * the user who asked, by running the same request again; its call to the agent attaches to the answer
   * (whileAdopting), never runs anything again. A create its caller took and never recorded (a function stopped at
   * its maximum duration) is taken back after a minute and recorded here: adopted, not deleted as an orphan.
   * One whose call expired or was superseded is dropped; nothing more is owed on it.
   */
  async adoptPending(batch = 20): Promise<{ finished: number; dropped: number; waiting: number }> {
    const counts = { finished: 0, dropped: 0, waiting: 0 };
    const at = new Date(this.#now()).toISOString();
    const { rows } = await this.store.db.query("select * from pending_ops where next_at <= $1 order by created_at limit $2", [at, batch]);
    const maxAgeMs = (this.config.agents.callTtlSeconds + 600) * 1000;
    for (const row of rows) {
      const id = String(row.id);
      /** `why` is a label: undecryptable, call_expired, call_unanswered or taken. */
      const drop = async (why: string) => {
        await this.store.db.query("delete from pending_ops where id = $1", [id]);
        this.logger.info("A pending operation needs nothing more", { call_id: String(row.call_id ?? ""), verb: String(row.operation), reason: why });
        counts.dropped++;
      };
      const later = async (failed = false) => {
        await this.store.db.query("update pending_ops set next_at = $2, attempts = attempts + $3 where id = $1", [id, new Date(this.#now() + PENDING_RETRY_SECONDS * 1000).toISOString(), failed ? 1 : 0]);
        counts.waiting++;
      };
      const plainUser = this.store.unseal(String(row.principal));
      const plainOp = this.store.unseal(String(row.request));
      if (plainUser === undefined || plainOp === undefined) {
        await drop("undecryptable");
        continue;
      }
      const user = JSON.parse(plainUser) as Principal;
      const op = JSON.parse(plainOp) as PendingRequest;
      const callId = row.call_id === null || row.call_id === undefined ? undefined : String(row.call_id);
      const age = this.#now() - Date.parse(new Date(row.created_at as string).toISOString());
      // A move carries on from its record whatever became of the call it last waited for.
      if (callId && op.operation !== "move") {
        const call = await this.agents.callState(callId);
        if (!call || call.state === "expired") {
          await drop("call_expired");
          continue;
        }
        if (call.state !== "done") {
          if (age > maxAgeMs) await drop("call_unanswered");
          else await later();
          continue;
        }
        if (call.consumedAt) {
          if (!CREATES.has(op.operation)) {
            await drop("taken");
            continue;
          }
          // Taken by a request that may still be recording it: give it a minute before taking it back.
          if (!(await this.agents.untake(callId, ADOPT_GRACE_SECONDS)) && this.#now() - Date.parse(call.consumedAt) < ADOPT_GRACE_SECONDS * 1000) {
            await later();
            continue;
          }
        }
      }
      try {
        await (callId && op.operation !== "move" ? whileAdopting(callId, PENDING_VERBS[op.operation as Exclude<PendingRequest["operation"], "move">], () => this.#replayPending(user, op)) : this.#replayPending(user, op));
        await this.store.db.query("delete from pending_ops where id = $1", [id]);
        counts.finished++;
      } catch (error) {
        const wrapped = IsletError.wrap(error);
        if (error instanceof Pending || (wrapped.retryable && Number(row.attempts) < PENDING_ATTEMPTS && age <= maxAgeMs)) {
          await later(!(error instanceof Pending));
          continue;
        }
        this.logger.warn("A pending operation could not be finished", { verb: op.operation, error_code: wrapped.code, error: wrapped.message });
        await drop(`finishing it failed: ${wrapped.code}`);
      }
    }
    return counts;
  }

  async #replayPending(user: Principal, op: PendingRequest): Promise<unknown> {
    switch (op.operation) {
      case "create":
        return this.create(user, op.body);
      case "recreate":
        return this.recreate(user, op.ref, op.body);
      case "fork":
        return this.fork(user, op.ref, op.body);
      case "pause":
        return this.pause(user, op.ref, op.body);
      case "resume":
        return this.resume(user, op.ref, op.body);
      case "delete":
        return this.delete(user, op.ref, op.keepDisk, op.keepSnapshots);
      case "move":
        return this.continueMove(user, op.ref);
    }
  }

  // ---- Named snapshots, fork and probes (next.md section 6) ----

  /** Probe results, per provider and scope. */
  readonly probes: ProbeStore;
  /** Re-probes started in the background (after an `unsupported`), so tests and shutdown can wait for them. */
  readonly #probing = new Set<Promise<unknown>>();

  /** Probes running now, per provider and scope: a caller while one runs shares its result. */
  readonly #probesRunning = new Map<string, Promise<ProbeResult | undefined>>();

  /** Resolves once every background re-probe started so far has finished. */
  async probesSettled(): Promise<void> {
    while (this.#probing.size) await Promise.allSettled([...this.#probing]);
  }

  /**
   * Checks what works for a provider in `scope`, and stores it: the provider's own probe for what it
   * advertises (a probe that cannot run marks each of those unavailable, with why). Nothing is stored for a
   * provider that advertises nothing to check: light snapshots and light fork are the broker's, always there.
   */
  probe(key: ProbeKey, client: ProviderClient, scope: ProbeScope = {}): Promise<ProbeResult | undefined> {
    // At most one at a time per provider and scope (a probe can make test disks): the rest share it.
    const id = `${key.providerScope}\0${key.providerOwner}\0${key.provider}\0${scopeKey(scope)}`;
    const running = this.#probesRunning.get(id);
    if (running) return running;
    const started = this.#probeNow(key, client, scope).finally(() => this.#probesRunning.delete(id));
    this.#probesRunning.set(id, started);
    return started;
  }

  async #probeNow(key: ProbeKey, client: ProviderClient, scope: ProbeScope): Promise<ProbeResult | undefined> {
    const capabilities = await this.providers.capabilities(client);
    if (!probes(capabilities)) return undefined;
    let result: ProbeResult;
    try {
      result = await client.call("probe", { scope });
    } catch (error) {
      this.logger.warn("A provider's probe could not run; what it advertises counts as unavailable until it can", { error });
      result = failedProbe(capabilities, scope, error, this.#now());
    }
    await this.probes.put(key, scope, result);
    return withoutSecrets(result);
  }

  /** A provider definition not saved yet (the wizard's test): probed, and nothing stored. */
  async #probeUnsaved(client: ProviderClient): Promise<ProbeResult | undefined> {
    const capabilities = await client.call("capabilities", {});
    if (!probes(capabilities)) return undefined;
    return withoutSecrets(await client.call("probe", { scope: {} }).catch((error: unknown) => failedProbe(capabilities, {}, error, this.#now())));
  }

  /** The stored result for an environment's provider and scope; the first use of a scope probes it now. */
  async #probeFor(row: EnvRow, client: ProviderClient): Promise<ProbeResult | undefined> {
    const key = probeKey(row);
    return (await this.probes.get(key)) ?? (await this.probe(key, client));
  }

  /**
   * The provider answered `unsupported` for a capability its probe said worked (RBAC revoked since, a class
   * deleted): it is marked unavailable now, counted, and the scope probed again in the background.
   */
  async #drifted(row: EnvRow, client: ProviderClient, capability: string, error: IsletError): Promise<void> {
    const key = probeKey(row);
    this.metrics.capabilityDrift.add(1, { provider: row.providerScope === "shared" ? row.provider : "user", kind: capability });
    this.logger.warn("A provider could not use a capability its probe said worked; falling back and probing again", { env_id: row.envId, kind: capability, error });
    await this.probes.markUnavailable(key, {}, capability, error.message);
    const again = this.probe(key, client).catch((cause: unknown) => this.logger.warn("Probing a provider again failed; the reaper tries later", { error: cause }));
    this.#probing.add(again);
    void again.finally(() => this.#probing.delete(again));
  }

  /** The reaper's share: scopes contradicted since their probe, or not checked for a day. */
  async #probeDue(): Promise<void> {
    for (const due of await this.probes.due(new Date(this.#now() - PROBE_MAX_AGE_MS).toISOString())) {
      try {
        const client = await this.providers.forKey(due);
        await this.probe(due, client, due.scope);
      } catch (error) {
        this.logger.warn("The reaper could not probe a provider again; the next pass tries again", { error });
      }
    }
  }

  /**
   * Asks a running environment for a light snapshot now, through its control runtime, and returns the stored
   * snapshot's id. The environment takes and uploads it like any other.
   */
  async #takeLight(row: EnvRow): Promise<string> {
    await this.snapshots.mustBeEnabledFor(row);
    const access = await this.#controlAccess(row, "system", "snapshot");
    const answer = access.agent ? await this.#agentSnapshot(row, access) : await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const decoder = new TextDecoder();
      openControl({
        url: access.url,
        token: access.token,
        open: { type: "snapshot" },
        WebSocket: WsWebSocket as unknown as typeof WebSocket,
        handlers: {
          stdout: (data) => (stdout += decoder.decode(data)),
          stderr: (data) => (stderr += decoder.decode(data)),
          exit: (exit) => resolve({ code: exit.code, stdout, stderr }),
          error: (error) => reject(new IsletError("backend_unavailable", `the environment's control runtime did not take the snapshot: ${error.message}`)),
        },
      });
    });
    const id = answer.code === 0 ? (JSON.parse(answer.stdout || "{}") as { id?: unknown }).id : undefined;
    if (typeof id !== "string") throw new IsletError("backend_unavailable", `the environment could not take a snapshot: ${answer.stderr.trim() || `it exited ${answer.code}`}`);
    return id;
  }

  /** The snapshot asked of an environment on an agent: a `control.run` call the agent takes to its own gateway. */
  async #agentSnapshot(row: EnvRow, access: ControlAccess): Promise<{ code: number; stdout: string; stderr: string }> {
    const answer = await this.agents.control(access.agent!.id, access.agent!.provider, "control.run", { envId: row.envId, token: access.token, open: { type: "snapshot" } }, { timeoutMs: 15 * 60_000 });
    return { code: answer.code, stdout: Buffer.from(answer.stdout, "base64").toString(), stderr: Buffer.from(answer.stderr, "base64").toString() };
  }

  /** A snapshot of `row` by id or name, or not_found naming the environment. */
  async #snapshotOf(row: EnvRow, ref: string): Promise<SnapshotRow> {
    const found = await this.store.findSnapshot(row.envId, ref);
    if (!found) throw new IsletError("not_found", `${row.name} has no snapshot ${ref}; islet snapshot list ${row.name} shows its snapshots`, { path: "snapshot" });
    if (found.failed) throw new IsletError("conflict", `snapshot ${ref} of ${row.name} failed (${found.failed}), so there is nothing to restore or fork from; delete it: islet snapshot delete ${row.name} ${ref}`, { path: "snapshot" });
    return found;
  }

  /**
   * POST /v1/environments/{id}/snapshots: a named snapshot, kept until deleted. A light one of a running
   * environment is taken now; of a paused one, its newest snapshot is kept under the name. A disk one is the
   * provider's, where its probe found disk snapshots available.
   */
  async saveSnapshot(user: Principal, ref: string, body: unknown): Promise<Snapshot> {
    const request = parseOrThrow(SaveSnapshotRequest, body, "snapshot");
    // The name is the user's choice: it stays out of this request's telemetry.
    addPersonal([request.name]);
    return this.#verb(user, "snapshot.save", ref, (found) => this.#leased(found.envId, async (row) => {
      const existing = (await this.snapshots.list(row.envId)).find((s) => s.name === request.name);
      if (existing) throw new IsletError("conflict", `${row.name} already has a snapshot named ${request.name}; pick another name, or delete it first: islet snapshot delete ${row.name} ${request.name}`, { path: "name" });
      const quota = this.policy.snapshots.named;
      // A named snapshot is the environment's owner's (a person's, or an org's), whoever saves it: it counts toward
      // the owner's quota, and goes with the environment unless kept, as its other snapshots do.
      const whose = row.owner === user.id ? "you have" : `${orgSlugOf(row.owner) ? `org ${orgSlugOf(row.owner)}` : "its owner"} has`;
      const full = (count: number) => new IsletError("quota_exceeded", `${whose} ${count} named snapshots, the most policy allows (snapshots.named.max); delete one first: islet snapshot list ${row.name}`);
      // Checked before anything is taken, and again, under a lock on the owner, as the name is given.
      const used = await this.store.namedSnapshotUsage(row.owner);
      if (used.count >= quota.max) throw full(used.count);
      let saved: SnapshotRow;
      try {
        saved =
          request.kind === "disk"
            ? await this.#saveDisk(row, request.name, quota.max)
            : // Light ones of one owner go one at a time: each sees what the one before took of the hosted quota.
              await this.stores.exclusive(row.owner, async () => {
                // It goes to the environment's snapshot store: with the owner's hosted quota used up, it is refused.
                await this.snapshots.mustFit(row, `saving snapshot ${request.name}`);
                const light = await this.#saveLight(row, request.name, quota.max);
                // Its size known only once it is in (a running environment's): past the quota, it goes again.
                await this.stores.stillFits(light.store, row.owner, `saving snapshot ${request.name}`).catch(async (error: unknown) => {
                  await this.snapshots.remove(light).catch(() => undefined);
                  throw error;
                });
                return light;
              });
      } catch (error) {
        if (error instanceof NamedQuotaFull) throw full(error.count);
        throw error;
      }
      // A light snapshot's size is known only once it is in: over the byte quota, it goes again. The quota is for
      // archives in the broker's store; a disk snapshot is the provider's and counts toward `max` only.
      const after = await this.store.namedSnapshotUsage(row.owner);
      if (saved.kind !== "disk" && after.bytes > parseSize(quota.maxBytes)) {
        await this.snapshots.remove(saved).catch(() => undefined);
        throw new IsletError("quota_exceeded", `named snapshots would take ${formatBytes(after.bytes)}, over the ${quota.maxBytes} policy allows (snapshots.named.maxBytes); free ${formatBytes(after.bytes - parseSize(quota.maxBytes))} by deleting one: islet snapshot list ${row.name}`);
      }
      const view = snapshotView(saved);
      await this.#event(row, "env.snapshot", { snapshot: { id: view.id, name: view.name, kind: view.kind, ...(view.pending ? { pending: true } : {}) } });
      return view;
    }));
  }

  async #saveLight(row: EnvRow, name: string, namedMax: number): Promise<SnapshotRow> {
    await this.snapshots.mustBeEnabledFor(row);
    const running = ACTIVE.has(row.state) && row.desiredState === "running" && !row.pause?.archived;
    if (running) {
      const id = await this.#takeLight(row);
      // Over the quota after all, the snapshot just taken stays as an automatic one.
      if (!(await this.store.nameSnapshot(id, name, { owner: row.owner, max: namedMax }))) throw new IsletError("conflict", `${row.name} already has a snapshot named ${name}`, { path: "name" });
      return (await this.snapshots.get(id))!;
    }
    // Paused (or archived): what it had when it paused is its newest snapshot.
    const newest = (await this.snapshots.list(row.envId)).find((s) => (s.kind ?? "light") === "light");
    if (!newest) throw new IsletError("conflict", `${row.name} is ${row.state} and has no snapshot to keep under a name; resume it first: islet resume ${row.name}`);
    return this.snapshots.copyAs(newest, name, namedMax);
  }

  async #saveDisk(row: EnvRow, name: string, namedMax: number): Promise<SnapshotRow> {
    if (row.pause?.archived) throw new IsletError("conflict", `${row.name} is archived and has no disk; a light snapshot keeps what it has: islet snapshot save ${row.name} ${name}`, { path: "kind" });
    const client = await this.providers.forEnv(row);
    const capabilities = await this.providers.capabilities(client);
    const check = capabilities.snapshots?.disk ? (await this.#probeFor(row, client))?.results["snapshots.disk"] : undefined;
    if (!check?.available) {
      const why = !capabilities.snapshots?.disk ? "its provider does not take disk snapshots" : (check?.reason ?? "its provider's probe did not find disk snapshots available");
      throw new IsletError("unsupported", `${row.name} cannot take a disk snapshot: ${why}. A light snapshot keeps the workspace and agent history: islet snapshot save ${row.name} ${name}`, { path: "kind" });
    }
    const id = newSnapshotId();
    let taken;
    try {
      taken = await client.call("snapshotCreate", { envId: row.envId, snapshotId: id });
    } catch (error) {
      if (!(error instanceof IsletError && error.code === "unsupported")) throw error;
      await this.#drifted(row, client, "snapshots.disk", error);
      throw new IsletError("unsupported", `${row.name} cannot take a disk snapshot after all: ${error.message}. A light snapshot keeps the workspace and agent history: islet snapshot save ${row.name} ${name}`, { path: "kind" });
    }
    const record = { id, envId: row.envId, owner: row.owner, size: taken.size ?? 0, reason: "manual", createdAt: new Date(this.#now()).toISOString(), name, handle: taken.handle, ...(taken.state === "pending" ? { pending: true } : {}) };
    try {
      return await this.snapshots.recordDisk(record, namedMax);
    } catch (error) {
      // Not recorded (over the quota after all, or a name taken meanwhile): the provider's snapshot goes again.
      await client.call("snapshotDelete", { handle: taken.handle }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * POST /v1/environments/{id}:restore: the environment goes back to one of its snapshots. A light one: its
   * disk is deleted and it starts again on a fresh disk that restores the snapshot (bootstrap's restore step).
   * A disk one: it stops, its provider puts the snapshot's disk in place, and it starts again.
   */
  async restoreSnapshot(user: Principal, ref: string, body: unknown): Promise<Environment> {
    const request = parseOrThrow(RestoreSnapshotRequest, body, "restore");
    addPersonal([request.snapshot]);
    return this.#verb(user, "snapshot.restore", ref, (found) => this.#leased(found.envId, async (row) => {
      const snapshot = await this.#snapshotOf(row, request.snapshot);
      const client = await this.providers.forEnv(row);
      if (snapshot.kind === "disk") {
        if (row.pause?.archived) throw new IsletError("conflict", `${row.name} is archived and has no disk to restore onto; fork from the snapshot instead: islet fork ${row.name} <new-name> --from ${request.snapshot}`);
        await client.call("pause", { envId: row.envId });
        let restored = false;
        try {
          await client.call("snapshotRestore", { envId: row.envId, handle: snapshot.handle! });
          restored = true;
          await this.#startAgain(row, client);
        } catch (error) {
          throw await this.#afterFailedDiskRestore(row, client, restored, error);
        }
      } else {
        await this.snapshots.mustBeEnabledFor(row);
        await this.snapshots.mustRestoreOn(snapshot, row);
        if (!row.pause?.archived) {
          await client.call("delete", { envId: row.envId }).catch((error: unknown) => {
            if (!(error instanceof IsletError && error.code === "not_found")) throw error;
          });
        }
        try {
          await this.#recreateOnFreshDisk(row, client, snapshot.id, `restore:${snapshot.id}:${this.#now()}`);
        } catch (error) {
          await this.#keepArchived(row, client, snapshot.id, error);
          const failed = IsletError.wrap(error);
          throw new IsletError(failed.code, `${failed.message}; ${row.name} is kept, paused at archive on the snapshot it was restoring: islet resume ${row.name} brings it back, or restore again`, { retryable: true });
        }
      }
      const now = (await this.store.getEnv(row.envId))!;
      return this.#toEnvironment(now, { state: now.state }, await this.#pauseLevels(now));
    }));
  }

  async #startAgain(row: EnvRow, client: ProviderClient): Promise<void> {
    const since = new Date(this.#now()).toISOString();
    const { state } = await client.call("resume", await this.#startRequest(row));
    await this.store.awaitReady(row.envId, "resume", since);
    await this.#markRunning(row.envId, state, since);
  }

  /**
   * A disk restore failed after it stopped the environment. Its disk unchanged, it starts again on it; if that
   * fails too, or the disk was already replaced, it is recorded as paused, as it is, and the error says how
   * to start it, rather than it being left stopped while the broker thinks it runs. One that was paused before
   * and kept its disk stays paused.
   */
  async #afterFailedDiskRestore(row: EnvRow, client: ProviderClient, restored: boolean, error: unknown): Promise<IsletError> {
    const failed = IsletError.wrap(error);
    const disk = restored ? "the restored disk" : "the disk it had";
    // One that was paused before the restore stays paused, as it was, on the disk it had.
    if (!restored && row.state === "paused") return new IsletError(failed.code, `${failed.message}; ${row.name} is still paused on ${disk}`, { retryable: failed.retryable });
    if (!restored) {
      const started = await this.#startAgain(row, client).then(
        () => true,
        (again: unknown) => (this.logger.warn("An environment whose disk restore failed did not start again", { env_id: row.envId, error: again }), false),
      );
      if (started) return new IsletError(failed.code, `${failed.message}; ${row.name} is running again on ${disk}`, { retryable: true });
    }
    const status = await client.call("status", { envId: row.envId }).catch(() => undefined);
    const state = status?.state ?? "paused";
    const since = new Date(this.#now()).toISOString();
    if (state === "paused" || state === "pausing") {
      const own = choosePauseLevel((await this.#pauseLevels(row)).filter((l) => l.level !== "archive"), { policyDefault: this.policy.lifecycle.defaultPauseLevel });
      if (own) {
        const { default: _, ...level } = own;
        await this.#markPaused(row.envId, { ...level, since }, undefined);
      }
    }
    await this.store.setState(row.envId, state);
    return new IsletError(failed.code, `${failed.message}; ${row.name} is stopped on ${disk}: islet resume ${row.name} starts it`, { retryable: failed.retryable });
  }

  /** The environment comes back under its own envId on a fresh disk that restores `snapshot`, as an archive's resume does. */
  async #recreateOnFreshDisk(row: EnvRow, client: ProviderClient, snapshot: string, tag: string): Promise<void> {
    const { secrets, git } = await this.#secrets(row.owner, row.spec);
    const access = await this.#envAccess(row);
    await this.store.setRestoreFrom(row.envId, snapshot);
    if (access) await this.store.setEnvToken(row.envId, access.hash);
    const since = new Date(this.#now()).toISOString();
    const created = await client.call("create", {
      requestId: sha256(`${row.owner}\0${tag}:${row.envId}`).slice(0, 32),
      envId: row.envId,
      owner: row.owner,
      spec: row.spec,
      specHash: row.specHash,
      labels: row.labels,
      runtimes: withControl(row.runtimes),
      secrets,
      assertion: this.#assertion(),
      ...(git ? { git } : {}),
      ...(access ? { islet: access.islet } : {}),
      ...this.#telemetry(),
      context: this.#context(row.name),
    });
    if (created.envId !== row.envId) {
      await client.call("delete", { envId: created.envId }).catch(() => undefined);
      throw new IsletError("internal", `provider ${row.provider} did not keep envId ${row.envId} when restoring it`);
    }
    await this.store.awaitReady(row.envId, "resume", since);
    await this.#markRunning(row.envId, created.state, since);
  }

  /**
   * A light restore deleted the environment's disk and could not make it again: unless its provider has it
   * after all, it is kept as an archive of the snapshot it was restoring, so a resume (or another restore)
   * creates it again rather than it falling to deleted with nothing on its provider.
   */
  async #keepArchived(row: EnvRow, client: ProviderClient, snapshot: string, cause: unknown): Promise<void> {
    // Only a status that finds it keeps it as it is. Not found, or no answer at all, and it is archived: never left
    // to fall to deleted with nothing kept.
    const there = await client.call("status", { envId: row.envId }).then(
      () => true,
      () => false,
    );
    if (there) return;
    const since = new Date(this.#now()).toISOString();
    const why = { severity: "warning" as const, text: "Restoring a snapshot did not finish: its disk was deleted and a new one could not be made. Resuming tries again." };
    await this.store.setEnvToken(row.envId, undefined);
    await this.#markPaused(row.envId, { ...ARCHIVE, notes: [...ARCHIVE.notes, why], since, archived: { snapshot } }, undefined);
    await this.store.setState(row.envId, "paused");
    this.logger.warn("A light restore could not create the environment again; it is kept archived on the snapshot", { env_id: row.envId, error: cause });
  }

  async #markRunning(envId: string, state: State, since: string): Promise<void> {
    await this.store.setState(envId, state);
    await this.store.setDesired(envId, "running");
    await this.store.setRecovery(envId, undefined);
    await this.store.setPause(envId, undefined, undefined);
    await this.store.touch([envId], since);
  }

  /**
   * The methods a fork of `row` would try, best first, and what it passed over and why: the provider's disk
   * methods its stored probe found available (a disk snapshot `from` uses volume-snapshot only), then light.
   */
  async #forkPlan(row: EnvRow, client: ProviderClient, from: SnapshotRow | undefined) {
    const capabilities = await this.providers.capabilities(client);
    const probe = capabilities.fork?.methods.length ? await this.#probeFor(row, client) : undefined;
    let { usable, skipped } = usableMethods(capabilities, probe);
    const notes: string[] = [];
    if (from?.kind === "disk") {
      usable = usable.filter((method) => method === "volume-snapshot");
      skipped = skipped.filter((s) => s.method === "volume-snapshot");
      if (!usable.length) throw new IsletError("unsupported", `${row.name} cannot be forked from disk snapshot ${from.name ?? from.id}: ${skipped[0]?.reason ?? "its provider does not fork from disk snapshots"}`, { path: "snapshot" });
      return { methods: usable as ForkMethod[], skipped, notes };
    }
    if (from || row.pause?.archived) {
      // From a light snapshot, or an archived environment, whose disk is gone: light is what there is.
      return { methods: ["light"] as ForkMethod[], skipped: [], notes };
    }
    const off = await this.snapshots.whyOff(row);
    if (off && !usable.length) {
      throw new IsletError("policy_denied", `${row.name} cannot be forked: its provider cannot copy its disk here${skipped[0] ? ` (${skipped[0].reason})` : ""}, and a light fork needs light snapshots: ${off}`);
    }
    const methods: ForkMethod[] = [...usable, ...(!off ? (["light"] as const) : [])];
    return { methods, skipped, notes };
  }

  /**
   * POST /v1/environments/{id}:fork: a new environment with the source's files and its agents' stored
   * history, its own envId, disk, credentials and secrets (re-resolved for the caller); zones are not copied.
   * The broker picks the best method its stored probe results allow, light last, so a request never tries a
   * method known not to work. A provider that answers `unsupported` anyway (a check gone stale) gets the next
   * method in the same request, and its scope is probed again.
   */
  async fork(user: Principal, ref: string, body: unknown): Promise<ForkResponse> {
    const request = parseOrThrow(ForkRequest, body, "fork");
    const name = parseOrThrow(EnvironmentName, request.name, "name");
    addPersonal([name, ...(request.snapshot ? [request.snapshot] : [])]);
    addEnvironmentNames([name]);
    return this.#verb(user, "fork", ref, async (row) => {
      // A fork made by the caller, within their token's limits as a create is. It is the forker's own when the
      // source is a person's; when it is an org's, the org's, unless its admin takes it out (#landing).
      if (!withinLimits(user.limits, { template: row.template, provider: row.provider, name })) {
        throw new IsletError("forbidden", `this token's limits do not allow an environment named ${name} from template ${row.template ?? "none"} on provider ${row.provider}`, { path: "name" });
      }
      const owner = await this.#landing(user, row, request, "fork");
      const org = orgSlugOf(owner);
      // The same requestId gets the same fork back (a retried or pending fork): one per method it may have tried.
      const forkId = request.requestId ?? randomUUID();
      const requestIdFor = (method: ForkMethod) => `fork:${row.envId}:${forkId}:${method}`;
      if (request.requestId !== undefined && !request.dryRun) {
        for (const method of ForkMethodSchema.options) {
          const made = await this.store.findByRequest(owner, requestIdFor(method));
          if (!made) continue;
          const environment = await this.#view(made);
          return { name: made.name, method, fidelity: method === "light" ? "workspace" : "disk", skipped: [], notes: [], ...(org ? { org } : {}), envId: made.envId, environment };
        }
      }
      if (await this.store.nameTaken(owner, name)) throw new IsletError("conflict", org ? `${org} already has an environment named ${name}` : `you already have an environment named ${name}`, { path: "name" });
      const client = await this.providers.forEnv(row);
      const from = request.snapshot ? await this.#snapshotOf(row, request.snapshot) : undefined;
      // Onto another provider (next.md section 19): a light fork, as a disk cannot cross providers.
      const target = request.provider === undefined ? undefined : await this.providers.resolve(user, request.provider);
      const cross = !!target && (target.scope !== row.providerScope || target.owner !== row.providerOwner || target.name !== row.provider);
      if (target) await this.#placeable(user, owner, target, `${name}, a fork of ${row.name},`);
      // A region of its own, likewise: a disk stays where it is.
      const relocate = cross || !!request.overrides?.region;
      // Refused up front unless the fork's provider can restore what the source's light snapshots are (docs/agent.md, "Snapshots").
      if (relocate) await this.snapshots.mustCarry(row, target ? { owner, providerScope: target.scope as EnvRow["providerScope"], providerOwner: target.owner, provider: target.name } : row, from);
      const plan = relocate
        ? { methods: ["light"] as ForkMethod[], skipped: [], notes: [cross ? `A fork onto another provider (${target!.name}) is light: a disk cannot cross providers.` : "A fork into another region is light: a disk stays in its region."] }
        : await this.#forkPlan(row, client, from);
      const skipped: { method: ForkMethod; reason: string }[] = [...plan.skipped];
      const light = carried(row.spec, this.#rowRuntimes(row));
      const describe = (method: ForkMethod) => ({
        name,
        method,
        fidelity: method === "light" ? ("workspace" as const) : ("disk" as const),
        skipped,
        notes: method === "light" ? [...plan.notes, LIGHT_REBUILT, ...(light.leaves ? [`${light.leaves}, in ${row.name}.`] : [])] : plan.notes,
        ...(method === "light" ? { carries: light.carries } : {}),
        ...(org ? { org } : {}),
      });
      if (request.dryRun) return describe(plan.methods[0]!);

      const provider = target ?? (await this.providers.resolve(user, row.provider));
      if (!target && provider.scope !== row.providerScope) throw new IsletError("invalid_spec", `provider ${row.provider} is no longer available`, { path: "provider" });
      if (!withinLimits(user.limits, { template: row.template, provider: provider.name, name })) {
        throw new IsletError("forbidden", `this token's limits do not allow environments on provider ${provider.name}`, { path: "provider" });
      }
      const runtimes = this.#rowRuntimes(row);
      const checked = withSpanSync("check policy", {}, () => checkPolicy(withoutRepoCredentials(unstamp(row.spec, this.policy)), this.policy, { user: user.id, runtimes }));
      // "A copy, but changed": a region of its own, checked against what the provider can meet.
      const spec = target || request.overrides ? await this.#overridden(checked, request.overrides, provider) : checked;
      const base = { name, provider, spec, runtimes, labels: row.labels, template: row.template };
      for (const method of plan.methods) {
        const started = performance.now();
        try {
          let created: EnvRow;
          if (method === "light") {
            const restore = from ?? (await this.#lightSource(row));
            created = await this.#provision(user, { ...base, requestId: requestIdFor(method), restore, owner });
          } else {
            const source = from?.kind === "disk" ? { method, handle: from.handle! } : { method, envId: row.envId };
            created = await this.#provision(user, { ...base, requestId: requestIdFor(method), source, owner });
          }
          if (row.useRepoConfig === false) await this.store.setUseRepoConfig(created.envId, false);
          this.metrics.forks.add(1, { method, result: "ok" });
          this.metrics.forkDuration.record((performance.now() - started) / 1000, { method });
          const environment = this.#toEnvironment(created, { state: created.state }, await this.#pauseLevels(created));
          // The fork's owner is told (the source's own owner when they are the same).
          await this.#event(created, "env.forked", { source: { envId: row.envId, name: row.name }, method });
          return { ...describe(method), envId: created.envId, environment };
        } catch (error) {
          if (method !== "light" && error instanceof IsletError && error.code === "unsupported") {
            this.metrics.forks.add(1, { method, result: "unsupported" });
            await this.#drifted(row, client, forkCapability(method), error);
            // The provider's own words, without any credential it repeated: they go back to the caller.
            skipped.push({ method, reason: redactSecrets(error.message) });
            continue;
          }
          this.metrics.forks.add(1, { method, result: IsletError.wrap(error).code });
          throw error;
        }
      }
      throw new IsletError("unsupported", `${row.name} cannot be forked: ${skipped.map((s) => `${s.method}: ${s.reason}`).join("; ")}`);
    });
  }

  /**
   * Whether an environment owned by `owner` may be placed on `target`: org data stays in its org, so an org's
   * environment goes onto a person's own provider (their infrastructure, not Islet's or the org's) only by an
   * admin of that org, as moving it out of the org is.
   */
  async #placeable(user: Principal, owner: string, target: Awaited<ReturnType<Providers["resolve"]>>, what: string): Promise<void> {
    const slug = orgSlugOf(owner);
    if (!slug || target.scope !== "user" || target.owner === owner) return;
    const role = user.admin ? "owner" : (await this.orgs.memberships(user.id)).get(slug);
    if (role === "admin" || role === "owner") return;
    throw new IsletError("forbidden", `${what} is org ${slug}'s, and org data stays in ${slug}: putting it on your own provider ${target.name} needs ${slug}'s admin role; use one of Islet's providers, or ask an admin of ${slug}`, { path: "provider" });
  }

  /** `spec` with the overrides a fork or move asked for (a region), checked against what `target` can meet. */
  async #overridden(spec: ResolvedSpec, overrides: { region?: string | undefined } | undefined, target: Awaited<ReturnType<Providers["resolve"]>>): Promise<ResolvedSpec> {
    const islet = spec.customizations.islet;
    const changed: ResolvedSpec = overrides?.region ? { ...spec, customizations: { ...spec.customizations, islet: { ...islet, region: overrides.region } } } : spec;
    const unmet = unmetFields(changed, await this.providers.capabilities(target.client), target.name, this.#unmetOptions);
    if (unmet[0]) throw new IsletError("unsupported_field", unmet[0].reason, { path: unmet[0].field });
    return changed;
  }

  /**
   * POST /v1/environments/{id}:move (next.md section 19): to another provider, keeping the envId, name, shares,
   * exposed and published ports, network memberships and identity subject (everything Islet keys by envId).
   *
   * What is refused, the dry run included: a target that cannot keep a foreign envId (`adoptsEnvId`) or not this
   * one (its `envIds`), one that
   * would break `networks.crossProvider: false`, a person's environment onto someone else's own provider, one with
   * zones (they stay on the old provider), and a paused one with no snapshot to move from.
   *
   * Then, under the lifecycle lease: a move record (MoveRecord) is written before anything changes, and again at
   * each step. A running source is paused first and the target restores the snapshot that pause took (none: the
   * move fails and the source runs again), so nothing written before the pause is lost; a paused one moves from its
   * newest. The row then points at the target, created under the same envId; once it is ready, the source's
   * compute and disk go (a failed delete stays recorded, shown as a problem, and recovery retries it). A failure
   * rolls back to the source. A broker that dies midway leaves the record: whoever holds the lease next settles it
   * (#settleMove), forward if the target is ready, else back.
   */
  async move(user: Principal, ref: string, body: unknown): Promise<MoveResult> {
    const request = parseOrThrow(MoveRequest, body ?? {}, "move");
    // A move answered as pending: the same request again carries it on.
    if (!request.dryRun && (await this.#find(user, ref, {}).catch(() => undefined))?.move?.pending) return this.continueMove(user, ref);
    return this.#verb(user, "move", ref, (found) => this.#leased(found.envId, async (held) => {
      if (held.state === "deleted") throw new IsletError("not_found", `environment ${ref} not found`);
      const target = await this.providers.resolve(user, request.provider);
      if (target.scope === held.providerScope && target.owner === held.providerOwner && target.name === held.provider) {
        throw new IsletError("conflict", `${held.name} is already on ${held.provider}; a region of the same provider is a fork: islet fork ${held.name} <name> --region <region>`, { path: "provider", retryable: false });
      }
      // A copy a move left behind goes first (a dry run only says so).
      const { row, pending } = await this.#oldCopyGone(held, target, !!request.dryRun);
      if (!withinLimits(user.limits, { template: row.template, provider: target.name, name: row.name })) {
        throw new IsletError("forbidden", `this token's limits do not allow environments on provider ${target.name}`, { path: "provider" });
      }
      await this.#placeable(user, row.owner, target, row.name);
      // A person's environment stays on infrastructure its owner chose: Islet's providers, or the owner's own.
      if (!orgSlugOf(row.owner) && target.scope === "user" && target.owner !== row.owner) {
        throw new IsletError("forbidden", `${row.name} is ${row.owner}'s, and ${target.name} is your own provider: only its owner moves it onto a provider of their own. Move it to one of Islet's providers, or ask ${row.owner}`, { path: "provider" });
      }
      const capabilities = await this.providers.capabilities(target.client);
      if (!capabilities.adoptsEnvId) {
        throw new IsletError("unsupported", `provider ${target.name} cannot take a moved environment: it cannot keep ${row.name}'s envId, which its shares, ports, networks and identity hang on. Fork it there instead: islet fork ${row.name} <name> --provider ${target.name}`, { path: "provider", retryable: false });
      }
      // The target says which envIds it takes; one it would refuse is refused here, before anything is made there.
      if (!envIdAdoptable(capabilities.envIds, row.envId)) {
        throw new IsletError("unsupported", `provider ${target.name} cannot take ${row.name}'s envId ${row.envId}, which its shares, ports, networks and identity hang on: it takes ${envIdFormsText(capabilities.envIds)}. Fork it there instead: islet fork ${row.name} <name> --provider ${target.name}`, { path: "provider", retryable: false });
      }
      await this.#movableWithin(row, target);
      const zones = (await this.store.zonesOfEnv(row.envId)).filter((zone) => !["released", "denied", "failed"].includes(zone.state));
      if (zones.length) {
        throw new IsletError("conflict", `${row.name} has ${zones.length === 1 ? "a zone" : `${zones.length} zones`} (${zones.map((z) => z.zoneId).join(", ")}) on ${row.provider}, which a move cannot take along; release ${zones.length === 1 ? "it" : "them"} first (islet zone release <zone>, inside it), then move it`, { retryable: false });
      }
      const spec = await this.#overridden(row.spec, request.overrides, target);
      await this.snapshots.mustBeEnabledFor(row);
      const running = ACTIVE.has(row.state) && row.desiredState === "running" && !row.pause?.archived;
      // Paused: it moves from its newest light snapshot, or archived, from the one a resume would restore; running:
      // from the one its pause takes.
      const archived = row.pause?.archived?.snapshot;
      const newest = running ? undefined : archived ? await this.#archivedSnapshot(row, archived) : await this.#newestLight(row, "move");
      // The target must restore it: refused here, before anything pauses (an agent's store another provider cannot read).
      await this.snapshots.mustCarry(row, { owner: row.owner, providerScope: target.scope as EnvRow["providerScope"], providerOwner: target.owner, provider: target.name }, newest);
      const light = carried(row.spec, this.#rowRuntimes(row));
      const notes = [
        LIGHT_REBUILT,
        // Said before anything happens: the old copy is deleted once the move is done, and what was only there with it.
        ...(light.leaves ? [`${light.leaves}, and are deleted with the old copy once the move is done. Copy out what you need first.`] : []),
        running
          ? "It is paused first, and moves from the snapshot it takes as it pauses."
          : archived
            ? `It moves from snapshot ${archived}, the one it was archived with, which a resume would restore.`
            : "It moves from its newest snapshot, taken when it paused.",
        "Memory and running processes do not move: its runtimes start fresh on the new provider.",
        "Its envId, name, shares, ports, networks and identity token subject stay the same.",
        ...(pending ? [pending] : []),
      ];
      const result: MoveResult = { envId: row.envId, name: row.name, from: row.provider, to: target.name, fidelity: "workspace", notes, carries: light.carries, ...(request.dryRun ? { dryRun: true } : {}) };
      if (request.dryRun) return result;

      const record: MoveRecord = {
        phase: "pausing",
        since: new Date(this.#now()).toISOString(),
        source: { scope: row.providerScope, owner: row.providerOwner, name: row.provider },
        target: { scope: target.scope, owner: target.owner, name: target.name },
        spec: row.spec,
        specHash: row.specHash,
        state: row.state,
        running,
        // The snapshots there before its pause: the pause's own is the one that was not (by id, no clock).
        ...(newest ? {} : { before: (await this.snapshots.list(row.envId)).map((s) => s.id) }),
      };
      await this.store.setMove(row.envId, record);
      await this.#moveOn(row, record, target, spec, newest);
      return result;
    }));
  }

  /**
   * A move's steps from its record on: the source's pause (unless it moves from a snapshot it has), the row pointed
   * at the target, the target's create under the same envId, its readiness, then forward. A failure rolls back to
   * the source. A request bounded below its platform's limit (pending.ts) that runs out of time on the way leaves
   * the record marked pending: the same request again, or the agent-calls job, carries it on from there
   * (continueMove), and a move still unfinished after moveTimeoutMs is settled as any interrupted one is.
   */
  async #moveOn(row: EnvRow, record: MoveRecord, target: Pick<Awaited<ReturnType<Providers["resolve"]>>, "scope" | "owner" | "name" | "client">, spec: ResolvedSpec, newest?: SnapshotRow): Promise<void> {
    const source = this.#onSource(row, record);
    const sourceClient = await this.providers.forEnv(source);
    const started = performance.now();
    const failed = async (error: unknown) => {
      if (error instanceof Pending) {
        if (!record.pending) {
          record.pending = true;
          await this.store.setMove(row.envId, record);
        }
        return error;
      }
      await this.#rollBackMove(row, record, sourceClient, target.client);
      this.metrics.moves.add(1, { result: IsletError.wrap(error).code });
      return error;
    };
    if (record.phase === "pausing") {
      let snapshot: SnapshotRow;
      try {
        snapshot = newest ?? (await this.#pauseForMove(source, sourceClient, record));
      } catch (error) {
        throw await failed(error);
      }
      // Under the same envId: what the gateway, shares, ports and networks know it by. Its peers see the new
      // provider at once (the generation changes), and its new control runtime registers a new key.
      record.phase = "creating";
      record.snapshot = snapshot.id;
      await this.store.setMove(row.envId, record);
      await this.store.setProvider(row.envId, target, spec, specHash(spec));
      await this.networks.leave(row.envId);
    }
    const moved = (await this.store.getEnv(row.envId))!;
    try {
      const { secrets, git } = await this.#secrets(moved.owner, moved.spec);
      const access = await this.#envAccess(moved, `move\0${row.envId}\0${record.since}`);
      await this.store.setRestoreFrom(row.envId, record.snapshot!);
      if (access) await this.store.setEnvToken(row.envId, access.hash);
      const created = await target.client.call("create", {
        requestId: sha256(`${moved.owner}\0move:${row.envId}:${record.since}`).slice(0, 32),
        envId: row.envId,
        owner: moved.owner,
        spec: forProvider(moved.spec),
        specHash: moved.specHash,
        labels: moved.labels,
        runtimes: withControl(this.#rowRuntimes(moved)),
        secrets,
        assertion: this.#assertion(),
        ...(git ? { git } : {}),
        ...(access ? { islet: { ...access.islet, restore: true } } : {}),
        ...this.#telemetry(),
        context: this.#context(moved.name),
      }).catch(async (error: unknown) => {
        if (createRefused(error)) {
          record.targetRefused = true;
          await this.store.setMove(row.envId, record);
        }
        throw error;
      });
      if (created.envId !== row.envId) {
        await target.client.call("delete", { envId: created.envId }).catch(() => undefined);
        throw new IsletError("unsupported", `provider ${target.name} did not keep envId ${row.envId}, so it cannot take a moved environment`, { retryable: false });
      }
      await this.store.setState(row.envId, created.state);
      await this.#moveReady(moved, target.client);
    } catch (error) {
      throw await failed(error);
    }
    await this.#moveForward(moved, { ...record, pending: undefined });
    this.metrics.moves.add(1, { result: "ok" });
    this.logger.info("Moved an environment to another provider", { env_id: row.envId, duration_ms: Math.round(performance.now() - started) });
  }

  /**
   * Carries on a move answered as pending (#moveOn), for the same request sent again or the agent-calls job; one
   * that is done (or was settled) by now answers where the environment is.
   */
  async continueMove(user: Principal, ref: string): Promise<MoveResult> {
    return this.#verb(user, "move", ref, (found) =>
      this.#withLease(found.envId, async (row) => {
        const record = row.move;
        if (record?.pending && (record.phase === "pausing" || record.phase === "creating")) {
          const target = await this.#moveTarget(row, record);
          if (!target) throw new IsletError("backend_unavailable", `provider ${record.target.name} is not configured now; the move is rolled back once its time is up`, { retryable: true });
          await this.#moveOn(row, record, { scope: record.target.scope, owner: record.target.owner, name: record.target.name, client: target }, row.spec);
        }
        const now = (await this.store.getEnv(row.envId)) ?? row;
        const from = record?.source.name ?? now.provider;
        return { envId: now.envId, name: now.name, from, to: now.provider, fidelity: "workspace" as const, notes: [] };
      }, { carryOnMove: true }) as Promise<MoveResult>,
    );
  }

  /** `networks.crossProvider: false`: every network `row` is in stays on one provider, `target`. */
  async #movableWithin(row: EnvRow, target: Awaited<ReturnType<Providers["resolve"]>>): Promise<void> {
    if (this.policy.networks.crossProvider) return;
    const key = `${target.scope}/${target.owner}/${target.name}`;
    for (const network of await this.networks.of(row.envId)) {
      for (const other of await this.networks.members(network.id)) {
        if (other.envId === row.envId) continue;
        const peer = await this.store.getEnv(other.envId);
        if (peer && peer.state !== "deleted" && `${peer.providerScope}/${peer.providerOwner}/${peer.provider}` !== key) {
          throw new IsletError("forbidden", `policy keeps each network to one provider (networks.crossProvider: false), and ${row.name}'s network ${network.name} has environments on ${peer.provider}; take it out first (islet network remove ${network.name} ${row.name}), or move them all`, { path: "provider" });
        }
      }
    }
  }

  /** A paused environment's newest light snapshot, what a move or fork of it starts from; refused when there is none. */
  async #newestLight(row: EnvRow, what: "move" | "fork"): Promise<SnapshotRow> {
    const newest = (await this.snapshots.list(row.envId)).find((s) => (s.kind ?? "light") === "light" && !s.failed);
    if (newest) return newest;
    throw new IsletError(
      "conflict",
      what === "move"
        ? `${row.name} is ${row.state} and has no snapshot to move from; resume it (islet resume ${row.name}) and move it while it runs: the move pauses it and moves what it had then`
        : `${row.name} is ${row.state} and has no snapshot to fork from; resume it so one can be taken: islet resume ${row.name}`,
      { retryable: false },
    );
  }

  /**
   * Pauses a running source for a move and returns the light snapshot that pause took (an environment uploads one
   * as it stops): what it wrote until then moves too. None in time: the move fails, and is rolled back.
   */
  async #pauseForMove(row: EnvRow, client: ProviderClient, record: MoveRecord): Promise<SnapshotRow> {
    // The pause's own snapshot is one that was not there before it (by id: no clock to trust across machines).
    const before = new Set(record.before ?? (await this.snapshots.list(row.envId)).map((s) => s.id));
    await client.call("pause", { envId: row.envId });
    const deadline = Date.parse(record.since) + Math.min(this.#moveTimeoutMs, 60_000) + (record.pending ? this.#moveTimeoutMs : 0);
    for (;;) {
      const taken = (await this.snapshots.list(row.envId)).find((s) => (s.kind ?? "light") === "light" && s.reason === "pause" && !before.has(s.id) && !s.failed);
      if (taken) return taken;
      stopWaitingIfDue(`the pause ${row.name} takes its snapshot with`);
      if (Date.now() >= deadline) {
        throw new IsletError("conflict", `${row.name} took no snapshot as it paused, so moving it would lose what it wrote last; it stays on ${row.provider} and runs again. Its logs may say why (islet logs ${row.name})`, { retryable: false });
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** `row` as it is on the move's source: its provider and spec there. */
  #onSource(row: EnvRow, record: MoveRecord): EnvRow {
    return { ...row, providerScope: record.source.scope, providerOwner: record.source.owner, provider: record.source.name, spec: record.spec, specHash: record.specHash };
  }

  /** Whether the row points at the move's target (it does from just before the target's create). */
  #onTarget(row: EnvRow, record: MoveRecord): boolean {
    return row.providerScope === record.target.scope && row.providerOwner === record.target.owner && row.provider === record.target.name;
  }

  /** The move's target, from its record. */
  #moveTarget(row: EnvRow, record: MoveRecord): Promise<ProviderClient | undefined> {
    return this.providers.forEnv({ ...row, providerScope: record.target.scope, providerOwner: record.target.owner, provider: record.target.name }).catch(() => undefined);
  }

  /**
   * A move that did not happen. The record says `rolling_back` first, before anything else changes, and says
   * whether the target's copy may be there (`targetLeft`): a broker that dies from then on leaves a record whoever
   * holds the lease next can only roll back (never forward, whatever the target says by then) and that still
   * knows of the target's copy. Then the target's credential is revoked and its copy deleted (only while the row
   * points at it: before that it was never made), within moveDeleteTimeoutMs; the row points at the source again;
   * and a source that ran is resumed, the record saying so first (`resuming_source`). A target copy that would
   * not go ends as `target_delete`, which recovery retries.
   */
  async #rollBackMove(row: EnvRow, record: MoveRecord, sourceClient: ProviderClient, targetClient: ProviderClient | undefined): Promise<void> {
    const current = (await this.store.getEnv(row.envId)) ?? row;
    const onTarget = this.#onTarget(current, record);
    let left: MoveRecord = { ...record, phase: "rolling_back", ...(onTarget ? { targetLeft: true } : {}) };
    await this.store.setMove(row.envId, left);
    if (onTarget) {
      // The target's copy holds the environment credential its create was given: revoked at once, whatever
      // happens to the copy, so it can no longer upload a snapshot or mint an identity token.
      await this.store.setEnvToken(row.envId, undefined);
      // Unless its create refused: then nothing there is this move's (and what is there may be the source's).
      const failure = record.targetRefused ? undefined : targetClient ? await this.#boundedDelete(targetClient, row.envId) : new IsletError("backend_unavailable", "the move's target is not reachable");
      left = failure ? this.#failedDelete(left, failure, true) : { ...left, targetLeft: undefined, error: undefined };
      await this.store.setMove(row.envId, left);
      await this.store.setProvider(row.envId, record.source, record.spec, record.specHash);
      await this.store.setRestoreFrom(row.envId, undefined);
    }
    await this.store.setState(row.envId, record.state);
    if (record.running) {
      await this.store.setMove(row.envId, { ...left, phase: "resuming_source" });
      const source = this.#onSource(row, record);
      // A source that is still running (its pause never reached it) keeps its inputs and credential.
      const live = await sourceClient.call("status", { envId: row.envId }).then((s) => s.state, () => undefined);
      const start = await this.#startRequest(source, onTarget || !live || !ACTIVE.has(live));
      await sourceClient.call("resume", start).catch((error: unknown) => this.logger.error("A move failed and its source could not be resumed; resume it by hand", { env_id: row.envId, error }));
    }
    // A target copy that would not go stays recorded, and recovery deletes it.
    await this.store.setMove(row.envId, left.targetLeft ? { ...left, phase: "target_delete" } : undefined);
    if (left.targetLeft) this.logger.warn("A move was rolled back, but the copy it started on its target was not deleted; recovery tries again", { env_id: row.envId, error: left.error });
  }

  /** Deletes `envId` on `client` within moveDeleteTimeoutMs: undefined once it is gone, else why not. */
  async #boundedDelete(client: ProviderClient, envId: string): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<IsletError>((resolve) => {
      timer = setTimeout(() => resolve(new IsletError("backend_unavailable", `its provider did not delete it within ${this.#moveDeleteTimeoutMs / 1000} s`, { retryable: true })), this.#moveDeleteTimeoutMs);
    });
    const deleted = client.call("delete", { envId }).then(
      () => undefined,
      (error: unknown) => (error instanceof IsletError && error.code === "not_found" ? undefined : error),
    );
    try {
      return await Promise.race([deleted, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Where the copy a move left behind is: the old copy (`source_delete`), or a rolled-back target's (`target_delete`). */
  #leftOn(record: MoveRecord): MoveRecord["source"] {
    return record.phase === "target_delete" ? record.target : record.source;
  }

  /** A record whose delete failed: the error, and (`counted`, as recovery's own tries are) the next try, later each time. */
  #failedDelete(record: MoveRecord, error: unknown, counted: boolean): MoveRecord {
    const message = redactSecrets(IsletError.wrap(error).message);
    if (!counted) return { ...record, error: message };
    const attempts = (record.attempts ?? 0) + 1;
    const retryAt = new Date(this.#now() + Math.min(30_000 * 2 ** (attempts - 1), 3_600_000)).toISOString();
    return { ...record, error: message, attempts, retryAt };
  }

  /**
   * A copy a move left behind, still to delete (`source_delete`, `target_delete`): deleted now, or the move is
   * refused, saying why. A second move would otherwise forget it, and a move there would meet it. A user's move
   * is not one of recovery's tries: it does not push the next one back. A dry run deletes nothing: it says so.
   */
  async #oldCopyGone(row: EnvRow, target: { scope: string; owner: string; name: string }, dryRun: boolean): Promise<{ row: EnvRow; pending?: string }> {
    const record = row.move;
    if (record?.phase !== "source_delete" && record?.phase !== "target_delete") return { row };
    const where = this.#leftOn(record);
    const copy = record.phase === "source_delete" ? `old copy on ${where.name}` : `copy on ${where.name}, left by a move that was rolled back,`;
    const there = target.scope === where.scope && target.owner === where.owner && target.name === where.name;
    if (dryRun) return { row, pending: `Its ${copy} is still to delete: the move deletes it first, and is refused while it cannot${there ? " (it moves there only once that copy is gone)" : ""}.` };
    if (await this.#deleteOldCopy(row, record, false)) return { row: (await this.store.getEnv(row.envId)) ?? row };
    const failed = (await this.store.getEnv(row.envId))?.move ?? record;
    const why = failed.error ? ` (${failed.error})` : "";
    const when = failed.retryAt ? `; Islet tries again at ${failed.retryAt}` : "";
    throw new IsletError(
      "conflict",
      there
        ? `${row.name}'s ${copy} is not deleted yet${why}, so it cannot move ${record.phase === "source_delete" ? "back " : ""}there until it is${when}`
        : `${row.name}'s ${copy} is not deleted yet${why}; it moves again once that is done${when}`,
      { path: "provider", retryable: true },
    );
  }

  /** An archived environment's snapshot (what a resume restores), which a move of it carries. */
  async #archivedSnapshot(row: EnvRow, id: string): Promise<SnapshotRow> {
    const snapshot = await this.snapshots.get(id);
    if (snapshot && !snapshot.failed) return snapshot;
    throw new IsletError("conflict", `${row.name} was archived with snapshot ${id}, which is gone, so there is nothing to move it from`, { retryable: false });
  }

  /** The target is ready: the row says so, and the source's compute and disk go (#deleteMoveSource). */
  async #moveForward(row: EnvRow, record: MoveRecord): Promise<void> {
    await this.store.setState(row.envId, "ready");
    await this.store.setDesired(row.envId, "running");
    await this.store.setPause(row.envId, undefined, undefined);
    await this.store.setRecovery(row.envId, undefined);
    await this.store.touch([row.envId], new Date(this.#now()).toISOString());
    // Its prices are its new provider's from now on (the ledger starts an interval at them; none: it says why). A
    // failure leaves it to the cost-refresh job, as one there does.
    await this.#price(row.envId).catch(() => false);
    const next: MoveRecord = { ...record, phase: "source_delete" };
    await this.store.setMove(row.envId, next);
    await this.#deleteOldCopy(row, next, true);
  }

  /**
   * Deletes a copy a move left behind (#leftOn). Until it goes, the record stays (the environment shows it as a
   * problem) and recovery tries again, waiting longer each time (`counted`; a user's move does not count). One
   * whose provider is no longer configured cannot be deleted by Islet ever: the record is dropped, so the
   * environment moves again, and the audit log says the copy was abandoned there, for the operator.
   */
  async #deleteOldCopy(row: EnvRow, record: MoveRecord, counted: boolean): Promise<boolean> {
    const where = this.#leftOn(record);
    if (!(await this.providers.configured(where))) {
      // Missing by mistake (a config typo, a restart without it) is put right by bringing it back: only one missing
      // for policy.moves.abandonAfter is given up.
      const missingSince = record.missingSince ?? new Date(this.#now()).toISOString();
      const abandonAt = Date.parse(missingSince) + durationMs(this.policy.moves.abandonAfter);
      if (this.#now() >= abandonAt) {
        // A copy on a user's own provider: they are told, as only they can delete it. Otherwise the operator is (audit).
        const tell = where.scope === "user" && row.state !== "deleted";
        await this.store.setMove(row.envId, tell ? { phase: "abandoned", since: new Date(this.#now()).toISOString(), source: record.source, target: record.target, spec: record.spec, specHash: record.specHash, state: record.state, running: false, ...(record.phase === "target_delete" ? { targetLeft: true } : {}) } : undefined);
        this.logger.warn("A copy a move left behind was abandoned: its provider is no longer configured", { env_id: row.envId });
        this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "move.abandon", envId: row.envId, specHash: row.specHash, result: where.scope === "user" ? `user provider ${where.name}` : `provider ${where.name}` });
        return true;
      }
      const failed = this.#failedDelete({ ...record, missingSince }, new IsletError("backend_unavailable", `its provider is not configured; if it is not by ${new Date(abandonAt).toISOString()}, Islet gives the copy up`), counted);
      await this.store.setMove(row.envId, failed);
      this.logger.warn("A moved environment's old copy was not deleted; recovery tries again", { env_id: row.envId, attempt: failed.attempts ?? 0 });
      return false;
    }
    try {
      const client = await this.providers.forEnv({ ...row, providerScope: where.scope, providerOwner: where.owner, provider: where.name });
      const failure = await this.#boundedDelete(client, row.envId);
      if (failure) throw failure;
      await this.store.setMove(row.envId, undefined);
      return true;
    } catch (error) {
      const failed = this.#failedDelete({ ...record, missingSince: undefined }, error, counted);
      await this.store.setMove(row.envId, failed);
      this.logger.warn("A moved environment's old copy was not deleted; recovery tries again", { env_id: row.envId, attempt: failed.attempts ?? 0, error });
      return false;
    }
  }

  /**
   * A move record found by whoever holds the lease next: its broker died or lost the lease midway, or (phase
   * `source_delete`) the old copy is still to delete. Forward if the target is ready, else back to the source.
   * The row as it is after.
   */
  async #settleMove(row: EnvRow, carryOn = false): Promise<EnvRow> {
    const record = row.move!;
    // A copy given up on a user's own provider: nothing to settle, it only tells the owner.
    if (record.phase === "abandoned") return row;
    // A move answered as pending, within its time: carried on by continueMove (`carryOn`), waited for by the rest.
    if (record.pending && (record.phase === "pausing" || record.phase === "creating") && this.#now() < Date.parse(record.since) + this.#moveTimeoutMs + MOVE_PENDING_GRACE_MS) {
      if (carryOn) return row;
      throw new IsletError("conflict", `${row.name} is moving to ${record.target.name}; try again once it is there`, { retryable: true });
    }
    if (record.phase === "source_delete" || record.phase === "target_delete") {
      if (!record.retryAt || Date.parse(record.retryAt) <= this.#now()) await this.#deleteOldCopy(row, record, true);
    } else {
      const sourceClient = await this.providers.forEnv(this.#onSource(row, record));
      const targetClient = await this.#moveTarget(row, record);
      // Forward only from `creating` with the row on the target (it was made there) and the target ready.
      const made = record.phase === "creating" && this.#onTarget(row, record);
      const status = made && targetClient ? await targetClient.call("status", { envId: row.envId }).catch(() => undefined) : undefined;
      const forward = status?.state === "ready";
      if (forward) this.logger.warn("A move left unfinished went forward: its target is ready", { env_id: row.envId });
      else this.logger.warn("A move left unfinished was rolled back to its source", { env_id: row.envId });
      this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "move.settle", envId: row.envId, specHash: row.specHash, result: forward ? "forward" : "rollback" });
      if (forward) await this.#moveForward(row, record);
      else await this.#rollBackMove(row, record, sourceClient, targetClient);
    }
    return (await this.store.getEnv(row.envId)) ?? row;
  }

  /** Waits for a moved environment to be ready on its new provider (its status says so), or refuses on failure. */
  async #moveReady(row: EnvRow, client: ProviderClient): Promise<void> {
    const deadline = Date.now() + this.#moveTimeoutMs;
    for (;;) {
      const status = await client.call("status", { envId: row.envId }).catch(() => undefined);
      if (status?.state === "ready") return;
      if (status?.state === "failed" || status?.state === "deleted") throw new IsletError("backend_unavailable", `${row.name} did not start on ${row.provider}${status.message ? `: ${redactSecrets(status.message)}` : ""}; it stays where it was`);
      if (Date.now() >= deadline) throw new IsletError("backend_unavailable", `${row.name} was not ready on ${row.provider} in time; it stays where it was`, { retryable: true });
      stopWaitingIfDue(`${row.name} starting on ${row.provider}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** The light snapshot a fork starts from: one taken now if the source runs, else its newest. */
  async #lightSource(row: EnvRow): Promise<SnapshotRow> {
    await this.snapshots.mustBeEnabledFor(row);
    if (ACTIVE.has(row.state) && row.desiredState === "running" && !row.pause?.archived) {
      const id = await this.#takeLight(row);
      const taken = await this.snapshots.get(id);
      if (!taken) throw new IsletError("conflict", `the snapshot ${row.name} just took is gone already; fork again`, { retryable: true });
      return taken;
    }
    return this.#newestLight(row, "fork");
  }

  /** /v1/environment/zones…: an environment's agent manages its own zones with the environment credential. */
  async environmentZones(authorization: string | undefined): Promise<{ env: EnvRow; zones: Zones }> {
    return { env: await this.#envFromToken(authorization, {}), zones: this.zones };
  }

  /** The requests this user may decide, each time the list changes, until `signal` aborts. */
  async watchApprovals(user: Principal, onChange: (approvals: Awaited<ReturnType<Broker["zoneApprovals"]>>) => void, signal: AbortSignal, pollMs = 1000): Promise<void> {
    let last = "";
    while (!signal.aborted) {
      const approvals = await this.zoneApprovals(user).catch(() => undefined);
      const json = approvals && JSON.stringify(approvals);
      if (approvals && json !== last) {
        last = json!;
        onChange(approvals);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  /** GET /v1/environments/{id}/zones: what an environment holds, for its owner (and admins). */
  async listZones(user: Principal, envId: string) {
    return this.zones.list(await this.#access(user, envId, { includeDeleted: true, action: "read" }));
  }

  /** The environment whose zone's apps the owner (or an admin) is looking at. */
  zoneEnvForUser(user: Principal, envId: string, write: boolean): Promise<EnvRow> {
    return this.#access(user, envId, { action: write ? "zones" : "read" });
  }

  /** The owner answers a zone's checkpoint, or keeps it past the environment going idle, as its agent can. */
  async zoneAction(user: Principal, envId: string, zoneId: string, action: "extend" | "touch", body: unknown) {
    const row = await this.#access(user, envId, { action: "zones" });
    return action === "extend" ? this.zones.extend(row, zoneId, body) : this.zones.touch(row, zoneId, body);
  }

  /** DELETE /v1/environments/{id}/zones/{zoneId}: the owner releases a zone. */
  async releaseZone(user: Principal, envId: string, zoneId: string) {
    return this.zones.release(await this.#access(user, envId, { action: "zones" }), zoneId, user.id, `released by ${user.id}`);
  }

  async zoneApprovals(user: Principal) {
    const items = await Promise.all(
      (await this.zones.approvals(user)).map(async (a) => {
        const repo = (await this.store.getEnv(a.envId))?.spec.customizations.islet.repo?.url;
        const zone = await this.store.getZone(a.zoneId);
        const view = zone && (await this.zones.view(zone));
        return {
          ...a,
          ...(repo ? { repo } : {}),
          ...(view ? { kind: view.kind, options: view.options, ...(view.kindInfo?.description ? { kindDescription: view.kindInfo.description } : {}) } : {}),
        };
      }),
    );
    return { items, approver: this.zones.isApprover(user) };
  }

  decideZoneRequest(user: Principal, requestId: string, approve: boolean, body: unknown) {
    return this.zones.decide(user, requestId, approve, body, (id) => this.store.getEnv(id));
  }

  /** From the gateway: these environments had traffic. */
  recordActivity(envIds: readonly string[]): Promise<void> {
    return this.store.touch(envIds, new Date(this.#now()).toISOString());
  }

  /**
   * Stop environments idle past `idleTimeout` and delete those inactive past `ttl`. Activity is the later
   * of the stored `lastActiveAt` (gateway, connect, start) and the provider's (a runtime busy with an
   * agent turn), so each candidate's provider is asked first; unreachable means skip, never act on a guess.
   * Returns the envIds paused or deleted.
   */
  async reap(batch = 1000): Promise<string[]> {
    const now = this.#now();
    const acted: string[] = [];
    // A create or start nobody saw become ready within the cap stops waiting, so one first seen days later records nothing.
    await this.store.expireReadyWaits(new Date(now - READY_WAIT_MAX_MS).toISOString()).catch(() => undefined);
    for (const row of await this.store.reapCandidates(new Date(now).toISOString(), batch)) {
      const idleMs = row.idleTimeout && ACTIVE.has(row.state) ? parseDuration(row.idleTimeout) : undefined;
      const ttlMs = row.ttl ? parseDuration(row.ttl) : undefined;
      const quietFor = (at: string) => now - Date.parse(at);
      const over = (at: string, limit: number | undefined) => limit !== undefined && quietFor(at) > limit;
      if (!over(row.lastActiveAt, idleMs) && !over(row.lastActiveAt, ttlMs)) continue;
      if (recovering(row.recovery)) continue;

      let reported: Pick<Status, "state" | "lastActiveAt">;
      try {
        // An archived environment has nothing on its provider to ask about.
        reported = row.pause?.archived ? { state: "paused", lastActiveAt: row.lastActiveAt } : await (await this.providers.forEnv(row)).call("status", { envId: row.envId });
      } catch (error) {
        this.logger.warn("Reaper skipped an environment because its provider did not answer status", { env_id: row.envId, error });
        continue;
      }
      // A paused environment's provider only knows when it paused; its clock runs from the last activity.
      // A restart by the recovery loop resets the provider's start time; that is not user activity.
      const restartedAt = Date.parse(row.recovery?.lastAttemptAt ?? "");
      const providerActive = ACTIVE.has(reported.state) && !(Date.parse(reported.lastActiveAt) <= restartedAt + RESTART_GRACE_MS);
      const lastActiveAt = providerActive ? (latest(row.lastActiveAt, reported.lastActiveAt) ?? row.lastActiveAt) : row.lastActiveAt;
      if (lastActiveAt !== row.lastActiveAt) await this.store.touch([row.envId], lastActiveAt);

      if (over(lastActiveAt, ttlMs)) {
        // Only what it did is audited and counted: one used since it was listed, or held by another change, is not.
        await this.#withLease(
          row.envId,
          async (held) => {
            // Used since the reaper listed it: not past its ttl after all.
            if (held.state === "deleted" || !over(latest(held.lastActiveAt, lastActiveAt) ?? lastActiveAt, ttlMs)) return false;
            await this.#verb("system", "reap.ttl", held.envId, async () => {
              await (await this.providers.forEnv(held)).call("delete", { envId: held.envId });
              await this.store.markDeleted(held.envId, "system", "ttl", new Date(this.#now()).toISOString(), { keepToken: this.snapshots.enabled });
              await this.#event({ ...held, state: "deleted" }, "env.deleted", { reason: "ttl" });
            });
            return true;
          },
          { background: true },
        ).then(
          (deleted) => deleted && (acted.push(row.envId), this.metrics.reaperActions.add(1, { action: "delete" })),
          (error: unknown) => this.logger.warn("Reaper could not delete an environment; the next pass tries again", { env_id: row.envId, error }),
        );
      } else if (over(lastActiveAt, idleMs) && ACTIVE.has(reported.state)) {
        // The first `lifecycle.pause` step, at its level when the provider offers it.
        const first = row.spec.customizations.islet.lifecycle?.pause?.[0]?.level;
        const offered = first && (await this.#pauseLevels(row)).some((level) => level.level === first) ? first : undefined;
        // Still idle and running, on the row as it is under the lease (a resume or activity since wins). Only a
        // pause that happened is audited and counted.
        const stillIdle = (held: EnvRow) => held.desiredState === "running" && ACTIVE.has(held.state) && over(latest(held.lastActiveAt, lastActiveAt) ?? lastActiveAt, idleMs);
        await this.#withLease(
          row.envId,
          async (held) => {
            if (!stillIdle(held)) return false;
            await this.#verb("system", "pause", held.envId, () => this.#pauseHeld(held, offered, 0));
            return true;
          },
          { background: true },
        ).then(
          (paused) => paused && (acted.push(row.envId), this.metrics.reaperActions.add(1, { action: "pause" })),
          (error: unknown) => this.logger.warn("Reaper could not pause an environment; the next pass tries again", { env_id: row.envId, error }),
        );
      }
    }
    acted.push(...(await this.#escalate(now)));
    await this.#probeDue().catch((error: unknown) => this.logger.warn("Reaper could not probe providers again; the next pass tries again", { error }));
    await this.#settleDiskSnapshots().catch((error: unknown) => this.logger.warn("Reaper could not check disk snapshots being taken; the next pass tries again", { error }));
    const releasedZones = await this.zones.tick((id) => this.store.getEnv(id)).catch((error: unknown) => (this.logger.warn("Reaper could not check zones; the next pass tries again", { error }), []));
    if (releasedZones.length) this.metrics.reaperActions.add(releasedZones.length, { action: "release_zone" });
    if (releasedZones.length) this.logger.debug("Reaper released zones", { zone_ids: releasedZones });
    if (this.snapshots.enabled) {
      const pruned = await this.snapshots.prune().catch((error: unknown) => (this.logger.warn("Reaper could not prune snapshots; the next pass tries again", { error }), []));
      if (pruned.length) this.metrics.reaperActions.add(pruned.length, { action: "prune_snapshot" });
      if (pruned.length) this.logger.debug("Reaper pruned snapshots", { snapshot_ids: pruned });
    }
    return acted;
  }

  /**
   * Disk snapshots their provider answered `pending` for: asked where they stand (`snapshotStatus`), marked
   * ready with their size or failed with the provider's reason, and failed once pending longer than
   * PENDING_SNAPSHOT_MS without an answer. Failed ones are asked again for FAILED_SNAPSHOT_RECHECK_MS after
   * they were taken, and become ready if the provider then says so: after the pending ones, in a batch of their
   * own (FAILED_SNAPSHOT_RECHECKS), each at most every FAILED_SNAPSHOT_RECHECK_EVERY_MS. A provider without `snapshotStatus` cannot
   * say: its snapshot is unknown, not failed, and once PENDING_SNAPSHOT_MS has passed it is taken as finished
   * (its restore then tells).
   */
  async #settleDiskSnapshots(): Promise<void> {
    const now = new Date(this.#now()).toISOString();
    const failedSince = new Date(this.#now() - FAILED_SNAPSHOT_RECHECK_MS).toISOString();
    const checkedBefore = new Date(this.#now() - FAILED_SNAPSHOT_RECHECK_EVERY_MS + 1).toISOString();
    const pending = await this.store.pendingSnapshots();
    const failed = await this.store.failedSnapshotsToRecheck(failedSince, checkedBefore, FAILED_SNAPSHOT_RECHECKS);
    for (const snapshot of [...pending, ...failed]) {
      const env = await this.store.getEnv(snapshot.envId);
      let cannotSay = false;
      const answer = env
        ? await (await this.providers.forKey(probeKey(env))).call("snapshotStatus", { handle: snapshot.handle! }).catch((error: unknown) => {
            if (error instanceof IsletError && error.code === "not_found") return { state: "failed" as const, reason: "the provider no longer has it" };
            if (error instanceof IsletError && error.code === "unsupported") cannotSay = true;
            return undefined;
          })
        : undefined;
      const overdue = this.#now() - Date.parse(snapshot.createdAt) > PENDING_SNAPSHOT_MS;
      if (answer?.state === "ready") await this.store.setSnapshotReady(snapshot.id, answer.size);
      else if (answer?.state === "failed") await this.store.setSnapshotFailed(snapshot.id, redactSecrets(answer.reason ?? "the provider could not take it"), now);
      else if (!snapshot.pending) await this.store.setSnapshotFailed(snapshot.id, snapshot.failed!, now);
      else if (cannotSay && overdue) await this.store.setSnapshotReady(snapshot.id, undefined);
      else if (overdue) await this.store.setSnapshotFailed(snapshot.id, `the provider did not finish it within ${PENDING_SNAPSHOT_MS / 3_600_000} hour`, now);
    }
  }

  /**
   * The retention job: forgets, per owner, environments deleted longer ago than they keep them (the audit
   * log keeps their history) and the audit table's entries older than they keep those; also ended sign-in
   * sessions and failure windows. Returns how many environments and audit entries went.
   */
  async prune(): Promise<{ environments: number; audit: number; ledger: number }> {
    await this.accounts.cleanup().catch((error: unknown) => this.logger.warn("Forgetting ended sessions failed; the next retention pass tries again", { error }));
    const pruned = await this.retention.prune();
    const ledger = await this.costs.prune(new Date(this.#now()).toISOString(), this.retention.rule("costLedgerDays"));
    if (ledger) this.metrics.reaperActions.add(ledger, { action: "prune_cost_ledger" });
    if (pruned.environments) this.metrics.reaperActions.add(pruned.environments, { action: "prune_environment" });
    if (pruned.audit) this.metrics.reaperActions.add(pruned.audit, { action: "prune_audit" });
    if (pruned.environments || pruned.audit) {
      this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "retention.prune", envId: null, specHash: null, result: "ok", count: pruned.environments, auditCount: pruned.audit });
    }
    return { ...pruned, ledger };
  }

  /**
   * Bring back environments meant to be running that went down unexpectedly: failed, paused, or
   * degraded for a while. Retryable problems get up to four attempts with backoff; a few uncertain
   * ones get one; deterministic ones (bad config, missing image, denied) none. Returns the envIds restarted.
   */
  /**
   * A tick passes `page`: up to `limit` environments meant to run, after `after` in envId order (then the
   * paused ones to check for drift), and `page.next` is set to where the following tick starts (undefined:
   * from the start).
   */
  async recover(page?: { after?: string | undefined; limit: number; next?: string | undefined }): Promise<string[]> {
    const restarted: string[] = [];
    const candidates = await this.store.recoveryCandidates(page ? { ...(page.after ? { after: page.after } : {}), limit: page.limit } : {});
    if (page) page.next = candidates.length === page.limit ? candidates.at(-1)?.envId : undefined;
    for (const candidate of candidates) {
      // Under the lifecycle lease, from the row as it is then: one a user is resuming, or another replica is
      // restarting, is left alone this pass.
      const did = await this.#withLease(candidate.envId, (row) => this.#recoverOne(row), { background: true }).catch((error: unknown) => {
        this.logger.warn("Recovery could not look at an environment; the next pass tries again", { env_id: candidate.envId, error });
        return false;
      });
      if (did) restarted.push(candidate.envId);
    }
    // A move whose broker died, or a moved environment's old copy still to delete: the lease holder settles it.
    for (const candidate of await this.store.moving()) {
      await this.#withLease(candidate.envId, async () => true, { background: true }).catch((error: unknown) => {
        this.logger.warn("Recovery could not settle a move; the next pass tries again", { env_id: candidate.envId, error });
      });
    }
    for (const candidate of await this.store.pausedCandidates()) {
      await this.#withLease(candidate.envId, (row) => this.#repairDrift(row), { background: true }).catch((error: unknown) => {
        this.logger.warn("Recovery could not look at a paused environment; the next pass tries again", { env_id: candidate.envId, error });
        return false;
      });
    }
    return restarted;
  }

  /**
   * Drift: the user wants it paused, nobody holds its lease, and its provider runs it anyway (a resume whose
   * holder lost the lease after the provider acted, and never wrote it down). Pause it again, at the level
   * it is recorded at. An archive in progress or done is left alone: its provider has nothing to run.
   */
  async #repairDrift(row: EnvRow): Promise<boolean> {
    if (row.state === "deleted" || row.desiredState !== "paused" || row.pause?.archive || row.pause?.archived) {
      await this.store.driftDone(row.envId);
      return false;
    }
    // Still a candidate until this check finishes, whatever happens to it (or to this broker) meanwhile.
    await this.store.driftPending(row.envId, false);
    try {
      const provider = await this.providers.forEnv(row);
      const reported = await provider.call("status", { envId: row.envId });
      if (ACTIVE.has(reported.state)) {
        const level = row.pause?.level && row.pause.level !== "archive" ? row.pause.level : undefined;
        const { state } = await provider.call("pause", { envId: row.envId, ...(level ? { level } : {}) });
        await this.store.setState(row.envId, state);
        this.metrics.reaperActions.add(1, { action: "repause" });
        this.logger.warn("A paused environment was running on its provider; it is paused again", { env_id: row.envId, state: reported.state });
        this.#audit({ ts: new Date(this.#now()).toISOString(), user: "system", action: "recover.repause", envId: row.envId, specHash: row.specHash, result: "ok" });
      }
      await this.store.driftDone(row.envId);
      return ACTIVE.has(reported.state);
    } catch (error) {
      await this.store.driftPending(row.envId, true);
      this.logger.warn("Recovery could not check a paused environment for drift; a later pass tries again", { env_id: row.envId, error });
      return false;
    }
  }

  /** One recovery candidate, held: whether it was restarted. The clock is read now that it is held. */
  async #recoverOne(row: EnvRow): Promise<boolean> {
    if (row.state === "deleted" || row.desiredState !== "running") return false;
    const now = this.#now();
    const at = new Date(now).toISOString();
    let reported: Status;
    try {
      reported = await (await this.providers.forEnv(row)).call("status", { envId: row.envId });
    } catch (error) {
      this.logger.warn("Recovery skipped an environment because its provider did not answer status", { env_id: row.envId, error });
      return false;
    }
    await this.#observe(row, reported.state);
    const record: RecoveryRecord = row.recovery ?? { attempts: [] };
    const save = (next: RecoveryRecord) => (JSON.stringify(next) === JSON.stringify(row.recovery ?? { attempts: [] }) ? undefined : this.store.setRecovery(row.envId, next));
    const degraded = reported.state === "ready" && reported.phase === "degraded";

    if (reported.state === "ready" && !degraded) {
      if (!record.attempts.length && !record.degradedSince && !record.gaveUp) return false;
      const readySince = record.readySince ?? at;
      const stable = now - Date.parse(readySince) >= RECOVERY_RESET_MS;
      await save(stable ? { attempts: [], ...(record.lastAttemptAt ? { lastAttemptAt: record.lastAttemptAt } : {}) } : { ...record, readySince, degradedSince: undefined, gaveUp: undefined });
      return false;
    }
    if (degraded && now - Date.parse(record.degradedSince ?? at) < DEGRADED_GRACE_MS) {
      await save({ ...record, degradedSince: record.degradedSince ?? at, readySince: undefined });
      return false;
    }
    if (!degraded && reported.state !== "failed" && reported.state !== "paused") return false;
    if (record.gaveUp) return false;

    const problem: Problem = reported.problem ?? {
      code: "environment_crashed",
      message: reported.state === "paused" ? "The environment paused unexpectedly" : (reported.message?.split("\n")[0] ?? "The environment failed"),
      retryable: true,
      phase: "running",
      since: at,
    };
    const maxAttempts = problem.retryable ? RECOVERY_DELAYS_MS.length : ONE_ATTEMPT.has(problem.code) ? 1 : 0;
    if (maxAttempts === 0) return false;
    const startedAt = record.attempts.length ? (record.startedAt ?? at) : at;
    if (record.attempts.length >= maxAttempts) {
      await save({ ...record, maxAttempts, lastProblem: problem, gaveUp: true });
      this.metrics.recoveryAttempts.add(1, { problem: problem.code, result: "gave_up" });
      this.#audit({ ts: at, user: "system", action: "recover.gave-up", envId: row.envId, specHash: row.specHash, result: problem.code });
      return false;
    }
    if (now < Date.parse(startedAt) + RECOVERY_DELAYS_MS[record.attempts.length]!) {
      await save({ ...record, maxAttempts, startedAt, lastProblem: problem, readySince: undefined });
      return false;
    }

    const attempted: RecoveryRecord = { attempts: [...record.attempts, at], maxAttempts, startedAt, lastProblem: problem, lastAttemptAt: at };
    try {
      await this.store.setRecovery(row.envId, attempted);
      const provider = await this.providers.forEnv(row);
      // A running container or pod that is degraded or failed in place needs a real restart.
      if (reported.state !== "paused") await provider.call("pause", { envId: row.envId });
      const { state } = await provider.call("resume", await this.#startRequest(row));
      await this.store.setState(row.envId, state);
      // Running again: no pause record (an archive or step left over) applies to it any more.
      if (row.pause) await this.store.setPause(row.envId, undefined, undefined);
      this.metrics.recoveryAttempts.add(1, { problem: problem.code, result: "restarted" });
      this.#audit({ ts: at, user: "system", action: "recover", envId: row.envId, specHash: row.specHash, result: "ok", problem: problem.code });
      return true;
    } catch (error) {
      const code = IsletError.wrap(error).code;
      this.metrics.recoveryAttempts.add(1, { problem: problem.code, result: "failed" });
      this.logger.warn("Recovery could not restart an environment; it tries again at the next attempt", { env_id: row.envId, error });
      this.#audit({ ts: at, user: "system", action: "recover", envId: row.envId, specHash: row.specHash, result: code, problem: problem.code });
      return false;
    }
    return false;
  }

  #recoveryView(row: EnvRow): { recovery?: Recovery; gaveUp?: Problem } {
    const record = row.recovery;
    if (!record?.lastProblem || !(record.attempts.length || record.gaveUp) || record.readySince) return {};
    const maxAttempts = record.maxAttempts ?? RECOVERY_DELAYS_MS.length;
    const delay = RECOVERY_DELAYS_MS[record.attempts.length];
    const next = !record.gaveUp && record.attempts.length < maxAttempts && delay !== undefined && record.startedAt ? new Date(Date.parse(record.startedAt) + delay).toISOString() : undefined;
    const recovery: Recovery = {
      attempt: record.attempts.length,
      maxAttempts,
      startedAt: record.startedAt ?? record.attempts[0] ?? record.lastProblem.since,
      ...(next ? { nextAttemptAt: next } : {}),
      ...(record.gaveUp ? { gaveUp: true } : {}),
      lastProblem: record.lastProblem,
    };
    if (!record.gaveUp) return { recovery };
    const n = record.attempts.length;
    return { recovery, gaveUp: { ...record.lastProblem, message: `${record.lastProblem.message}. Gave up after ${n} attempt${n === 1 ? "" : "s"}` } };
  }

  #gatewayUrl(envId: string, runtime: string, gateway?: GatewayRow): string {
    const url = gateway ? gateway.url : this.config.gatewayUrl;
    const base = new URL(url);
    const suffix = gateway ? gateway.hostSuffix : this.config.gatewayHostSuffix;
    if (suffix) return `${base.protocol}//${envId}--${runtime}.${suffix}${base.port ? `:${base.port}` : ""}/`;
    return `${url.replace(/\/$/, "")}/e/${envId}/${runtime}/`;
  }

  /**
   * Activity a registered gateway reports: only for environments whose provider names that gateway, so one
   * person's gateway cannot keep anyone else's environments awake.
   */
  async recordGatewayActivity(gatewayId: string, envIds: string[]): Promise<void> {
    const attached = new Set(await this.store.providersOnGateway(gatewayId));
    const rows = (await Promise.all(envIds.slice(0, 1000).map((id) => this.store.getEnv(id)))).filter((row): row is EnvRow => !!row);
    await this.recordActivity(rows.filter((row) => row.providerScope === "user" && attached.has(`${row.providerOwner}/${row.provider}`)).map((row) => row.envId));
  }

  /** A fresh environment credential, when there is anything for it to fetch (tokens, snapshots, zones, networks, identity). Only its hash is stored. */
  async #envAccess(place: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">, seed?: string): Promise<{ islet: IsletAccess; hash: string } | undefined> {
    if (!this.config.forges.length && !this.policy.artifactory && !this.snapshots.enabled && !this.zones.possible && !this.policy.networks.enabled && !this.policy.identity.enabled) return undefined;
    // Random, or for an operation that may be sent again (`seed`), derived from it with this control plane's key:
    // the same each time, so an answer attached to later is one whose credential is recorded.
    const token = `${ENV_TOKEN_PREFIX}${seed === undefined ? randomBytes(32).toString("base64url") : this.store.mac(`islet env token\0${seed}`)}`;
    addSecrets([token]);
    // On an agent with a snapshot store, its light snapshots go to that agent, never through the control plane.
    const agent = this.snapshots.enabled ? await this.stores.agentOf(place) : undefined;
    const snapshotUrl = agent?.store ? agent.snapshotUrl : undefined;
    return { islet: { url: (this.config.environmentBrokerUrl ?? this.config.publicUrl).replace(/\/$/, ""), token, ...(snapshotUrl ? { snapshotUrl } : {}) }, hash: sha256Hex(token) };
  }

  /** Secrets re-resolved and, unless it is still running, the environment credential rotated: the previous one stops working. */
  async #startRequest(row: EnvRow, rotate = true, seed?: string) {
    const { secrets, git } = await this.#secrets(row.owner, row.spec);
    const access = rotate ? await this.#envAccess(row, seed) : undefined;
    if (access) await this.store.setEnvToken(row.envId, access.hash);
    return {
      envId: row.envId,
      secrets,
      assertion: this.#assertion(),
      ...(git ? { git } : {}),
      ...(access ? { islet: access.islet } : {}),
      ...this.#telemetry(),
      context: this.#context(row.name),
    };
  }

  /** What an environment is told about itself (ISLET_ENV_NAME, ISLET_URL): its name, and the URL it reaches Islet on. */
  #context(name: string): { name: string; url: string } {
    return { name, url: (this.config.environmentBrokerUrl ?? this.config.publicUrl).replace(/\/$/, "") };
  }

  /** The trace an environment's bootstrap continues, and where it reports (`telemetry.environmentEndpoint`). */
  #telemetry(): { telemetry?: { traceparent?: string; otlpEndpoint?: string } } {
    const endpoint = this.config.telemetry.environmentEndpoint;
    const telemetry = { ...currentCarrier(), ...(endpoint ? { otlpEndpoint: endpoint } : {}) };
    return Object.keys(telemetry).length ? { telemetry } : {};
  }

  /** The owner's connected forge account for `host` first, then a per-user credential named by the hostname. */
  async #repoCredential(user: string, url: string): Promise<{ token: string; username: string } | undefined> {
    const host = repoHost(url);
    if (!host) return undefined;
    const forge = (await this.forges.cloneToken(user, URL.canParse(url) ? new URL(url).host : host)) ?? (await this.forges.cloneToken(user, host));
    if (forge) return forge;
    const credential = await this.store.getCredential(user, host);
    return credential ? { token: credential, username: "oauth2" } : undefined;
  }

  async #readRepo(user: string, repo: { url: string; ref?: string | undefined }): Promise<Spec | undefined> {
    const credential = (await this.#repoCredential(user, repo.url))?.token;
    const file = await this.#repoReader.read(repo, credential);
    return file && parseSpecText(file.text, `${repo.url}:${file.path}`);
  }

  /**
   * What the environment runs: control, then the spec's runtimes, or the default set (agents) when no layer names
   * any. A name this broker does not offer is refused with the ones it does.
   */
  #runtimes(spec: ResolvedSpec): RuntimeRequest[] {
    return this.#offered(chosenRuntimes(spec.customizations.islet.runtimes, this.#defaultRuntimes()));
  }

  /**
   * What an environment rebuilt from its row runs: exactly what it ran, its stored runtimes, never re-chosen (a
   * template's lock, a changed default or an empty list read anew would change it). Rows from before every
   * environment stored control (opt-in runtimes) lack it; it is added, as those environments ran it too.
   */
  #rowRuntimes(row: Pick<EnvRow, "runtimes">): RuntimeRequest[] {
    return this.#offered(withControl(row.runtimes));
  }

  /** `chosen`, once each is one this broker offers at a version it meets (the rule bootstrap applies). */
  #offered(chosen: RuntimeRequest[]): RuntimeRequest[] {
    for (const runtime of chosen) {
      const offered = this.runtimes.find((r) => r.name === runtime.name);
      if (!offered) {
        if (runtime.name === CONTROL_RUNTIME && !runtime.version) continue;
        const known = this.runtimes.filter((r) => !r.always && !r.hidden).map((r) => r.name);
        throw new IsletError("invalid_spec", `runtime ${runtime.name} is not available on this broker; it offers ${known.join(", ") || "none"}`, { path: "runtimes" });
      }
      // The same rule bootstrap applies, so a range nothing here meets is refused now, not at boot.
      if (!satisfies(offered.version, runtime.version)) {
        throw new IsletError("invalid_spec", `runtime ${runtime.name}@${runtime.version} was requested, and this broker offers ${runtime.name} ${offered.version}`, { path: "runtimes" });
      }
    }
    return chosen;
  }

  /**
   * What runs when no layer names runtimes: the default set (agents), narrowed to what this broker offers and policy
   * allows, so a broker without agents, or a policy that does not allow them, runs control alone instead of refusing.
   */
  #defaultRuntimes(): string[] {
    return DEFAULT_RUNTIME_SET.filter((name) => this.runtimes.some((r) => r.name === name) && globAny(this.policy.runtimes.allow, name));
  }

  /** Runtimes that start only as root, for unmetFields: refused where the provider's entrypoint is not root. */
  get #unmetOptions() {
    return { rootRuntimes: this.runtimes.filter((r) => r.root).map((r) => r.name) };
  }

  async #secrets(user: string, spec: ResolvedSpec): Promise<{ secrets: Record<string, string>; git?: { username: string; secret: string } }> {
    const secrets = await resolveSecrets(secretNames(spec), this.policy, user, {
      env: this.#env,
      userCredential: async (owner, name) => this.store.getCredential(owner, name),
    });
    // The user's credential for the repo's host clones it, under a reserved name specs cannot declare.
    // The owner's values are secrets of this call only: redacted from whatever it writes, never kept.
    addSecrets(Object.values(secrets));
    const repo = spec.customizations.islet.repo;
    const credential = repo ? await this.#repoCredential(user, repo.url) : undefined;
    addSecrets([credential?.token]);
    if (!credential) return { secrets };
    return { secrets: { ...secrets, [GIT_SECRET]: credential.token }, git: { username: credential.username, secret: GIT_SECRET } };
  }

  /**
   * The environment `ref` names, if the caller may see it: an envId, then the caller's live environment of that
   * name, then `owner/name` (an owner's live environment, shared with the caller), then for `resume` only the
   * caller's newest deleted environment of that name that has a snapshot.
   */
  async #access(user: Principal, ref: string, options: { includeDeleted?: boolean; resume?: boolean; action?: EnvAction } = {}): Promise<EnvRow> {
    const found = await this.#find(user, ref, options);
    this.#require(found, options.action ?? "read", ref);
    return found;
  }

  /** The caller's role on each environment it may see (`#access` records it here). */
  readonly #roles = new WeakMap<EnvRow, AccessRole>();
  /** Each one the caller's role on comes from an org role in an org without Team (#lapsedOrgRole), and why. */
  readonly #lapsed = new WeakMap<EnvRow, (doing: string) => IsletError>();

  /**
   * Refuses `action` on `row` unless the caller's role (#find recorded it) allows it, and their org's plan does.
   * `verb` names the request more narrowly than its action, where an org without Team tells them apart (a resume is
   * the `pause` action, closing a port the `ports` one).
   */
  #require(row: EnvRow, action: EnvAction, ref: string, verb?: string): void {
    requireRole(this.#roles.get(row) ?? "owner", action, ref);
    const refuse = this.#lapsed.get(row);
    if (refuse && !lapsedOrgMay(action, verb)) throw refuse(verb === "resume" ? "resuming it" : doing(action));
  }

  /**
   * Cloud mode: an org environment someone else made, reached through the caller's owner or admin role in an org
   * without Team (never subscribed past the notice, lapsed, canceled). Sharing is Team's, and an org role is how an
   * org shares: so its owners and admins keep what running the org needs (see it, pause, delete: cost control and
   * offboarding), not its use (billing.md, "Grace and downgrade"). Undefined when nothing is withheld.
   */
  async #lapsedOrgRole(user: Principal, row: EnvRow): Promise<((doing: string) => IsletError) | undefined> {
    if (this.entitlements === allowAll || user.admin || row.owner === user.id || row.createdBy === user.id) return undefined;
    const slug = orgSlugOf(row.owner);
    if (!slug) return undefined;
    const role = (await this.orgs.memberships(user.id)).get(slug);
    if (role !== "owner" && role !== "admin") return undefined;
    const subject = { userId: user.id, org: slug };
    const decision = await this.entitlements.check(subject, "shared_envs");
    if (decision.allowed) return undefined;
    const why = planRequired("shared_envs", decision, subject).message;
    return (what) => new IsletError("plan_required", `${what} needs Team when someone else in ${slug} made ${row.name}: ${slug}'s owners and admins can see it, pause it, close its ports and revoke its share links, delete its snapshots and delete it, and only its maker can use it. ${why}`);
  }

  /**
   * The caller's role on `row`: owner (or an operator admin), else the highest a share gives them. A deleted
   * environment is its owner's alone: shares end with it.
   */
  async #roleFor(user: Principal, row: EnvRow): Promise<AccessRole | undefined> {
    if (user.admin || row.owner === user.id) return "owner";
    const orgs = await this.orgs.memberships(user.id);
    const slug = orgSlugOf(row.owner);
    // An org's environment: its owners and admins own it, and so does the member who made it while they are one.
    const inOrg = slug ? orgs.get(slug) : undefined;
    if (inOrg && (inOrg !== "member" || row.createdBy === user.id)) return "owner";
    if (row.state === "deleted") return undefined;
    // Where shares stay within orgs, a share counts only while the owner is in the org it goes through: one with an
    // org while the owner is its member, one with a person while they and the owner are in one together (a share
    // outlives an org membership in the table; it gives nothing once they are not).
    let ownerOrgs: Set<string> | undefined;
    if (this.policy.sharing.sameOrg || this.config.mode === "cloud") ownerOrgs = slug ? new Set([slug]) : orgs.size ? new Set((await this.orgs.memberships(row.owner)).keys()) : new Set();
    let shareOrgs = [...orgs.keys()].filter((each) => !ownerOrgs || ownerOrgs.has(each));
    // Cloud mode, once an org's Team has lapsed or ended: what it shared is reachable by its owners only (billing.md).
    if (this.entitlements !== allowAll && shareOrgs.length) {
      const allowed = await Promise.all(shareOrgs.map(async (org) => (await this.entitlements.check({ userId: user.id, org }, "shared_envs")).allowed));
      shareOrgs = shareOrgs.filter((_, i) => allowed[i]);
    }
    const viaOrgs = shareOrgs.length ? ((await this.store.shareRoles([row.envId], "", shareOrgs)).get(row.envId) ?? []) : [];
    let direct = (await this.store.shareRoles([row.envId], user.id)).get(row.envId) ?? [];
    if (direct.length && ownerOrgs && !shareOrgs.length) direct = [];
    return highest([...viaOrgs, ...direct]);
  }

  /**
   * Whose a copy of `source`'s data is: a fork of it, or a create restoring one of its snapshots. An org's data
   * stays in the org: the copy of an org's environment is that org's, made by a member of it. Making it the
   * caller's own (`personal`), or another org's (`org`), takes it out of the org, which needs that org's admin
   * role or its owner's (or an operator admin). A person's environment's copy is the caller's (or `org`'s).
   */
  async #landing(user: Principal, source: EnvRow, wanted: { org?: string | undefined; personal?: boolean | undefined }, what: "fork" | "restore"): Promise<string> {
    if (wanted.personal && wanted.org !== undefined) throw new IsletError("invalid_spec", "personal and org each say whose it is: give one", { path: "personal" });
    const asked = wanted.personal ? user.id : wanted.org !== undefined ? await this.#orgOwnerFor(user, wanted.org) : undefined;
    const slug = orgSlugOf(source.owner);
    if (!slug) return asked ?? user.id;
    const role = user.admin ? "owner" : (await this.orgs.memberships(user.id)).get(slug);
    const copy = what === "fork" ? "a fork of it" : "an environment restored from its snapshot";
    if ((asked ?? source.owner) === source.owner) {
      if (role) return source.owner;
      // Shared with someone outside the org: the copy would be the org's, which is not theirs to make.
      throw new IsletError("forbidden", `${source.name} is org ${slug}'s, and so is ${copy}, which only ${slug}'s members can make; ask one of them`);
    }
    if (role === "owner" || role === "admin") return asked!;
    const how = what === "fork" ? "fork it without personal (islet fork, no --personal)" : "create it without personal or org";
    throw new IsletError("forbidden", `${source.name} is org ${slug}'s, and ${copy} stays in ${slug}: making it ${wanted.personal ? "your own" : `${wanted.org}'s`} needs ${slug}'s admin role. To keep it in ${slug}, ${how}; or ask an admin of ${slug}`, { path: wanted.personal ? "personal" : "org" });
  }

  /** `org:<slug>` for a create in an org the caller is in; not found for any other, whether or not it exists. */
  async #orgOwnerFor(user: Principal, slug: string): Promise<string> {
    if (!(await this.orgs.memberships(user.id)).has(slug)) throw new IsletError("not_found", `no org ${slug}`, { path: "org" });
    return orgOwner(slug);
  }

  async #find(user: Principal, ref: string, options: { includeDeleted?: boolean; resume?: boolean }): Promise<EnvRow> {
    const visible = async (row: EnvRow | undefined) => {
      // Outside a token's limits reads as not there, as someone else's does.
      if (row && !withinLimits(user.limits, row)) return false;
      const role = row && (await this.#roleFor(user, row));
      if (role) this.#roles.set(row!, role);
      const lapsed = role ? await this.#lapsedOrgRole(user, row!) : undefined;
      if (lapsed) this.#lapsed.set(row!, lapsed);
      else if (row) this.#lapsed.delete(row);
      return !!role;
    };
    const byId = await this.store.getEnv(ref);
    if ((byId?.state !== "deleted" || options.includeDeleted) && (await visible(byId))) return byId!;
    const slash = ref.indexOf("/");
    const [owner, name] = slash === -1 ? [user.id, ref] : [ref.slice(0, slash), ref.slice(slash + 1)];
    // `owner/name`: an org's first, then a user's. A slug is never a new user's id; for a database from before that
    // held, the org's environment wins, and a user's of the same name is reached only by those who cannot see it.
    const byOrg = slash === -1 ? undefined : await this.store.liveEnvByName(orgOwner(owner), name);
    if (await visible(byOrg)) return byOrg!;
    const byName = await this.store.liveEnvByName(owner, name);
    if (await visible(byName)) return byName!;
    if (options.resume && owner === user.id) {
      const deleted = await this.store.resumableEnvByName(owner, name);
      if (deleted && (await visible(deleted))) return deleted;
    }
    // Not found and not shared with the caller read the same: an id or a name says nothing about someone else's.
    throw new IsletError("not_found", `environment ${ref} not found`);
  }

  async #view(row: EnvRow): Promise<Environment> {
    return (await this.#withAgents([await this.#viewNow(row)], [row]))[0]!;
  }

  async #viewNow(row: EnvRow): Promise<Environment> {
    if (row.state === "deleted") return this.#toEnvironment(row, { state: "deleted" });
    const levels = await this.#pauseLevels(row);
    if (row.pause?.archived) return this.#toEnvironment(row, { state: "paused" }, levels);
    let status: Pick<Status, "state" | "phase" | "message" | "diagnostics" | "problem" | "placement"> & { lastActiveAt?: string };
    try {
      status = await (await this.providers.forEnv(row)).call("status", { envId: row.envId });
    } catch (error) {
      if (error instanceof IsletError && error.code === "backend_unavailable") {
        // The environment may be fine; only its backend is out of reach. Show the last known state.
        const at = new Date(this.#now()).toISOString();
        return this.#toEnvironment(row, { state: row.state, message: error.message, problem: { code: "backend_unavailable", message: "The provider's backend is unreachable", retryable: true, since: at, detail: error.message } }, levels);
      }
      if (!(error instanceof IsletError && error.code === "not_found")) throw error;
      status = this.#archiving(row, { state: "deleted", message: "the provider no longer has this environment" })!;
    }
    await this.#observe(row, status.state);
    return this.#toEnvironment((await this.store.getEnv(row.envId)) ?? row, status, levels);
  }

  /**
   * An archive deletes the environment on its provider on purpose, and a delete whose answer was lost leaves
   * it gone before the record says archived: gone is then the archive in progress, never a deletion.
   */
  #archiving<S extends { state: State }>(row: EnvRow, status: S | undefined): S | { state: State } | undefined {
    if (status?.state === "deleted" && row.move && !SETTLED.has(row.move.phase)) return { state: row.state === "deleted" ? "paused" : row.state };
    return row.pause?.archive && status?.state === "deleted" ? { state: "paused" } : status;
  }

  /**
   * What a look at the provider saw. Written only if it still applies (`store.observeState`): the row is in
   * the state this look read, no lifecycle change holds the lease meanwhile (unless this look is that
   * change's own), and an archive's own delete is never a deletion.
   */
  async #observe(row: EnvRow, state: State): Promise<void> {
    // The create or start that is waiting is in the row, so whichever replica sees it ready records it, once.
    if (row.readyWait && (state === "ready" || state === "failed" || state === "deleted")) {
      const waiting = await this.store.takeReadyWait(row.envId);
      const waited = waiting ? this.#now() - Date.parse(waiting.since) : Infinity;
      if (waiting && state === "ready" && waited <= READY_WAIT_MAX_MS) this.metrics.readyTime.record(waited / 1000, { start: waiting.start, provider: row.providerScope === "shared" ? row.provider : "user" });
      // Taken once, by whichever replica sees it: the create's or the resume's webhook event goes once too.
      if (waiting && state === "ready") await this.#event({ ...row, state }, waiting.start === "resume" ? "env.resumed" : "env.ready");
    }
    if (state === row.state) return;
    // Whoever looks (a GET, a list, the reaper), an archive's own delete is not the environment going away.
    if (state === "deleted" && (row.pause?.archive || row.pause?.archived)) return;
    const applied = await this.store.observeState(row.envId, row, state, new Date(this.#now()).toISOString(), this.#leaseAt?.());
    if (applied && state === "failed") await this.#event({ ...row, state }, "env.failed");
    if (applied && state === "deleted") await this.#event({ ...row, state }, "env.deleted", { reason: "gone" });
  }

  /**
   * The webhook event a zone's audit entry stands for: a request waiting for an approver (`zone.requested`), one
   * approved (`zone.approved`), a zone released by someone or found gone (`zone.released`).
   */
  async #zoneEvent(action: string, envId: string, result: string): Promise<void> {
    const [verb, ...rest] = action.split(":");
    const type: WebhookEventType | undefined =
      verb === "zones.ask" && result === "pending" ? "zone.requested" : verb === "zones.approve" ? "zone.approved" : (verb === "zones.release" || verb === "zones.released") && result === "ok" ? "zone.released" : undefined;
    if (!type) return;
    const row = await this.store.getEnv(envId).catch(() => undefined);
    if (!row) return;
    const zoneId = rest[rest.length - 1]!;
    await this.#event(row, type, { zone: { id: zoneId, ...(rest.length > 1 ? { request: rest[0] } : {}) } });
  }

  /**
   * A webhook event about environment `row` (next.md section 12), for its owner's webhooks: what it is (id, name,
   * owner, state) and `extra`. Never a secret, a spec or anything inside the environment.
   */
  async #event(row: EnvRow, type: WebhookEventType, extra: Record<string, unknown> = {}): Promise<void> {
    const org = orgSlugOf(row.owner);
    const environment = { envId: row.envId, name: row.name, owner: org ?? row.owner, ...(org ? { org } : {}), state: row.state, provider: row.provider };
    await this.webhooks.emit(row.owner, type, { environment, ...extra });
  }

  #toEnvironment(
    row: EnvRow,
    status: Pick<Status, "state" | "phase" | "message" | "diagnostics" | "problem" | "placement" | "running" | "skipped"> & { lastActiveAt?: string },
    pauseLevels: PauseDescriptor[] = [],
  ): Environment & { spec: ResolvedSpec } {
    // A busy runtime counts as activity: show the later of the broker's and the provider's clocks while it runs.
    const lastActiveAt = (ACTIVE.has(status.state) ? latest(row.lastActiveAt, status.lastActiveAt) : undefined) ?? row.lastActiveAt;
    const { recovery, gaveUp } = status.state === "deleted" ? {} : this.#recoveryView(row);
    // Moved, but its old copy is still to delete: recovery retries, and the environment says so meanwhile.
    const leftBehind: Problem | undefined = row.move?.phase === "abandoned"
      ? {
          code: "backend_unavailable",
          message: `A move left a copy of it on your provider ${row.move.targetLeft ? row.move.target.name : row.move.source.name}, which is no longer set up in Islet, so Islet cannot delete it; if that copy still runs, delete it there`,
          retryable: false,
          phase: "move",
          since: row.move.since,
        }
      : row.move && COPY_LEFT.has(row.move.phase) && row.move.error
      ? {
          code: "backend_unavailable",
          message: row.move.phase === "source_delete"
            ? `Moved to ${row.provider}, but its old copy on ${row.move.source.name} was not deleted yet; Islet tries again`
            : `A move to ${row.move.target.name} was rolled back, but the copy it started there was not deleted yet; Islet tries again`,
          retryable: true,
          phase: "move",
          since: row.move.since,
          detail: row.move.error,
        }
      : undefined;
    const problem = gaveUp ?? leftBehind ?? status.problem ?? recovery?.lastProblem;
    // An archive waiting for its snapshot is still pausing, whatever the provider says.
    const archiving = !!row.pause?.archive && (status.state === "paused" || status.state === "pausing");
    const moving = !!row.move && !SETTLED.has(row.move.phase);
    const state = gaveUp ? "failed" : archiving ? "pausing" : status.state;
    const { step: _, archive: __, archived: ___, ...pause } = row.pause ?? ({} as PauseRecord);
    return {
      envId: row.envId,
      name: row.name,
      // An org's environment shows the org's slug: what `slug/name` addresses it by.
      owner: orgSlugOf(row.owner) ?? row.owner,
      ...(orgSlugOf(row.owner) ? { org: orgSlugOf(row.owner)! } : {}),
      state,
      ...(moving ? { phase: "moving" } : archiving ? { phase: "archiving" } : status.phase ? { phase: status.phase } : {}),
      ...(status.message ? { message: status.message } : {}),
      ...(problem ? { problem } : {}),
      ...(status.diagnostics ? { diagnostics: status.diagnostics } : {}),
      ...(recovery ? { recovery } : {}),
      ...(status.placement && Object.keys(status.placement).length ? { placement: status.placement } : {}),
      ...(state === "ready" && status.running ? { running: status.running } : {}),
      ...(state === "ready" && status.skipped?.length ? { skipped: status.skipped } : {}),
      createdAt: row.createdAt,
      lastActiveAt,
      specHash: row.specHash,
      labels: row.labels,
      runtimes: row.runtimes,
      provider: row.provider,
      ...(row.template ? { template: row.template } : {}),
      // Stored before credentials in repo URLs were refused: never shown with one.
      ...(row.spec.customizations.islet.repo ? { repo: { ...row.spec.customizations.islet.repo, url: withoutUserinfo(row.spec.customizations.islet.repo.url) } } : {}),
      ...(row.deletedAt ? { deletedAt: row.deletedAt } : {}),
      ...(row.deletedBy ? { deletedBy: row.deletedBy } : {}),
      ...(row.deletedReason ? { deletedReason: row.deletedReason } : {}),
      ...(row.pause && (state === "paused" || state === "pausing") ? { pause } : {}),
      pauseLevels,
      // Beyond the contract's fields: the resolved spec, for the console's details view (its repo URL bare).
      spec: withoutRepoCredentials(row.spec),
    };
  }

  /** A verb on the environment `ref` names (system callers give envIds), audited under its envId. */
  /**
   * Run `fn` holding the environment's lifecycle lease, with the row as it is once held, so whatever it
   * decides is decided from the current state and nothing else changes the lifecycle meanwhile. The lease
   * is renewed every third of its length while `fn` runs (up to LEASE_DEADLINE_MS: past that the holder
   * counts as dead) and released with its token, so a holder whose lease was taken over releases nothing.
   * Not to be had: a user's request is a retryable conflict; background work gets undefined, and the next
   * pass tries again.
   */
  async #withLease<T>(envId: string, fn: (row: EnvRow) => Promise<T>, options: { background?: boolean; carryOnMove?: boolean } = {}): Promise<T | undefined> {
    const token = randomUUID();
    let row = await this.store.acquireLease(envId, token, this.#leaseMs, this.#leaseAt?.());
    // Held by someone else, on an agent that is away: whatever this request would do fails on it, so it says so at
    // once rather than wait for the lease (recovery's look at it, say).
    if (!row && !options.background) await this.#agentReachable(envId);
    // A user's change waits a little for a short holder (recovery's look), asking after 50, 100, then every
    // 200 ms so that many waiters do not hammer the database; background work never waits.
    for (let pause = 50, until = Date.now() + this.#leaseWaitMs; !row && !options.background && Date.now() < until; pause = Math.min(pause * 2, 200)) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(pause, Math.max(0, until - Date.now()))));
      row = await this.store.acquireLease(envId, token, this.#leaseMs, this.#leaseAt?.());
    }
    if (!row) {
      if (options.background) return undefined;
      throw new IsletError("conflict", `environment ${envId} is being paused, resumed, archived or restarted right now; try again in a moment`, { retryable: true });
    }
    // Carried with the work: the store fences its lifecycle writes with the token, and provider calls stop
    // once the lease is lost (renewal found another holder, or the deadline passed).
    const lease: HeldLease = { envId, token, lost: false };
    const started = Date.now();
    const heartbeat = setInterval(() => {
      if (Date.now() - started > LEASE_DEADLINE_MS) {
        lease.lost = true;
        return clearInterval(heartbeat);
      }
      this.store.renewLease(envId, token, this.#leaseMs, this.#leaseAt?.()).then(
        (renewed) => {
          if (!renewed) lease.lost = true;
        },
        (error: unknown) => this.logger.warn("Renewing a lifecycle lease failed; it may run out", { env_id: envId, error }),
      );
    }, this.#leaseMs / 3);
    heartbeat.unref?.();
    try {
      return await holding(lease, async () => fn(row.move ? await this.#settleMove(row, options.carryOnMove) : row));
    } finally {
      clearInterval(heartbeat);
      await this.store.releaseLease(envId, token).catch((error: unknown) => this.logger.warn("Releasing a lifecycle lease failed; it runs out on its own", { env_id: envId, error }));
    }
  }

  async #agentReachable(envId: string): Promise<void> {
    const env = await this.store.getEnv(envId);
    const provider = env?.providerScope === "user" ? await this.store.getProvider(env.providerOwner, env.provider) : undefined;
    if (provider) await this.agents.mustBeOnline(provider);
  }

  /** `#withLease` for a user's request: it gets the lease or a retryable conflict. */
  async #leased<T>(envId: string, fn: (row: EnvRow) => Promise<T>): Promise<T> {
    return (await this.#withLease(envId, fn)) as T;
  }

  async #verb<T>(user: Principal | "system", action: string, ref: string, fn: (row: EnvRow) => Promise<T>): Promise<T> {
    let hash: string | null = null;
    // Until it resolves, the audit names only what is shaped like an envId; a name is the caller's word.
    let envId: string | null = ref.startsWith("env-") ? ref : null;
    return this.#auditedEnv(user === "system" ? "system" : user.id, action, envId, () => hash, async () => {
      const envAction = VERB_ACTIONS[action];
      if (user !== "system" && !envAction) throw new Error(`verb ${action} has no role-checked action`);
      const row = user === "system" ? await this.store.getEnv(ref) : await this.#find(user, ref, {});
      if (!row) throw new IsletError("not_found", `environment ${ref} not found`);
      hash = row.specHash;
      envId = row.envId;
      // Refused for its role, the audit still names the environment it saw.
      if (user !== "system") this.#require(row, envAction!, ref, action);
      return { result: await fn(row), envId: row.envId };
    }, {}, () => envId);
  }

  async #auditedEnv<T>(
    user: string,
    action: string,
    envId: string | null,
    hash: () => string | null,
    fn: () => Promise<{ result: T; envId: string }>,
    extra: Partial<AuditEntry> = {},
    resolved: () => string | null = () => envId,
  ): Promise<T> {
    const entry = (result: string, id: string | null) =>
      this.#audit({ ts: new Date(this.#now()).toISOString(), user, action, envId: id, specHash: hash(), result, ...extra });
    try {
      const out = await fn();
      entry("ok", out.envId);
      return out.result;
    } catch (error) {
      // Answered as pending (pending.ts): the job, or the caller's retry, records how it ends.
      entry(error instanceof Pending ? "pending" : IsletError.wrap(error).code, resolved());
      throw error;
    }
  }
}

/** A request answered as pending (Broker.bounded): enough to run it again as its user. */
export type PendingRequest =
  | { operation: "create"; body: Record<string, unknown> }
  | { operation: "recreate" | "fork"; ref: string; body: Record<string, unknown> }
  | { operation: "pause" | "resume" | "move"; ref: string; body: unknown }
  | { operation: "delete"; ref: string; keepDisk: boolean; keepSnapshots: boolean };

/** The agent call each pending operation waits for (a move carries on from its record instead). */
const PENDING_VERBS: Record<Exclude<PendingRequest["operation"], "move">, string> = { create: "create", recreate: "create", fork: "create", pause: "pause", resume: "resume", delete: "delete" };

/** The operations that make a new environment: idempotent by their requestId, which a pending answer names. */
const CREATES = new Set<PendingRequest["operation"]>(["create", "recreate", "fork"]);

/** `body` with a requestId: its own, or a new one (the caller's retry and the agent-calls job's both need it). */
const withRequestId = (body: unknown): Record<string, unknown> => {
  const object = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  return { ...object, requestId: typeof object.requestId === "string" && object.requestId ? object.requestId : randomUUID() };
};
/** How long past moveTimeoutMs a pending move may still be carried on before it is settled as interrupted. */
const MOVE_PENDING_GRACE_MS = 60_000;
/** How soon a caller may ask again, and the job looks again. */
const PENDING_RETRY_SECONDS = 5;
/** How often finishing one may fail with a retryable error before it is given up. */
const PENDING_ATTEMPTS = 10;
/** How long a create's taker has to record it before the job takes it back. */
const ADOPT_GRACE_SECONDS = 60;

const prefixed = (prefix: string, counts: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(counts).map(([key, value]) => [`${prefix}_${key}`, value]));

const SHARE_RANK = { viewer: 1, user: 2, admin: 3 } as const;
const atMost = (role: ShareRole, max: ShareRole) => SHARE_RANK[role] <= SHARE_RANK[max];

const shareView = (row: ShareRow): Share => ({ with: row.kind === "org" ? `org:${row.subject}` : row.subject, kind: row.kind, role: row.role, grantedBy: row.grantedBy, createdAt: row.createdAt });

/** The role-checked action each verb on an environment is. */
const VERB_ACTIONS: Record<string, EnvAction> = {
  rename: "rename",
  resume: "pause",
  pause: "pause",
  delete: "delete",
  connect: "connect",
  // A private preview's token: HTTP to one exposed port, for the user role up (roles.ts).
  preview: "preview",
  run: "control",
  share: "read",
  unshare: "read",
  takeover: "read",
  "ports.list": "read",
  "ports.expose": "ports",
  "ports.close": "ports",
  // Share links put a preview in front of anyone with the link: the admin role, as port links are in section 17.
  "ports.link": "links",
  "ports.revoke": "links",
  // Named snapshots (phase 3): saving and restoring one is managing its snapshots, the admin role, as deleting one
  // is (#snapshotFor). A fork takes a snapshot of it (or copies its disk) for an environment of the forker's own.
  "snapshot.save": "snapshots",
  "snapshot.restore": "snapshots",
  fork: "snapshots",
  // Environment networks (phase 4b): joining one lets its other members reach the ports it publishes, the admin
  // role's, as share links are; seeing what it publishes is anyone's who sees it.
  "network.add": "network",
  "network.remove": "network",
  "network.publish": "network",
  "network.ports": "read",
  move: "move",
};

/**
 * What an org's owners and admins keep on others' environments in an org without Team (#lapsedOrgRole): seeing
 * them, and what lowers cost or exposure (pause but not resume, close a port, revoke share links, delete a snapshot,
 * delete). `verb` is the request's own name where its action covers more than that.
 */
const LAPSED_ORG_VERBS: ReadonlySet<string> = new Set(["pause", "delete", "ports.close", "ports.revoke", "snapshot.delete"]);
const lapsedOrgMay = (action: EnvAction, verb: string | undefined): boolean => (verb === undefined ? action === "read" || action === "pause" || action === "delete" : action === "read" || LAPSED_ORG_VERBS.has(verb));

function runtimeRef(runtime: RuntimeRequest): string {
  return runtime.version ? `${runtime.name}@${runtime.version}` : runtime.name;
}

