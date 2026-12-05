import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "bun:test";

/**
 * The leak guard: the repository is public, so no identifier of the owner's accounts is ever committed. The hosted
 * deployment (docs/operations/hosted.md) gets every one of them from the kit's variables at run time; the code,
 * docs and tests name made-up ones (`example-team`, `example.com`, AWS's documented account numbers).
 *
 * What it looks for, in every tracked or new file:
 * - Vercel project and team ids (`prj_…`, `team_…`), `*.vercel.app` hosts and `vercel.com/<team>` links that are
 *   not made-up examples;
 * - AWS ARNs and account numbers other than AWS's documentation examples and the public image owners;
 * - S3 bucket names: in bucket URLs (virtual-hosted and path-style), `s3://` URIs, S3 ARNs and `S3_BUCKET` values;
 * - Neon endpoint hosts (`ep-…`) and project ids (two words and eight digits, "neon" on the line or not), Google
 *   OAuth client ids (`….apps.googleusercontent.com`);
 * - AWS access key ids (`AKIA…`, `ASIA…`) and GitHub tokens (`ghp_…`, `gho_…`, `github_pat_…`), other than examples;
 * - a hostname in a URL, or quoted as a domain, host or origin value, on the public internet (a real top-level
 *   domain) and not a public service's or a made-up one (`DOMAINS`): your own domains are named nowhere;
 * - outside tests and fakes, a quoted bucket name (`bucket: "…"`, `const bucket = "…"`);
 * and in docs, config and workflows (Markdown, YAML, JSON, TOML, env files, everything under docs/ and .github/):
 * - a hostname in prose (`acme.dev/console`), outside inline code, and any domain, host or origin value;
 * - in YAML and env files, a bucket key's value (`bucket: …`);
 * - in YAML, env and Markdown files, a long random-looking assigned value: a secret.
 * And, when ISLET_ACCOUNT_DENYLIST is set (comma-separated, on the owner's machine or as a CI secret), each of
 * those strings anywhere, as a whole word, however short.
 */
const ROOT = resolve(import.meta.dir, "..");

/** AWS's documentation account numbers, zero-filled test ones, and Canonical's public AMI owner. */
const FAKE_ACCOUNTS = new Set(["123456789012", "111122223333", "444455556666", "000000000000", "000000000001", "000000000002", "099720109477"]);
/** Bucket names the tests and docs use as examples (and any with "example" in it). */
const FAKE_BUCKETS = new Set(["bucket", "examplebucket", "snaps", "islet", "doc", "islet-snapshots"]);
const fakeBucket = (name: string) => FAKE_BUCKETS.has(name) || name.includes("example") || name.startsWith("my-") || /[…*$<{]|\.\.\./.test(name) || name.endsWith("-");

/**
 * Domains a hostname in docs or config may be under: public services the docs link to or configure, and the
 * reserved or made-up ones examples use. Anything else is someone's own domain.
 */
const DOMAINS = [
  // Reserved and made-up.
  "example.com", "example.org", "example.net", "example", "test", "invalid", "localhost", "local", "internal", "corp",
  // Public services.
  "github.com", "githubusercontent.com", "gitlab.com", "vercel.com", "vercel.app", "vercel.sh", "neon.tech", "neon.com", "amazonaws.com", "amazon.com",
  "google.com", "googleapis.com", "googleusercontent.com", "gcr.io", "ghcr.io", "docker.io", "docker.com", "quay.io", "k8s.io", "kubernetes.io",
  "shields.io", "paddle.com", "europa.eu", "astral.sh", "bun.com", "bun.sh", "apple.com", "ceph.com", "boat.dev", "w3.org", "json-schema.org",
  "npmjs.org", "npmjs.com", "pypi.org", "nodejs.org", "golang.org", "go.dev", "terraform.io", "hashicorp.com", "opentelemetry.io",
  "hetzner.cloud", "hetzner.com", "your-objectstorage.com", "microsoft.com", "microsoftonline.com", "openshift.io", "nvidia.com", "nvcr.io",
  "rancher.io", "pytorch.org", "fly.io", "apache.org", "duke.edu", "openssh.com", "opencode.ai", "anthropic.com", "claude.ai", "cloudflare.com", "letsencrypt.org", "sigstore.dev",
  "schemastore.org", "coreos.com", "external-secrets.io", "cloudnative-pg.io", "min.io", "containers.dev", "mozilla.org", "ietf.org", "jsdelivr.net", "unpkg.com", "fonts.googleapis.com", "debian.org", "ubuntu.com",
];
const publicHost = (host: string) => DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));

