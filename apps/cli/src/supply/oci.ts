import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { IsletError } from "@islet/protocol";
import { registerSecret } from "@islet/telemetry";
import { sha256Bytes } from "./exec.ts";
import { Descriptor, parseImageRef } from "./manifest.ts";

export const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
export const isManifestType = (mediaType: string) => MANIFEST_TYPES.includes(mediaType);

const ManifestBody = z.looseObject({
  mediaType: z.string().optional(),
  manifests: z.array(Descriptor).optional(),
  config: Descriptor.optional(),
  layers: z.array(Descriptor).optional(),
  blobs: z.array(Descriptor).optional(),
});

/** Children of a manifest: nested manifests (of an index) and plain blobs (config, layers). */
export function children(bytes: Uint8Array): { mediaType: string | undefined; manifests: Descriptor[]; blobs: Descriptor[] } {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new IsletError("invalid_spec", "manifest is not JSON");
  }
  const parsed = ManifestBody.safeParse(value);
  if (!parsed.success) throw new IsletError("invalid_spec", "manifest has invalid descriptors");
  const m = parsed.data;
  return { mediaType: m.mediaType, manifests: m.manifests ?? [], blobs: [...(m.config ? [m.config] : []), ...(m.layers ?? []), ...(m.blobs ?? [])] };
}

export const hexOf = (digest: string) => digest.slice("sha256:".length);

/** A file's sha256, read in chunks: a layer of any size never sits in memory whole. */
export function sha256FileSync(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(CHUNK_READ);
  const fd = openSync(path, "r");
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0; ) hash.update(buffer.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}
const CHUNK_READ = 4 << 20;

/**
 * Walk the content graph from `digest` through `path`, which gives the file holding a digest's content or undefined.
 * Manifests are read (they are small); blobs are only hashed, in chunks. Every file must hash to its digest. With
 * `allowMissing`, absent children are skipped (an image saved for one platform omits the others); otherwise they
 * are an error.
 */
export function walkGraph(digest: string, path: (digest: string) => string | undefined, allowMissing: boolean): Set<string> {
  const reached = new Set<string>();
  const visit = (d: string, isManifest: boolean, required: boolean) => {
    if (reached.has(d)) return;
    const file = path(d);
    if (!file || !existsSync(file)) {
      if (required) throw new IsletError("invalid_spec", `content ${d} is missing`);
      return;
    }
    const bytes = isManifest ? readFileSync(file) : undefined;
    if (`sha256:${bytes ? sha256Bytes(bytes) : sha256FileSync(file)}` !== d) throw new IsletError("invalid_spec", `content ${d} does not match its digest`);
    reached.add(d);
    if (!bytes) return;
    const { manifests, blobs } = children(bytes);
    for (const child of manifests) visit(child.digest, true, !allowMissing);
    for (const child of blobs) visit(child.digest, isManifestType(child.mediaType), !allowMissing);
  };
  visit(digest, true, true);
  return reached;
}

/**
 * A manifest's bytes, or a blob's: in memory (a manifest, a chart), or a Blob, such as Bun.file(path), read a chunk at
 * a time when pushed.
 */
export type Content = Uint8Array | Blob;
/** The content stored at `path`: a manifest read into memory, anything else left on disk. */
export const contentAt = (path: string, mediaType: string): Content => (isManifestType(mediaType) ? new Uint8Array(readFileSync(path)) : Bun.file(path));
const bytesOf = async (content: Content): Promise<Uint8Array> => (content instanceof Uint8Array ? content : new Uint8Array(await content.arrayBuffer()));

/** Blob uploads larger than this go in PATCH chunks of this size (the distribution spec's chunked upload). */
export const UPLOAD_CHUNK = 16 << 20;

/** What to do about a registry that wants credentials none were found for (registryCredentials says where they come from). */
const HINT =
  "for the registry a command pushes to, set ISLET_REGISTRY_USERNAME and ISLET_REGISTRY_PASSWORD; for any registry, an auths entry in ~/.docker/config.json (docker login without a credential helper) is read";

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/;

/** Split `host[:port]/repo/path` into registry host and repository. Docker Hub names map to registry-1.docker.io. */
export function splitRepository(repository: string): { host: string; repo: string } {
  const slash = repository.indexOf("/");
  const first = slash === -1 ? "" : repository.slice(0, slash);
  if (first && (first.includes(".") || first.includes(":") || first === "localhost")) {
    return { host: first === "docker.io" ? "registry-1.docker.io" : first, repo: repository.slice(slash + 1) };
  }
  return { host: "registry-1.docker.io", repo: slash === -1 ? `library/${repository}` : repository };
}

const Challenge = /^Bearer\s+(.*)$/i;

export interface RegistryCredentials {
  username: string;
  password: string;
}

