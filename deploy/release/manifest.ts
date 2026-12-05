import "@islet/core/require-bun";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { parseManifest, type ReleaseArtifact } from "../../apps/cli/src/supply/manifest.ts";
import { children, contentAt, pushArtifact, registryCredentials, splitRepository, walkGraph, type Content } from "../../apps/cli/src/supply/oci.ts";
import { ISLET_VERSION } from "../../packages/telemetry/src/tracing.ts";
import { tarArchive, type TarEntry } from "../image/build.ts";

/**
 * Islet's own artifacts in the release manifest, so `islet airgap mirror` carries the control plane across an air gap
 * with the third-party artifacts already listed (docs/air-gap.md):
 *
 *   bun run release:manifest [--registry ghcr.io/heknon] [--files-base <url>] [--push] [--plain-http]
 *
 * - the control-plane image: the multi-platform index `bun run build:image` wrote (deploy/image/dist), as
 *   <registry>/islet:<version>@<digest>;
 * - the Helm chart deploy/helm/islet as an OCI artifact (Helm's media types), packed here with fixed times and
 *   order so the same sources give the same digest, as <registry>/charts/islet:<version>@<digest>. Its dependency
 *   islet-kubernetes is inside it, as Helm's own `helm package` would put it;
 * - the CLI and agent binaries (`islet-linux-x64`, …; one binary is both), from --binaries (default: the ones the
 *   image build compiled), as files under --files-base.
 *
 * It writes <out>/islet-release.yaml (the --base manifest's artifacts, then these), <out>/islet-<version>.tgz (the
 * chart) and <out>/chart-oci/ (the chart's manifest and blobs). --push uploads the image and the chart to --registry
 * through the registry API, for a test registry or CI; publishing credentials are never part of this script.
 */

const ROOT = resolve(import.meta.dirname, "..", "..");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export const HELM = {
  config: "application/vnd.cncf.helm.config.v1+json",
  chart: "application/vnd.cncf.helm.chart.content.v1.tar+gzip",
  manifest: "application/vnd.oci.image.manifest.v1+json",
};

interface Part<B extends Content = Content> {
  descriptor: { digest: string; mediaType: string; size: number };
  bytes: B;
}
export interface Artifact<B extends Content = Content> {
  top: { bytes: Uint8Array; mediaType: string };
  digest: string;
  parts: Part<B>[];
}
const part = (mediaType: string, bytes: Uint8Array): Part<Uint8Array> => ({ descriptor: { digest: `sha256:${sha256(bytes)}`, mediaType, size: bytes.length }, bytes });

/** .helmignore's patterns, the few forms the chart uses: `name`, `*.ext`, `dir/`. */
function ignored(dir: string): (path: string, isDir: boolean) => boolean {
  const file = join(dir, ".helmignore");
  const patterns = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [];
  return (path, isDir) => {
    const base = path.split("/").pop()!;
    return patterns.some((p) => {
      if (p.endsWith("/")) return isDir && base === p.slice(0, -1);
      if (p.startsWith("*.")) return base.endsWith(p.slice(1));
      return base === p || path === p;
    });
  };
}

/** Every file of a chart directory, sorted, under `prefix`; packaged dependency archives (charts/*.tgz) are left out. */
function chartFiles(dir: string, prefix: string): TarEntry[] {
  const skip = ignored(dir);
  const out: TarEntry[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(join(dir, at)).sort()) {
      const path = at ? `${at}/${name}` : name;
      const isDir = statSync(join(dir, path)).isDirectory();
      if (skip(path, isDir) || (at === "charts" && name.endsWith(".tgz"))) continue;
      if (isDir) {
        out.push({ path: `${prefix}/${path}`, mode: 0o755 });
        walk(path);
      } else out.push({ path: `${prefix}/${path}`, mode: 0o644, data: new Uint8Array(readFileSync(join(dir, path))) });
    }
  };
  walk("");
  return out;
}

