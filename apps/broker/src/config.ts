import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseOrThrow } from "@islet/core";
import { KubernetesConfig } from "@islet/provider-kubernetes";

const Listen = z.strictObject({ host: z.string().default("0.0.0.0"), port: z.number().int().min(0).default(8080) });

/** A user id: lowercase, so each has one spelling (ids are compared as they are written). */
export const USER_ID = /^[a-z0-9][a-z0-9._@+-]{0,62}$/;

const StaticTokens = z.record(
  z.string().min(16),
  z.strictObject({ user: z.string().regex(USER_ID, "a user id: lowercase letters, digits and . _ @ + -, starting with a letter or digit, at most 63"), name: z.string().optional(), admin: z.boolean().default(false) }),
);
/** A sign-in provider's id: what users pick and identities are keyed by. */
const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/, "lowercase letters, digits and dashes, at most 31");

/**
 * An OpenID Connect issuer (Google, Entra ID, ADFS 2016+, Okta, Keycloak, Authentik): the console signs in
 * with the authorization code flow (state, nonce, PKCE), and the CLI with the device flow against
 * `cliClientId`, whose ID tokens the broker then accepts as bearer tokens.
 */
export const OidcProviderConfig = z
  .strictObject({
    kind: z.literal("oidc"),
    id: ProviderId,
    label: z.string().max(60).optional(),
    /** Exactly as the issuer's discovery document says it (`iss` is checked against it). */
    issuer: z.url(),
    /** The confidential client the console's code flow uses. */
    clientId: z.string().min(1),
    clientSecret: z.string().optional(),
    clientSecretEnv: z.string().optional(),
    clientSecretFile: z.string().optional(),
    scopes: z.array(z.string()).default(["openid", "email", "profile"]),
    /** The claim a new user's id is taken from; without it, a verified email's local part; else one derived from `sub`. */
    userClaim: z.string().default("preferred_username"),
    /** A public client for the CLI's device flow; its ID tokens are accepted as bearer tokens. */
    cliClientId: z.string().optional(),
    /** More client ids whose ID tokens are accepted as bearer tokens (a harness of your own). */
    bearerClientIds: z.array(z.string()).default([]),
    /** Link a first sign-in to the existing user with the same verified email (`email_verified`), instead of a new user. */
    linkByEmail: z.boolean().default(false),
    /** Only these email domains may sign in (Google Workspace: your domain). Empty: anyone the issuer signs in. */
    allowedDomains: z.array(z.string()).default([]),
    /** Seconds of clock difference allowed when checking `exp`, `iat` and `nbf`. */
    clockSkewSeconds: z.number().int().min(0).max(300).default(60),
    /** Refuse a sign-in whose ID token does not say `email_verified: true`. */
    requireVerifiedEmail: z.boolean().default(false),
  })
  .refine((o) => [o.clientSecret, o.clientSecretEnv, o.clientSecretFile].filter((v) => v !== undefined).length === 1, "oidc needs exactly one of clientSecret, clientSecretEnv or clientSecretFile");
export type OidcProviderConfig = z.infer<typeof OidcProviderConfig>;