/**
 * Credentials for `host`: an entry in Docker's config.json (`$DOCKER_CONFIG/config.json`, else
 * `~/.docker/config.json`, its `auths` only: credential helpers are not run), or, for the one registry a command
 * names as its destination (`destination`), ISLET_REGISTRY_USERNAME and ISLET_REGISTRY_PASSWORD. The variables
 * never go to another registry, so a mirror's source never sees the inside registry's password. Every value found
 * is registered as a secret, so the redaction removes it from anything logged.
 */
export function registryCredentials(host: string, env: Record<string, string | undefined>, destination?: string): RegistryCredentials | undefined {
  const found = (() => {
    if (destination && host === destination && env.ISLET_REGISTRY_USERNAME && env.ISLET_REGISTRY_PASSWORD) return { username: env.ISLET_REGISTRY_USERNAME, password: env.ISLET_REGISTRY_PASSWORD };
    const file = join(env.DOCKER_CONFIG ?? join(env.HOME ?? homedir(), ".docker"), "config.json");
    if (!existsSync(file)) return undefined;
    try {
      const auths = (JSON.parse(readFileSync(file, "utf8")) as { auths?: Record<string, { auth?: string; username?: string; password?: string }> }).auths ?? {};
      const names = host === "registry-1.docker.io" ? ["https://index.docker.io/v1/", "docker.io", "index.docker.io", host] : [host, `https://${host}`, `http://${host}`];
      const entry = names.map((name) => auths[name]).find(Boolean);
      if (!entry) return undefined;
      if (entry.username && entry.password) return { username: entry.username, password: entry.password };
      if (!entry.auth) return undefined;
      const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      return colon > 0 ? { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) } : undefined;
    } catch {
      return undefined;
    }
  })();
  if (found) registerSecret(found.password);
  return found;
}

function parseChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) out[match[1]!] = match[2]!;
  return out;
}

export interface RegistryOptions {
  plainHttp?: boolean;
  /** Basic credentials, for a registry that asks for them and for a bearer token service; anonymous without. */
  credentials?: RegistryCredentials;
  /**
   * Waits before each retry of a GET or HEAD that a registry answered with 429, 502, 503 or 504 (a rate limit or a
   * busy upstream); a Retry-After of up to a minute replaces the wait. The default retries seven times over about two
   * minutes, since a mirror that fetches from its upstream can be limited per minute (mirror.gcr.io is).
   */
  retryDelaysMs?: readonly number[];
}

/** Answers worth retrying: rate limits and an upstream that is busy or away. */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 32000, 64000];

/** A minimal OCI distribution client: anonymous or basic auth, bearer tokens, chunked blob uploads, retried reads. */
export class Registry {
  readonly host: string;
  private readonly base: string;
  private readonly tokens = new Map<string, string>();
  private readonly credentials: RegistryCredentials | undefined;
  private basic = false;
  private readonly retryDelaysMs: readonly number[];

