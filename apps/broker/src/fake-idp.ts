import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK, type JWTPayload } from "jose";

/**
 * An OpenID Connect provider for tests, written from OpenID Connect Core 1.0, Discovery 1.0 and RFC 7636
 * (PKCE): discovery, JWKS, an authorization endpoint that signs the configured person in at once, and a
 * token endpoint that checks the client's secret (client_secret_basic), the code (one use, ten minutes),
 * the redirect URI and the PKCE verifier before it issues an ES256 ID token carrying the request's nonce.
 * `tamper` changes what it issues, so tests can check the broker refuses each kind of bad token.
 */
export interface FakeIdpPerson {
  sub: string;
  preferred_username?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

export interface FakeIdp {
  url: string;
  issuer: string;
  person: FakeIdpPerson;
  /** Changes to the next ID tokens' claims or header; `null` removes a claim. */
  tamper: { claims?: Record<string, unknown>; alg?: "none"; typ?: string; issuerInDiscovery?: string; noS256?: boolean };
  /** What the token endpoint was sent, for assertions. */
  tokenRequests: URLSearchParams[];
  /** An ID token for the CLI's client (device flow stands in: tests mint it directly). */
  idToken(claims?: Record<string, unknown>, audience?: string): Promise<string>;
  close(): Promise<void>;
}

/** `host`: the address it listens on and names in its issuer (default 127.0.0.1; a node IP for pods to reach it). */
export async function startFakeIdp(options: { clientId: string; clientSecret: string; person: FakeIdpPerson; cliClientId?: string; host?: string }): Promise<FakeIdp> {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const codes = new Map<string, { redirectUri: string; challenge: string; nonce: string; expires: number }>();
  let issuer = "";
  const idp: FakeIdp = {
    url: "",
    issuer: "",
    person: options.person,
    tamper: {},
    tokenRequests: [],
    idToken: (claims = {}, audience = options.cliClientId ?? options.clientId) => sign(privateKey, issuer, audience, { ...idp.person, ...claims }, idp.tamper),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: idp.tamper.issuerInDiscovery ?? issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        code_challenge_methods_supported: idp.tamper.noS256 ? ["plain"] : ["S256"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      if (q.get("response_type") !== "code" || q.get("client_id") !== options.clientId || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !q.get("state") || !q.get("nonce")) {
        return json(400, { error: "invalid_request" });
      }
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { redirectUri: q.get("redirect_uri")!, challenge: q.get("code_challenge")!, nonce: q.get("nonce")!, expires: Date.now() + 600_000 });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      return res.writeHead(302, { location: back.toString() }).end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      idp.tokenRequests.push(form);
      const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString("utf8");
      if (basic !== `${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`) return json(401, { error: "invalid_client" });
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      if (!code || code.expires < Date.now() || code.redirectUri !== form.get("redirect_uri") || form.get("grant_type") !== "authorization_code") return json(400, { error: "invalid_grant" });
      const verifier = form.get("code_verifier") ?? "";
      if (createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return json(400, { error: "invalid_grant" });
      const idToken = await sign(privateKey, issuer, options.clientId, { ...idp.person, nonce: code.nonce }, idp.tamper);
      return json(200, { access_token: randomBytes(16).toString("base64url"), token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    json(404, { error: "not_found" });
  });
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  issuer = `http://${host}:${(server.address() as AddressInfo).port}`;
  idp.url = issuer;
  idp.issuer = issuer;
  return idp;
}

async function sign(key: CryptoKey, issuer: string, audience: string, claims: Record<string, unknown>, tamper: FakeIdp["tamper"]): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: JWTPayload = { iss: issuer, aud: audience, iat: now, exp: now + 300, ...claims, ...tamper.claims };
  for (const [k, v] of Object.entries(payload)) if (v === null) delete payload[k];
  if (tamper.alg === "none") {
    const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${enc({ alg: "none", typ: "JWT" })}.${enc(payload)}.`;
  }
  return new SignJWT(payload).setProtectedHeader({ alg: "ES256", kid: "k1", typ: tamper.typ ?? "JWT" }).sign(key);
}
