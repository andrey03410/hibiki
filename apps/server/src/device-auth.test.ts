import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { DeviceLogins, s256 } from "./device-auth";
import { kanameNext } from "./kaname-routes";
import { testContext } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let alice: { cookie: string };
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  alice = { cookie: "hibiki_session=" + await app.auth.createSession(ctx.userId) };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await ctx.close();
});

const pkce = () => {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: s256(verifier) };
};
async function start(query: Record<string, string>) {
  return app.inject({ method: "GET", url: "/api/auth/device?" + new URLSearchParams(query) });
}
/** Runs the browser half of the flow for alice and returns the code delivered to ougi://auth. */
async function signIn(challenge: string, state = "s-1", name = "Pixel 9") {
  const started = await start({ challenge, state, name, redirect: "ougi://auth" });
  expect(started.statusCode).toBe(302);
  const pending = started.headers.location!;
  expect(pending).toMatch(/^\/api\/auth\/device\/[A-Za-z0-9_-]{43}$/);
  const done = await app.inject({ method: "GET", url: pending, headers: alice });
  expect(done.statusCode).toBe(302);
  const back = new URL(done.headers.location!);
  expect(back.protocol + back.host + back.pathname).toBe("ougi:auth");
  expect(back.searchParams.get("state")).toBe(state);
  expect(done.body).toContain("Открыть Ougi");
  return back.searchParams.get("code")!;
}
const exchange = (code: string, verifier: string) =>
  app.inject({ method: "POST", url: "/api/auth/device/token", payload: { code, verifier } });

describe("device sign-in", () => {
  it("exchanges a one-time code for a device token with PKCE S256", async () => {
    const { verifier, challenge } = pkce();
    const code = await signIn(challenge);
    const response = await exchange(code, verifier);
    expect(response.statusCode).toBe(200);
    const body = response.json<{ token: string; user: { id: string; login: string } }>();
    expect(body.user).toEqual({ id: ctx.userId, login: "alice" });
    expect(body.token).toMatch(/^hib_/);
    const tokens = (await app.inject({ method: "GET", url: "/api/tokens", headers: alice })).json().tokens;
    expect(tokens).toMatchObject([{ name: "Pixel 9", kind: "device" }]);
    expect(JSON.stringify(tokens)).not.toContain(body.token);
    // The code is single use, even after a successful exchange.
    expect((await exchange(code, verifier)).json().error.code).toBe("invalid_grant");
  });

  it("rejects a wrong verifier and burns the code", async () => {
    const { verifier, challenge } = pkce();
    const code = await signIn(challenge);
    const wrong = await exchange(code, pkce().verifier);
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe("invalid_grant");
    expect((await exchange(code, verifier)).statusCode).toBe(400);
    expect((await exchange("made-up", verifier)).statusCode).toBe(400);
    expect((await exchange(code, "short")).json().error.code).toBe("invalid_grant");
    expect(await ctx.db.apiToken.count()).toBe(0);
  });

  it("expires codes after two minutes and pending requests after five", async () => {
    const { verifier, challenge } = pkce();
    const code = await signIn(challenge);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 121_000);
    expect((await exchange(code, verifier)).json().error.code).toBe("invalid_grant");
    vi.restoreAllMocks();

    const pending = (await start({ challenge, state: "x" })).headers.location!;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    const late = await app.inject({ method: "GET", url: pending, headers: alice });
    expect(late.statusCode).toBe(400);
    expect(late.headers["content-type"]).toContain("text/html");
  });

  it("accepts only the ougi://auth redirect and well-formed PKCE input", async () => {
    const { challenge } = pkce();
    for (const redirect of ["https://evil.example/cb", "exp+ougi://auth", "ougi://auth/x", "ougi://evil"])
      expect((await start({ challenge, state: "s", redirect })).statusCode).toBe(400);
    expect((await start({ challenge: "short", state: "s" })).statusCode).toBe(400);
    expect((await start({ challenge, state: "x".repeat(201) })).statusCode).toBe(400);
    expect((await start({ challenge, state: "s", name: "n".repeat(101) })).statusCode).toBe(400);
    // Defaults: redirect ougi://auth, name «Ougi».
    const { verifier, challenge: second } = pkce();
    const pending = (await start({ challenge: second, state: "s" })).headers.location!;
    const code = new URL((await app.inject({ method: "GET", url: pending, headers: alice })).headers.location!).searchParams.get("code")!;
    expect((await exchange(code, verifier)).statusCode).toBe(200);
    expect((await ctx.db.apiToken.findFirstOrThrow()).name).toBe("Ougi");
  });

  it("sends a visitor without a session to the site sign-in and back", async () => {
    const { verifier, challenge } = pkce();
    const pending = (await start({ challenge, state: "s" })).headers.location!;
    const anonymous = await app.inject({ method: "GET", url: pending });
    expect(anonymous.statusCode).toBe(302);
    expect(anonymous.headers.location).toBe("/?next=" + encodeURIComponent(pending));
    // A Bearer token is not a browser session: it never issues a code.
    const { token } = await app.auth.createToken(ctx.userId, "agent");
    const bearer = await app.inject({ method: "GET", url: pending, headers: { authorization: "Bearer " + token } });
    expect(bearer.headers.location).toBe("/?next=" + encodeURIComponent(pending));
    // The pending request survives the detour; a repeated visit replaces the code, the exchange ends it.
    const codeOf = async () => new URL((await app.inject({ method: "GET", url: pending, headers: alice })).headers.location!).searchParams.get("code")!;
    const first = await codeOf(), second = await codeOf();
    expect(second).not.toBe(first);
    expect((await exchange(first, verifier)).json().error.code).toBe("invalid_grant");
    expect((await exchange(second, verifier)).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: pending, headers: alice })).statusCode).toBe(400);
  });

  it("caps pending requests", () => {
    const logins = new DeviceLogins();
    const { challenge } = pkce();
    for (let i = 0; i < 5000; i++) logins.start({ challenge, state: "s" });
    expect(() => logins.start({ challenge, state: "s" })).toThrow(/Слишком много/);
  });

  it("lets Kaname return only to fixed pages, share links and pending device sign-ins", () => {
    const id = randomBytes(32).toString("base64url");
    expect(kanameNext.parse(`/api/auth/device/${id}`)).toBe(`/api/auth/device/${id}`);
    for (const next of ["/api/auth/device/short", `/api/auth/device/${id}/x`, `//evil.example/api/auth/device/${id}`,
      "https://evil.example", `/api/auth/device/${id}?x=1`])
      expect(kanameNext.safeParse(next).success).toBe(false);
  });
});

