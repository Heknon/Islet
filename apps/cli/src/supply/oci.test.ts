import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { pullArtifact, pushArtifact, Registry, UPLOAD_CHUNK } from "./oci.ts";

/**
 * A 1 GiB layer through pushArtifact and pullArtifact, against a registry in this process that keeps nothing: the
 * upload goes in UPLOAD_CHUNK pieces and the download straight to a file, so the process never holds the layer.
 */
const SIZE = 1 << 30;
const MiB = 1 << 20;
const ZEROS = new Uint8Array(4 * MiB);
const DIGEST = (() => {
  const hash = createHash("sha256");
  for (let at = 0; at < SIZE; at += ZEROS.length) hash.update(ZEROS);
  return `sha256:${hash.digest("hex")}`;
})();
const CONFIG = new TextEncoder().encode("{}");
const CONFIG_DIGEST = `sha256:${createHash("sha256").update(CONFIG).digest("hex")}`;
const MANIFEST = new TextEncoder().encode(
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: CONFIG_DIGEST, size: CONFIG.length },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: DIGEST, size: SIZE }],
  }),
);
const MANIFEST_DIGEST = `sha256:${createHash("sha256").update(MANIFEST).digest("hex")}`;

const dir = mkdtempSync(join(tmpdir(), "islet-oci-stream-"));
const upload = { patches: 0, received: 0, ranges: true, hash: createHash("sha256"), completed: "" };
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (req.method === "HEAD") return new Response(null, { status: 404 });
      if (req.method === "POST" && path.endsWith("/blobs/uploads/")) return new Response(null, { status: 202, headers: { location: "/v2/big/blobs/uploads/one" } });
      if (req.method === "PATCH") {
        const [start] = (req.headers.get("content-range") ?? "").split("-").map(Number);
        if (start !== upload.received) upload.ranges = false;
        for await (const chunk of req.body!) {
          upload.hash.update(chunk);
          upload.received += chunk.length;
        }
        upload.patches++;
        return new Response(null, { status: 202, headers: { location: "/v2/big/blobs/uploads/one", range: `0-${upload.received - 1}` } });
      }
      if (req.method === "PUT" && path.includes("/blobs/uploads/")) {
        const digest = url.searchParams.get("digest") ?? "";
        if (digest === DIGEST) upload.completed = `sha256:${upload.hash.digest("hex")}`;
        else if (req.body) for await (const _ of req.body) void _;
        return new Response(null, { status: 201 });
      }
      if (req.method === "PUT") return new Response(null, { status: 201 });
      if (path === `/v2/big/manifests/${MANIFEST_DIGEST}`) return new Response(MANIFEST, { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } });
      if (path === `/v2/big/blobs/${CONFIG_DIGEST}`) return new Response(CONFIG);
      if (path === `/v2/big/blobs/${DIGEST}`) {
        let sent = 0;
        return new Response(
          new ReadableStream({
            type: "bytes",
            pull(controller) {
              if (sent >= SIZE) return controller.close();
              controller.enqueue(ZEROS.slice());
              sent += ZEROS.length;
            },
          }),
          { headers: { "content-length": String(SIZE) } },
        );
      }
      return new Response(null, { status: 404 });
    },
  });
});
afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

/** The highest RSS seen while `work` runs, sampled every 20 ms, above what it was before. */
async function peakGrowth(work: () => Promise<void>): Promise<number> {
  Bun.gc(true);
  const before = process.memoryUsage.rss();
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 20);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return Math.max(peak, process.memoryUsage.rss()) - before;
}

