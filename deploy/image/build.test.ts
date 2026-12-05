import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { assemble, BASE, isletLayer, tarArchive, UID, writeLayout } from "./build.ts";

const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** A stand-in for the distroless base: an index with amd64 and arm64, one layer and a config each. */
function fakeBase(): Map<string, Uint8Array> {
  const blobs = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array) => (blobs.set(sha(bytes), bytes), sha(bytes));
  const manifests = (["amd64", "arm64"] as const).map((arch) => {
    const layer = new TextEncoder().encode(`base layer ${arch}`);
    const config = enc({ architecture: arch, os: "linux", config: { User: "65532", Env: ["PATH=/usr/local/bin:/usr/bin:/bin"] }, rootfs: { type: "layers", diff_ids: [sha(layer)] }, history: [{ created_by: "base" }] });
    const manifest = enc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: put(config), size: config.length }, layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: put(layer), size: layer.length }] });
    return { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: put(manifest), size: manifest.length, platform: { os: "linux", architecture: arch } };
  });
  blobs.set(BASE.digest, enc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests }));
  return blobs;
}

const inputs = () => ({ version: "0.1.0", revision: "abc123", epoch: 1_764_000_000, base: fakeBase(), binaries: { amd64: new TextEncoder().encode("x64 binary"), arm64: new TextEncoder().encode("arm64 binary") } });
const parse = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));

describe("the control-plane image", () => {
  it("is the same bytes from the same inputs, and another digest from another revision", () => {
    expect(assemble(inputs()).index.digest).toBe(assemble(inputs()).index.digest);
    expect(assemble({ ...inputs(), revision: "def456" }).index.digest).not.toBe(assemble(inputs()).index.digest);
    expect(isletLayer(new Uint8Array([1, 2, 3]), 5).gz).toEqual(isletLayer(new Uint8Array([1, 2, 3]), 5).gz);
  });

  it("is one index of linux/amd64 and linux/arm64, labelled, running islet server start as the nonroot user", () => {
    const image = assemble(inputs());
    const index = parse(image.index.bytes);
    expect(index.manifests.map((m: { platform: { architecture: string } }) => m.platform.architecture)).toEqual(["amd64", "arm64"]);
    expect(index.annotations).toMatchObject({ "org.opencontainers.image.version": "0.1.0", "org.opencontainers.image.revision": "abc123", "org.opencontainers.image.base.digest": BASE.digest });
    for (const entry of index.manifests) {
      const manifest = parse(image.parts.find((p) => p.digest === entry.digest)!.bytes);
      // Docker's layer media type is rewritten to its OCI twin: one manifest never mixes the two.
      expect(manifest.layers.map((l: { mediaType: string }) => l.mediaType)).toEqual(["application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.oci.image.layer.v1.tar+gzip"]);
      const config = parse(image.parts.find((p) => p.digest === manifest.config.digest)!.bytes);
      expect(config.config).toMatchObject({ User: `${UID}:${UID}`, Entrypoint: ["/usr/local/bin/islet"], Cmd: ["server", "start", "--config", "/etc/islet/broker.yaml"] });
      expect(config.config.Labels["org.opencontainers.image.revision"]).toBe("abc123");
      expect(config.rootfs.diff_ids).toHaveLength(2);
      expect(config.created).toBe(new Date(1_764_000_000 * 1000).toISOString());
      // The layer Islet adds holds the binary and nothing else, owned by root and executable by anyone.
      const layer = image.parts.find((p) => p.digest === manifest.layers[1].digest)!;
      expect(config.rootfs.diff_ids[1]).toBe(sha(gunzipSync(layer.bytes)));
      const dir = mkdtempSync(join(tmpdir(), "islet-image-test-"));
      writeFileSync(join(dir, "layer.tar"), gunzipSync(layer.bytes));
      const listing = execFileSync("tar", ["-tvf", join(dir, "layer.tar"), "--numeric-owner"], { encoding: "utf8" }).trim().split("\n");
      expect(listing.map((line) => line.split(/\s+/).slice(0, 2).join(" "))).toEqual(["drwxr-xr-x 0/0", "drwxr-xr-x 0/0", "drwxr-xr-x 0/0", "-rwxr-xr-x 0/0"]);
      expect(listing.at(-1)).toMatch(/ usr\/local\/bin\/islet$/);
    }
  });

  it("writes an OCI layout whose tar lists the image under its name", () => {
    const dir = mkdtempSync(join(tmpdir(), "islet-image-layout-"));
    const image = assemble(inputs());
    const tar = writeLayout(join(dir, "oci"), image, "registry.internal/islet", "0.1.0", 1);
    expect(tar).toEqual(writeLayout(join(dir, "oci2"), image, "registry.internal/islet", "0.1.0", 1));
    writeFileSync(join(dir, "image.tar"), tar);
    const names = execFileSync("tar", ["-tf", join(dir, "image.tar")], { encoding: "utf8" }).trim().split("\n");
    expect(names.slice(0, 2)).toEqual(["oci-layout", "index.json"]);
    expect(names).toContain(`blobs/sha256/${image.index.digest.slice(7)}`);
    const index = JSON.parse(execFileSync("tar", ["-xOf", join(dir, "image.tar"), "index.json"], { encoding: "utf8" }));
    expect(index.manifests[0]).toMatchObject({ digest: image.index.digest, annotations: { "io.containerd.image.name": "registry.internal/islet:0.1.0" } });
  });

  it("writes tar headers tar reads back, for long files too", () => {
    const data = new Uint8Array(70_000).fill(7);
    const dir = mkdtempSync(join(tmpdir(), "islet-tar-"));
    writeFileSync(join(dir, "a.tar"), tarArchive([{ path: "d", mode: 0o755 }, { path: "d/f", mode: 0o600, data }], 0));
    execFileSync("tar", ["-xf", join(dir, "a.tar"), "-C", dir]);
    expect(new Uint8Array(readFileSync(join(dir, "d", "f")))).toEqual(data);
  });
});
