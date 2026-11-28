import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";
import { join } from "node:path";
import ffmpeg from "ffmpeg-static";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "./app";
import { testContext } from "./test-utils";
import { mediaBytes } from "./kaname";
import { replaceSource } from "./source-selection";
import { deleteSources } from "./source-removal";

const run = promisify(execFile);

describe("deleting a single source", () => {
  let ctx: Awaited<ReturnType<typeof testContext>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let cookie: string;
  let client: Client;
  beforeEach(async () => {
    ctx = await testContext();
    app = await createApp({ db: ctx.db, storageRoot: ctx.root });
    cookie = `hibiki_session=${await app.auth.createSession(ctx.userId)}`;
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const { token } = await app.auth.createToken(ctx.userId, "source-removal-test");
    client = new Client({ name: "source-removal-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: "Bearer " + token } } }));
  });
  afterEach(async () => {
    await client.close();
    await app.close();
    await ctx.close();
  });
  const sine = (hz: number) => ["-f", "lavfi", "-i", `sine=f=${hz}:d=0.4`, "-ac", "2"];
  const make = async (name: string, args: string[]) => {
    const file = join(ctx.root, name);
    await run(String(ffmpeg), ["-hide_banner", "-loglevel", "error", "-y", ...args, file], { timeout: 20_000 });
    return file;
  };
  const mp3 = (hz = 440) => make(`a${hz}.mp3`, [...sine(hz), "-c:a", "libmp3lame", "-b:a", "128k"]);
  const flac = (hz = 440) => make(`a${hz}.flac`, [...sine(hz), "-c:a", "flac"]);
  const aac = (hz = 440) => make(`a${hz}.m4a`, [...sine(hz), "-c:a", "aac", "-b:a", "96k"]);
  const add = async (itemId: string, path: string) => {
    const known = new Set((await ctx.library.getItem(ctx.userId, itemId)).sources.map(s => s.id));
    return (await ctx.library.importLocal(ctx.userId, path, { itemId })).item.sources.find(s => !known.has(s.id))!;
  };
  const prefer = (itemId: string, sourceId: string) => replaceSource(ctx.db, ctx.root, ctx.userId, itemId, { sourceId });
  const exists = (path: string) => access(join(ctx.root, path)).then(() => true, () => false);
  const remove = (itemId: string, sourceId: string, owner = cookie) => app.inject({
    method: "DELETE", url: `/api/items/${itemId}/sources/${sourceId}`, headers: { cookie: owner },
  });
  const mcp = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "media_delete_sources", arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    return result.isError ? { error: text } : JSON.parse(text);
  };

  /** A recording first imported as MP3 that later got a FLAC, which plays now. */
  async function upgraded(hz = 440) {
    const { item } = await ctx.library.importLocal(ctx.userId, await mp3(hz), { title: "Morgana " + hz });
    const old = item.sources[0]!;
    const better = await add(item.id, await flac(hz));
    await prefer(item.id, better.id);
    const oldFile = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: old.fileId! } });
    return { item, old, better, oldFile };
  }

  it("removes the old MP3 next to a FLAC and keeps the recording, tags and playlists", async () => {
    const { item, old, better, oldFile } = await upgraded();
    const tag = await ctx.library.createTag(ctx.userId, { name: "Morgana" });
    await ctx.library.updateItem(ctx.userId, item.id, { tagIds: [tag.id] });
    const playlist = await ctx.library.savePlaylist(ctx.userId, {
      title: "Mix", definition: { version: 1, sort: "source", rule: { type: "items", ids: [item.id] } },
    });
    const before = await mediaBytes(ctx.db, ctx.userId);
    expect(await exists(oldFile.path)).toBe(true);

    const response = await remove(item.id, old.id);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ deleted: 1, freedBytes: Number(oldFile.bytes) });
    expect(body.item.sources.map((s: { id: string }) => s.id)).toEqual([better.id]);
    expect(body.item).toMatchObject({ id: item.id, preferredSourceId: better.id, audioQuality: { format: "flac" } });
    expect(body.item.tags.map((t: { id: string }) => t.id)).toEqual([tag.id]);
    expect(await ctx.db.mediaFile.findUnique({ where: { id: oldFile.id } })).toBeNull();
    expect(await exists(oldFile.path)).toBe(false);
    expect(await mediaBytes(ctx.db, ctx.userId)).toBe(before - Number(oldFile.bytes));
    expect(await ctx.db.kanameStorage.count({ where: { ownerId: ctx.userId } })).toBe(0);
    expect((await ctx.library.listPlaylists(ctx.userId)).find(p => p.id === playlist.id)?.definition.rule)
      .toEqual({ type: "items", ids: [item.id] });
  });

  it("moves the preferred source to the best remaining sound", async () => {
    const { item } = await ctx.library.importLocal(ctx.userId, await aac(), { title: "Song" });
    const playing = item.sources[0]!;
    await prefer(item.id, playing.id);
    await add(item.id, await mp3());
    const best = await add(item.id, await flac());
    const result = await mcp({ sources: [{ itemId: item.id, sourceId: playing.id }], confirm: true });
    expect(result).toMatchObject({ deleted: 1, items: [{ itemId: item.id, preferredSourceId: best.id }] });
    expect((await ctx.library.getItem(ctx.userId, item.id)).audioQuality).toMatchObject({ format: "flac", sourceId: best.id });
  });

  it("refuses to lose the last playable sound, an original, a YouTube link or someone else's source", async () => {
    const { item } = await ctx.library.importLocal(ctx.userId, await mp3(), { title: "Only" });
    expect((await remove(item.id, item.sources[0]!.id)).json()).toMatchObject({ error: { code: "last_source" } });

    const adpcm = (await ctx.library.importLocal(ctx.userId,
      await make("adpcm.wav", ["-f", "lavfi", "-i", "sine=d=0.4", "-ac", "1", "-c:a", "adpcm_ima_wav"]), { title: "ADPCM" })).item;
    const original = adpcm.sources.find(s => s.reason === "unsupported_codec")!;
    const copy = adpcm.sources.find(s => s.status === "available")!;
    await add(adpcm.id, await mp3(550));
    expect((await remove(adpcm.id, original.id)).json()).toMatchObject({ error: { code: "source_original" } });
    expect((await remove(adpcm.id, copy.id)).statusCode).toBe(200);

    const youtube = (await ctx.library.upsertYoutube(ctx.userId, { externalId: "dQw4w9WgXcQ", title: "Clip", available: true })).item;
    await add(youtube.id, await flac(660));
    expect((await remove(youtube.id, youtube.sources[0]!.id)).json()).toMatchObject({ error: { code: "source_not_local" } });

    const sounded = await upgraded(330);
    await ctx.db.visualTrack.create({ data: { id: "track", ownerId: ctx.userId, signature: "s", fileId: sounded.better.fileId!, duration: 0.4 } });
    await ctx.db.itemVisual.create({ data: { itemId: sounded.item.id, soundSourceId: sounded.old.id, visualTrackId: "track" } });
    expect((await remove(sounded.item.id, sounded.old.id)).json()).toMatchObject({ error: { code: "visual_sound" } });

    const { old } = await upgraded(770);
    const stranger = `hibiki_session=${await app.auth.createSession(ctx.otherUserId)}`;
    const foreign = await remove((await ctx.db.source.findUniqueOrThrow({ where: { id: old.id } })).itemId, old.id, stranger);
    expect(foreign.statusCode).toBe(404);
    expect(await ctx.db.source.count({ where: { id: old.id } })).toBe(1);
  });

  it("keeps a file that another recording still plays", async () => {
    const { item, old, oldFile } = await upgraded();
    const other = (await ctx.library.importLocal(ctx.userId, await aac(880), { title: "Other" })).item;
    const shared = await prefer(other.id, old.id);
    expect(shared).toMatchObject({ status: "applied" });
    const result = await mcp({ sources: [{ itemId: item.id, sourceId: old.id }], confirm: true });
    expect(result).toMatchObject({ deleted: 1, freedBytes: 0, removedFiles: 0 });
    expect(await exists(oldFile.path)).toBe(true);
    expect((await ctx.library.getItem(ctx.userId, other.id)).preferredSourceId).toBe(shared.sourceId);
  });

  it("applies a batch atomically", async () => {
    const first = await upgraded(440);
    const second = await upgraded(550);
    const lone = (await ctx.library.importLocal(ctx.userId, await mp3(990), { title: "Lone" })).item;
    const failed = await mcp({ confirm: true, sources: [
      { itemId: first.item.id, sourceId: first.old.id },
      { itemId: lone.id, sourceId: lone.sources[0]!.id },
    ] });
    expect(failed.error).toMatch(/последний доступный источник/);
    expect(await ctx.db.source.count({ where: { id: first.old.id } })).toBe(1);
    expect(await exists(first.oldFile.path)).toBe(true);

    const done = await mcp({ confirm: true, sources: [
      { itemId: first.item.id, sourceId: first.old.id },
      { itemId: first.item.id, sourceId: first.old.id },
      { itemId: second.item.id, sourceId: second.old.id },
    ] });
    expect(done).toMatchObject({ deleted: 2, removedFiles: 2, freedBytes: Number(first.oldFile.bytes) + Number(second.oldFile.bytes) });
    expect([await exists(first.oldFile.path), await exists(second.oldFile.path)]).toEqual([false, false]);
  });

  it("does not report a reused import of a file that a parallel deletion just retired", async () => {
    const { item, old, oldFile } = await upgraded();
    const path = join(ctx.root, "a440.mp3");
    await expect(ctx.library.importLocal(ctx.userId, path, {
      itemId: item.id,
      prepareValidateAccess: async () => {
        await deleteSources(ctx.db, ctx.root, ctx.userId, [{ itemId: item.id, sourceId: old.id }]);
        return async () => {};
      },
    })).rejects.toMatchObject({ code: "source_changed" });
    expect(await exists(oldFile.path)).toBe(false);
    const again = await ctx.library.importLocal(ctx.userId, path, { itemId: item.id });
    expect(again.item.sources).toHaveLength(2);
    expect(await exists(oldFile.path)).toBe(true);
  });

  it("frees the files of a deleted recording unless another recording uses them", async () => {
    const { item, old, better, oldFile } = await upgraded();
    const other = (await ctx.library.importLocal(ctx.userId, await aac(880), { title: "Other" })).item;
    await prefer(other.id, old.id);
    const flacFile = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: better.fileId! } });
    expect((await app.inject({ method: "DELETE", url: `/api/items/${item.id}`, headers: { cookie } })).statusCode).toBe(200);
    expect(await ctx.db.mediaFile.findUnique({ where: { id: flacFile.id } })).toBeNull();
    expect(await exists(flacFile.path)).toBe(false);
    expect(await exists(oldFile.path)).toBe(true);
    expect(await ctx.db.kanameStorage.count({ where: { ownerId: ctx.userId } })).toBe(0);
  });
});
