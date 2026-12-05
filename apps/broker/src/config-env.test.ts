import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { loadBrokerConfig } from "./config.ts";

/** The secrets a broker.yaml in a ConfigMap leaves out, given by environment variable from a Secret instead. */
const dir = mkdtempSync(join(tmpdir(), "islet-config-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, "broker.yaml");
writeFileSync(file, Bun.YAML.stringify({ instanceName: "islet", publicUrl: "https://islet.example.com", gatewayUrl: "wss://gw.example.com", dataDir: ".", auth: { providers: [{ kind: "password" }] } }));

describe("broker.yaml's secrets from the environment", () => {
  it("takes the gateway secret, the database URL and the API tokens from variables", () => {
    const config = loadBrokerConfig(file, {
      ISLET_GATEWAY_SECRET: "g".repeat(48),
      ISLET_DATABASE_URL: "postgres://islet:pw@db/islet",
      ISLET_AUTH_TOKENS: JSON.stringify({ "ci-token-0123456789abcdef": { user: "ci" } }),
    });
    expect(config.gatewaySecret).toBe("g".repeat(48));
    expect(config.database.url).toBe("postgres://islet:pw@db/islet");
    expect(config.auth.tokens).toEqual({ "ci-token-0123456789abcdef": { user: "ci", admin: false } });
  });

  it("refuses ISLET_AUTH_TOKENS that is not a map of tokens", () => {
    expect(() => loadBrokerConfig(file, { ISLET_GATEWAY_SECRET: "g".repeat(48), ISLET_AUTH_TOKENS: JSON.stringify(["a"]) })).toThrow(/ISLET_AUTH_TOKENS/);
  });
});