const LdapFields = z.strictObject({
  url: z.string().regex(/^ldaps?:\/\//, "must be ldap:// or ldaps://"),
  bindDN: z.string().min(1),
  bindPassword: z.string().optional(),
  /** Name of the environment variable holding the service account's password. */
  bindPasswordEnv: z.string().optional(),
  userSearchBase: z.string().min(1),
  /** `{username}` is replaced with the RFC 4515-escaped username. */
  userFilter: z.string().default("(uid={username})"),
  /** Group DNs. Membership comes from the user's memberOf attribute, or a group search when groupSearchBase is set. */
  requiredGroup: z.string().optional(),
  adminGroup: z.string().optional(),
  groupSearchBase: z.string().optional(),
  /** `{dn}` is replaced with the escaped user DN. */
  groupFilter: z.string().default("(|(member={dn})(uniqueMember={dn}))"),
  attributes: z
    .strictObject({
      username: z.string().default("uid"),
      name: z.string().default("cn"),
      email: z.string().default("mail"),
      memberOf: z.string().default("memberOf"),
    })
    .default({ username: "uid", name: "cn", email: "mail", memberOf: "memberOf" }),
  tls: z
    .strictObject({ ca: z.string().optional(), rejectUnauthorized: z.boolean().default(true) })
    .default({ rejectUnauthorized: true }),
  startTLS: z.boolean().default(false),
  timeoutSeconds: z.number().positive().default(10),
  /**
   * Whether the directory's email addresses are verified: true by default, since the operator runs the directory.
   * Set false where people may edit their own mail attribute (self-service), since an address they typed proves
   * nothing: a verified email links a new sign-in to an account (an OIDC provider's `linkByEmail`).
   */
  emailVerified: z.boolean().default(true),
});
const needsBindPassword = (l: { bindPassword?: string | undefined; bindPasswordEnv?: string | undefined }) => l.bindPassword !== undefined || l.bindPasswordEnv !== undefined;
export const LdapConfig = LdapFields.refine(needsBindPassword, "ldap needs bindPassword or bindPasswordEnv");
export type LdapConfig = z.infer<typeof LdapConfig>;
const LdapProviderConfig = LdapFields.extend({ kind: z.literal("ldap"), id: ProviderId, label: z.string().max(60).optional() }).refine(needsBindPassword, "ldap needs bindPassword or bindPasswordEnv");

/**
 * Local accounts: argon2id password hashes in Postgres. Admins invite people with one-time links (POST
 * /v1/auth/invites); self-signup needs email verification, so it waits for SMTP support.
 */
const PasswordProviderConfig = z.strictObject({ kind: z.literal("password"), id: ProviderId.default("password"), label: z.string().max(60).optional() });

export const AuthProviderConfig = z.union([OidcProviderConfig, LdapProviderConfig, PasswordProviderConfig]);
export type AuthProviderConfig = z.infer<typeof AuthProviderConfig>;

/** Any combination of sign-in methods; at least one. ISLET_AUTH_PROVIDERS (a JSON list) replaces `providers`. */
const Auth = z
  .strictObject({
    /** Static bearer tokens (CI, a bootstrap admin). */
    tokens: StaticTokens.optional(),
    /** Sign-in providers, in the order the sign-in page offers them. */
    providers: z.array(AuthProviderConfig).default([]),
    /**
     * Who is an operator admin. A plain user id names a local, LDAP or static-token user (LDAP can also use
     * adminGroup); an identity provider's person is named `provider:subject` (its `sub`), since whoever signs in
     * there first could claim any id. A plain id here is never given to a new identity provider's person.
     */
    admins: z.array(z.string()).default([]),
    sessionTtlHours: z.number().positive().default(12),
    /**
     * Browser sign-in redirects as Auth.js makes them (the project-kit contract): the callback is
     * `/api/auth/callback/<provider id>`, and `state` carries this deployment's origin, signed with the secret in
     * `secretEnv`. With `redirectProxyUrl` (previews), the identity provider is sent to
     * `<redirectProxyUrl>/callback/<provider id>` instead; the deployment whose own origin is that URL's sends the
     * browser back to the origin the state names, if it is in `returnOrigins` (exact origins, `http://localhost:*`,
     * or one `*`: in a `*.vercel.app` pattern Vercel's generated hash or dashless `git-<branch>`, elsewhere a DNS
     * label's letters, digits and dashes). `selfOrigins` are the exact origins besides `publicUrl` this deployment
     * answers on and signs in from (a Vercel preview's deployment and branch URLs): a sign-in started on one of them
     * names that origin in its state, so the state, the flow cookie and the callback all use the host the browser
     * is on. A sign-in started on any other host is sent to `publicUrl` first.
     */
    authjs: z
      .strictObject({
        secretEnv: z.string().default("AUTH_SECRET"),
        redirectProxyUrl: z.url({ protocol: /^https?$/ }).optional(),
        returnOrigins: z.array(z.string()).default([]),
        selfOrigins: z.array(z.url({ protocol: /^https?$/ })).default([]),
      })
      .optional(),
  })
  .refine((a) => a.tokens || a.providers.length, "auth needs static tokens or at least one sign-in provider")
  .refine((a) => new Set(a.providers.map((p) => p.id)).size === a.providers.length, "sign-in provider ids must be unique")
  .refine((a) => a.providers.filter((p) => p.kind === "password").length <= 1, "at most one password provider");

const Selector = z.strictObject({ namespaceSelector: z.record(z.string(), z.string()).optional(), podSelector: z.record(z.string(), z.string()).optional() });

const UserProviders = z.strictObject({
  enabled: z.boolean().default(false),
  /** Bundle image for user providers that do not name one. */
  bundleImage: z.string().default("ghcr.io/heknon/islet-bundle:0.1.0"),
  /** Who may reach environments on user clusters (the gateway's pods there). */
  gateway: Selector.default({
    namespaceSelector: { "kubernetes.io/metadata.name": "islet" },
    podSelector: { "app.kubernetes.io/name": "islet-gateway" },
  }),
  /** Let users skip TLS verification and use plain-http API servers. Development only. */
  allowInsecureTls: z.boolean().default(false),
  /** Egress per policy network profile on user clusters (the kubernetes provider's `networkProfiles`); DNS is always allowed. */
  networkProfiles: KubernetesConfig.shape.networkProfiles,
  /** Egress to the broker (forge tokens) on user clusters; an IP-literal environmentBrokerUrl is added automatically. */
  brokerEgress: KubernetesConfig.shape.brokerEgress,
  /** The `aws` kind (next.md section 9, "AWS"). */
  aws: z
    .strictObject({
      /**
       * The broker's own AWS identity, which users may let assume their role instead of giving an access key
       * (`auth.method: broker`): the variables holding its keys. Unset variables: that method is refused.
       */
      accessKeyIdEnv: z.string().default("ISLET_AWS_ACCESS_KEY_ID"),
      secretAccessKeyEnv: z.string().default("ISLET_AWS_SECRET_ACCESS_KEY"),
      sessionTokenEnv: z.string().default("ISLET_AWS_SESSION_TOKEN"),
      /** That identity's ARN, shown in the setup steps as the principal the role trusts. */
      principalArn: z.string().optional(),
      /** The CloudFormation template (deploy/cloudformation/islet-aws) published to S3, for the setup's Quick-Create link. */
      templateUrl: z.url().optional(),
      /** Non-public addresses AWS calls may reach (VPC endpoints), as CIDRs; every other private address is refused. */
      allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
      /** Service endpoints instead of AWS's public ones (VPC endpoints): `{ ec2: "https://vpce-...ec2.eu-central-1.vpce.amazonaws.com" }`. */
      endpoints: z.record(z.string(), z.url()).default({}),
    })
    .default({ accessKeyIdEnv: "ISLET_AWS_ACCESS_KEY_ID", secretAccessKeyEnv: "ISLET_AWS_SECRET_ACCESS_KEY", sessionTokenEnv: "ISLET_AWS_SESSION_TOKEN", allowPrivate: [], endpoints: {} }),
  /** The `hetzner` kind (next.md section 9, "Hetzner Cloud"). */
  hetzner: z
    .strictObject({
      /** The Hetzner Cloud API (a proxy's, or a test's). */
      endpoint: z.url().default("https://api.hetzner.cloud/v1"),
      /** Non-public addresses its calls may reach, as CIDRs; every other private address is refused. */
      allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
      /** The `ssh` client the broker reaches servers with (it must be installed where the broker runs). */
      sshBin: z.string().default("ssh"),
    })
    .default({ endpoint: "https://api.hetzner.cloud/v1", allowPrivate: [], sshBin: "ssh" }),
});

const ForgeOAuth = z
  .strictObject({
    clientId: z.string().min(1),
    clientSecret: z.string().optional(),
    /** Name of the environment variable holding the client secret. */
    clientSecretEnv: z.string().optional(),
    /** Defaults: GitLab `api write_repository`, GitHub `repo read:org workflow`. */
    scopes: z.array(z.string()).optional(),
    authorizeUrl: z.url().optional(),
    tokenUrl: z.url().optional(),
  })
  .refine((o) => o.clientSecret !== undefined || o.clientSecretEnv !== undefined, "oauth needs clientSecret or clientSecretEnv");

/** A GitLab or GitHub instance users connect their accounts to. */
export const ForgeConfig = z.strictObject({
  host: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/, "a lowercase hostname, optionally with :port"),
  kind: z.enum(["gitlab", "github"]),
  label: z.string().optional(),
  /** Defaults: `https://<host>/api/v4` (GitLab), `https://api.github.com` (github.com), `https://<host>/api/v3` (GitHub Enterprise). */
  apiUrl: z.url().optional(),
  oauth: ForgeOAuth.optional(),
});
export type ForgeConfig = z.infer<typeof ForgeConfig>;

const Base64Key = z.string().refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64-encoded");