describe("a 1 GiB layer", () => {
  it("is pushed from a file in chunks, never whole in memory", async () => {
    // A sparse file: 1 GiB of zeros that takes no disk.
    const layer = join(dir, "layer");
    const fd = openSync(layer, "w");
    ftruncateSync(fd, SIZE);
    closeSync(fd);
    const growth = await peakGrowth(() =>
      pushArtifact(`127.0.0.1:${server.port}/big`, "1.0", {
        top: { bytes: MANIFEST, mediaType: "application/vnd.oci.image.manifest.v1+json" },
        parts: [
          { descriptor: { mediaType: "application/vnd.oci.image.config.v1+json", digest: CONFIG_DIGEST, size: CONFIG.length }, bytes: CONFIG },
          { descriptor: { mediaType: "application/vnd.oci.image.layer.v1.tar", digest: DIGEST, size: SIZE }, bytes: Bun.file(layer) },
        ],
      }),
    );
    rmSync(layer);
    expect(upload.received).toBe(SIZE);
    expect(upload.patches).toBe(SIZE / UPLOAD_CHUNK);
    expect(upload.ranges).toBe(true);
    expect(upload.completed).toBe(DIGEST);
    console.log(`push of 1 GiB: peak RSS growth ${Math.round(growth / MiB)} MiB`);
    expect(growth).toBeLessThan(256 * MiB);
  }, 120_000);

  it("is pulled to a file as it arrives, never whole in memory", async () => {
    const file = (digest: string) => join(dir, digest.slice(7));
    let parts: Awaited<ReturnType<typeof pullArtifact>>["parts"] = [];
    const growth = await peakGrowth(async () => {
      ({ parts } = await pullArtifact(`127.0.0.1:${server.port}/big@${MANIFEST_DIGEST}`, MANIFEST_DIGEST, {}, file));
    });
    expect(statSync(file(DIGEST)).size).toBe(SIZE);
    expect(parts.find((p) => p.descriptor.digest === DIGEST)!.bytes).toBeInstanceOf(Blob);
    rmSync(file(DIGEST));
    console.log(`pull of 1 GiB: peak RSS growth ${Math.round(growth / MiB)} MiB`);
    expect(growth).toBeLessThan(256 * MiB);
  }, 120_000);
});

describe("a registry that wants credentials none were found for", () => {
  it("says where credentials come from, for a bearer token service and for a plain 401", async () => {
    const locked: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req): Response {
        const url = new URL(req.url);
        if (url.pathname === "/token") return new Response("{}", { status: 401 });
        if (url.pathname.startsWith("/v2/bearer/")) return new Response("{}", { status: 401, headers: { "www-authenticate": `Bearer realm="http://127.0.0.1:${locked.port}/token",service="t"` } });
        return new Response("{}", { status: 401 });
      },
    });
    try {
      const registry = new Registry(`127.0.0.1:${locked.port}`);
      const bearer = await registry.getManifest("bearer/islet", MANIFEST_DIGEST).catch((e: Error) => e.message);
      expect(bearer).toContain("refused an anonymous token");
      expect(bearer).toContain("set ISLET_REGISTRY_USERNAME and ISLET_REGISTRY_PASSWORD");
      const plain = await registry.getManifest("plain/islet", MANIFEST_DIGEST).catch((e: Error) => e.message);
      expect(plain).toContain("HTTP 401");
      expect(plain).toContain("no credentials were sent; for the registry a command pushes to, set ISLET_REGISTRY_USERNAME");
    } finally {
      locked.stop(true);
    }
  });
});

describe("a registry that rate-limits", () => {
  it("is asked again after a 429 or 503, honouring Retry-After, and a lasting limit still fails", async () => {
    const answers: number[] = [];
    let limited = 2;
    const busy: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req): Response {
        const url = new URL(req.url);
        const status = url.pathname.startsWith("/v2/always/") ? 429 : limited-- > 0 ? (limited === 1 ? 429 : 503) : 200;
        answers.push(status);
        if (status !== 200) return new Response("{\"errors\":[{\"code\":\"TOOMANYREQUESTS\"}]}", { status, headers: status === 429 ? { "retry-after": "0" } : {} });
        return new Response("blob");
      },
    });
    try {
      const registry = new Registry(`127.0.0.1:${busy.port}`, { retryDelaysMs: [10, 10, 10] });
      expect(new TextDecoder().decode(await registry.getBlob("islet/islet", MANIFEST_DIGEST))).toBe("blob");
      expect(answers).toEqual([429, 503, 200]);
      answers.length = 0;
      const lasting = await registry.getBlob("always/islet", MANIFEST_DIGEST).catch((e: Error) => e.message);
      expect(lasting).toContain("HTTP 429");
      expect(answers).toEqual([429, 429, 429, 429]);
    } finally {
      busy.stop(true);
    }
  });
});
