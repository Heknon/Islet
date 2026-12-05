import "@islet/core/require-bun";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { ISLET_VERSION } from "../../packages/telemetry/src/tracing.ts";
import { children, pullArtifact, pushArtifact, registryCredentials, splitRepository, type TransferOptions } from "../../apps/cli/src/supply/oci.ts";
import { parseImageRef } from "../../apps/cli/src/supply/manifest.ts";

/**
 * The control plane's container image (docs/operations/kubernetes.md), built without Docker:
 *
 *   bun run build:image [--version 0.1.0] [--binaries <dir>] [--out <dir>] [--push <repository[:tag]>]
 *
 * It compiles the full `islet` for linux-x64 and linux-arm64 (apps/cli/src/build.ts), takes the distroless
 * cc-debian12 nonroot base pinned by digest (glibc and nothing else: no shell, no package manager), and adds one
 * layer with /usr/local/bin/islet. Every byte of that layer, the configs and the manifests is a function of the
 * binaries, the base digest, the version, the revision and SOURCE_DATE_EPOCH (default: the commit's time), so the
 * same inputs give the same digest. It writes an OCI image layout (`<out>/oci`), the same as one tar
 * (`<out>/islet-<version>.oci.tar`, which `k3s ctr images import` and `docker load` take), and `<out>/image.json`
 * with the index digest. `--push` uploads the multi-platform index through the registry API (credentials:
 * ISLET_REGISTRY_USERNAME / _PASSWORD, or Docker's config.json).
 */

export const BASE = {
  ref: "gcr.io/distroless/cc-debian12:nonroot",
  digest: "sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f",
} as const;
export const REPOSITORY = "ghcr.io/heknon/islet";
const SOURCE = "https://github.com/heknon/islet";
/** distroless's nonroot user. */
export const UID = 65532;

export const PLATFORMS = { amd64: "linux-x64", arm64: "linux-arm64" } as const;
export type Arch = keyof typeof PLATFORMS;

const ROOT = resolve(import.meta.dirname, "..", "..");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const OCI = {
  index: "application/vnd.oci.image.index.v1+json",
  manifest: "application/vnd.oci.image.manifest.v1+json",
  config: "application/vnd.oci.image.config.v1+json",
  layer: "application/vnd.oci.image.layer.v1.tar+gzip",
};
/** Docker's media types have OCI twins for the same bytes; one OCI manifest may not mix them. */
const AS_OCI: Record<string, string> = {
  "application/vnd.docker.image.rootfs.diff.tar.gzip": OCI.layer,
  "application/vnd.docker.container.image.v1+json": OCI.config,
};

export interface TarEntry {
  path: string;
  mode: number;
  /** Absent: a directory. */
  data?: Uint8Array;
}

/** A ustar archive with fixed owner (root), fixed time and the entries in the order given: the same bytes every time. */
export function tarArchive(entries: TarEntry[], mtime: number): Uint8Array {
  const blocks: Uint8Array[] = [];
  const octal = (value: number, width: number) => value.toString(8).padStart(width - 1, "0") + "\0";
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const put = (offset: number, text: string) => header.set(new TextEncoder().encode(text), offset);
    const name = entry.data ? entry.path : `${entry.path.replace(/\/$/, "")}/`;
    if (name.length > 100) throw new Error(`tar path too long: ${name}`);
    put(0, name);
    put(100, octal(entry.mode, 8));
    put(108, octal(0, 8));
    put(116, octal(0, 8));
    put(124, octal(entry.data?.length ?? 0, 12));
    put(136, octal(mtime, 12));
    put(148, "        ");
    put(156, entry.data ? "0" : "5");
    put(257, "ustar\0");
    put(263, "00");
    put(265, "root");
    put(297, "root");
    let sum = 0;
    for (const byte of header) sum += byte;
    put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header);
    if (entry.data) {
      blocks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad) blocks.push(new Uint8Array(pad));
    }
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