/** `vercel.com/<first segment>` that is Vercel's own page, not a team. */
const VERCEL_PAGES = new Set(["docs", "new", "dashboard", "account", "guides", "pricing", "templates", "marketplace", "integrations", "changelog", "blog", "legal", "support", "login", "signup", "cli", "kb", "help", "home", "solutions", "enterprise", "contact", "security", "abuse", "download", "design", "geist", "fonts", "ai", "v0", "oss", "teams", "api", "example-team", "other-team", "your-team", "_"]);

/** Docs, config and workflows: where a hostname or a secret value would be someone's own. */
const configFile = (file: string) => /\.(md|mdx|ya?ml|json|toml)$|(^|\/)\.env|^\.github\/|^docs\//.test(file) && !/(^|\/)(bun\.lock|package-lock\.json)$|^docs\/api\/openapi\.json$/.test(file);
const secretsFile = (file: string) => /\.ya?ml$|\.mdx?$|(^|\/)\.env[^/]*$/.test(file);
/** A hostname under one of these is on the public internet; any other ending (`.lab`, `.lan`, `.svc`, `.islet`) is a made-up or internal name. */
const REAL_TLDS = new Set(["com", "net", "org", "io", "dev", "app", "co", "ai", "cloud", "tech", "xyz", "me", "eu", "de", "uk", "us", "info", "biz", "site", "online", "so", "gg", "ly", "fm", "tv", "to", "ca", "au", "ch", "nl", "fr", "es", "it", "se", "no", "fi", "dk", "pl", "at", "be", "jp", "page", "systems", "software", "digital", "studio", "services", "work", "team", "host", "space", "codes", "engineering", "edu", "gov", "mil", "int", "run", "tools", "sh"]);
/** Test doubles: tests, fake or mock services, fixtures. Bucket names in code are looked for outside these. */
const testDouble = (file: string) => /\.test\.tsx?$|(^|\/)(test-fixtures\/|testing\.ts$|fake-|mock-)/.test(file);
/** Inside an inline code span on its line: a dotted name there is a key, label or verb (`islet.dev/disk`, `control.run`). */
const inCode = (match: RegExpExecArray, line: string) => (line.slice(0, match.index).split("`").length - 1) % 2 === 1;
const yamlOrEnv = (file: string) => /\.ya?ml$|(^|\/)\.env[^/]*$/.test(file);
/** Top-level domains a bare hostname in prose ends with (file extensions such as .md, .ts, .sh, .js are not here). */
const TLDS = "com|net|org|io|dev|app|co|ai|cloud|tech|xyz|me|eu|de|uk|us|info|biz|site|online|so|gg|ly|fm|tv|to|ca|au|ch|nl|fr|es|it|se|no|fi|dk|pl|at|be|jp|page|systems|software|digital|studio|services|work|team|host|space|codes|engineering";

/** A value that looks generated: long, of a key's alphabet, mixing cases and digits, not a placeholder. */
function randomLooking(value: string): boolean {
  if (value.length < 24 || !/^[A-Za-z0-9+/=_-]+$/.test(value)) return false;
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (/^(?:[A-Za-z]+_)+[A-Z]+$|(.)\1{5,}|0123456789|abcdef/i.test(value)) return false;
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) entropy -= (n / value.length) * Math.log2(n / value.length);
  return entropy >= 3.5;
}