/** One provider as broker.yaml (and an agent's agent.yaml) declares it. */
export const ProviderConfig = z.union([
  z.strictObject({
    cli: z.array(z.string()).min(1),
    env: z.record(z.string(), z.string()).default({}),
    /** The broker's own environment under `env` (default). False: `env` alone, for a provider that should see nothing else. */
    inheritEnv: z.boolean().default(true),
  }),
  z.strictObject({ http: z.url(), token: z.string().optional() }),
]);

/**
 * Refuses two docker providers on one daemon with one name prefix (ISLET_DOCKER_NAME_PREFIX, default islet): each
 * would take the other's containers for its own, and a move between them would find its environment "still
 * existing" on the target. Providers differ by the prefix, DOCKER_HOST or ISLET_DOCKER_BIN they are given.
 */
export function distinctDockerPrefixes(providers: Record<string, z.infer<typeof ProviderConfig>>, ctx: z.RefinementCtx, env: NodeJS.ProcessEnv = process.env): void {
  const seen = new Map<string, string>();
  for (const [name, provider] of Object.entries(providers)) {
    if (!("cli" in provider)) continue;
    const serve = provider.cli.indexOf("serve");
    if (serve < 0 || provider.cli[serve + 1] !== "docker") continue;
    const flag = (option: string) => {
      const at = provider.cli.findIndex((arg) => arg === `--${option}` || arg.startsWith(`--${option}=`));
      if (at < 0) return undefined;
      return provider.cli[at]!.includes("=") ? provider.cli[at]!.split("=").slice(1).join("=") : provider.cli[at + 1];
    };
    const own = (key: string) => provider.env[key] ?? (provider.inheritEnv ? env[key] : undefined);
    const prefix = flag("name-prefix") ?? own("ISLET_DOCKER_NAME_PREFIX") ?? "islet";
    const key = [prefix, own("DOCKER_HOST") ?? "", flag("bin") ?? own("ISLET_DOCKER_BIN") ?? "docker"].join("\0");
    const other = seen.get(key);
    if (other) {
      ctx.addIssue({ code: "custom", path: [name], message: `providers ${other} and ${name} are docker providers on one daemon with one name prefix (${prefix}), so each would take the other's containers for its own; give one another ISLET_DOCKER_NAME_PREFIX in its env` });
    }
    seen.set(key, name);
  }
}

/**
 * One runtime the broker offers. A list written by hand that leaves out `root`, `always` or `hidden` gets the
 * built-in runtimes' own values by name (sshd needs root; control is always on; control and echo are hidden), so
 * the refusal before create is not lost.
 */
export const RuntimeInfo = z
  .strictObject({
    name: z.string(),
    version: z.string(),
    kind: z.enum(["ws", "ssh", "none"]),
    description: z.string().optional(),
    /** Still requestable, but the console doesn't offer it (test runtimes such as echo). */
    hidden: z.boolean().optional(),
    /** In every environment whatever is asked (control): never offered, never listed by connect. */
    always: z.boolean().optional(),
    /** It starts only where the environment's entrypoint is root (sshd). */
    root: z.boolean().optional(),
    /** Bytes its components add to an environment whose image lacks them (the bundle manifest's runtimes). */
    size: z.number().int().nonnegative().optional(),
    /** Runtimes it starts with it (t3-server: agents). */
    requires: z.array(z.string()).optional(),
  })
  .transform((runtime) => ({
    ...runtime,
    hidden: runtime.hidden ?? (runtime.name === "control" || runtime.name === "echo"),
    always: runtime.always ?? runtime.name === "control",
    root: runtime.root ?? runtime.name === "sshd",
  }));
export type RuntimeInfo = z.output<typeof RuntimeInfo>;

/** What a bundle built with every runtime carries; `bundleManifest` takes the list from the bundle itself instead. */
export const DEFAULT_RUNTIMES: RuntimeInfo[] = [
  { name: "control", version: "0.1.0", kind: "ws", description: "Islet's own channel into the environment (run, shell, tcp).", hidden: true, always: true, root: false },
  { name: "echo", version: "0.1.0", kind: "ws", hidden: true, always: false, root: false },
  { name: "agents", version: "0.1.0", kind: "none", description: "Claude Code, Codex and OpenCode, set up with the environment's MCP servers and skills.", hidden: false, always: false, root: false },
  { name: "t3-server", version: "0.1.13", kind: "ws", description: "T3 Code's server: connect from the T3 Code app.", hidden: false, always: false, root: false, requires: ["agents"] },
  { name: "code-server", version: "4.146.0", kind: "ws", description: "VS Code in the browser, opened on the workspace.", hidden: false, always: false, root: false },
  { name: "sshd", version: "0.1.0", kind: "ssh", description: "The image's OpenSSH server, for islet ssh and editors' Remote-SSH.", hidden: false, always: false, root: true },
];

/** Test runtimes a bundle carries that consoles do not offer. */
const TEST_RUNTIMES = new Set(["echo"]);

/** The runtimes a built bundle carries, from its manifest.json (`runtimes`, written by the bundle build). */
export function runtimesFromBundle(path: string): RuntimeInfo[] {
  if (!existsSync(path)) throw new Error(`bundleManifest ${path} does not exist: build the bundle (bun packages/bundle/src/build.ts), or list runtimes in the config instead`);
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { runtimes?: unknown };
  if (!Array.isArray(manifest.runtimes)) throw new Error(`${path} lists no runtimes; rebuild the bundle (bun packages/bundle/src/build.ts)`);
  return manifest.runtimes.map((entry: { name: string }) => RuntimeInfo.parse({ ...entry, hidden: TEST_RUNTIMES.has(entry.name) || !!(entry as { always?: boolean }).always }));
}

/**
 * Prometheus `GET /metrics`, on a listener of its own, never on the API or gateway port. Off unless
 * `listen` is set. `tokenEnv` names the variable holding a bearer token it then requires (and that also
 * shows /readyz's details); a name whose variable is empty fails at startup.
 */
const MetricsListener = z
  .strictObject({ listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().min(0).default(9464) }).optional(), tokenEnv: z.string().optional() })
  .default({});

const Telemetry = z.strictObject({
  /** The OTLP/HTTP endpoint (http or https) environments send their bootstrap traces and metrics to; it must be reachable from inside them. Unset: environments send nothing. */
  environmentEndpoint: z.url({ protocol: /^https?$/ }).optional(),
  /** The key that turns user and org ids into the pseudonyms telemetry carries. Unset: derived from the encryption key. Never logged. */
  hashKey: z.string().min(16).optional(),
  metrics: MetricsListener,
  /**
   * When the gauges that count rows are re-read. `timer` (default): at start and every minute, in the process.
   * `tick` (the hosted profile): by the agent-calls job only, so a function instance runs no query of its own
   * at start or between requests.
   */
  gaugeRefresh: z.enum(["timer", "tick"]).default("timer"),
});