describe("device tokens", () => {
  async function deviceToken() {
    const { verifier, challenge } = pkce();
    return (await exchange(await signIn(challenge), verifier)).json<{ token: string }>().token;
  }
  const mcpInit = (token: string) => app.inject({
    method: "POST", url: "/mcp",
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
  });

  it("opens the API but never MCP", async () => {
    const token = await deviceToken();
    const bearer = { authorization: "Bearer " + token };
    expect((await app.inject({ method: "GET", url: "/api/me", headers: bearer })).json().user.id).toBe(ctx.userId);
    expect((await app.inject({ method: "GET", url: "/api/offline/library", headers: bearer })).statusCode).toBe(200);
    const mcp = await mcpInit(token);
    expect(mcp.statusCode).toBe(403);
    expect(mcp.json().error.message).toMatch(/устройства/);
    const agent = (await app.auth.createToken(ctx.userId, "agent")).token;
    expect((await mcpInit(agent)).statusCode).toBe(200);
    expect((await ctx.db.apiToken.findFirstOrThrow({ where: { kind: "device" } })).lastUsedAt).not.toBeNull();
  });

  it("is revoked on the site and by the app itself", async () => {
    const first = await deviceToken();
    const row = await ctx.db.apiToken.findFirstOrThrow({ where: { kind: "device" } });
    expect((await app.inject({ method: "DELETE", url: `/api/tokens/${row.id}`, headers: alice })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/offline/library", headers: { authorization: "Bearer " + first } })).statusCode).toBe(401);

    const second = await deviceToken();
    const agent = (await app.auth.createToken(ctx.userId, "agent")).token;
    const logout = (token?: string) => app.inject({ method: "POST", url: "/api/auth/device/logout",
      headers: token ? { authorization: "Bearer " + token } : {} });
    expect((await logout()).statusCode).toBe(401);
    expect((await logout(agent)).statusCode).toBe(403);
    expect(await app.auth.userByToken(agent)).not.toBeNull();
    expect((await logout(second)).json()).toEqual({ ok: true });
    expect(await app.auth.userByToken(second)).toBeNull();
    expect((await logout(second)).statusCode).toBe(401);
  });

  it("creates only agent tokens from the settings form", async () => {
    const created = await app.inject({ method: "POST", url: "/api/tokens", headers: alice, payload: { name: "Codex", kind: "device" } });
    expect(created.json()).toMatchObject({ name: "Codex", kind: "agent" });
  });
});
