import { generateKeyPair } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { kanameAppStand } from "./app-token-test-utils";
import { createApp } from "./app";
import { testContext } from "./test-utils";

// Feature 35 (Ougi 02 T03): the Ougi app signs in through Kaname and calls Hibiki with the
// access token Keycloak issued to the client ougi-app.
let f: Awaited<ReturnType<typeof kanameAppStand>>;
beforeEach(async () => { f = await kanameAppStand(); });
afterEach(async () => { await f.close(); });

const invalid = { error: { code: "token_invalid", message: expect.any(String) } };
const me = async (headers: Record<string, string>) => f.app.inject({ url: "/api/me", headers });

it("resolves the owner of a valid app token and opens the API like the site", async () => {
  const headers = await f.bearer();
  const bound = f.calls.access;
  const answer = await me(headers);
  expect(answer.statusCode).toBe(200);
  expect(answer.json().user).toEqual({ id: f.userId, login: "alice" });
  expect((await f.app.inject({ url: "/api/offline/library", headers })).statusCode).toBe(200);
  // Personal routes of the site (notes, library pages) are open to the app, as to the browser.
  expect((await f.app.inject({ url: "/api/notes", headers })).statusCode).toBe(200);
  // Managing tokens stays in the browser: the app never mints an MCP token.
  expect((await f.app.inject({ url: "/api/tokens", headers })).statusCode).toBe(403);
  expect((await f.app.inject({ method: "POST", url: "/api/tokens", headers, payload: { name: "x" } })).statusCode).toBe(403);
  // Discovery and keys are fetched once, central access is reused for a minute (as for the agent).
  await me(headers);
  expect(f.calls).toMatchObject({ discovery: 1, jwks: 1, access: bound + 1 });
});

it("refuses tokens it cannot trust with 401 token_invalid", async () => {
  const foreign = (await generateKeyPair("RS256")).privateKey;
  const now = Math.floor(Date.now() / 1000);
  const cases: Record<string, Record<string, string>> = {
    "a foreign key under the realm kid": await f.bearer({}, { key: foreign }),
    "a foreign key under its own kid": await f.bearer({}, { key: foreign, kid: "other" }),
    "another audience": await f.bearer({ aud: ["ougi"] }),
    "another client": await f.bearer({ azp: "kaname" }),
    "another issuer": await f.bearer({ iss: "https://evil.example.test/realms/kaname" }),
    "an expired token": await f.bearer({ iat: now - 7200, exp: now - 3600 }),
    "an ID token": await f.bearer({ typ: "ID" }),
    "no subject": await f.bearer({ sub: undefined }),
    "a malformed JWT": { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln" },
  };
  for (const [name, headers] of Object.entries(cases)) {
    for (const url of ["/api/me", "/api/offline/library"]) {
      const answer = await f.app.inject({ url, headers });
      expect(answer.statusCode, `${name} at ${url}`).toBe(401);
      expect(answer.json(), name).toEqual(invalid);
      expect(answer.headers["www-authenticate"], name).toBe('Bearer realm="hibiki", error="invalid_token"');
    }
  }
  expect(await f.db.user.count()).toBe(2);
});

it("accepts the client named by KANAME_APP_CLIENT_ID", async () => {
  vi.stubEnv("KANAME_APP_CLIENT_ID", "ougi-dev");
  expect((await me(await f.bearer())).statusCode).toBe(401);
  expect((await me(await f.bearer({ azp: "ougi-dev" }))).json().user.login).toBe("alice");
});

it("creates the profile on the first sign-in by token like the site does", async () => {
  const subject = "carol-" + crypto.randomUUID();
  f.grants.set(subject, { role: "user", login: "Carol", items: null, storageBytes: null });
  const headers = await f.bearer({ sub: subject, preferred_username: "carol" });
  const first = await me(headers);
  expect(first.statusCode).toBe(200);
  expect(first.json().user.login).toBe("carol");
  const created = await f.db.user.findUniqueOrThrow({ where: { login: "carol" } });
  expect(created).toMatchObject({ kanameIssuer: f.issuer, kanameSubject: subject, passwordHash: "federated" });
  expect(await f.db.tag.count({ where: { ownerId: created.id } })).toBeGreaterThan(0);
  expect((await me(headers)).json().user.id).toBe(created.id);
  expect(await f.db.user.count({ where: { login: "carol" } })).toBe(1);
  // An existing local profile with the same login is linked by an administrator, as on the site.
  const twin = "twin-" + crypto.randomUUID();
  f.grants.set(twin, { role: "user", login: "carol", items: null, storageBytes: null });
  const conflict = await me(await f.bearer({ sub: twin }));
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().error.code).toBe("kaname_binding_required");
});