/** A price as a decimal string in the plan's currency: `"5.00"`. */
const Price = z.string().regex(/^\d{1,6}(\.\d{2})?$/, "a decimal price like 5.00");
const Cidr = z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8");
/** The ECB's daily reference rates (as @islet/pricing's ECB_DAILY_URL). */
const ECB_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/** Paddle Billing (API v2): the account's API key and webhook secret come from the environment, never broker.yaml. */
const PaddleConfig = z.strictObject({
  /** `sandbox` (sandbox-api.paddle.com, free test account) or `live` (api.paddle.com). */
  environment: z.enum(["sandbox", "live"]).default("sandbox"),
  /** Another API address (a fake of Paddle's API in tests); the environment's otherwise. */
  apiUrl: z.url({ protocol: /^https?$/ }).optional(),
  apiKeyEnv: z.string().default("PADDLE_API_KEY"),
  /** The notification destination's secret key, which signs every webhook (Paddle-Signature). */
  webhookSecretEnv: z.string().default("PADDLE_WEBHOOK_SECRET"),
  /** The Paddle price ids of the Team seat, billed monthly and yearly (mirroring `plans.team`). */
  prices: z.strictObject({ month: z.string().regex(/^pri_[a-z0-9]+$/), year: z.string().regex(/^pri_[a-z0-9]+$/) }),
  /** How old a webhook's signed timestamp may be: a replay of a captured one is refused after this (Paddle's SDKs: 5). */
  toleranceSeconds: z.number().int().min(1).max(3600).default(5),
  /**
   * The client-side token (`test_…` or `live_…`, public by design) the payment link page loads Paddle.js with. Paddle
   * opens a checkout on the account's default payment link, which must be this Islet's /v1/billing/paddle/pay on a
   * domain approved in Paddle (billing.md, "Turning payments on").
   */
  clientToken: z.string().regex(/^(test|live)_[A-Za-z0-9]{8,64}$/, "a Paddle client-side token: test_… or live_…").optional(),
  /** Non-public addresses apiUrl may resolve to (a fake on 127.0.0.1/32): refused otherwise, like any outbound call. */
  allowPrivate: z.array(Cidr).default([]),
});

export const BILLING_DEFAULTS = {
  payments: { provider: "none" as const },
  noticeDays: 30,
  graceDays: 7,
  plans: {
    currency: "USD",
    team: { monthly: "5.00", yearlyPerMonth: "4.00", hostedStorageGbPerSeat: 25 },
    personal: { hostedStorageGb: 1, webhookEndpoints: 2 },
  },
  enterpriseOrgs: [],
  seatSyncDelaySeconds: 60,
  syncSeconds: 300,
};

/**
 * Plans and payments (billing.md), for `cloud` mode. Without a payment provider (`payments.provider: none`,
 * the default) the hosted service is a free beta: everyone has Team, nobody is asked for a card. Turning
 * payments on is this section plus a Paddle account, never a release.
 */
const Billing = z.strictObject({
  payments: z
    .discriminatedUnion("provider", [z.strictObject({ provider: z.literal("none") }), z.strictObject({ provider: z.literal("paddle"), paddle: PaddleConfig })])
    .default({ provider: "none" }),
  /**
   * With payments on: the day Team features need a subscription. Owners get at least `noticeDays` from the
   * day this broker first saw payments on, whatever this says: an earlier date is moved to that.
   */
  requireSubscriptionFrom: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  noticeDays: z.number().int().min(30).default(30),
  /** How long Team keeps working after a failed payment. */
  graceDays: z.number().int().min(1).default(7),
  /** Prices (shown, and mirrored to the provider's prices) and quotas. */
  plans: z
    .strictObject({
      currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
      team: z.strictObject({ monthly: Price.default("5.00"), yearlyPerMonth: Price.default("4.00"), hostedStorageGbPerSeat: z.number().positive().default(25) }).default(BILLING_DEFAULTS.plans.team),
      personal: z.strictObject({ hostedStorageGb: z.number().positive().default(1), webhookEndpoints: z.number().int().min(0).default(2) }).default(BILLING_DEFAULTS.plans.personal),
    })
    .default(BILLING_DEFAULTS.plans),
  /** Orgs (by slug) on a custom Enterprise agreement: every feature, no quota. */
  enterpriseOrgs: z.array(z.string()).default([]),
  /** A change of members waits this long before the subscription's quantity follows, so a bulk invite is one change. */
  seatSyncDelaySeconds: z.number().int().min(0).default(60),
  /** How often `billing-sync` runs: seat changes, and the reconcile in case a webhook was lost. */
  syncSeconds: z.number().positive().default(300),
});

export const GatewaySection = z.strictObject({
  listen: Listen.default({ host: "0.0.0.0", port: 8081 }),
  /** Where the gateway reaches the broker (JWKS, activity); defaults to publicUrl. */
  brokerUrl: z.url().optional(),
  /** Host routing: `<envId>--<runtime>.<hostSuffix>`; defaults to the top-level gatewayHostSuffix. */
  hostSuffix: z.string().optional(),
  idleTimeoutMinutes: z.number().positive().default(60),
  activityIntervalSeconds: z.number().positive().default(30),
});

