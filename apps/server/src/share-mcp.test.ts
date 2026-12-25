import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import type { ItemDto, JobDto, ShareLinkDto } from "@hibiki/contracts";
import { createApp } from "./app";
import { testContext, wav } from "./test-utils";

describe("sharing through MCP and the copy worker", () => {
  let context: Awaited<ReturnType<typeof testContext>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let base: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    context = await testContext();
    app = await createApp({ db: context.db, storageRoot: context.root });
    base = await app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await app.close();
    await context.close();
  });

  async function connect(id: string) {
    const { token } = await app.auth.createToken(id, "share-test");
    const client = new Client({ name: "share-test", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }

  async function call<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { text: string }[];
    return { error: result.isError === true, data: JSON.parse(content[0].text) as T };
  }

  it("manages a link across accounts and preserves an explicitly copied file after revoke", async () => {
    const author = await connect(context.userId);
    const viewer = await connect(context.otherUserId);
    const names = (await author.listTools()).tools.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining([
      "share_create", "share_list", "share_set_expiry", "share_revoke", "share_open", "share_save", "share_copy",
    ]));
    const path = join(context.root, "sample.wav");
    await writeFile(path, wav());
    const { item } = await context.library.importLocal(context.userId, path);
    const created = await call<ShareLinkDto>(author, "share_create", { kind: "item", targetId: item.id });
    expect(created.error).toBe(false);
    const link = created.data;
    expect(link.url).toMatch(/\/share\/[\w-]+$/);
    expect(link.expiresAt).toBeNull();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    expect((await call<ShareLinkDto>(author, "share_set_expiry", { id: link.id, expiresAt })).data)
      .toMatchObject({ id: link.id, url: link.url, expiresAt });
    expect((await call(viewer, "share_revoke", { id: link.id })).error).toBe(true);
    expect((await call(viewer, "share_open", { url: link.url })).data)
      .toMatchObject({ kind: "item", sharedBy: "alice" });
    const saved = await call<{ id: string }>(viewer, "share_save", { url: link.url });
    expect(saved.error).toBe(false);
    expect(await context.db.mediaFile.count({ where: { ownerId: context.otherUserId } })).toBe(0);

    expect(await call(viewer, "share_copy", { itemId: saved.data.id })).toMatchObject({ error: true, data: { error: { code: "share_copy_forbidden" } } });
    await call(author, "share_set_reshare", { id: link.id, allowReshare: true });
    expect((await call<ItemDto>(viewer, "media_get", { itemId: saved.data.id })).data.shared).toMatchObject({ reshare: true, copyBytes: wav().length });
    const copy = await call<JobDto>(viewer, "share_copy", { itemId: saved.data.id });
    expect(copy.error).toBe(false);
    expect(copy.data.kind).toBe("shared-copy");
    expect(await app.jobs.runOnce()).toBe(true);
    expect(await app.jobs.get(context.otherUserId, copy.data.id)).toMatchObject({ state: "done" });
    expect((await call(author, "share_revoke", { id: link.id })).error).toBe(false);
    expect((await call(viewer, "share_open", { url: link.url })).error).toBe(true);
    const own = (await context.library.getItem(context.otherUserId, saved.data.id)).sources.find(source => source.fileId && !source.shared);
    expect(own?.hash).toBe(item.sources[0].hash);
    const session = await app.auth.createSession(context.otherUserId);
    const media = await app.inject({ url: own!.streamUrl!, cookies: { hibiki_session: session }, headers: { range: "bytes=0-43" } });
    expect(media.statusCode).toBe(206);
    expect(media.rawPayload.subarray(0, 4).toString()).toBe("RIFF");
  });

  it("updates a link's playlist permission independently of its expiry through HTTP and MCP", async () => {
    const author = await connect(context.userId);
    const viewer = await connect(context.otherUserId);
    const { item } = await context.library.upsertYoutube(context.userId, { externalId: "abcdefghijk" });
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const { data: link } = await call<ShareLinkDto>(author, "share_create", { kind: "item", targetId: item.id, expiresAt });
    expect(link).toMatchObject({ allowReshare: false, expiresAt });
    const cookies = { hibiki_session: await app.auth.createSession(context.userId) };
    const url = "/api/share-links/" + link.id;
    const update = await app.inject({ method: "PATCH", url, cookies, payload: { allowReshare: true } });
    expect(update.statusCode).toBe(200);
    expect(update.json()).toMatchObject({ url: link.url, allowReshare: true, expiresAt });
    expect((await call(viewer, "share_set_reshare", { id: link.id, allowReshare: false })).error).toBe(true);
    expect((await call(author, "share_set_expiry", { id: link.id, expiresAt: null })).data)
      .toMatchObject({ allowReshare: true, expiresAt: null });
    expect((await call(author, "share_set_reshare", { id: link.id, allowReshare: false })).data)
      .toMatchObject({ url: link.url, allowReshare: false, expiresAt: null });
    expect((await app.inject({ method: "PATCH", url, cookies, payload: {} })).statusCode).toBe(400);
    await call(author, "share_revoke", { id: link.id });
    expect((await app.inject({ method: "PATCH", url, cookies, payload: { allowReshare: true } })).statusCode).toBe(409);
    const { data: another } = await call<ShareLinkDto>(author, "share_create", {
      kind: "item", targetId: item.id, allowReshare: true,
    });
    expect(another.allowReshare).toBe(true);
  });

  it("rechecks queued copies against revoked links before creating a file", async () => {
    const path = join(context.root, "queued.wav");
    await writeFile(path, wav());
    const { item } = await context.library.importLocal(context.userId, path);
    const author = await connect(context.userId);
    const viewer = await connect(context.otherUserId);
    const { data: link } = await call<ShareLinkDto>(author, "share_create", { kind: "item", targetId: item.id, allowReshare: true });
    const { data: saved } = await call<{ id: string }>(viewer, "share_save", { url: link.url });
    const { data: copy } = await call<JobDto>(viewer, "share_copy", { itemId: saved.id });
    await call(author, "share_revoke", { id: link.id });
    expect(await app.jobs.runOnce()).toBe(true);
    expect(await app.jobs.get(context.otherUserId, copy.id)).toMatchObject({ state: "failed" });
    expect(await context.db.mediaFile.count({ where: { ownerId: context.otherUserId } })).toBe(0);
  });

  it("reuses recipient storage on a repeated explicit copy", async () => {
    const path = join(context.root, "deduplicated.wav");
    await writeFile(path, wav());
    const [author, viewer] = await Promise.all([connect(context.userId), connect(context.otherUserId)]);
    const { item } = await context.library.importLocal(context.userId, path);
    const { data: link } = await call<ShareLinkDto>(author, "share_create", { kind: "item", targetId: item.id, allowReshare: true });
    const { data: saved } = await call<{ id: string }>(viewer, "share_save", { url: link.url });
    const cookie = await app.auth.createSession(context.otherUserId);
    for (let index = 0; index < 2; index++) {
      const res = await app.inject({ method: "POST", url: `/api/items/${saved.id}/shared-copy`, cookies: { hibiki_session: cookie }, payload: {} });
      expect(res.statusCode).toBe(200);
      await app.jobs.runOnce();
      expect(await app.jobs.get(context.otherUserId, res.json().id)).toMatchObject({ state: "done", result: { reused: index > 0 } });
    }
    expect(await context.db.mediaFile.count({ where: { ownerId: context.otherUserId } })).toBe(1);
  });

  it("moves a playlist of copied sounds under own clips back to the author's files in one agent call", async () => {
    const [author, viewer, friend] = await Promise.all([connect(context.userId), connect(context.otherUserId),
      context.db.user.create({ data: { id: "friend", login: "friend", passwordHash: "test" } }).then(() => connect("friend"))]);
    const originals: ItemDto[] = [];
    for (let index = 0; index < 3; index++) {
      const path = join(context.root, `song-${index}.wav`);
      await writeFile(path, wav(index + 1));
      originals.push((await context.library.importLocal(context.userId, path)).item);
    }
    const items = (ids: string[]) => ({ version: 1 as const, sort: "source" as const, rule: { type: "items" as const, ids }, manualOrder: ids });
    const shared = await context.library.savePlaylist(context.userId, { title: "Shared", definition: items(originals.map(row => row.id)) });
    const { data: grant } = await call<ShareLinkDto>(author, "share_create", { kind: "playlist", targetId: shared.id, allowReshare: true });
    const ids: string[] = [];
    for (const original of originals) ids.push((await call<{ id: string }>(viewer, "share_save", { url: grant.url, itemId: original.id })).data.id);
    const clip = join(context.root, "clip.mp4");
    await promisify(execFile)(String(ffmpeg), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=1", "-pix_fmt", "yuv420p", clip]);
    const donor = (await context.library.importLocal(context.otherUserId, clip)).item;
    const sources: Array<{ itemId: string; sourceId: string }> = [];
    for (const itemId of ids) {
      await call(viewer, "share_copy", { itemId });
      await app.jobs.runOnce();
      const own = (await call<ItemDto>(viewer, "media_get", { itemId })).data.sources.find(source => !source.shared)!;
      sources.push({ itemId, sourceId: own.id });
      await call(viewer, "media_set_visual", { itemId, visualSourceId: donor.sources[0].id, expectedRevision: 0 });
      await app.jobs.runOnce();
    }
    const mine = await context.library.savePlaylist(context.otherUserId, { title: "Openings", definition: items(ids) });
    const { data: link } = await call<ShareLinkDto>(viewer, "share_create", { kind: "playlist", targetId: mine.id });
    const total = [1, 2, 3].reduce((sum, seconds) => sum + wav(seconds).length, 0);

    const removed = await call(viewer, "media_delete_sources", { sources, confirm: true });
    expect(removed).toMatchObject({ error: false, data: { deleted: 3, freedBytes: total, removedFiles: 3,
      items: ids.map(itemId => ({ itemId, preferredSourceId: null, sharedSound: true })) } });
    expect(await context.db.mediaFile.count({ where: { ownerId: context.otherUserId, kind: "audio" } })).toBe(0);
    const cookies = async (id: string) => ({ hibiki_session: await app.auth.createSession(id) });
    const [viewerCookies, friendCookies] = [await cookies(context.otherUserId), await cookies("friend")];
    const opened = (await call<{ positions: string[]; items: ItemDto[] }>(friend, "share_open", { url: link.url })).data;
    expect(opened.positions).toEqual(ids);
    for (const [index, itemId] of ids.entries()) {
      const { data: card } = await call<ItemDto>(viewer, "media_get", { itemId });
      expect(card).toMatchObject({ duration: index + 1, shared: { available: true }, visual: { revision: 2 } });
      for (const [entry, session] of [[card, viewerCookies], [opened.items[index], friendCookies]] as const) {
        const sound = entry.sources.find(source => source.id === entry.visual!.soundSourceId)!;
        expect((await app.inject({ url: sound.streamUrl!, cookies: session })).rawPayload).toEqual(wav(index + 1));
        const picture = await app.inject({ url: entry.visual!.streamUrl, cookies: session, headers: { range: "bytes=0-99" } });
        expect(picture.statusCode).toBe(206);
      }
      // Deleting the same source again finds nothing and changes nothing.
      expect((await call(viewer, "media_delete_sources", { sources: [sources[index]], confirm: true })).error).toBe(true);
    }
  });
});
