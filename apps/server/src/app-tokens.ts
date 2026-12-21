import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import type { AuthService } from "./auth";
import type { Db } from "./db";
import { HttpError } from "./errors";
import { env } from "./kaname";

/**
 * Access tokens of the Ougi app (feature 35, Ougi 02 T01/T03). The app signs in with Keycloak of
 * Kaname as the public client ougi-app; Keycloak adds Hibiki to the audience of its access token.
 * Hibiki checks the signature by the JWKS of KANAME_OIDC_ISSUER (the issuer of the site sign-in)
 * and the claims; rights come from the central access of Kaname like any other request.
 */
export const APP_AUDIENCE = "hibiki";
export const appClientId = () => process.env.KANAME_APP_CLIENT_ID || "ougi-app";

/** Three base64url segments; personal tokens of Hibiki (hib_…) never take this path. */
const jwtShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const isAppToken = (secret: string) => !secret.startsWith("hib_") && jwtShape.test(secret);

/** Keycloak signs with RS256 by default; any asymmetric key of the realm JWKS is fine, HMAC never is. */
const algorithms = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];
const localHosts = ["127.0.0.1", "localhost", "[::1]"];
// Plain HTTP only for a local stand, as the site sign-in (openid-client) allows.
const secure = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && localHosts.includes(url.hostname));

const unavailable = () => new HttpError(503, "oidc_discovery", "Служба входа недоступна");
export const invalidAppToken = () =>
  new HttpError(401, "token_invalid", "Токен приложения недействителен или истёк. Войдите заново.");

type KeySet = ReturnType<typeof createRemoteJWKSet>;
/** One key set per issuer; jose caches the keys and refetches them on an unknown kid (at most every 30 s). */
let keys: { issuer: string; keySet: Promise<KeySet> } | undefined;

async function discover(issuer: string): Promise<KeySet> {
  const base = new URL(issuer);
  if (!secure(base)) throw unavailable();
  const url = new URL(issuer.replace(/\/$/, "") + "/.well-known/openid-configuration");
  const response = await fetch(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const metadata = (response?.ok ? await response.json().catch(() => null) : null) as { issuer?: unknown; jwks_uri?: unknown } | null;
  if (metadata?.issuer !== issuer || typeof metadata.jwks_uri !== "string") throw unavailable();
  const jwksUri = new URL(metadata.jwks_uri);
  if (!secure(jwksUri)) throw unavailable();
  return createRemoteJWKSet(jwksUri, { timeoutDuration: 5000 });
}

const DISCOVERY_RETRY_MS = 10_000;

function keySet(issuer: string) {
  if (keys?.issuer !== issuer) {
    const keySet = discover(issuer);
    keys = { issuer, keySet };
    // A failed discovery is retried after a pause: forged tokens must not turn into outgoing requests.
    keySet.catch(() => setTimeout(() => { if (keys?.keySet === keySet) keys = undefined; }, DISCOVERY_RETRY_MS).unref());
  }
  return keys.keySet;
}

/** Errors of the key set itself (network, timeout, broken JWKS) are an outage, not a bad token. */
const outage = (error: unknown) =>
  !(error instanceof errors.JOSEError) || ["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID", "ERR_JOSE_GENERIC"].includes(error.code);

/** Subject of a valid app token: signature, iss, exp, aud ∋ hibiki, azp = KANAME_APP_CLIENT_ID. */
export async function verifyAppToken(secret: string) {
  const issuer = env("KANAME_OIDC_ISSUER");
  const jwks = await keySet(issuer);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(secret, jwks, {
      issuer, audience: APP_AUDIENCE, algorithms, clockTolerance: 30, requiredClaims: ["exp", "sub"],
    }));
  } catch (error) {
    throw outage(error) ? unavailable() : invalidAppToken();
  }
  // Keycloak marks access tokens with typ=Bearer; an ID token of the same client is not a credential.
  if (payload.azp !== appClientId() || (payload.typ !== undefined && payload.typ !== "Bearer")
    || typeof payload.sub !== "string" || !payload.sub) throw invalidAppToken();
  return payload.sub;
}

/**
 * Owner of an app token. A subject without a profile signs in for the first time, by the same rules
 * as the first Kaname sign-in on the site (AuthService.signInSubject). Call inside withCachedAccess.
 */
export async function appTokenOwner(db: Db, auth: AuthService, secret: string) {
  const subject = await verifyAppToken(secret);
  const known = await db.user.findUnique({
    where: { kanameIssuer_kanameSubject: { kanameIssuer: env("KANAME_OIDC_ISSUER"), kanameSubject: subject } },
    select: { id: true, login: true },
  });
  if (known) return known;
  const user = await auth.signInSubject(subject);
  return { id: user.id, login: user.login };
}