export const BrokerConfig = z.strictObject({
  instanceName: z.string().min(1),
  publicUrl: z.url(),
  gatewayUrl: z.url(),
  /**
   * Start though gatewayUrl and publicUrl share a host name. Cookies ignore ports, so an environment's app served
   * there could be sent the console's session cookie: only for a broker whose console nobody signs in to (the CLI's
   * single-user `islet server`, tests), or where the operator has decided that risk is theirs.
   */
  allowSharedHost: z.boolean().default(false),
  /** When set, connect returns `<scheme>://<envId>--<runtime>.<suffix>[:port]/` instead of the path form. */
  gatewayHostSuffix: z.string().optional(),
  /**
   * Where the broker itself reaches the gateway, for :run and pushing a rename into a running environment:
   * defaults to gatewayUrl. Set it when the broker cannot reach that (the public hostname, or the
   * `<envId>--<runtime>.<gatewayHostSuffix>` names); the broker uses the path form here.
   */
  gatewayInternalUrl: z.url().optional(),
  listen: Listen.default({ host: "0.0.0.0", port: 8080 }),
  /**
   * More addresses to serve on, e.g. the Docker bridge so local containers reach a broker that
   * otherwise listens only on loopback. One that does not exist on this machine is skipped with a warning.
   */
  alsoListen: z.array(z.strictObject({ host: z.string(), port: z.number().int().min(0).optional() })).default([]),
  /** Audit log and, without encryptionKey, the generated encryption key. */
  dataDir: z.string(),
  /**
   * Postgres. ISLET_DATABASE_URL takes precedence. `pooler: transaction` when the URL goes through a pooler in
   * transaction mode (PgBouncer, Neon's pooled URL): no startup parameters and no session locks (db.ts).
   * `maxConnections` bounds the API's pool (default 10). `migrate: false` applies no migrations at start and refuses
   * a schema older than this code (functions, whose migrations run before each deploy). `connectWaitSeconds`: how
   * long a starting broker keeps trying a Postgres it cannot reach yet (default 60; 0 fails at once).
   */
  database: z
    .strictObject({
      url: z.string().optional(),
      pooler: z.enum(["direct", "transaction"]).optional(),
      maxConnections: z.number().int().min(1).max(100).optional(),
      migrate: z.boolean().optional(),
      connectWaitSeconds: z.number().int().min(0).max(3600).optional(),
    })
    .default({}),
  /** AES-256-GCM key for secrets at rest. ISLET_ENCRYPTION_KEY takes precedence; without either, `dataDir/credentials.key`. */
  encryptionKey: Base64Key.optional(),
  auth: Auth,
  /**
   * The operator's providers. May be empty when agents bring the providers (`agents`); with
   * `agents.custody: agent-only` it must be, since the control plane then holds no provider credentials.
   */
  providers: z.record(z.string(), ProviderConfig).default({}).superRefine((providers, ctx) => distinctDockerPrefixes(providers, ctx)),
  defaultProvider: z.string().optional(),
  /**
   * Zone providers: plugins that build zones (VMs, devices, clusters) for any environment, whatever runs it.
   * They speak the zone verbs of the provider protocol. Environment providers that build zones count too.
   */
  zoneProviders: z.record(z.string(), ProviderConfig).default({}),
  templates: z.string().optional(),
  defaultTemplate: z.string().default("default"),
  policy: z.string().optional(),
  gatewaySecret: z.string().min(16),
  /**
   * How many proxies in front of the broker append to X-Forwarded-For (a load balancer: 1). The client's
   * address, for sign-in rate limits and the access log's hashed address, is that many entries from the
   * right; 0 (default) uses the connection's own address and ignores the header, which a client can forge.
   */
  trustedProxyHops: z.number().int().min(0).max(5).default(0),
  /**
   * On SIGTERM the broker stops accepting connections, fails /readyz, answers held agent polls and ends event
   * streams at once, then waits up to this long for requests in flight before cutting what is left.
   */
  shutdownGraceSeconds: z.number().min(0).max(600).default(20),
  /** Browser origins allowed to call the API (harnesses like T3 Code's web app). Bearer auth only, so "*" is safe. */
  corsOrigins: z.array(z.string()).default(["*"]),
  /**
   * `self-hosted` (default) or `cloud` (next.md section 14, billing.md). ISLET_MODE takes precedence. In
   * cloud mode, sharing is between members of the same org.
   */
  mode: z.enum(["self-hosted", "cloud"]).default("self-hosted"),
  /** Plans and payments (billing.md): read in `cloud` mode only; a self-hosted broker never loads billing. */
  billing: Billing.default(BILLING_DEFAULTS),
  /**
   * Background work: the reaper, recovery, forge token refresh, retention. Each job runs at most once per
   * its interval across every broker. `in-process`: each broker's own timers ask. `external`: nothing runs
   * until a scheduler calls `POST /internal/tick/<job>` with the bearer secret in `cronSecretEnv`.
   */
  background: z
    .strictObject({
      mode: z.enum(["in-process", "external"]).default("in-process"),
      /** The variable holding the tick endpoint's bearer secret; the endpoint answers only when it is set. */
      cronSecretEnv: z.string().default("CRON_SECRET"),
      /**
       * Whether `external` refuses to start without the secret. The hosted profile turns it off outside
       * production, where the kit gives no CRON_SECRET and Vercel Cron does not call: jobs do not run there, and
       * /readyz says so (ticks `off`).
       */
      cronSecretRequired: z.boolean().default(true),
      /** At most this many environments per job per tick. */
      batch: z.number().int().positive().default(100),
      reapSeconds: z.number().positive().default(60),
      recoverSeconds: z.number().positive().default(15),
      /** How often OAuth forge tokens near expiry are refreshed. */
      forgeRefreshSeconds: z.number().positive().default(60),
      /** Retention: deleted environments, snapshots, sessions, audit entries. */
      retentionSeconds: z.number().positive().default(600),
      /** Webhook deliveries that are due (new ones, and retries whose backoff is over). */
      webhookSeconds: z.number().positive().default(5),
      /** Agents' queue: expiring calls nobody took, returning lapsed leases, purging finished calls. */
      agentCallsSeconds: z.number().positive().default(30),
    })
    .default({ mode: "in-process", cronSecretEnv: "CRON_SECRET", cronSecretRequired: true, batch: 100, reapSeconds: 60, recoverSeconds: 15, forgeRefreshSeconds: 60, retentionSeconds: 600, webhookSeconds: 5, agentCallsSeconds: 30 }),
  /**
   * Cost (next.md section 10). Pricing sources, rate cards and budgets' policy are in policy.yaml (`cost`); here
   * is how often the broker checks budgets and prices environments again, and the billing sources it syncs
   * what the clouds charged from (AWS Cost Explorer), each for one provider's environments, by their tags.
   */
  cost: z
    .strictObject({
      budgetSeconds: z.number().positive().default(300),
      repriceSeconds: z.number().positive().default(3600),
      syncSeconds: z.number().positive().default(86_400),
      billed: z
        .array(
          z.strictObject({
            /** The provider (broker.yaml's name) whose environments it bills. */
            provider: z.string().min(1),
            kind: z.literal("aws-cost-explorer"),
            endpoint: z.url().default("https://ce.us-east-1.amazonaws.com"),
            region: z.string().default("us-east-1"),
            accessKeyIdEnv: z.string().default("AWS_ACCESS_KEY_ID"),
            secretAccessKeyEnv: z.string().default("AWS_SECRET_ACCESS_KEY"),
            sessionTokenEnv: z.string().default("AWS_SESSION_TOKEN"),
            /** CIDRs allowed though not public (a fake endpoint in tests); the real endpoint is public. */
            allowPrivate: z.array(z.string()).default([]),
          }),
        )
        .default([]),
      /**
       * Exchange rates (amounts are kept in US dollars; a provider pricing in euros is converted when read, and
       * people may see amounts in a currency of their own). `ecb`: the ECB's daily reference rates, fetched at most
       * once a day through the outbound guard (`allowPrivate` for a mirror inside the network). `fixed`: rates the
       * operator sets, units of each currency per US dollar (an air-gapped broker). `none`: no conversion.
       */
      exchangeRates: z
        .discriminatedUnion("source", [
          z.strictObject({ source: z.literal("ecb"), url: z.url({ protocol: /^https?$/ }).default(ECB_URL), allowPrivate: z.array(Cidr).default([]) }),
          z.strictObject({ source: z.literal("fixed"), asOf: z.iso.date(), perUsd: z.record(z.string().regex(/^[A-Z]{3}$/), z.number().positive()) }),
          z.strictObject({ source: z.literal("none") }),
        ])
        .default({ source: "ecb", url: ECB_URL, allowPrivate: [] }),
    })
    .default({ budgetSeconds: 300, repriceSeconds: 3600, syncSeconds: 86_400, billed: [], exchangeRates: { source: "ecb", url: ECB_URL, allowPrivate: [] } }),
  /** The runtimes environments may ask for. Default: `bundleManifest`'s when it is set, else DEFAULT_RUNTIMES. */
  runtimes: z.array(RuntimeInfo).optional(),
  /** The bundle's manifest.json (packages/bundle/dist/manifest.json once built): the runtimes it carries, with their sizes. */
  bundleManifest: z.string().optional(),
  /** Deleted environments stay listed (and recreatable) this long, then their rows are pruned; the audit log keeps history. */
  /**
   * Deprecated: retention is each owner's choice within policy.retention's bounds now. When set, deletedDays
   * is the default for owners who chose nothing, in place of policy.retention.deletedDays.default.
   */
  retention: z.strictObject({ deletedDays: z.number().int().positive().optional() }).optional(),
  gateway: GatewaySection.optional(),
  /**
   * Gateways people register (`POST /v1/gateways`): the broker checks each at its address, which must be public
   * (not loopback, link-local, private or another reserved range, after DNS resolution) unless it is in
   * `allowPrivate`, CIDRs the operator names for gateways inside their own network (`10.20.0.0/16`).
   */
  gateways: z
    .strictObject({
      allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
    })
    .default({ allowPrivate: [] }),
  /**
   * Webhooks (`POST /v1/webhooks`): deliveries go only to public addresses (after DNS resolution, at the address
   * checked), unless one is in `allowPrivate` (CIDRs, as for gateways). Each attempt is over `timeoutSeconds` after
   * it starts. A user or an org has at most `maxPerOwner` webhooks (one per URL), and asks for at most
   * `testsPerMinute` test deliveries and redeliveries together, counted in each broker process. After a rotation, deliveries are signed with the
   * old secret too for `rotationOverlapHours` (0: the old one stops at once). A webhook is paused, saying why, once
   * `disableAfterFailedEvents` events in a row failed every attempt (0: never).
   */
  webhooks: z
    .strictObject({
      allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
      timeoutSeconds: z.number().positive().max(60).default(10),
      maxPerOwner: z.number().int().positive().max(1000).default(25),
      testsPerMinute: z.number().int().positive().max(600).default(6),
      rotationOverlapHours: z.number().min(0).max(720).default(24),
      disableAfterFailedEvents: z.number().int().min(0).max(1000).default(3),
    })
    .default({ allowPrivate: [], timeoutSeconds: 10, maxPerOwner: 25, testsPerMinute: 6, rotationOverlapHours: 24, disableAfterFailedEvents: 3 }),
  /**
   * Agents (docs/agent.md): processes people run that hold their providers' credentials and connect out to this
   * broker. `custody` says where provider credentials may live: `broker` (they may be in broker.yaml, the API and
   * its database, as well as on agents) or `agent-only` (on agents alone: the API refuses provider definitions with
   * credentials, bucket credentials and broker.yaml providers). Absent: `agent-only` in cloud mode, else `broker`.
   */
  agents: z
    .strictObject({
      custody: z.enum(["broker", "agent-only"]).optional(),
      /** The longest a poll is held open, in seconds: under any function's maximum duration. */
      pollWaitSeconds: z.number().min(1).max(55).default(25),
      /** How often a held poll, and a caller waiting for a result, looks at the queue again. */
      pollIntervalMs: z.number().int().min(50).max(10_000).default(1000),
      /** An agent that has not polled for this long is offline: user calls to it fail at once. */
      offlineAfterSeconds: z.number().positive().default(90),
      /** How long a call from background work waits for an offline agent before it expires. */
      callTtlSeconds: z.number().positive().default(3600),
      /** How long an agent holds a call it took before it goes back to the queue (a poll's `working` renews it). */
      leaseSeconds: z.number().positive().default(120),
      /** How long finished and expired calls (and their encrypted payloads) are kept, in hours. */
      keepCallsHours: z.number().positive().default(24),
      /** How long an enrollment token works by default, in minutes. */
      enrollMinutes: z.number().int().min(1).max(60).default(15),
      /** How long a background job waits for an agent's answer before leaving the call queued for its next pass. */
      backgroundWaitSeconds: z.number().min(0).max(60).default(5),
      /**
       * How long a finished call's answer waits for a repeat of the same operation to take it (a client retrying
       * after its broker died). A create's answer nobody took by then made an environment nobody knows: the
       * agent-calls job deletes it.
       */
      attachWindowSeconds: z.number().positive().default(600),
      /**
       * The longest a person's request waits inline for an agent's lifecycle call (create, pause, resume, delete,
       * move) before it answers 202 with the operation pending; the agent-calls job finishes it from the agent's
       * answer. Unset: the request waits for the answer (self-hosted brokers have no request limit). Keep it well
       * under a function's maximum duration.
       */
      inlineWaitSeconds: z.number().min(1).max(600).optional(),
      /**
       * Adaptive polling, for a control plane that runs as functions (hosted): an idle agent's poll is answered at
       * once and the agent polls again after this many seconds; with an agent signal store (the hosted profile's
       * S3), that answer comes without the database. Unset: polls are held up to pollWaitSeconds (self-hosted).
       */
      pollIdleSeconds: z.number().int().min(1).max(300).optional(),
      /** With adaptive polling: how long an agent stays hot (held polls, calls picked up at once) after a call is queued for it. */
      hotSeconds: z.number().int().min(1).max(3600).default(120),
    })
    .default({ pollWaitSeconds: 25, pollIntervalMs: 1000, offlineAfterSeconds: 90, callTtlSeconds: 3600, leaseSeconds: 120, keepCallsHours: 24, enrollMinutes: 15, backgroundWaitSeconds: 5, attachWindowSeconds: 600, hotSeconds: 120 }),
  userProviders: UserProviders.default({
    enabled: false,
    bundleImage: "ghcr.io/heknon/islet-bundle:0.1.0",
    gateway: { namespaceSelector: { "kubernetes.io/metadata.name": "islet" }, podSelector: { "app.kubernetes.io/name": "islet-gateway" } },
    allowInsecureTls: false,
    networkProfiles: {},
    brokerEgress: [],
    aws: { accessKeyIdEnv: "ISLET_AWS_ACCESS_KEY_ID", secretAccessKeyEnv: "ISLET_AWS_SECRET_ACCESS_KEY", sessionTokenEnv: "ISLET_AWS_SESSION_TOKEN", allowPrivate: [], endpoints: {} },
    hetzner: { endpoint: "https://api.hetzner.cloud/v1", allowPrivate: [], sshBin: "ssh" },
  }),
  /**
   * Where environment snapshots are stored when policy enables them (policy `snapshots`). The default is
   * `<dataDir>/snapshots`; S3 (or MinIO, Ceph RGW) suits several broker replicas. Credentials come from env vars.
   */
  snapshots: z
    .strictObject({
      store: z
        .discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("filesystem"), dir: z.string().optional() }),
          z.strictObject({
            kind: z.literal("s3"),
            endpoint: z.url(),
            region: z.string().default("us-east-1"),
            bucket: z.string().min(1),
            prefix: z.string().default("islet/snapshots/"),
            forcePathStyle: z.boolean().default(true),
            accessKeyIdEnv: z.string().default("AWS_ACCESS_KEY_ID"),
            secretAccessKeyEnv: z.string().default("AWS_SECRET_ACCESS_KEY"),
            sessionTokenEnv: z.string().default("AWS_SESSION_TOKEN"),
          }),
        ])
        .default({ kind: "filesystem" }),
      /**
       * Buckets people and orgs add for their own snapshots (POST /v1/stores, next.md section 9 "Snapshot stores").
       * Their endpoints, like a provider's bucket's, must be public addresses after DNS resolution unless they are
       * in `allowPrivate` (CIDRs like `10.20.0.0/16` for an object store inside your network).
       */
      stores: z
        .strictObject({
          enabled: z.boolean().default(true),
          allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
        })
        .default({ enabled: true, allowPrivate: [] }),
      /**
       * The hosted store (cloud mode only, billing.md): where snapshots go for owners without a bucket of their own,
       * within a quota per owner: `personal` for a person, `perSeat` times its members for an org. Without it, they
       * go to `store`. Self-hosted brokers have no hosted store: snapshots go to the operator's own.
       */
      hosted: z
        .strictObject({
          endpoint: z.url(),
          region: z.string().default("us-east-1"),
          bucket: z.string().min(1),
          prefix: z.string().default("islet/hosted/"),
          forcePathStyle: z.boolean().default(true),
          accessKeyIdEnv: z.string().default("HOSTED_SNAPSHOTS_ACCESS_KEY_ID"),
          secretAccessKeyEnv: z.string().default("HOSTED_SNAPSHOTS_SECRET_ACCESS_KEY"),
          sessionTokenEnv: z.string().default("HOSTED_SNAPSHOTS_SESSION_TOKEN"),
          quota: z.strictObject({ personal: z.string().default("1gb"), perSeat: z.string().default("25gb") }).default({ personal: "1gb", perSeat: "25gb" }),
        })
        .optional(),
    })
    .default({ store: { kind: "filesystem" }, stores: { enabled: true, allowPrivate: [] } }),
  /** Forges users connect accounts to; environments then get fresh tokens for them. */
  forges: z.array(ForgeConfig).default([]).refine((f) => new Set(f.map((x) => x.host)).size === f.length, "forge hosts must be unique"),
  /** The broker URL environments reach for their forge tokens; defaults to publicUrl. */
  environmentBrokerUrl: z.url().optional(),
  /**
   * The gateway URL environments relay their networks' connections through (next.md section 19), at its path
   * form (`/e/<envId>/control/`); defaults to gatewayUrl. Set it when environments reach the gateway at another
   * address than people do.
   */
  environmentGatewayUrl: z.url().optional(),
  /** The workload identity issuer URL (tokens' `iss`; clouds fetch its discovery document); defaults to publicUrl. */
  identityIssuer: z.url().optional(),
  /**
   * Where the workload identity issuer's signing key lives. Default: the broker's store (RS256, rotated). `kms`: an
   * asymmetric ECC_NIST_P256 SIGN_VERIFY key in AWS KMS, by ARN (ES256, signed by KMS; the private key never
   * leaves it). The broker's credentials for KMS come from the variables named here when they are set, and
   * otherwise from AWS's default chain (AWS_ACCESS_KEY_ID..., a web identity such as EKS IRSA, the instance
   * role); its calls go through the outbound guard, so a VPC endpoint's private address must be in `allowPrivate`.
   */
  identitySigning: z
    .strictObject({
      kms: z
        .strictObject({
          keyArn: z.string().regex(/^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[\w-]+$/, "expected a KMS key ARN like arn:aws:kms:eu-central-1:123456789012:key/<id>"),
          /** Keys that signed before keyArn (a rotation): their public halves stay in the JWKS so tokens they signed verify. */
          previousKeyArns: z.array(z.string().regex(/^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[\w-]+$/, "expected a KMS key ARN")).default([]),
          accessKeyIdEnv: z.string().default("ISLET_KMS_ACCESS_KEY_ID"),
          secretAccessKeyEnv: z.string().default("ISLET_KMS_SECRET_ACCESS_KEY"),
          sessionTokenEnv: z.string().default("ISLET_KMS_SESSION_TOKEN"),
          /** KMS's URL instead of the region's public one (a VPC endpoint). */
          endpoint: z.url().optional(),
          allowPrivate: z.array(z.string().refine((cidr) => isIP(cidr.split("/")[0] ?? "") > 0 && /^[^/]+(\/\d{1,3})?$/.test(cidr), "expected a CIDR like 10.0.0.0/8 or fd00::/8")).default([]),
        })
        .optional(),
    })
    .optional(),
  /** Base images the console's builder offers to everyone. */
  images: z.array(z.strictObject({ ref: z.string().min(1), label: z.string().min(1), description: z.string().optional(), defaultUser: z.string().optional() })).default([]),
  /**
   * Logs, traces and metrics. The broker's own traces and metric pushes go to OTEL_EXPORTER_OTLP_ENDPOINT
   * when it is set; nothing is sent otherwise.
   */
  telemetry: Telemetry.default({ metrics: {}, gaugeRefresh: "timer" }),
  /** `require`: a failing snapshot store makes /readyz fail. `report` (default): /readyz shows it, and stays ready. */
  readiness: z.strictObject({ snapshotStore: z.enum(["report", "require"]).default("report") }).default({ snapshotStore: "report" }),
  /**
   * The audit trail (who did what, with real user ids), written only to these sinks. Without `audit` (or
   * without `sinks`) it is the file `<dataDir>/audit.jsonl`, as before; `sinks: []` turns it off. It is
   * the operator's record, not telemetry: it never goes through the log or trace pipelines.
   */
  audit: z
    .strictObject({
      sinks: z
        .array(
          z.discriminatedUnion("kind", [
            /** JSON lines; `path` defaults to `<dataDir>/audit.jsonl`. */
            z.strictObject({ kind: z.literal("file"), path: z.string().optional() }),
            /** Each entry POSTed as JSON, with a bearer token from `tokenEnv` when set. */
            z.strictObject({ kind: z.literal("http"), url: z.url(), tokenEnv: z.string().optional() }),
            /** OTLP log records, to this endpoint only: never the telemetry collector by default. */
            z.strictObject({ kind: z.literal("otlp"), endpoint: z.url({ protocol: /^https?$/ }) }),
            /** The broker's own Postgres table: kept per owner for the `auditDays` each owner chooses (policy.retention). */
            z.strictObject({ kind: z.literal("postgres") }),
          ]),
        )
        .default([{ kind: "file" }]),
    })
    .default({ sinks: [{ kind: "file" }] }),
  /** The web console; `dir` defaults to apps/web/dist in this repository when it exists. */
  ui: z.strictObject({ dir: z.string().optional() }).default({}),
});
export type BrokerConfig = z.infer<typeof BrokerConfig>;

