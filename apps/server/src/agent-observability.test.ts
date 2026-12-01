import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { bindSubject } from "./kaname";
import { testContext } from "./test-utils";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function start(kaname: boolean) {
  const ctx = await testContext();
  const grants = new Set([`subject-${randomUUID()}`]);
  const subject = [...grants][0]!;
  const checks = vi.fn();
  if (kaname) {
    vi.stubEnv("KANAME_ENABLED", "1");
    vi.stubEnv("KANAME_OIDC_ISSUER", "https://issuer.example.test");
    vi.stubEnv("KANAME_URL", "https://kaname.example.test");
    vi.stubEnv("KANAME_PUBLIC_URL", "https://kaname.example.test");
    vi.stubEnv("KANAME_OWNER_SUBJECT", "owner");
    vi.stubEnv("KANAME_SERVICE_TOKEN", randomUUID());
    vi.stubEnv("KANAME_REPORT_TOKEN", randomUUID());
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, init?: RequestInit) => {
      if (!String(url).startsWith("https://kaname.example.test")) return realFetch(url, init);
      const who = new URL(String(url)).pathname.split("/").at(-1)!;
      checks(who);
      if (!grants.has(who)) return new Response(null, { status: 403 });
      return Response.json({ service: "hibiki", subject: who, login: "alice", role: "user",
        limits: { items: null, storageBytes: 1_000_000_000 }, permissions: { heavy: false } });
    }));
  }
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  if (kaname) await bindSubject(ctx.db, ctx.userId, subject);
  checks.mockClear();
  const { token } = await app.auth.createToken(ctx.userId, "observability");
  const clients: Client[] = [];
  cleanups.push(async () => {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
    await app.close();
    await ctx.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const client = new Client({ name: "observability", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint), {
      requestInit: { headers: { authorization: "Bearer " + token } },
    }));
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  return { ctx, app, call, checks, grants, subject };
}

it("asks Kaname once per minute for a series of agent calls and honours revocation after it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { call, checks, grants, subject } = await start(true);
  for (let i = 0; i < 5; i++) await call("tags_list");
  expect(checks.mock.calls.filter(([who]) => who === subject)).toHaveLength(1);
  grants.delete(subject);
  await call("tags_list");
  vi.setSystemTime(Date.now() + 61_000);
  await expect(call("tags_list")).rejects.toThrow();
  expect(checks.mock.calls.filter(([who]) => who === subject).length).toBeGreaterThan(1);
});

it("records daily call aggregates with batch sizes and errors, without arguments", async () => {
  const { ctx, call } = await start(false);
  for (const id of ["a", "b", "c"])
    await ctx.db.item.create({ data: { id, ownerId: ctx.userId, kind: "audio", title: id, originalTitle: id } });
  await call("media_update_many", { changes: [{ id: "a", favorite: true }, { id: "b", favorite: true }, { id: "c", favorite: true }] });
  await call("media_get", { itemId: "missing" });
  await call("tags_list");
  const usage = await call("agent_usage");
  const byTool = Object.fromEntries(usage.days.map((row: { tool: string }) => [row.tool, row]));
  expect(byTool.media_update_many).toMatchObject({ calls: 1, errors: 0, items: 3, maxItems: 3 });
  expect(byTool.media_get).toMatchObject({ calls: 1, errors: 1 });
  expect(byTool.tags_list).toMatchObject({ calls: 1 });
  expect(JSON.stringify(usage)).not.toContain("missing");
});