it("answers 403 for an account without access to Hibiki", async () => {
  // Suspended in Kaname (its access API answers 403): no profile is created.
  const stranger = "stranger-" + crypto.randomUUID();
  const refused = await me(await f.bearer({ sub: stranger }));
  expect(refused.statusCode).toBe(403);
  expect(refused.json().error.code).toBe("kaname_denied");
  expect(await f.db.user.count({ where: { kanameSubject: stranger } })).toBe(0);
  f.grants.delete(f.subjects.bob);
  expect((await me(await f.bearer({ sub: f.subjects.bob }))).statusCode).toBe(403);
  // Suspended by a Hibiki administrator.
  await f.db.user.update({ where: { id: f.userId }, data: { suspended: true } });
  expect((await me(await f.bearer())).statusCode).toBe(403);
});

it("rechecks central access once the minute of the cache is over", async () => {
  const headers = await f.bearer();
  expect((await f.app.inject({ url: "/api/notes", headers })).statusCode).toBe(200);
  f.grants.delete(f.subjects.alice);
  expect((await f.app.inject({ url: "/api/notes", headers })).statusCode).toBe(200);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try {
    expect((await f.app.inject({ url: "/api/notes", headers })).statusCode).toBe(403);
  } finally { vi.restoreAllMocks(); }
});

it("does not let an app token into MCP", async () => {
  const headers = { ...(await f.bearer()), accept: "application/json, text/event-stream" };
  const payload = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const app = await f.app.inject({ method: "POST", url: "/mcp", headers, payload });
  const foreign = await f.app.inject({ method: "POST", url: "/mcp", payload,
    headers: { ...headers, authorization: "Bearer hib_" + "x".repeat(43) } });
  expect(app.statusCode).toBe(401);
  expect(app.json()).toEqual(foreign.json());
  expect(app.json().error.code).toBe(-32001);
});

it("answers 503 while the issuer cannot be discovered and retries after a pause", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    f.setDiscoveryDown(true);
    const headers = await f.bearer();
    expect((await me(headers)).statusCode).toBe(503);
    const tries = f.calls.discovery;
    f.setDiscoveryDown(false);
    // A burst of tokens during the outage does not turn into outgoing requests.
    expect((await me(headers)).statusCode).toBe(503);
    expect(f.calls.discovery).toBe(tries);
    vi.advanceTimersByTime(10_000);
    expect((await me(headers)).statusCode).toBe(200);
  } finally { vi.useRealTimers(); }
});

it("treats a JWT as an unknown token without Kaname", async () => {
  const headers = await f.bearer();
  vi.stubEnv("KANAME_ENABLED", "");
  const ctx = await testContext();
  const local = await createApp({ db: ctx.db, storageRoot: ctx.root });
  try {
    expect((await local.inject({ url: "/api/me", headers })).json().user).toBeNull();
    const refused = await local.inject({ url: "/api/offline/library", headers });
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.code).toBe("unauthorized");
  } finally { await local.close(); await ctx.close(); }
});

it("no longer serves the device sign-in of feature 34", async () => {
  const id = "a".repeat(43);
  const session = { cookie: "hibiki_session=" + await f.auth.createSession(f.userId, true) };
  const routes: Array<["GET" | "POST", string]> = [
    ["GET", "/api/auth/device?challenge=" + "c".repeat(43) + "&state=s"],
    ["GET", `/api/auth/device/${id}`],
    ["POST", `/api/auth/device/${id}`],
    ["POST", "/api/auth/device/token"],
    ["POST", "/api/auth/device/logout"],
  ];
  for (const [method, url] of routes)
    expect((await f.app.inject({ method, url, headers: session, payload: method === "POST" ? {} : undefined })).statusCode, `${method} ${url}`).toBe(404);
  // The Kaname sign-in no longer returns to a pending device request.
  expect((await f.app.inject({ url: "/api/auth/kaname/login?next=" + encodeURIComponent(`/api/auth/device/${id}`) })).statusCode).toBe(400);
  expect(f.app.routeTable.filter(route => route.url.startsWith("/api/auth/device"))).toEqual([]);
});