interface ChartYaml {
  apiVersion: string;
  name: string;
  version: string;
  appVersion?: string;
  dependencies?: { name: string; repository: string }[];
}

/**
 * The chart as `helm package` lays it out (<name>/…, file:// dependencies under <name>/charts/<dep>/), with the
 * version and appVersion given, as one gzip'd tar whose bytes depend only on the files and `epoch`.
 */
export function packChart(dir: string, version: string, epoch: number): { tgz: Uint8Array; chart: ChartYaml } {
  const chart = Bun.YAML.parse(readFileSync(join(dir, "Chart.yaml"), "utf8")) as ChartYaml;
  const prefix = chart.name;
  const entries = chartFiles(dir, prefix).map((e) => {
    if (e.path !== `${prefix}/Chart.yaml`) return e;
    const text = new TextDecoder().decode(e.data).replace(/^version: .*$/m, `version: ${version}`).replace(/^appVersion: .*$/m, `appVersion: "${version}"`);
    return { ...e, data: new TextEncoder().encode(text) };
  });
  const deps = (chart.dependencies ?? []).filter((d) => d.repository.startsWith("file://"));
  if (deps.length && !entries.some((e) => e.path === `${prefix}/charts`)) entries.push({ path: `${prefix}/charts`, mode: 0o755 });
  for (const dep of deps) entries.push(...chartFiles(resolve(dir, dep.repository.slice("file://".length)), `${prefix}/charts/${dep.name}`));
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Parent directories come before their files in sorted order ("a" < "a/b"), as tar wants.
  return { tgz: new Uint8Array(gzipSync(tarArchive(entries, epoch), { level: 9 })), chart: { ...chart, version, appVersion: version } };
}

/** A chart archive as Helm's OCI artifact: a manifest with the chart's metadata as config and the archive as its layer. */
export function chartArtifact(tgz: Uint8Array, chart: ChartYaml): Artifact<Uint8Array> {
  const config = part(HELM.config, json({ name: chart.name, version: chart.version, appVersion: chart.appVersion, apiVersion: chart.apiVersion }));
  const layer = part(HELM.chart, tgz);
  const manifest = json({ schemaVersion: 2, mediaType: HELM.manifest, config: config.descriptor, layers: [layer.descriptor], annotations: { "org.opencontainers.image.title": chart.name, "org.opencontainers.image.version": chart.version } });
  return { top: { bytes: manifest, mediaType: HELM.manifest }, digest: `sha256:${sha256(manifest)}`, parts: [config, layer] };
}