  constructor(host: string, options: RegistryOptions = {}) {
    this.host = host;
    this.base = `${options.plainHttp || LOCAL.test(host) ? "http" : "https"}://${host}`;
    this.credentials = options.credentials;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  private basicHeader(): string | undefined {
    return this.credentials ? `Basic ${Buffer.from(`${this.credentials.username}:${this.credentials.password}`).toString("base64")}` : undefined;
  }

  private async request(repo: string, push: boolean, path: string, init: RequestInit = {}): Promise<Response> {
    const scope = `repository:${repo}:${push ? "pull,push" : "pull"}`;
    const once = () => {
      const token = this.tokens.get(scope);
      const headers = new Headers(init.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      else if (this.basic && this.basicHeader()) headers.set("authorization", this.basicHeader()!);
      return fetch(path.startsWith("http") ? path : `${this.base}${path}`, { ...init, headers, redirect: "follow" }).catch((error: unknown) => {
        throw new IsletError("backend_unavailable", `cannot reach registry ${this.host}: ${error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)}`);
      });
    };
    // Only reads are retried: their requests carry no body that a first attempt has used up.
    const idempotent = !init.method || init.method === "GET" || init.method === "HEAD";
    const send = async () => {
      let response = await once();
      for (const delay of idempotent ? this.retryDelaysMs : []) {
        if (!RETRY_STATUS.has(response.status)) break;
        const after = Number(response.headers.get("retry-after"));
        await response.body?.cancel();
        await Bun.sleep(Number.isFinite(after) && after > 0 && after <= 60 ? after * 1000 : delay);
        response = await once();
      }
      return response;
    };
    let response = await send();
    const header = response.headers.get("www-authenticate") ?? "";
    const challenge = Challenge.exec(header);
    if (response.status === 401 && /^Basic\b/i.test(header) && !this.basic) {
      if (!this.credentials) throw new IsletError("unauthorized", `registry ${this.host} asks for a user name and password: ${HINT}`);
      await response.body?.cancel();
      this.basic = true;
      return send();
    }
    if (response.status === 401 && challenge && !this.tokens.has(scope)) {
      await response.body?.cancel();
      const params = parseChallenge(challenge[1]!);
      if (!params.realm) throw new IsletError("unauthorized", `registry ${this.host} sent an auth challenge without a realm`);
      const url = new URL(params.realm);
      if (params.service) url.searchParams.set("service", params.service);
      url.searchParams.set("scope", scope);
      const authorization = this.basicHeader();
      const tokenResponse = await fetch(url, authorization ? { headers: { authorization } } : {}).catch(() => undefined);
      const body = z.object({ token: z.string().optional(), access_token: z.string().optional() }).safeParse(await tokenResponse?.json().catch(() => ({})));
      const token = body.success ? (body.data.token ?? body.data.access_token) : undefined;
      if (!tokenResponse?.ok || !token) throw new IsletError("unauthorized", `registry ${this.host} refused ${this.credentials ? "a token for these credentials" : `an anonymous token`} for ${scope}${this.credentials ? "" : `: ${HINT}`}`);
      registerSecret(token);
      this.tokens.set(scope, token);
      response = await send();
    }
    return response;
  }

  private async expectOk(response: Response, what: string): Promise<Response> {
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    const code = response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : response.status === 404 ? "not_found" : "backend_unavailable";
    const hint = response.status === 401 || response.status === 403 ? (this.credentials ? ": the registry refused these credentials, or they lack access to this repository" : `: no credentials were sent; ${HINT}`) : "";
    throw new IsletError(code, `${what} on ${this.host}: HTTP ${response.status} ${text.slice(0, 200)}`.trim() + hint);
  }

  async getManifest(repo: string, digest: string): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const response = await this.expectOk(
      await this.request(repo, false, `/v2/${repo}/manifests/${digest}`, { headers: { accept: MANIFEST_TYPES.join(", ") } }),
      `fetching manifest ${repo}@${digest}`,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const mediaType = children(bytes).mediaType ?? response.headers.get("content-type") ?? MANIFEST_TYPES[0]!;
    return { bytes, mediaType };
  }

  async getBlob(repo: string, digest: string): Promise<Uint8Array> {
    const response = await this.expectOk(await this.request(repo, false, `/v2/${repo}/blobs/${digest}`), `fetching blob ${repo}@${digest}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** A blob written to `path` as it arrives, hashed on the way: never whole in memory. Refused if it does not match. */
  async getBlobToFile(repo: string, digest: string, path: string): Promise<void> {
    const response = await this.expectOk(await this.request(repo, false, `/v2/${repo}/blobs/${digest}`), `fetching blob ${repo}@${digest}`);
    const partial = `${path}.partial`;
    const hash = createHash("sha256");
    const fd = openSync(partial, "w");
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          hash.update(chunk);
          for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
        }
      }
    } catch (error) {
      rmSync(partial, { force: true });
      throw new IsletError("backend_unavailable", `fetching blob ${repo}@${digest} from ${this.host}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      closeSync(fd);
    }
    if (`sha256:${hash.digest("hex")}` !== digest) {
      rmSync(partial, { force: true });
      throw new IsletError("invalid_spec", `blob ${digest} does not match its digest`);
    }
    renameSync(partial, path);
  }

  /**
   * Upload a blob unless the registry has it. Content up to UPLOAD_CHUNK goes in one PUT; larger content in PATCH
   * chunks of UPLOAD_CHUNK, each read from its Blob when sent, then a closing PUT with the digest.
   */
  async putBlob(repo: string, digest: string, content: Content): Promise<void> {
    const head = await this.request(repo, true, `/v2/${repo}/blobs/${digest}`, { method: "HEAD" });
    if (head.ok) return;
    const started = await this.expectOk(await this.request(repo, true, `/v2/${repo}/blobs/uploads/`, { method: "POST" }), `starting upload to ${repo}`);
    await started.body?.cancel();
    let location = started.headers.get("location");
    if (!location) throw new IsletError("backend_unavailable", `registry ${this.host} returned no upload location`);
    const size = content instanceof Uint8Array ? content.length : content.size;
    let body: Content | undefined = content;
    if (size > UPLOAD_CHUNK) {
      for (let at = 0; at < size; at += UPLOAD_CHUNK) {
        const end = Math.min(size, at + UPLOAD_CHUNK);
        const chunk = content instanceof Uint8Array ? content.subarray(at, end) : content.slice(at, end);
        const url = new URL(location, `${this.base}/`).toString();
        const patch = await this.request(repo, true, url, { method: "PATCH", headers: { "content-type": "application/octet-stream", "content-range": `${at}-${end - 1}` }, body: chunk });
        await (await this.expectOk(patch, `uploading ${digest} to ${repo} (bytes ${at}-${end - 1})`)).body?.cancel();
        location = patch.headers.get("location") ?? location;
      }
      body = undefined;
    }
    const url = new URL(location, `${this.base}/`);
    url.searchParams.set("digest", digest);
    const put = await this.request(repo, true, url.toString(), { method: "PUT", headers: { "content-type": "application/octet-stream" }, ...(body ? { body } : {}) });
    await (await this.expectOk(put, `uploading ${digest} to ${repo}`)).body?.cancel();
  }

  async putManifest(repo: string, reference: string, bytes: Uint8Array, mediaType: string): Promise<void> {
    const put = await this.request(repo, true, `/v2/${repo}/manifests/${reference}`, { method: "PUT", headers: { "content-type": mediaType }, body: bytes });
    await (await this.expectOk(put, `pushing manifest ${repo}:${reference}`)).body?.cancel();
  }
}

export interface PulledArtifact {
  top: { bytes: Uint8Array; mediaType: string };
  /** Nested manifests in memory; blobs in memory, or Bun.file of the file they went to when pulled with `blobFile`. */
  parts: { descriptor: Descriptor; bytes: Content }[];
}

/** How pullArtifact and pushArtifact reach a registry: plain HTTP or not, and the credentials for a host. */
export interface TransferOptions {
  plainHttp?: boolean;
  auth?: (host: string) => RegistryCredentials | undefined;
}

const registryFor = (host: string, options: TransferOptions) => {
  const credentials = options.auth?.(host);
  return new Registry(host, { ...(options.plainHttp ? { plainHttp: true } : {}), ...(credentials ? { credentials } : {}) });
};

/**
 * Fetch an OCI artifact (or image) by digest with every manifest and blob it references, verifying each. With
 * `blobFile`, each blob streams to the file it names for its digest instead of into memory.
 */
export async function pullArtifact(ref: string, digest: string, options: TransferOptions = {}, blobFile?: (digest: string) => string): Promise<PulledArtifact> {
  const { host, repo } = splitRepository(parseImageRef(ref).repository);
  const registry = registryFor(host, options);
  const top = await registry.getManifest(repo, digest);
  if (`sha256:${sha256Bytes(top.bytes)}` !== digest) throw new IsletError("invalid_spec", `manifest of ${ref} does not match ${digest}`);
  const parts: PulledArtifact["parts"] = [];
  const seen = new Set([digest]);
  const visit = async (bytes: Uint8Array) => {
    const { manifests, blobs } = children(bytes);
    for (const child of manifests) {
      if (seen.has(child.digest)) continue;
      seen.add(child.digest);
      const fetched = await registry.getManifest(repo, child.digest);
      if (`sha256:${sha256Bytes(fetched.bytes)}` !== child.digest) throw new IsletError("invalid_spec", `manifest ${child.digest} does not match its digest`);
      parts.push({ descriptor: { ...child, mediaType: fetched.mediaType }, bytes: fetched.bytes });
      await visit(fetched.bytes);
    }
    for (const child of blobs) {
      if (seen.has(child.digest)) continue;
      seen.add(child.digest);
      if (blobFile) {
        const path = blobFile(child.digest);
        await registry.getBlobToFile(repo, child.digest, path);
        parts.push({ descriptor: child, bytes: Bun.file(path) });
        continue;
      }
      const blob = await registry.getBlob(repo, child.digest);
      if (`sha256:${sha256Bytes(blob)}` !== child.digest) throw new IsletError("invalid_spec", `blob ${child.digest} does not match its digest`);
      parts.push({ descriptor: child, bytes: blob });
    }
  };
  await visit(top.bytes);
  return { top, parts };
}

/** Push blobs first, then nested manifests by digest, then the top manifest under `tag`. */
export async function pushArtifact(
  target: string,
  tag: string,
  artifact: { top: { bytes: Uint8Array; mediaType: string }; parts: { descriptor: Descriptor; bytes: Content }[] },
  options: TransferOptions = {},
): Promise<void> {
  const { host, repo } = splitRepository(target);
  const registry = registryFor(host, options);
  for (const part of artifact.parts) if (!isManifestType(part.descriptor.mediaType)) await registry.putBlob(repo, part.descriptor.digest, part.bytes);
  for (const part of [...artifact.parts].reverse()) {
    if (isManifestType(part.descriptor.mediaType)) await registry.putManifest(repo, part.descriptor.digest, await bytesOf(part.bytes), part.descriptor.mediaType);
  }
  await registry.putManifest(repo, tag, artifact.top.bytes, artifact.top.mediaType);
}
