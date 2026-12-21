import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { expect, vi } from "vitest";
import { createApp } from "./app";
import { AuthService } from "./auth";
import { bindSubject } from "./kaname";
import { testContext } from "./test-utils";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
type Grant = { role: "user" | "admin" | "overlord"; login: string; items: number | null; storageBytes: number | null };

/**
 * A Kaname stand for app tokens (feature 35): Keycloak discovery and JWKS of a random issuer,
 * the central access API and an RS256 key that signs tokens of the Ougi app.
 * Subjects are random, so the 60 s access cache of one test never answers another.
 */
export async function kanameAppStand() {
  const ctx = await testContext();
  const issuer = `https://keycloak-${randomUUID()}.example.test/realms/kaname`;
  const jwksUri = `${issuer}/protocol/openid-connect/certs`;
  vi.stubEnv("KANAME_ENABLED", "1");
  vi.stubEnv("KANAME_OIDC_ISSUER", issuer);
  vi.stubEnv("KANAME_URL", "https://kaname.example.test");
  vi.stubEnv("KANAME_PUBLIC_URL", "https://kaname.example.test");
  vi.stubEnv("KANAME_OWNER_SUBJECT", "owner-" + randomUUID());
  vi.stubEnv("KANAME_SERVICE_TOKEN", randomUUID());
  vi.stubEnv("KANAME_REPORT_TOKEN", randomUUID());
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "realm-key", alg: "RS256", use: "sig" };
  const subjects = { alice: "alice-" + randomUUID(), bob: "bob-" + randomUUID() };
  const grants = new Map<string, Grant>([
    [subjects.alice, { role: "user", login: "alice", items: null, storageBytes: null }],
    [subjects.bob, { role: "user", login: "bob", items: null, storageBytes: null }],
  ]);
  const calls = { discovery: 0, jwks: 0, access: 0 };
  let discoveryDown = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === `${issuer}/.well-known/openid-configuration`) {
      calls.discovery++;
      if (discoveryDown) return new Response("down", { status: 502 });
      return Response.json({ issuer, jwks_uri: jwksUri, authorization_endpoint: `${issuer}/protocol/openid-connect/auth` });
    }
    if (url.href === jwksUri) {
      calls.jwks++;
      return Response.json({ keys: [jwk] });
    }
    if (url.origin === "https://kaname.example.test" && url.pathname.startsWith("/internal/v1/access/")) {
      calls.access++;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + process.env.KANAME_SERVICE_TOKEN);
      const subject = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const grant = grants.get(subject);
      if (!grant) return new Response(null, { status: 403 });
      return Response.json({ service: "hibiki", subject, login: grant.login, role: grant.role,
        limits: { storageBytes: grant.storageBytes, items: grant.items }, permissions: { heavy: false } });
    }
    throw new Error("Unexpected fetch " + url.href);
  }));
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  const auth = new AuthService(ctx.db);
  await bindSubject(ctx.db, ctx.userId, subjects.alice);
  await bindSubject(ctx.db, ctx.otherUserId, subjects.bob);
  /** An access token of the Ougi app as Keycloak issues it (Ougi 02 T01); claims override the defaults. */
  async function token(claims: JWTPayload & Record<string, unknown> = {}, options: { key?: SigningKey; kid?: string } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer, sub: subjects.alice, aud: ["ougi", "hibiki"], azp: "ougi-app", typ: "Bearer",
      preferred_username: "alice", iat: now, exp: now + 43_200, ...claims,
    }).setProtectedHeader({ alg: "RS256", kid: options.kid ?? "realm-key", typ: "JWT" }).sign(options.key ?? privateKey);
  }
  const bearer = async (claims?: Parameters<typeof token>[0], options?: Parameters<typeof token>[1]) =>
    ({ authorization: "Bearer " + await token(claims, options) });
  return {
    ...ctx, app, auth, issuer, subjects, grants, calls, token, bearer,
    setDiscoveryDown(down: boolean) { discoveryDown = down; },
    async close() { await app.close(); await ctx.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); },
  };
}
