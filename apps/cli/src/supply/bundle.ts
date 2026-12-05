import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IsletError } from "@islet/protocol";
import { canonicalJson, parseOrThrow, sha256 } from "@islet/core";
import { parse, positionals } from "../args.ts";
import { json, table, UsageError, type Ctx } from "../io.ts";
import { mustExec, sha256File } from "./exec.ts";
import { importUsage, mirrorUsage } from "./usage.ts";
import {
  blobPath,
  BundleIndex,
  INDEX_FILE,
  MANIFEST_FILE,
  npmRef,
  parseImageRef,
  parseManifest,
  pushTag,
  type BundleEntry,
  type ReleaseArtifact,
  type ReleaseManifest,
} from "./manifest.ts";
import { children, contentAt, hexOf, isManifestType, pullArtifact, pushArtifact, registryCredentials, splitRepository, walkGraph, type Content, type TransferOptions } from "./oci.ts";

const tool = (ctx: Ctx) => ctx.env.ISLET_NPM ?? "npm";

/** List a tar first and refuse anything but plain files and directories at relative paths, then extract it. */
export async function safeExtract(tarPath: string, dir: string, allowed?: (path: string) => boolean): Promise<void> {
  const verbose = await mustExec("tar", ["-tvf", tarPath]);
  const names = (await mustExec("tar", ["-tf", tarPath])).split("\n").filter(Boolean);
  const types = verbose.split("\n").filter(Boolean).map((line) => line[0]);
  if (types.length !== names.length) throw new IsletError("invalid_spec", `cannot list ${tarPath}`);
  names.forEach((name, i) => {
    const clean = name.replace(/^\.\//, "").replace(/\/$/, "");
    if (name.startsWith("/") || clean.split("/").includes("..")) throw new IsletError("invalid_spec", `${basename(tarPath)} contains an unsafe path ${name}`);
    if (types[i] !== "-" && types[i] !== "d") throw new IsletError("invalid_spec", `${basename(tarPath)} contains a link or special file ${name}`);
    if (allowed && clean !== "" && clean !== "." && !allowed(clean)) throw new IsletError("invalid_spec", `${basename(tarPath)} contains an unexpected file ${name}`);
  });
  await mustExec("tar", ["-xf", tarPath, "-C", dir, "--no-same-owner"]);
}

function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(dir, path) : [path];
  });
}

const IMAGE_FILES = new Set(["oci-layout", "index.json", "manifest.json", "repositories"]);

/**
 * A `docker save` tar (OCI layout, containerd image store) is checked against the manifest digest:
 * index.json points only at `digest`, every blob hashes to its name and is reachable from `digest`,
 * and manifest.json references only reachable blobs. So `docker load` cannot load anything else.
 */