/** The image an OCI layout's index.json names first, with every manifest and blob under it. */
export function layoutArtifact(dir: string): Artifact {
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { manifests: { digest: string; mediaType: string }[] };
  const top = index.manifests[0]!;
  const file = (digest: string) => join(dir, "blobs", "sha256", digest.slice(7));
  const reached = walkGraph(top.digest, file, false);
  const types = new Map<string, string>();
  const note = (bytes: Uint8Array) => {
    const { manifests, blobs } = children(bytes);
    for (const d of [...manifests, ...blobs]) {
      types.set(d.digest, d.mediaType);
      if (manifests.includes(d)) note(new Uint8Array(readFileSync(file(d.digest))));
    }
  };
  const topBytes = new Uint8Array(readFileSync(file(top.digest)));
  note(topBytes);
  // Layers stay on disk (Bun.file) and are read a chunk at a time when pushed.
  const parts = [...reached].filter((d) => d !== top.digest).map((d) => ({ descriptor: { digest: d, mediaType: types.get(d)!, size: statSync(file(d)).size }, bytes: contentAt(file(d), types.get(d)!) }));
  return { top: { bytes: topBytes, mediaType: top.mediaType }, digest: top.digest, parts };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      registry: { type: "string" },
      "files-base": { type: "string" },
      image: { type: "string" },
      binaries: { type: "string" },
      chart: { type: "string" },
      base: { type: "string" },
      out: { type: "string" },
      push: { type: "boolean" },
      "plain-http": { type: "boolean" },
    },
  });
  const version = values.version ?? ISLET_VERSION;
  const registry = (values.registry ?? "ghcr.io/heknon").replace(/\/$/, "");
  const filesBase = (values["files-base"] ?? `https://github.com/heknon/islet/releases/download/v${version}`).replace(/\/$/, "");
  const imageDir = resolve(values.image ?? join(ROOT, "deploy", "image", "dist"));
  const binDir = resolve(values.binaries ?? join(imageDir, "bin"));
  const chartDir = resolve(values.chart ?? join(ROOT, "deploy", "helm", "islet"));
  const out = resolve(values.out ?? join(ROOT, "deploy", "release", "dist"));
  const basePath = resolve(values.base ?? join(ROOT, "examples", "release", "islet-release.yaml"));
  const epoch = Number(process.env.SOURCE_DATE_EPOCH ?? "0");
  mkdirSync(out, { recursive: true });

  const image = layoutArtifact(join(imageDir, "oci"));
  const { tgz, chart } = packChart(chartDir, version, epoch);
  writeFileSync(join(out, `${chart.name}-${version}.tgz`), tgz);
  const helm = chartArtifact(tgz, chart);
  mkdirSync(join(out, "chart-oci"), { recursive: true });
  for (const p of [...helm.parts, { descriptor: { digest: helm.digest }, bytes: helm.top.bytes }]) writeFileSync(join(out, "chart-oci", p.descriptor.digest.slice(7)), p.bytes);

  const own: ReleaseArtifact[] = [
    { name: "islet/islet", kind: "image", ref: `${registry}/islet:${version}@${image.digest}`, digest: image.digest },
    { name: "islet/charts/islet", kind: "oci-artifact", ref: `${registry}/charts/islet:${version}@${helm.digest}`, digest: helm.digest },
  ];
  const binaries = existsSync(binDir) ? readdirSync(binDir).filter((n) => /^islet-(linux|darwin|windows)-(x64|arm64)(\.exe)?$/.test(n)).sort() : [];
  if (!binaries.length) throw new Error(`no islet-<os>-<arch> binaries in ${binDir}: run bun run build:image, or bun apps/cli/src/build.ts --out <dir> and pass --binaries <dir>`);
  for (const name of binaries) own.push({ name, kind: "file", ref: `${filesBase}/${name}`, digest: `sha256:${sha256(new Uint8Array(readFileSync(join(binDir, name))))}` });

  const base = existsSync(basePath) ? parseManifest(readFileSync(basePath, "utf8"), basePath) : undefined;
  const mine = new Set(own.map((a) => a.name));
  const manifest = { apiVersion: "islet/1", kind: "Release", version, artifacts: [...own, ...(base?.artifacts.filter((a) => !mine.has(a.name)) ?? [])] };
  const text = `# Generated by bun run release:manifest from ${relative(ROOT, basePath)} and this build.\n${Bun.YAML.stringify(manifest, null, 2)}\n`;
  parseManifest(text);
  writeFileSync(join(out, "islet-release.yaml"), text);

  if (values.push) {
    const plainHttp = values["plain-http"] ?? false;
    const { host } = splitRepository(`${registry}/islet`);
    const auth = (h: string) => registryCredentials(h, process.env, host);
    await pushArtifact(`${registry}/islet`, version, image, { plainHttp, auth });
    await pushArtifact(`${registry}/charts/islet`, version, helm, { plainHttp, auth });
    process.stderr.write(`pushed ${registry}/islet:${version} and ${registry}/charts/islet:${version}\n`);
  }
  for (const a of own) process.stderr.write(`${a.digest}  ${a.name}\n`);
  process.stdout.write(`${join(out, "islet-release.yaml")}\n`);
}

if (import.meta.main) await main();
