import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "./app";
import { testContext, wav } from "./test-utils";

// Feature 34: the Ougi app with a device token acts as the owner personally, like the browser;
// an agent (MCP) token keeps its restricted access.
let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let browser: Record<string, string>, device: Record<string, string>, agent: Record<string, string>;
let itemId: string, fileId: string;
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  browser = { cookie: "hibiki_session=" + await app.auth.createSession(ctx.userId) };
  device = { authorization: "Bearer " + (await app.auth.createToken(ctx.userId, "Pixel", "device")).token };
  agent = { authorization: "Bearer " + (await app.auth.createToken(ctx.userId, "Codex")).token };
  const path = join(ctx.root, "song.wav");
  await writeFile(path, wav(1));
  const item = (await ctx.library.importLocal(ctx.userId, path, { title: "Song" })).item;
  itemId = item.id;
  fileId = (await ctx.db.source.findFirstOrThrow({ where: { itemId } })).fileId!;
});
afterEach(async () => {
  await app.close();
  await ctx.close();
});

const call = (headers: Record<string, string>, method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) =>
  app.inject({ method, url, headers, ...(payload && { payload }) });

it("opens the library page, notes and favorites to the device like the browser", async () => {
  for (const [who, status] of [[device, 200], [agent, 403]] as const) {
    const page = await call(who, "POST", "/api/library/page", { filters: {} });
    expect(page.statusCode).toBe(status);
    if (status === 200) expect(page.json().items.map((item: { id: string }) => item.id)).toEqual([itemId]);
    expect((await call(who, "PUT", `/api/notes/item/${itemId}`, { text: "с телефона" })).statusCode).toBe(status);
    expect((await call(who, "GET", "/api/notes")).statusCode).toBe(status);
    expect((await call(who, "PATCH", `/api/items/${itemId}/favorite`, { favorite: true })).statusCode).toBe(status);
  }
  expect((await call(device, "GET", "/api/notes")).json().item).toEqual({ [itemId]: "с телефона" });
  expect((await ctx.db.item.findUniqueOrThrow({ where: { id: itemId } })).favorite).toBe(true);
});

it("opens replacements, history and YouTube sync settings to the device", async () => {
  for (const [who, status] of [[browser, 200], [device, 200], [agent, 403]] as const) {
    expect((await call(who, "GET", `/api/items/${itemId}/replacements`)).statusCode).toBe(status);
    expect((await call(who, "GET", `/api/history/items/${itemId}`)).statusCode).toBe(status);
    expect((await call(who, "GET", "/api/youtube-sync/preference")).statusCode).toBe(status);
  }
});

it("shows the device browser-only jobs that an agent does not see", async () => {
  const started = await call(browser, "POST", "/api/imports");
  expect(started.statusCode, started.body).toBe(200);
  const jobId = started.json().id ?? started.json().jobId;
  expect((await ctx.db.job.findUniqueOrThrow({ where: { id: jobId } })).browserOnly).toBe(true);
  const ids = async (who: Record<string, string>) =>
    (await call(who, "GET", "/api/jobs")).json().jobs.map((job: { id: string }) => job.id);
  expect(await ids(device)).toContain(jobId);
  expect(await ids(agent)).not.toContain(jobId);
  expect((await call(device, "GET", `/api/jobs/${jobId}`)).statusCode).toBe(200);
  expect((await call(agent, "GET", `/api/jobs/${jobId}`)).statusCode).toBe(404);
});

it("streams files and covers to the device but keeps token management in the browser", async () => {
  expect((await call(device, "GET", `/files/${fileId}`)).statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url: `/files/${fileId}`, headers: { ...device, range: "bytes=0-9" } })).statusCode).toBe(206);
  // A WAV has no embedded cover: the route itself answers (404 «no cover»), not the auth check.
  const cover = await call(device, "GET", `/api/items/${itemId}/artwork?size=cover`);
  expect([200, 404]).toContain(cover.statusCode);
  expect(cover.statusCode === 404 ? cover.json().error.code : "ok").not.toBe("unauthorized");
  for (const who of [device, agent]) {
    expect((await call(who, "GET", "/api/tokens")).statusCode).toBe(403);
    expect((await call(who, "POST", "/api/tokens", { name: "x" })).statusCode).toBe(403);
  }
  expect((await call(browser, "GET", "/api/tokens")).statusCode).toBe(200);
});

it("passes every browser guard with a device token and keeps the agent out of them", async () => {
  const playlist = await ctx.library.savePlaylist(ctx.userId, {
    title: "Mix", definition: { version: 1, sort: "title", rule: { type: "items", ids: [itemId] } },
  });
  const p = playlist.id;
  const definition = { version: 1, sort: "title", rule: { type: "items", ids: [itemId] } };
  // One representative route per guarded group: [method, url, payload, the agent is refused].
  const routes: Array<[method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload: object | undefined, agentRefused: boolean]> = [
    ["GET", "/api/library/overview", undefined, true],
    ["POST", "/api/library/page", { filters: {} }, true],
    ["POST", "/api/library/items", { ids: [itemId] }, true],
    ["GET", `/api/playlists/${p}`, undefined, true],
    ["GET", `/api/playlists/${p}/detail`, undefined, true],
    ["GET", `/api/playlists/${p}/exclusions`, undefined, true],
    ["GET", `/api/playlists/${p}/playback`, undefined, true],
    ["POST", "/api/playlists/preview", { definition, cards: true }, true],
    ["GET", "/api/classification/latest", undefined, true],
    ["GET", "/api/youtube-sync/preference", undefined, true],
    ["GET", "/api/youtube-sync/notices", undefined, true],
    ["GET", `/api/playlists/${p}/youtube-sync`, undefined, true],
    ["GET", "/api/notes", undefined, true],
    ["PATCH", `/api/items/${itemId}/favorite`, { favorite: true }, true],
    ["GET", `/api/items/${itemId}/replacements`, undefined, true],
    ["GET", "/api/history/summary", undefined, true],
    ["GET", "/api/history/preference", undefined, true],
    ["PUT", "/api/settings", { agentPrivateBackups: false }, true],
    ["GET", "/api/library", undefined, false],
    ["GET", "/api/jobs", undefined, false],
    ["GET", "/api/exports/estimate?mode=light", undefined, false],
  ];
  const rows = (await call(device, "GET", `/api/playlists/${p}/detail`)).json();
  routes.push(["POST", `/api/playlists/${p}/rows`, { offset: 0, changeToken: rows.changeToken ?? "x", validUntil: rows.validUntil ?? null }, true]);
  for (const [method, url, payload, agentRefused] of routes) {
    const asDevice = await call(device, method, url, payload);
    expect([401, 403], `${method} ${url} with a device token: ${asDevice.body.slice(0, 200)}`).not.toContain(asDevice.statusCode);
    expect(asDevice.statusCode, `${method} ${url}`).toBeLessThan(500);
    if (agentRefused) expect((await call(agent, method, url, payload)).statusCode, `${method} ${url} with an agent token`).toBe(403);
  }
});
