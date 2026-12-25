import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { pruneArtworkCache } from "./artwork";
import { mediaBytes } from "./kaname";
import { testContext, wav } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let endpoint: string, client: Client;
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  client = await connect(ctx.userId);
});
afterEach(async () => { vi.restoreAllMocks(); await client.close(); await app.close(); await ctx.close(); });

async function connect(userId: string) {
  const { token } = await app.auth.createToken(userId, "covers");
  const next = new Client({ name: "covers", version: "1" });
  await next.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint), { requestInit: { headers: { authorization: "Bearer " + token } } }));
  return next;
}
async function call(name: string, args: Record<string, unknown>, who = client) {
  const result = await who.callTool({ name, arguments: args });
  const value = JSON.parse((result.content as { text: string }[])[0].text);
  if (result.isError) throw Object.assign(new Error(value.error.message), value.error);
  return value;
}
async function picture(color: string, size = "2000x1000", name = color + ".png") {
  const path = join(ctx.root, name);
  await promisify(execFile)(String(ffmpeg), ["-loglevel", "error", "-f", "lavfi", "-i", `color=${color}:s=${size}`, "-frames:v", "1", "-y", path]);
  return (await import("node:fs/promises")).readFile(path);
}
async function send(uploadUrl: string, bytes: Uint8Array) {
  const body = new FormData();
  body.set("file", new Blob([new Uint8Array(bytes)]), "cover.png");
  const response = await fetch(new URL(new URL(uploadUrl).pathname, endpoint), { method: "POST", body });
  return { status: response.status, body: await response.json() as any };
}
async function change(target: object, bytes: Uint8Array, who = client) {
  const { uploads: [{ uploadUrl }] } = await call("cover_upload_begin", { covers: [target] }, who);
  return send(uploadUrl, bytes);
}
async function get(userId: string, url: string) {
  return app.inject({ url, headers: { cookie: "hibiki_session=" + await app.auth.createSession(userId) } });
}
const youtube = async (owner: string, externalId: string) =>
  (await ctx.library.upsertYoutube(owner, { externalId, title: externalId, thumbnail: `https://i.ytimg.com/vi/${externalId}/hqdefault.jpg` })).item;
const width = (webp: Buffer) => webp.toString("latin1", 12, 16) === "VP8 " ? webp.readUInt16LE(26) & 0x3fff : 1 + (webp.readUIntLE(webp.indexOf("VP8X") + 12, 3));
const covers = () => ctx.db.cover.count();