/** The one layer Islet adds: /usr/local/bin/islet. */
export function isletLayer(binary: Uint8Array, mtime: number): { gz: Uint8Array; diffId: string } {
  const tar = tarArchive(
    [
      { path: "usr", mode: 0o755 },
      { path: "usr/local", mode: 0o755 },
      { path: "usr/local/bin", mode: 0o755 },
      { path: "usr/local/bin/islet", mode: 0o755, data: binary },
    ],
    mtime,
  );
  // gzip's header carries no name and a zero time here; the level is fixed.
  return { gz: new Uint8Array(gzipSync(tar, { level: 6 })), diffId: `sha256:${sha256(tar)}` };
}

interface Blob {
  digest: string;
  mediaType: string;
  bytes: Uint8Array;
}
const blob = (mediaType: string, bytes: Uint8Array): Blob => ({ digest: `sha256:${sha256(bytes)}`, mediaType, bytes });
const descriptor = (b: Blob) => ({ mediaType: b.mediaType, digest: b.digest, size: b.bytes.length });

export interface ImageInputs {
  version: string;
  revision: string;
  epoch: number;
  binaries: Partial<Record<Arch, Uint8Array>>;
  /** The base's blobs by digest (fetched once, then cached). */
  base: Map<string, Uint8Array>;
}

export interface BuiltImage {
  index: Blob;
  /** Every manifest, config and layer the index reaches, children before their parents. */
  parts: Blob[];
  platforms: Record<string, string>;
}

/** Assembles the multi-platform image from the base's blobs and the binaries; pure, so tests run it twice. */
export function assemble(inputs: ImageInputs): BuiltImage {
  const read = (digest: string) => {
    const bytes = inputs.base.get(digest);
    if (!bytes) throw new Error(`the base image's ${digest} is missing from the cache`);
    return bytes;
  };
  const baseIndex = JSON.parse(new TextDecoder().decode(read(BASE.digest))) as { manifests: { digest: string; platform: { os: string; architecture: string } }[] };
  const created = new Date(inputs.epoch * 1000).toISOString();
  const labels = {
    "org.opencontainers.image.title": "islet",
    "org.opencontainers.image.description": "The Islet control plane: API, console, docs, gateway and background jobs in one process",
    "org.opencontainers.image.version": inputs.version,
    "org.opencontainers.image.revision": inputs.revision,
    "org.opencontainers.image.source": SOURCE,
    "org.opencontainers.image.created": created,
    "org.opencontainers.image.licenses": "Apache-2.0",
    "org.opencontainers.image.base.name": BASE.ref,
    "org.opencontainers.image.base.digest": BASE.digest,
  };
  const parts: Blob[] = [];
  const entries: { manifest: Blob; arch: Arch }[] = [];
  const platforms: Record<string, string> = {};
  for (const arch of Object.keys(PLATFORMS) as Arch[]) {
    const binary = inputs.binaries[arch];
    if (!binary) continue;
    const baseEntry = baseIndex.manifests.find((m) => m.platform.os === "linux" && m.platform.architecture === arch);
    if (!baseEntry) throw new Error(`the base image has no linux/${arch}`);
    const baseManifest = JSON.parse(new TextDecoder().decode(read(baseEntry.digest))) as { config: { digest: string }; layers: { mediaType: string; digest: string; size: number }[] };
    const config = JSON.parse(new TextDecoder().decode(read(baseManifest.config.digest))) as {
      architecture: string;
      os: string;
      variant?: string;
      config: Record<string, unknown>;
      rootfs: { type: string; diff_ids: string[] };
      history?: unknown[];
    };
    const layer = isletLayer(binary, inputs.epoch);
    const layerBlob = blob(OCI.layer, layer.gz);
    const baseConfig = config.config as { Env?: string[]; Labels?: Record<string, string> };
    const imageConfig = {
      ...config,
      created,
      config: {
        ...baseConfig,
        User: `${UID}:${UID}`,
        Env: [...(baseConfig.Env ?? []), "ISLET_IMAGE=1"],
        Entrypoint: ["/usr/local/bin/islet"],
        Cmd: ["server", "start", "--config", "/etc/islet/broker.yaml"],
        WorkingDir: "/home/nonroot",
        ExposedPorts: { "8080/tcp": {}, "8081/tcp": {}, "9464/tcp": {} },
        Labels: { ...(baseConfig.Labels ?? {}), ...labels },
      },
      rootfs: { type: "layers", diff_ids: [...config.rootfs.diff_ids, layer.diffId] },
      history: [...(config.history ?? []), { created, created_by: "deploy/image/build.ts: /usr/local/bin/islet", comment: `islet ${inputs.version} ${inputs.revision}` }],
    };
    const configBlob = blob(OCI.config, json(imageConfig));
    const manifest = blob(
      OCI.manifest,
      json({
        schemaVersion: 2,
        mediaType: OCI.manifest,
        config: descriptor(configBlob),
        layers: [...baseManifest.layers.map((l) => ({ ...l, mediaType: AS_OCI[l.mediaType] ?? l.mediaType })), descriptor(layerBlob)],
        annotations: { "org.opencontainers.image.base.name": BASE.ref, "org.opencontainers.image.base.digest": BASE.digest },
      }),
    );
    for (const l of baseManifest.layers) parts.push({ digest: l.digest, mediaType: AS_OCI[l.mediaType] ?? l.mediaType, bytes: read(l.digest) });
    parts.push(layerBlob, configBlob, manifest);
    entries.push({ manifest, arch });
    platforms[`linux/${arch}`] = manifest.digest;
  }
  if (!entries.length) throw new Error("no binaries: nothing to build");
  const index = blob(
    OCI.index,
    json({
      schemaVersion: 2,
      mediaType: OCI.index,
      manifests: entries.map(({ manifest, arch }) => ({ ...descriptor(manifest), platform: { architecture: arch, os: "linux", ...(arch === "arm64" ? { variant: "v8" } : {}) } })),
      annotations: labels,
    }),
  );
  // A base layer both platforms share is listed once.
  const unique = [...new Map(parts.map((p) => [p.digest, p])).values()];
  return { index, parts: unique, platforms };
}