export async function verifyImageTar(tarPath: string, digest: string, scratch: string): Promise<void> {
  const dir = mkdtempSync(join(scratch, "image-"));
  try {
    await safeExtract(tarPath, dir, (path) => IMAGE_FILES.has(path) || path === "blobs" || path === "blobs/sha256" || /^blobs\/sha256\/[0-9a-f]{64}$/.test(path));
    const notPinned = new IsletError("invalid_spec", `the saved image is not an OCI layout pinned to ${digest} (Docker must use the containerd image store)`);
    if (!existsSync(join(dir, "index.json"))) throw notPinned;
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { manifests?: { digest?: string }[] };
    if (!index.manifests?.length || index.manifests.some((m) => m.digest !== digest)) throw notPinned;
    const reached = walkGraph(digest, (d) => join(dir, blobPath(hexOf(d))), true);
    for (const file of listFiles(dir)) {
      if (!file.startsWith("blobs/")) continue;
      if (!reached.has(`sha256:${basename(file)}`)) throw new IsletError("invalid_spec", `the saved image contains ${file}, which ${digest} does not reference`);
    }
    if (existsSync(join(dir, "manifest.json"))) {
      const legacy = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { Config?: string; Layers?: string[] }[];
      for (const path of legacy.flatMap((entry) => [entry.Config ?? "", ...(entry.Layers ?? [])])) {
        const match = /^blobs\/sha256\/([0-9a-f]{64})$/.exec(path);
        if (!match || !reached.has(`sha256:${match[1]}`)) throw new IsletError("invalid_spec", `manifest.json references ${path}, which ${digest} does not reference`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An image a docker-save mirror put in the bundle (an OCI layout tar), pushed through the registry API, so the
 * inside needs no Docker either. Such a tar holds the platforms Docker had, often one: when every manifest the
 * index names is there, the index goes under the tag, digest unchanged; otherwise each manifest present does, and
 * the tag gets the first, which the result names.
 */
async function pushSavedImage(tarPath: string, digest: string, target: string, tag: string, work: string, transfer: TransferOptions): Promise<string> {
  const dir = mkdtempSync(join(work, "saved-"));
  try {
    await safeExtract(tarPath, dir);
    const read = (d: string) => {
      const path = join(dir, blobPath(hexOf(d)));
      return existsSync(path) ? readFileSync(path) : undefined;
    };
    const parts = (top: Uint8Array) => {
      const out: { descriptor: { digest: string; size: number; mediaType: string }; bytes: Content }[] = [];
      const visit = (bytes: Uint8Array) => {
        const { manifests, blobs } = children(bytes);
        for (const child of [...manifests, ...blobs]) {
          const path = join(dir, blobPath(hexOf(child.digest)));
          if (!existsSync(path) || out.some((p) => p.descriptor.digest === child.digest)) continue;
          const content = contentAt(path, child.mediaType);
          out.push({ descriptor: child, bytes: content });
          if (content instanceof Uint8Array) visit(content);
        }
      };
      visit(top);
      return out;
    };
    const top = read(digest)!;
    const shape = children(top);
    const mediaType = shape.mediaType ?? "application/vnd.oci.image.index.v1+json";
    const missing = shape.manifests.filter((m) => !read(m.digest));
    if (!shape.manifests.length || !missing.length) {
      await pushArtifact(target, tag, { top: { bytes: top, mediaType }, parts: parts(top) }, transfer);
      return `pushed ${target}:${tag}`;
    }
    const present = shape.manifests.filter((m) => read(m.digest));
    for (const [i, m] of present.entries()) {
      const bytes = read(m.digest)!;
      await pushArtifact(target, i === 0 ? tag : m.digest, { top: { bytes, mediaType: m.mediaType }, parts: parts(bytes) }, transfer);
    }
    const platform = (present[0] as { platform?: { os?: string; architecture?: string } } | undefined)?.platform;
    return `pushed ${target}:${tag} as ${present[0]!.digest}${platform ? ` (${platform.os}/${platform.architecture})` : ""}, the one platform the bundle carries of ${digest}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function storeFile(work: string, source: string): Promise<{ hex: string; size: number }> {
  const hex = await sha256File(source);
  renameSync(source, join(work, blobPath(hex)));
  return { hex, size: statSync(join(work, blobPath(hex))).size };
}

const mismatch = (artifact: ReleaseArtifact, actual: string) =>
  new IsletError("invalid_spec", `${artifact.name}: ${artifact.ref} has sha256:${actual}, but the manifest pins ${artifact.digest}`, { path: `artifacts.${artifact.name}.digest` });

interface MirrorOptions {
  ctx: Ctx;
  work: string;
  transfer: TransferOptions;
}

async function mirrorArtifact(artifact: ReleaseArtifact, { ctx, work, transfer }: MirrorOptions): Promise<BundleEntry> {
  const base = { name: artifact.name, kind: artifact.kind, ref: artifact.ref, digest: artifact.digest };
  const scratch = mkdtempSync(join(work, "tmp-"));
  try {
    // Images and OCI artifacts both come from the registry API, every platform of an image included, with each
    // manifest and blob checked against its digest: no Docker on this side or the other.
    if (artifact.kind === "image" || artifact.kind === "oci-artifact") {
      // Blobs stream to their files in the bundle as they arrive; manifests are written here.
      const pulled = await pullArtifact(artifact.ref, artifact.digest, transfer, (digest) => join(work, blobPath(hexOf(digest))));
      const hex = hexOf(artifact.digest);
      writeFileSync(join(work, blobPath(hex)), pulled.top.bytes);
      for (const part of pulled.parts) if (part.bytes instanceof Uint8Array) writeFileSync(join(work, blobPath(hexOf(part.descriptor.digest))), part.bytes);
      return { ...base, blob: blobPath(hex), sha256: hex, size: pulled.top.bytes.length, parts: pulled.parts.map((p) => p.descriptor) };
    }
    if (artifact.kind === "npm") {
      const out = await mustExec(tool(ctx), ["pack", artifact.ref, "--json", "--pack-destination", scratch], { cwd: scratch, env: ctx.env });
      const filename = (JSON.parse(out) as { filename?: string }[])[0]?.filename;
      if (!filename) throw new IsletError("backend_unavailable", `npm pack ${artifact.ref} did not report a tarball`);
      const path = join(scratch, basename(filename));
      const hex = await sha256File(path);
      if (`sha256:${hex}` !== artifact.digest) throw mismatch(artifact, hex);
      const stored = await storeFile(work, path);
      return { ...base, blob: blobPath(stored.hex), sha256: stored.hex, size: stored.size, filename: basename(filename) };
    }
    const path = join(scratch, "file");
    const url = new URL(artifact.ref);
    if (url.protocol === "file:") copyFileSync(fileURLToPath(url), path);
    else {
      const response = await fetch(url).catch((error: unknown) => {
        throw new IsletError("backend_unavailable", `cannot download ${artifact.ref}: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (!response.ok) throw new IsletError("backend_unavailable", `downloading ${artifact.ref} returned HTTP ${response.status}`);
      await Bun.write(path, response);
    }
    const hex = await sha256File(path);
    if (`sha256:${hex}` !== artifact.digest) throw mismatch(artifact, hex);
    const stored = await storeFile(work, path);
    return { ...base, blob: blobPath(stored.hex), sha256: stored.hex, size: stored.size };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function mirror(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { out: { type: "string" }, "plain-http": { type: "boolean" }, json: { type: "boolean" } }, mirrorUsage);
  const [manifestPath] = positionals(rest, ["islet-release.yaml"], mirrorUsage);
  if (!values.out) throw new UsageError("missing --out <bundle.tar>", mirrorUsage);
  const text = await readFile(resolve(ctx.cwd, manifestPath!), "utf8");
  const manifest = parseManifest(text, manifestPath!);
  const out = resolve(ctx.cwd, values.out);
  const work = mkdtempSync(join(dirname(out), ".islet-mirror-"));
  try {
    mkdirSync(join(work, "blobs", "sha256"), { recursive: true });
    const entries: BundleEntry[] = [];
    for (const artifact of manifest.artifacts) {
      ctx.err(`mirroring ${artifact.name} (${artifact.kind}) ${artifact.ref}\n`);
      const transfer: TransferOptions = { plainHttp: values["plain-http"] ?? false, auth: (host) => registryCredentials(host, ctx.env) };
      entries.push(await mirrorArtifact(artifact, { ctx, work, transfer }));
    }
    writeFileSync(join(work, MANIFEST_FILE), text);
    const index: BundleIndex = { apiVersion: "islet/1", kind: "BundleIndex", version: manifest.version, manifestSha256: sha256(text), artifacts: entries };
    writeFileSync(join(work, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`);
    const partial = `${out}.partial`;
    await mustExec("tar", ["-cf", partial, "-C", work, MANIFEST_FILE, INDEX_FILE, "blobs"]);
    renameSync(partial, out);
    if (values.json) ctx.out(json({ out, version: manifest.version, artifacts: entries }));
    else {
      ctx.out(table(["name", "kind", "sha256", "size"], entries.map((e) => [e.name, e.kind, e.sha256.slice(0, 12), String(e.size)])));
      ctx.out(`wrote ${out} (release ${manifest.version}, ${entries.length} artifacts)\n`);
    }
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every check that must pass before import touches a registry or the filesystem. Returns problems, not throws. */
export async function verifyBundle(work: string, manifest: ReleaseManifest, index: BundleIndex, text: string): Promise<string[]> {
  const problems: string[] = [];
  if (index.manifestSha256 !== sha256(text)) problems.push(`${INDEX_FILE} was written for a different ${MANIFEST_FILE}`);
  if (index.version !== manifest.version) problems.push(`${INDEX_FILE} is for release ${index.version}, the manifest says ${manifest.version}`);
  const names = new Set(manifest.artifacts.map((a) => a.name));
  for (const entry of index.artifacts) if (!names.has(entry.name)) problems.push(`${INDEX_FILE} lists ${entry.name}, which is not in the manifest`);
  const scratch = mkdtempSync(join(work, "verify-"));
  try {
    for (const artifact of manifest.artifacts) {
      const where = `${artifact.name} (${artifact.kind})`;
      const entry = index.artifacts.find((e) => e.name === artifact.name);
      if (!entry) {
        problems.push(`${where}: missing from the bundle`);
        continue;
      }
      if (entry.kind !== artifact.kind || entry.ref !== artifact.ref || entry.digest !== artifact.digest) {
        problems.push(`${where}: the index says ${entry.kind} ${entry.ref} ${entry.digest}, the manifest pins ${artifact.kind} ${artifact.ref} ${artifact.digest}`);
        continue;
      }
      const path = join(work, entry.blob);
      if (entry.blob !== blobPath(entry.sha256) || !existsSync(path)) {
        problems.push(`${where}: blob ${entry.blob} is missing`);
        continue;
      }
      const actual = await sha256File(path);
      if (actual !== entry.sha256) {
        problems.push(`${where}: blob hashes to sha256:${actual}, the index says sha256:${entry.sha256}`);
        continue;
      }
      try {
        if (artifact.kind === "npm" || artifact.kind === "file") {
          if (`sha256:${actual}` !== artifact.digest) throw new IsletError("invalid_spec", `content is sha256:${actual}, the manifest pins ${artifact.digest}`);
        } else if (artifact.kind === "image" && !entry.parts) {
          // A bundle from a mirror that saved images with docker save.
          await verifyImageTar(path, artifact.digest, scratch);
        } else {
          const reached = walkGraph(artifact.digest, (d) => join(work, blobPath(hexOf(d))), false);
          reached.delete(artifact.digest);
          const listed = new Set((entry.parts ?? []).map((p) => p.digest));
          if (listed.size !== reached.size || [...reached].some((d) => !listed.has(d))) {
            throw new IsletError("invalid_spec", "the index's parts do not match the content graph of the digest");
          }
        }
      } catch (error) {
        problems.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

const BUNDLE_PATH = (path: string) => path === MANIFEST_FILE || path === INDEX_FILE || path === "blobs" || path === "blobs/sha256" || /^blobs\/sha256\/[0-9a-f]{64}$/.test(path);


export async function importBundle(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      registry: { type: "string" },
      "npm-registry": { type: "string" },
      out: { type: "string" },
      manifest: { type: "string" },
      "verify-only": { type: "boolean" },
      "plain-http": { type: "boolean" },
      json: { type: "boolean" },
    },
    importUsage,
  );
  const [bundle] = positionals(rest, ["bundle.tar"], importUsage);
  const bundlePath = resolve(ctx.cwd, bundle!);
  const work = mkdtempSync(join(dirname(bundlePath), ".islet-import-"));
  try {
    await safeExtract(bundlePath, work, BUNDLE_PATH);
    if (!existsSync(join(work, MANIFEST_FILE)) || !existsSync(join(work, INDEX_FILE))) {
      throw new IsletError("invalid_spec", `${bundle} is not an Islet bundle (no ${MANIFEST_FILE} or ${INDEX_FILE})`);
    }
    const text = readFileSync(join(work, MANIFEST_FILE), "utf8");
    const manifest = parseManifest(text, `${bundle}:${MANIFEST_FILE}`);
    if (values.manifest) {
      const trusted = parseManifest(await readFile(resolve(ctx.cwd, values.manifest), "utf8"), values.manifest);
      if (canonicalJson(trusted) !== canonicalJson(manifest)) throw new IsletError("invalid_spec", `the bundle's manifest differs from ${values.manifest}; nothing was imported`);
    }
    let indexValue: unknown;
    try {
      indexValue = JSON.parse(readFileSync(join(work, INDEX_FILE), "utf8"));
    } catch {
      throw new IsletError("invalid_spec", `${INDEX_FILE} is not JSON`);
    }
    const index = parseOrThrow(BundleIndex, indexValue, INDEX_FILE);
    const pushes = manifest.artifacts.filter((a) => a.kind === "image" || a.kind === "oci-artifact");
    if (pushes.length && !values.registry && !values["verify-only"]) throw new UsageError(`the bundle has ${pushes.length} image(s) or OCI artifact(s); pass --registry`, importUsage);

    const problems = await verifyBundle(work, manifest, index, text);
    if (problems.length) {
      for (const problem of problems) ctx.err(`refused: ${problem}\n`);
      throw new IsletError("invalid_spec", `bundle verification failed (${problems.length} problem${problems.length === 1 ? "" : "s"}); nothing was imported`);
    }
    ctx.err(`verified ${manifest.artifacts.length} artifacts of release ${manifest.version}\n`);
    if (values["verify-only"]) {
      if (values.json) ctx.out(json({ verified: true, version: manifest.version }));
      return 0;
    }

    const outDir = resolve(ctx.cwd, values.out ?? "islet-import");
    // ISLET_REGISTRY_USERNAME and _PASSWORD go to --registry's host and nowhere else.
    const destination = values.registry ? splitRepository(values.registry.replace(/\/+$/, "")).host : undefined;
    const transfer: TransferOptions = { plainHttp: values["plain-http"] ?? false, auth: (host) => registryCredentials(host, ctx.env, destination) };
    const results: { name: string; kind: string; result: string }[] = [];
    for (const artifact of manifest.artifacts) {
      const entry = index.artifacts.find((e) => e.name === artifact.name)!;
      const path = join(work, entry.blob);
      let result: string;
      if (artifact.kind === "image" && !entry.parts) {
        const target = `${values.registry!.replace(/\/+$/, "")}/${artifact.name}`;
        result = await pushSavedImage(path, artifact.digest, target, pushTag(artifact, manifest.version), work, transfer);
      } else if (artifact.kind === "image" || artifact.kind === "oci-artifact") {
        const target = `${values.registry!.replace(/\/+$/, "")}/${artifact.name}`;
        const tag = pushTag(artifact, manifest.version);
        const read = (digest: string) => readFileSync(join(work, blobPath(hexOf(digest))));
        const top = read(artifact.digest);
        const topType = (JSON.parse(top.toString("utf8")) as { mediaType?: string }).mediaType ?? "application/vnd.oci.image.manifest.v1+json";
        const parts = (entry.parts ?? []).map((descriptor) => ({ descriptor, bytes: contentAt(join(work, blobPath(hexOf(descriptor.digest))), descriptor.mediaType) }));
        await pushArtifact(target, tag, { top: { bytes: top, mediaType: isManifestType(topType) ? topType : "application/vnd.oci.image.manifest.v1+json" }, parts }, transfer);
        result = `pushed ${target}:${tag}`;
      } else if (artifact.kind === "npm" && values["npm-registry"]) {
        await mustExec(tool(ctx), ["publish", path, "--registry", values["npm-registry"]], { env: ctx.env });
        result = `published ${npmRef(artifact.ref).name}@${npmRef(artifact.ref).version} to ${values["npm-registry"]}`;
      } else {
        const target = join(outDir, artifact.kind === "npm" ? (entry.filename ?? `${artifact.name.replace(/\//g, "-")}.tgz`) : artifact.name);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(path, target);
        result = `wrote ${target}`;
      }
      ctx.err(`${artifact.name}: ${result}\n`);
      results.push({ name: artifact.name, kind: artifact.kind, result });
    }
    if (values.json) ctx.out(json({ version: manifest.version, artifacts: results }));
    else ctx.out(table(["name", "kind", "result"], results.map((r) => [r.name, r.kind, r.result])));
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