describe("own covers through MCP", () => {
  it("puts one picture on several records and a playlist and serves it everywhere", async () => {
    const a = await youtube(ctx.userId, "aaaaaaaaaaa"), b = await youtube(ctx.userId, "bbbbbbbbbbb");
    const list = await ctx.library.savePlaylist(ctx.userId, { title: "P", definition: { version: 1, sort: "source", rule: { type: "items", ids: [a.id] } } });
    const before = await mediaBytes(ctx.db, ctx.userId);
    const result = await change({ itemIds: [a.id, b.id], playlistIds: [list.id] }, await picture("red"));
    expect(result).toMatchObject({ status: 200, body: { ok: true, itemIds: [a.id, b.id], playlistIds: [list.id] } });
    expect(await covers()).toBe(1);
    expect(await mediaBytes(ctx.db, ctx.userId) - before).toBe(result.body.bytes);
    const card = await call("media_get", { itemId: a.id });
    expect(card.coverUrl).toMatch(new RegExp(`^/api/items/${a.id}/artwork\\?v=[a-f0-9]{64}$`));
    expect(card.sources[0].thumbnail).toBe(card.coverUrl);
    const full = await get(ctx.userId, card.coverUrl);
    expect(full).toMatchObject({ statusCode: 200, headers: { "content-type": "image/webp", "cache-control": expect.stringContaining("immutable") } });
    expect(width(full.rawPayload)).toBe(1280);
    const thumb = await get(ctx.userId, card.coverUrl + "&size=thumb");
    expect(thumb.rawPayload.length).toBeLessThan(full.rawPayload.length + 1);
    const playlist = await ctx.library.getPlaylist(ctx.userId, list.id);
    expect((await get(ctx.userId, playlist.coverUrl!)).rawPayload).toEqual(full.rawPayload);
    // Large and small pages build the cards through different queries.
    for (const ids of [[a.id], Array(30).fill(a.id)])
      expect((await ctx.db.$transaction(tx => ctx.library.itemWindow(tx, ctx.userId, ids)))[0].coverUrl).toBe(card.coverUrl);
    const overview = (await get(ctx.userId, "/api/library/overview?playlists=summary")).json();
    expect(overview.playlists[0].coverUrls[0]).toBe(playlist.coverUrl + "&size=cover");
    await ctx.db.user.delete({ where: { id: ctx.userId } });
    expect(await covers()).toBe(0);
    await ctx.db.user.create({ data: { id: ctx.userId, login: "alice", passwordHash: "test" } });
  });

  it("replaces, clears and forgets unused pictures", async () => {
    const a = await youtube(ctx.userId, "aaaaaaaaaaa"), b = await youtube(ctx.userId, "bbbbbbbbbbb");
    await change({ itemIds: [a.id, b.id] }, await picture("red"));
    const first = (await call("media_get", { itemId: a.id })).coverUrl;
    await get(ctx.userId, first + "&size=thumb");
    await change({ itemIds: [a.id] }, await picture("blue"));
    expect((await call("media_get", { itemId: a.id })).coverUrl).not.toBe(first);
    expect(await covers()).toBe(2);
    await call("cover_clear", { itemIds: [b.id] });
    expect(await covers()).toBe(1);
    const card = await call("media_get", { itemId: b.id });
    expect(card.coverUrl).toBeUndefined();
    expect(card.sources[0].thumbnail).toContain("i.ytimg.com");
    await pruneArtworkCache(ctx.db, ctx.root);
    const cache = join(ctx.root, "cache", "artwork", ctx.userId);
    await mkdir(cache, { recursive: true });
    expect((await readdir(cache)).filter(name => first.includes(name.slice(0, 64)))).toEqual([]);
    await ctx.library.deleteItem(ctx.userId, a.id);
    expect(await covers()).toBe(0);
  });

  it("shows the same picture again after it was cleared while its page was loading", async () => {
    const songs = await Promise.all(Array.from({ length: 6 }, (_, i) => youtube(ctx.userId, "aaaaaaaaaa" + i)));
    const colors = await Promise.all(songs.map((_, i) => picture("0x" + (i + 1) + "0" + (i + 1) + "0ff", "1200x1200", i + ".png")));
    const targets = songs.map(song => ({ itemIds: [song.id] }));
    await Promise.all(targets.map((target, i) => change(target, colors[i]!)));
    const urls = await Promise.all(songs.map(async song => (await call("media_get", { itemId: song.id })).coverUrl + "&size=cover"));
    const cookie = "hibiki_session=" + await app.auth.createSession(ctx.userId);
    const load = () => Promise.all(urls.map(async url => (await app.inject({ url, headers: { cookie } })).statusCode));
    const loading = load();
    await call("cover_clear", { itemIds: songs.map(song => song.id) });
    await loading;
    // The row disappears between the check and the read, as in the race above.
    const { ArtworkService } = await import("./artwork");
    const service = new ArtworkService(ctx.db, ctx.root) as any;
    const id = new URL(urls[0]!, "http://x").searchParams.get("v")!;
    await expect(service.own(ctx.userId, id, "cover")).rejects.toMatchObject({ code: "artwork_not_found" });
    await Promise.all(targets.map((target, i) => change(target, colors[i]!)));
    expect(await load()).toEqual(songs.map(() => 200));
    expect((await service.own(ctx.userId, id, "cover")).mime).toBe("image/webp");
  });

  it("accepts a batch of large files sent at once", async () => {
    const songs = await Promise.all(Array.from({ length: 40 }, (_, i) => youtube(ctx.userId, "bbbbbbbbb" + String(i).padStart(2, "0"))));
    const { uploads } = await call("cover_upload_begin", { covers: songs.map(song => ({ itemIds: [song.id] })) });
    // Valid PNG followed by padding: big uploads, cheap pictures.
    const body = Buffer.concat([await picture("green", "64x64"), Buffer.alloc(4 * 1024 ** 2)]);
    const results = await Promise.all(uploads.map((upload: { uploadUrl: string }) => send(upload.uploadUrl, body)));
    expect(results.map(result => result.status)).toEqual(songs.map(() => 200));
    expect(await ctx.db.item.count({ where: { coverId: { not: null } } })).toBe(40);
    expect(await covers()).toBe(1);
  });

  it("refuses foreign targets, bad files and used links", async () => {
    const stranger = ctx.otherUserId;
    const own = await youtube(ctx.userId, "aaaaaaaaaaa"), foreign = await youtube(stranger, "bbbbbbbbbbb");
    await expect(call("cover_upload_begin", { covers: [{ itemIds: [own.id, foreign.id] }] })).rejects.toMatchObject({ code: "item_not_found" });
    await expect(call("cover_upload_begin", { covers: [{}] })).rejects.toMatchObject({ code: "cover_target" });
    await expect(call("cover_clear", { playlistIds: ["nope"] })).rejects.toMatchObject({ code: "playlist_not_found" });
    const svg = await change({ itemIds: [own.id] }, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"));
    expect(svg).toMatchObject({ status: 422, body: { error: { code: "cover_format" } } });
    const broken = await change({ itemIds: [own.id] }, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
    expect(broken).toMatchObject({ status: 422, body: { error: { code: "cover_unreadable" } } });
    expect(await change({ itemIds: [own.id] }, Buffer.alloc(11 * 1024 ** 2))).toMatchObject({ status: 413 });
    const { uploads: [{ uploadUrl }] } = await call("cover_upload_begin", { covers: [{ itemIds: [own.id] }] });
    expect((await send(uploadUrl, await picture("red"))).status).toBe(200);
    expect((await send(uploadUrl, await picture("red"))).status).toBe(401);
    const url = (await call("media_get", { itemId: own.id })).coverUrl;
    expect((await get(stranger, url)).statusCode).toBe(404);
  });

  it("shows the author's cover by link, and the recipient's own one only to them", async () => {
    const friend = ctx.otherUserId;
    const own = await youtube(ctx.userId, "aaaaaaaaaaa");
    await change({ itemIds: [own.id] }, await picture("red"));
    const link = await app.sharing.create(ctx.userId, "item", own.id);
    const token = link.url!.split("/").at(-1)!;
    const opened = (await app.sharing.open(friend, token)).items[0];
    expect(opened.sources[0].thumbnail).toMatch(/\/artwork$/);
    const authors = await get(friend, opened.sources[0].thumbnail!);
    expect(authors.statusCode).toBe(200);
    const saved = await app.sharing.save(friend, token);
    const other = await connect(friend);
    expect(await change({ itemIds: [saved.id] }, await picture("blue"), other)).toMatchObject({ status: 200 });
    const card = await call("media_get", { itemId: saved.id }, other);
    await other.close();
    expect(card.sources[0].thumbnail).toBe(card.coverUrl);
    expect((await get(friend, card.coverUrl)).rawPayload).not.toEqual(authors.rawPayload);
    expect((await get(friend, opened.sources[0].thumbnail!)).rawPayload).toEqual(authors.rawPayload);
  });

  async function view(args: Record<string, unknown>, who = client) {
    const result = await who.callTool({ name: "cover_get", arguments: args });
    const [text, ...images] = result.content as Array<{ type: string; text: string; data: string; mimeType: string }>;
    if (result.isError) throw Object.assign(new Error(text!.text), JSON.parse(text!.text).error);
    expect(images.every(image => image.type === "image")).toBe(true);
    return { covers: JSON.parse(text!.text).covers as any[], images: images.map(image => ({ mime: image.mimeType, bytes: Buffer.from(image.data, "base64") })) };
  }
  /** Answers only the YouTube picture host; everything else goes to the network as before. */
  function youtubePictures(answer: (url: string) => Response) {
    const real = globalThis.fetch, asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new URL(url).hostname !== "i.ytimg.com") return real(input, init);
      asked.push(url);
      return answer(url);
    });
    return asked;
  }
  async function song(name: string, cover?: Buffer) {
    const plain = join(ctx.root, name + ".wav"), path = join(ctx.root, name + (cover ? ".mp3" : ".wav"));
    await writeFile(plain, wav(1));
    if (cover) {
      const art = join(ctx.root, name + ".png");
      await writeFile(art, cover);
      await promisify(execFile)(String(ffmpeg), ["-loglevel", "error", "-i", plain, "-i", art, "-map", "0:a", "-map", "1:v", "-c:v", "copy", "-disposition:v", "attached_pic", path]);
    }
    return (await ctx.library.importLocal(ctx.userId, path)).item;
  }

  it("shows the current cover of records with its origin, in the order of the request", async () => {
    const jpeg = await picture("yellow", "480x360", "yt.jpg"), placeholder = await picture("gray", "120x90", "gray.jpg");
    const asked = youtubePictures(url => new Response(new Uint8Array(url.includes("sddefault") ? placeholder : jpeg)));
    const own = await youtube(ctx.userId, "aaaaaaaaaaa"), video = await youtube(ctx.userId, "bbbbbbbbbbb");
    const tagged = await song("tagged", await picture("green", "800x800")), bare = await song("bare");
    await change({ itemIds: [own.id] }, await picture("red"));
    const { covers: list, images } = await view({ itemIds: [video.id, own.id, bare.id, tagged.id] });
    expect(list.map(({ itemId, source, image }) => [itemId, source, image])).toEqual([
      [video.id, "youtube", 1], [own.id, "own", 2], [bare.id, "none", undefined], [tagged.id, "file", 3],
    ]);
    expect(asked).toEqual(["sddefault", "hqdefault"].map(size => `https://i.ytimg.com/vi/bbbbbbbbbbb/${size}.jpg`));
    expect(images.map(image => image.mime)).toEqual(["image/jpeg", "image/webp", "image/webp"]);
    expect(images[0]!.bytes).toEqual(jpeg);
    expect(images.slice(1).map(image => width(image.bytes))).toEqual([640, 640]);
    expect(list[1]).toMatchObject({ title: "aaaaaaaaaaa", mime: "image/webp", bytes: images[1]!.bytes.length });
  });

  it("shows the cover of a playlist: own, then the one the catalogue takes from its records", async () => {
    const bare = await song("bare"), tagged = await song("tagged", await picture("green", "800x800"));
    const definition = (ids: string[]) => ({ version: 1 as const, sort: "source" as const, rule: { type: "items" as const, ids } });
    const list = await ctx.library.savePlaylist(ctx.userId, { title: "P", definition: definition([bare.id, tagged.id]) });
    const empty = await ctx.library.savePlaylist(ctx.userId, { title: "E", definition: definition([bare.id]) });
    const fresh = await view({ playlistIds: [list.id, empty.id] });
    expect(fresh.covers).toMatchObject([{ playlistId: list.id, title: "P", source: "file", fromItemId: tagged.id, image: 1 }, { playlistId: empty.id, source: "none" }]);
    while (await ctx.library.refreshDuePlaylistCounts());
    expect((await view({ playlistIds: [list.id] })).covers[0]).toMatchObject({ source: "file", fromItemId: tagged.id });
    // The first picture lies beyond the first records: only the computed tile knows it.
    const bareIds = await Promise.all(Array.from({ length: 25 }, async (_, i) => {
      const id = "bare-" + i;
      await ctx.db.item.create({ data: { id, ownerId: ctx.userId, kind: "audio", title: id, originalTitle: id } });
      return id;
    }));
    const video = await youtube(ctx.userId, "bbbbbbbbbbb");
    youtubePictures(() => { throw new TypeError("fetch failed"); });
    const long = await ctx.library.savePlaylist(ctx.userId, { title: "L", definition: definition([...bareIds, video.id]) });
    while (await ctx.library.refreshDuePlaylistCounts());
    expect((await view({ playlistIds: [long.id] })).covers[0]).toMatchObject({ source: "youtube", fromItemId: video.id, note: expect.any(String) });
    await change({ playlistIds: [list.id] }, await picture("blue"));
    const own = await view({ playlistIds: [list.id] });
    expect(own.covers[0]).toMatchObject({ source: "own", image: 1 });
    expect(own.covers[0].fromItemId).toBeUndefined();
    expect(own.images[0]!.bytes).not.toEqual(fresh.images[0]!.bytes);
  });

  it("takes the video's picture when the audio file of the same record has none, exactly as the catalogue tile", async () => {
    const jpeg = await picture("yellow", "480x360", "yt.jpg");
    const asked = youtubePictures(() => new Response(new Uint8Array(jpeg)));
    const first = await youtube(ctx.userId, "bbbbbbbbbbb"), second = await youtube(ctx.userId, "ccccccccccc");
    await writeFile(join(ctx.root, "bare.wav"), wav(1));
    await ctx.library.importLocal(ctx.userId, join(ctx.root, "bare.wav"), { itemId: first.id });
    for (const ids of [[first.id], [second.id, first.id]])
      expect((await view({ itemIds: ids })).covers.find(cover => cover.itemId === first.id)).toMatchObject({ source: "youtube" });
    const list = await ctx.library.savePlaylist(ctx.userId, { title: "P", definition: { version: 1, sort: "source", rule: { type: "items", ids: [first.id, second.id] } } });
    for (const ready of [false, true]) {
      if (ready) while (await ctx.library.refreshDuePlaylistCounts());
      asked.length = 0;
      expect((await view({ playlistIds: [list.id] })).covers[0]).toMatchObject({ source: "youtube", fromItemId: first.id, image: 1 });
      expect(asked).toEqual(["https://i.ytimg.com/vi/bbbbbbbbbbb/sddefault.jpg"]);
    }
    await change({ itemIds: [first.id] }, await picture("red"));
    expect((await view({ playlistIds: [list.id] })).covers[0]).toMatchObject({ source: "own", fromItemId: first.id });
  });

  it("keeps covers of others closed and shows the author's one only while the link works", async () => {
    const tagged = await song("tagged", await picture("green", "800x800"));
    const other = await connect(ctx.otherUserId);
    await expect(view({ itemIds: [tagged.id] }, other)).rejects.toMatchObject({ code: "item_not_found" });
    const link = await app.sharing.create(ctx.userId, "item", tagged.id);
    const saved = await app.sharing.save(ctx.otherUserId, link.url!.split("/").at(-1)!);
    expect((await view({ itemIds: [saved.id] }, other)).covers[0]).toMatchObject({ source: "author", image: 1 });
    await app.sharing.revoke(ctx.userId, link.id);
    expect(await view({ itemIds: [saved.id] }, other)).toMatchObject({ covers: [{ source: "none" }], images: [] });
    await change({ itemIds: [saved.id] }, await picture("blue"), other);
    expect((await view({ itemIds: [saved.id] }, other)).covers[0]).toMatchObject({ source: "own", image: 1 });
    await other.close();
  });

  it("keeps the answer when YouTube does not give a picture, and limits a request", async () => {
    const video = await youtube(ctx.userId, "bbbbbbbbbbb"), next = await youtube(ctx.userId, "ccccccccccc"), last = await youtube(ctx.userId, "ddddddddddd");
    youtubePictures(url => {
      if (url.includes("bbb")) throw new TypeError("fetch failed");
      return url.includes("ccc") ? new Response("<html>") : new Response(new Uint8Array(3 * 1024 ** 2).fill(255));
    });
    const { covers: list, images } = await view({ itemIds: [video.id, next.id, last.id] });
    expect(images).toEqual([]);
    for (const cover of list) expect(cover).toMatchObject({ source: "youtube", url: expect.stringContaining("https://i.ytimg.com/vi/"), note: expect.any(String) });
    await expect(view({})).rejects.toMatchObject({ code: "cover_target" });
    await expect(view({ itemIds: Array.from({ length: 6 }, (_, i) => "i" + i), playlistIds: Array.from({ length: 6 }, (_, i) => "p" + i) })).rejects.toMatchObject({ code: "cover_view_limit" });
  });
});