/** The base's index, platform manifests, configs and layers for `arches`, fetched by digest into `cache` once. */
export async function baseBlobs(cache: string, arches: Arch[], transfer: TransferOptions = {}): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const file = (digest: string) => join(cache, digest.replace(":", "-"));
  const cached = (digest: string) => {
    const path = file(digest);
    if (!existsSync(path)) return undefined;
    const bytes = new Uint8Array(readFileSync(path));
    return `sha256:${sha256(bytes)}` === digest ? bytes : undefined;
  };
  const indexBytes = cached(BASE.digest);
  const wanted = (bytes: Uint8Array) => {
    const index = JSON.parse(new TextDecoder().decode(bytes)) as { manifests: { digest: string; platform: { architecture: string } }[] };
    return index.manifests.filter((m) => arches.includes(m.platform.architecture as Arch)).map((m) => m.digest);
  };
  const complete = (index: Uint8Array) => {
    out.set(BASE.digest, index);
    for (const digest of wanted(index)) {
      const manifest = cached(digest);
      if (!manifest) return false;
      out.set(digest, manifest);
      const shape = children(manifest);
      for (const child of shape.blobs) {
        const bytes = cached(child.digest);
        if (!bytes) return false;
        out.set(child.digest, bytes);
      }
    }
    return true;
  };
  if (indexBytes && complete(indexBytes)) return out;
  out.clear();
  mkdirSync(cache, { recursive: true });
  const pulled = await pullArtifact(`${BASE.ref}@${BASE.digest}`, BASE.digest, transfer, file);
  writeFileSync(file(BASE.digest), pulled.top.bytes);
  for (const part of pulled.parts) if (part.bytes instanceof Uint8Array) writeFileSync(file(part.descriptor.digest), part.bytes);
  if (!complete(pulled.top.bytes)) throw new Error("the base image is incomplete after pulling it");
  return out;
}