const files = (): string[] => {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((path) => path && !/(^|\/)bun\.lock$|\.(png|jpe?g|gif|ico|webp|woff2?|ttf|cast|gz|zip)$/.test(path));
};

interface Finding {
  file: string;
  line: number;
  what: string;
  text: string;
}

interface Rule {
  what: string;
  pattern: RegExp;
  /** The group that holds the value checked (default the whole match). */
  group?: number;
  allowed?: (value: string, match: RegExpExecArray, line: string) => boolean;
  /** Only in files this says yes to. */
  only?: (file: string) => boolean;
}

const HOST = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+";
const hostAllowed = (host: string) => {
  const name = host.toLowerCase().replace(/\.$/, "");
  return !name.includes(".") || /^[0-9.]+$/.test(name) || publicHost(name) || !REAL_TLDS.has(name.split(".").at(-1)!);
};

const RULES: Rule[] = [
  { what: "a Vercel project or team id", pattern: /\b(?:prj|team)_[A-Za-z0-9]{16,}\b/g },
  { what: "a vercel.app host that is not a made-up example", pattern: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app\b/g, allowed: (v) => /(?:^|[-.])(?:example|other|your)-team\.vercel\.app$/.test(v) || /^(?:[a-z0-9-]+\.)?(?:example|your-app|islet-example)\.vercel\.app$/.test(v) },
  { what: "a Vercel team in a vercel.com link", pattern: /\bvercel\.com\/([A-Za-z0-9_-]+)(?=\/[A-Za-z0-9_-]|[\s)"'`>]|$)/g, group: 1, allowed: (v) => VERCEL_PAGES.has(v.toLowerCase()) },
  { what: "an AWS account number in an ARN", pattern: /\barn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}):/g, group: 1, allowed: (v) => FAKE_ACCOUNTS.has(v) },
  { what: "an S3 bucket in an ARN", pattern: /\barn:aws[a-z-]*:s3:::([a-z0-9][a-z0-9.*$<{…-]*)/g, group: 1, allowed: fakeBucket },
  { what: "an S3 bucket URL", pattern: /\b([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\.s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com\b/g, group: 1, allowed: fakeBucket },
  { what: "an S3 bucket in a path-style URL", pattern: /(?<![a-z0-9.-])s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?=[/?\s"'`)]|$)/g, group: 1, allowed: fakeBucket },
  { what: "an S3 bucket in an s3:// URI", pattern: /\bs3:\/\/([a-z0-9][a-z0-9.…$<{*-]*)/g, group: 1, allowed: fakeBucket },
  { what: "an S3_BUCKET value", pattern: /\bS3_BUCKET["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\b/g, group: 1, allowed: fakeBucket },
  { what: "a Neon endpoint host", pattern: /\bep-[a-z0-9]+-[a-z0-9-]+\.[a-z0-9.-]*neon\.tech\b/g },
  { what: "a Neon project id", pattern: /(?:console\.neon\.tech\/app\/projects\/|\bNEON_PROJECT_ID["']?\s*[:=]\s*["']?|\bneon[ _-]?project(?:[ _-]?id)?["']?\s*[:=]\s*["']?)([a-z]+-[a-z]+-\d{5,})\b/gi, group: 1 },
  { what: "a Neon project id", pattern: /(?<!\b(?:ep|br)-)\b[a-z]+-[a-z]+-\d{6,7}\b/g, allowed: (_v, _m, line) => !/neon/i.test(line) },
  // Neon's project ids are two words and eight digits: one is someone's project wherever it is, "neon" on the line or not.
  { what: "a Neon project id", pattern: /(?<!\b(?:ep|br)-)\b[a-z]{3,}-[a-z]{3,}-\d{8}\b/g, allowed: (v) => /^(?:static|token|test|example|fake)-|-(?:token|test|example|fake)-/.test(v) },
  // AWS's documented example key, and test keys spelled as such (zeros, FAKE, TEST, WRONG...).
  { what: "an AWS access key id", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{15,17}\b/g, allowed: (v) => /EXAMPLE|0000|FAKE|TEST|WRONG|KEY|ROLE|IRSA/.test(v.slice(4)) },
  { what: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g, allowed: (v) => /x{8,}|X{8,}|0{8,}/.test(v) },
  { what: "an S3 bucket name", pattern: /\b[A-Za-z_]*bucket(?:_?name)?["']?\s*[:=]\s*["'`]([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])["'`]/gi, group: 1, allowed: fakeBucket, only: (file) => !testDouble(file) },
  { what: "an S3 bucket name", pattern: /^\s*-?\s*[A-Za-z_]*bucket[A-Za-z_]*\s*[:=]\s*([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\s*(?:#.*)?$/gi, group: 1, allowed: fakeBucket, only: yamlOrEnv },
  { what: "a Google OAuth client id", pattern: /\b\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com\b/g },
  { what: "a hostname of your own", pattern: new RegExp(`[a-z][a-z0-9+.-]*:\\/\\/(?:[^@/\\s]*@)?(${HOST})`, "gi"), group: 1, allowed: hostAllowed },
  { what: "a hostname of your own", pattern: new RegExp(`\\b(?:domains?|hostname|host|origin|APP_URL|AUTH_URL|ISLET_PREVIEW_ORIGINS)["']?\\s*[:=]\\s*["'\`](?:https?:\\/\\/)?(${HOST})["'\`/]`, "gi"), group: 1, allowed: hostAllowed },
  { what: "a hostname of your own", pattern: new RegExp(`(?<![\\w@./:-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS}))(?=[/:\\s,;)\\]'"\`]|\\.(?:\\s|$)|$)`, "gi"), group: 1, allowed: (v, m, line) => hostAllowed(v) || inCode(m, line), only: configFile },
  { what: "a hostname of your own", pattern: new RegExp(`\\b(?:domains?|hostname|host|origin|APP_URL|AUTH_URL|ISLET_PREVIEW_ORIGINS)["']?\\s*[:=][\\s"'\\[]*(?:https?:\\/\\/)?(${HOST})`, "gi"), group: 1, allowed: hostAllowed, only: configFile },
  { what: "a secret-looking value", pattern: /^\s*(?:export\s+)?[A-Za-z0-9_.-]+\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{24,})["']?\s*(?:#.*)?$/g, group: 1, allowed: (v) => !randomLooking(v), only: secretsFile },
];

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scan(text: string, file: string, denylist: readonly string[] = []): Finding[] {
  const findings: Finding[] = [];
  const rules = RULES.filter((rule) => !rule.only || rule.only(file));
  // Each value as a whole word, in any case: a short one (a team slug) does not match inside a longer word.
  const denied = denylist.map((value) => new RegExp(`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`, "i"));
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const rule of rules) {
      rule.pattern.lastIndex = 0;
      for (let m = rule.pattern.exec(line); m; m = rule.pattern.exec(line)) {
        const value = m[rule.group ?? 0] ?? m[0];
        if (!rule.allowed?.(value, m, line) && !findings.some((f) => f.line === i + 1 && f.what === rule.what && f.text === value)) findings.push({ file, line: i + 1, what: rule.what, text: value });
        if (m[0] === "") rule.pattern.lastIndex++;
      }
    }
    if (denied.some((pattern) => pattern.test(line))) findings.push({ file, line: i + 1, what: "a value on ISLET_ACCOUNT_DENYLIST", text: "(denylisted)" });
  });
  return findings;
}

/** ISLET_ACCOUNT_DENYLIST's values: any length from two characters, since a team slug can be short. */
export const denylistOf = (raw: string | undefined): string[] => (raw ?? "").split(",").map((v) => v.trim()).filter((v) => v.length >= 2);

describe("the leak guard", () => {
  it("finds no identifier of anyone's accounts in the repository", () => {
    const denylist = denylistOf(process.env.ISLET_ACCOUNT_DENYLIST);
    const findings: Finding[] = [];
    for (const file of files()) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, file), "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      // This file names the patterns, not values.
      if (file === "deploy/account-ids.test.ts") continue;
      findings.push(...scan(text, file, denylist));
    }
    expect(findings.map((f) => `${f.file}:${f.line}: ${f.what}: ${f.text}`)).toEqual([]);
  });

  it("catches what it is for, and lets the made-up examples through", () => {
    const real = [
      `team_${"A".repeat(24)}`,
      `prj_${"b1".repeat(14)}`,
      "https://islet-git-dev-acme.vercel.app",
      `arn:aws:iam::${"9".repeat(12)}:role/islet`,
      "ep-cool-darkness-123456.eu-central-1.aws.neon.tech",
      `1234567890-${"a".repeat(32)}.apps.googleusercontent.com`,
      "https://acme-islet-snapshots.s3.eu-central-1.amazonaws.com/x",
    ];
    for (const value of real) expect(scan(value, "x").map((f) => f.what)).toHaveLength(1);
    const examples = ["https://islet-git-dev-example-team.vercel.app", "arn:aws:iam::123456789012:role/islet", "https://examplebucket.s3.amazonaws.com/x", "AUTH_GOOGLE_ID"];
    for (const value of examples) expect(scan(value, "x")).toEqual([]);
    expect(scan("owner-secret-host.example", "x", ["owner-secret-host"])).toHaveLength(1);
  });
});

describe("the leak guard's mutation run (review S6)", () => {
  // Each line plants one identifier of a made-up owner ("acme"); each must be found, in the kind of file it is in.
  // Before this round only the ARN, the Neon endpoint and the Google client id were.
  const planted: [file: string, line: string, what: string][] = [
    ["docs/plant.md", "Open https://islet.acme-corp.io/console to sign in.", "a hostname of your own"],
    ["docs/plant.md", "Set APP_URL=https://control.acme.dev in production.", "a hostname of your own"],
    ["vercel.json", '{ "domains": ["islet.acme.dev"] }', "a hostname of your own"],
    [".github/workflows/deploy.yml", "      url: https://islet.acme.dev", "a hostname of your own"],
    ["docs/plant.md", "Snapshots go to s3://acme-islet-prod/snapshots/.", "an S3 bucket in an s3:// URI"],
    ["docs/plant.md", "The role may write arn:aws:s3:::acme-islet-prod/* only.", "an S3 bucket in an ARN"],
    ["docs/plant.md", "See https://s3.eu-central-1.amazonaws.com/acme-islet-prod/islet/idle.json", "an S3 bucket in a path-style URL"],
    ["docs/plant.md", "https://acme-islet-prod.s3.eu-central-1.amazonaws.com/x", "an S3 bucket URL"],
    [".env.production", "S3_BUCKET=acme-islet-prod", "an S3_BUCKET value"],
    ["docs/plant.md", "arn:aws:iam::987654321098:role/islet", "an AWS account number in an ARN"],
    ["docs/plant.md", "The database is https://console.neon.tech/app/projects/wild-sun-28456102 (Neon).", "a Neon project id"],
    ["docs/plant.md", "Neon project: polished-glade-91234567", "a Neon project id"],
    ["docs/plant.md", "ep-cool-darkness-123456-pooler.eu-central-1.aws.neon.tech", "a Neon endpoint host"],
    ["docs/plant.md", "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com", "a Google OAuth client id"],
    ["docs/plant.md", "Logs: https://vercel.com/acme-labs/islet/logs", "a Vercel team in a vercel.com link"],
    ["docs/plant.md", "Preview: https://islet-git-dev-acme-labs.vercel.app", "a vercel.app host that is not a made-up example"],
    ["docs/plant.md", `team_${"Q".repeat(24)}`, "a Vercel project or team id"],
    [".github/workflows/deploy.yml", "      AUTH_SECRET: kQ3vZ8pLx2NwR7tYb5Hc9JmD4sFgA1eU", "a secret-looking value"],
    [".env.production", "CRON_SECRET=Zt7Qp2Lm9Xw4Rk8Vb3Nc6Hy1Jd5Fs0Ga", "a secret-looking value"],
    // The second review's plants: every one was missed.
    ["test/vercel.e2e.test.ts", `const APP_URL = "https://islet.acme-corp.dev";`, "a hostname of your own"],
    ["deploy/vercel/post-deploy.ts", `await fetch("https://console.acme-corp.dev/healthz");`, "a hostname of your own"],
    ["apps/broker/src/hosted/x.ts", `const key = "AKIAQXYZ7WJ3EXAMPLF";`, "an AWS access key id"],
    ["docs/operations/hosted.md", "AUTH_SECRET=q8Zr2LkP0vXy7TbN4mWc9sHd3fGj6aQe", "a secret-looking value"],
    ["docs/operations/hosted.md", "Use the access key AKIAQXYZ7WJ3K5M2N8PR for the role.", "an AWS access key id"],
    ["deploy/neon.ts", `const projectId = "cool-wind-12345678";`, "a Neon project id"],
    ["infra/kit.yaml", "bucket: acme-islet-prod-snapshots", "an S3 bucket name"],
    ["apps/broker/src/hosted/y.ts", `const bucket = "acme-islet-prod-snapshots";`, "an S3 bucket name"],
    ["apps/broker/src/hosted/z.ts", `const token = "ghp_4fZ8kQ2mN7vR1xT9bW3cY6dH0jL5sP8aE2uG";`, "a GitHub token"],
    ["docs/x.md", "Sign in at acme-corp.dev/console.", "a hostname of your own"],
    ["apps/broker/src/hosted/w.ts", `const pat = "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345";`, "a GitHub token"],
  ];
  for (const [file, line, what] of planted) {
    it(`finds ${what} in ${file}: ${line.trim().slice(0, 60)}`, () => {
      expect(scan(line, file).map((f) => f.what)).toContain(what);
    });
  }

  it("lets the examples, public services and placeholders through", () => {
    const fine: [string, string][] = [
      ["docs/plant.md", "Open https://islet.example.com and https://github.com/owner/repo."],
      ["docs/plant.md", "APP_URL=https://dev.example.test, https://login.acme.example, http://localhost:3000"],
      ["docs/plant.md", "https://vercel.com/docs/functions and https://vercel.com/example-team/islet"],
      ["docs/plant.md", "s3://islet-snapshots-…/ and arn:aws:s3:::<bucket>/*"],
      [".env.example", "S3_BUCKET="],
      [".github/workflows/deploy.yml", "      AUTH_SECRET: ${{ secrets.AUTH_SECRET }}"],
      [".env.example", "ISLET_ENCRYPTION_SECRET=change-me-0123456789abcdef0123"],
      ["apps/x.ts", "const url = `https://${host}`; logger.info(islet.environments.run)"],
    ];
    for (const [file, line] of fine) expect(scan(line, file)).toEqual([]);
  });

  it("takes short denylist values, as whole words in any case", () => {
    expect(denylistOf("acme, ab, x")).toEqual(["acme", "ab"]);
    expect(scan("deployed by the ACME team", "x", ["acme"])).toHaveLength(1);
    expect(scan("https://islet-git-dev-acme.example.test", "x", ["acme"])).toHaveLength(1);
    expect(scan("the acmeco and placemat words", "x", ["acme"])).toEqual([]);
  });
});