/** Where provider credentials may live: the setting, or the mode's default (cloud: on agents alone). */
export function custodyOf(config: Pick<BrokerConfig, "agents" | "mode">): "broker" | "agent-only" {
  return config.agents.custody ?? (config.mode === "cloud" ? "agent-only" : "broker");
}

export type AuthConfig = BrokerConfig["auth"];

/** The subset of a broker config the gateway needs, so a gateway-only file can stay small. */
export const GatewayFileConfig = z.object({
  publicUrl: z.url(),
  /** The gateway's own public address: a page there counts as the gateway's origin even behind a proxy that rewrites Host. */
  gatewayUrl: z.url().optional(),
  gatewaySecret: z.string().min(16),
  gatewayHostSuffix: z.string().optional(),
  gateway: GatewaySection.default({ listen: { host: "0.0.0.0", port: 8081 }, idleTimeoutMinutes: 60, activityIntervalSeconds: 30 }),
  /** Set the same hashKey as the broker's so the gateway's pseudonyms match it; without one the gateway warns at startup. */
  telemetry: z.object({ hashKey: z.string().min(16).optional(), metrics: MetricsListener }).default({ metrics: {} }),
});
export type GatewayFileConfig = z.infer<typeof GatewayFileConfig>;

export function readYaml(path: string): unknown {
  return parseYaml(readFileSync(path, "utf8"));
}