/** An OCI image layout: oci-layout, index.json naming the image, and every blob. Also returned as one tar. */
export function writeLayout(dir: string, image: BuiltImage, name: string, version: string, epoch: number): Uint8Array {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
  const files: TarEntry[] = [
    { path: "blobs", mode: 0o755 },
    { path: "blobs/sha256", mode: 0o755 },
  ];
  for (const b of [...image.parts, image.index].sort((a, b) => (a.digest < b.digest ? -1 : 1))) {
    writeFileSync(join(dir, "blobs", "sha256", b.digest.slice(7)), b.bytes);
    files.push({ path: `blobs/sha256/${b.digest.slice(7)}`, mode: 0o644, data: b.bytes });
  }
  const layout = json({ imageLayoutVersion: "1.0.0" });
  const index = json({
    schemaVersion: 2,
    mediaType: OCI.index,
    manifests: [{ ...descriptor(image.index), annotations: { "org.opencontainers.image.ref.name": version, "io.containerd.image.name": `${name}:${version}` } }],
  });
  writeFileSync(join(dir, "oci-layout"), layout);
  writeFileSync(join(dir, "index.json"), index);
  files.unshift({ path: "oci-layout", mode: 0o644, data: layout }, { path: "index.json", mode: 0o644, data: index });
  return tarArchive(files, epoch);
}

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      revision: { type: "string" },
      binaries: { type: "string" },
      out: { type: "string" },
      name: { type: "string" },
      platform: { type: "string", multiple: true },
      push: { type: "string" },
      "plain-http": { type: "boolean" },
    },
  });
  const version = values.version ?? ISLET_VERSION;
  const revision = values.revision ?? (git("rev-parse", "HEAD") || "unknown");
  const epoch = Number(process.env.SOURCE_DATE_EPOCH ?? (git("log", "-1", "--format=%ct") || "0"));
  const arches = (values.platform ?? ["amd64", "arm64"]).map((p) => p.replace(/^linux\//, "")) as Arch[];
  for (const arch of arches) if (!(arch in PLATFORMS)) throw new Error(`unknown platform ${arch}; known: ${Object.keys(PLATFORMS).join(", ")}`);
  const out = resolve(values.out ?? join(ROOT, "deploy", "image", "dist"));
  const name = values.name ?? REPOSITORY;

  let binDir = values.binaries ? resolve(values.binaries) : join(out, "bin");
  if (!values.binaries) {
    process.stderr.write(`compiling islet for ${arches.map((a) => PLATFORMS[a]).join(", ")}\n`);
    execFileSync(process.execPath, [join(ROOT, "apps", "cli", "src", "build.ts"), ...arches.flatMap((a) => ["--target", PLATFORMS[a]]), "--out", binDir], { stdio: "inherit" });
  }
  const binaries: Partial<Record<Arch, Uint8Array>> = {};
  for (const arch of arches) {
    const path = join(binDir, `islet-${PLATFORMS[arch]}`);
    if (!existsSync(path)) throw new Error(`${path} is missing: build it with bun apps/cli/src/build.ts --target ${PLATFORMS[arch]}`);
    binaries[arch] = new Uint8Array(readFileSync(path));
  }
  const plainHttp = values["plain-http"] ?? false;
  const base = await baseBlobs(join(out, "base"), arches, { plainHttp: false, auth: (host) => registryCredentials(host, process.env) });
  const image = assemble({ version, revision, epoch, binaries, base });
  const tar = writeLayout(join(out, "oci"), image, name, version, epoch);
  const tarPath = join(out, `islet-${version}.oci.tar`);
  writeFileSync(tarPath, tar);
  const summary = { name, version, revision, created: new Date(epoch * 1000).toISOString(), digest: image.index.digest, platforms: image.platforms, layout: join(out, "oci"), tar: tarPath, tarSha256: sha256(tar) };
  if (values.push) {
    const ref = parseImageRef(values.push);
    const tag = ref.tag ?? version;
    const { host } = splitRepository(ref.repository);
    await pushArtifact(ref.repository, tag, { top: { bytes: image.index.bytes, mediaType: OCI.index }, parts: image.parts.map((b) => ({ descriptor: descriptor(b), bytes: b.bytes })) }, { plainHttp, auth: (h) => registryCredentials(h, process.env, host) });
    Object.assign(summary, { pushed: `${ref.repository}:${tag}@${image.index.digest}` });
    process.stderr.write(`pushed ${ref.repository}:${tag}\n`);
  }
  writeFileSync(join(out, "image.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.stderr.write(`${name}:${version} ${image.index.digest} (${Object.keys(image.platforms).join(", ")}, ${(statSync(tarPath).size / 1e6).toFixed(0)} MB)\n`);
}

if (import.meta.main) await main();
