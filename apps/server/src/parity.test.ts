import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "./app";
import { PARITY, PARITY_IGNORED, PARITY_KANAME_PREFIXES } from "./parity";
import { testContext } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let endpoint: string;
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  await app.close();
  await ctx.close();
});

it("maps every site route to an MCP tool or a named exception", async () => {
  const routes = new Set(app.routeTable
    .filter(route => route.method !== "HEAD" && route.method !== "OPTIONS")
    .map(route => `${route.method} ${route.url}`)
    .filter(route => !PARITY_IGNORED.has(route))
    .filter(route => !PARITY_KANAME_PREFIXES.some(prefix => route.split(" ")[1]!.startsWith(prefix))));
  const unmapped = [...routes].filter(route => !PARITY[route]);
  expect(unmapped, "New site action: add an MCP tool or a parity exception in parity.ts").toEqual([]);
  const stale = Object.keys(PARITY).filter(route => !routes.has(route));
  expect(stale, "Registry entries without a route").toEqual([]);

  const { token } = await app.auth.createToken(ctx.userId, "parity");
  const client = new Client({ name: "parity", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint), {
    requestInit: { headers: { authorization: "Bearer " + token } },
  }));
  const registered = new Set((await client.listTools()).tools.map(tool => tool.name));
  const named = new Set(Object.values(PARITY).flatMap(entry => "tools" in entry ? entry.tools : []));
  expect([...named].filter(tool => !registered.has(tool)), "Registry names a missing MCP tool").toEqual([]);
  const capabilities = await client.callTool({ name: "capabilities", arguments: { includeCatalog: false } });
  const parity = JSON.parse((capabilities.content as { text: string }[])[0].text).parity;
  expect(parity.exceptions.map((entry: { name: string }) => entry.name)).toEqual(["account", "tokens", "player", "stream", "admin", "device", "offline"]);
  await client.close();
});