/** Load broker.yaml; relative paths resolve against the file's directory, and ISLET_DATABASE_URL / ISLET_ENCRYPTION_KEY / ISLET_GATEWAY_SECRET override the file. */
export function loadBrokerConfig(path: string, env: NodeJS.ProcessEnv = process.env): BrokerConfig {
  // ISLET_GATEWAY_SECRET stands in for gatewaySecret before validation, so a file without one (the Helm chart's,
  // whose secrets come from a Kubernetes Secret) still loads.
  const raw = readYaml(path);
  const file = env.ISLET_GATEWAY_SECRET && raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>), gatewaySecret: env.ISLET_GATEWAY_SECRET } : raw;
  const config = parseOrThrow(BrokerConfig, file, path);
  const base = dirname(resolve(path));
  const rel = (p: string | undefined) => (p === undefined ? undefined : resolve(base, p));
  const encryptionKey = env.ISLET_ENCRYPTION_KEY ? parseOrThrow(Base64Key, env.ISLET_ENCRYPTION_KEY, "ISLET_ENCRYPTION_KEY") : config.encryptionKey;
  const providers = env.ISLET_AUTH_PROVIDERS ? parseOrThrow(z.array(AuthProviderConfig), JSON.parse(env.ISLET_AUTH_PROVIDERS), "ISLET_AUTH_PROVIDERS") : config.auth.providers;
  // API tokens from a Secret (a JSON map, as auth.tokens), so broker.yaml can sit in a ConfigMap.
  const tokens = env.ISLET_AUTH_TOKENS ? parseOrThrow(StaticTokens, JSON.parse(env.ISLET_AUTH_TOKENS), "ISLET_AUTH_TOKENS") : config.auth.tokens;
  return {
    ...config,
    dataDir: resolve(base, config.dataDir),
    templates: rel(config.templates),
    ...(config.bundleManifest ? { bundleManifest: rel(config.bundleManifest) } : {}),
    policy: rel(config.policy),
    database: { ...config.database, url: env.ISLET_DATABASE_URL || config.database.url },
    audit: { sinks: config.audit.sinks.map((sink) => (sink.kind === "file" && sink.path ? { ...sink, path: resolve(base, sink.path) } : sink)) },
    ...(encryptionKey ? { encryptionKey } : {}),
    // A client secret file is read relative to broker.yaml, like every other path in it.
    auth: { ...config.auth, tokens, providers: providers.map((p) => (p.kind === "oidc" && p.clientSecretFile ? { ...p, clientSecretFile: resolve(base, p.clientSecretFile) } : p)) },
    ...(env.ISLET_MODE ? { mode: parseOrThrow(BrokerConfig.shape.mode, env.ISLET_MODE, "ISLET_MODE") } : {}),
    ui: { ...(config.ui.dir ? { dir: resolve(base, config.ui.dir) } : {}) },
    snapshots: config.snapshots.store.kind === "filesystem" && config.snapshots.store.dir ? { ...config.snapshots, store: { kind: "filesystem", dir: resolve(base, config.snapshots.store.dir) } } : config.snapshots,
  };
}

export function loadGatewayConfig(path: string): GatewayFileConfig {
  return parseOrThrow(GatewayFileConfig, readYaml(path), path);
}
