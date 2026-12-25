import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backfillAudioIndexes } from "./audio-index";
import { createApp } from "./app";
import { AuthService } from "./auth";
import * as flacView from "./flac-view";
import { testContext, wav } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
async function addFlac(name: string, frequency: number, ownerId = ctx.userId) {
  const path = join(ctx.root, name);
  await promisify(execFile)(String(ffmpeg), ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=22`, "-c:a", "flac", path]);
  return (await ctx.library.importLocal(ownerId, path)).item.sources[0]!;
}
async function read(url: string) {
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  try {
    const cookie = "hibiki_session=" + await new AuthService(ctx.db).createSession(ctx.userId);
    return await app.inject({ url, headers: { cookie } });
  } finally { await app.close(); }
}
beforeEach(async () => { ctx = await testContext(); });
afterEach(async () => { vi.restoreAllMocks(); await ctx.close(); });

describe("stored FLAC index", () => {
  it("serves the first play from the index without scanning the file again", async () => {
    const source = await addFlac("one.flac", 440);
    const scanned = await read(source.audioStreamUrl!);
    expect(await backfillAudioIndexes(ctx.db, ctx.root)).toMatchObject({ stored: 1 });
    // A new modification time misses the in-memory cache of the first response.
    const file = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: source.fileId! } });
    const bytes = await readFile(join(ctx.root, file.path));
    await writeFile(join(ctx.root, file.path), bytes);
    const scan = vi.spyOn(flacView, "buildFlacView");
    const indexed = await read(source.audioStreamUrl!);
    expect(scan).not.toHaveBeenCalled();
    expect(indexed.statusCode).toBe(200);
    expect(indexed.rawPayload).toEqual(scanned.rawPayload);
    expect(await backfillAudioIndexes(ctx.db, ctx.root)).toMatchObject({ stored: 0 });
  });

  it("ignores an index of another version or file size", async () => {
    const source = await addFlac("one.flac", 440);
    await backfillAudioIndexes(ctx.db, ctx.root);
    const scan = vi.spyOn(flacView, "buildFlacView");
    for (const data of [{ fileBytes: 5n }, { version: 1 }]) {
      await ctx.db.audioIndex.update({ where: { fileId: source.fileId! }, data });
      const file = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: source.fileId! } });
      await writeFile(join(ctx.root, file.path), await readFile(join(ctx.root, file.path)));
      scan.mockClear();
      expect((await read(source.audioStreamUrl!)).statusCode).toBe(200);
      expect(scan).toHaveBeenCalledOnce();
    }
    expect(await backfillAudioIndexes(ctx.db, ctx.root)).toMatchObject({ stored: 1 });
  });

  it("keeps each owner within the limit and still plays files without an index", async () => {
    const first = await addFlac("one.flac", 440);
    const second = await addFlac("two.flac", 880);
    await addFlac("three.flac", 660, ctx.otherUserId);
    const room = first.audioViewStart!;
    expect(await backfillAudioIndexes(ctx.db, ctx.root, { limit: room })).toMatchObject({ stored: 2, overLimit: 1 });
    expect(await ctx.db.audioIndex.count({ where: { ownerId: ctx.userId } })).toBe(1);
    expect(await ctx.db.audioIndex.count({ where: { ownerId: ctx.otherUserId } })).toBe(1);
    for (const source of [first, second]) expect((await read(source.audioStreamUrl!)).statusCode).toBe(200);
  });

  it("removes the index with its file, skips other formats and survives a missing file", async () => {
    const source = await addFlac("one.flac", 440);
    const gone = await addFlac("two.flac", 880);
    const input = join(ctx.root, "sound.wav");
    await writeFile(input, wav());
    await ctx.library.importLocal(ctx.userId, input);
    const missing = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: gone.fileId! } });
    await rename(join(ctx.root, missing.path), join(ctx.root, "moved"));
    expect(await backfillAudioIndexes(ctx.db, ctx.root)).toMatchObject({ stored: 1, skipped: 1 });
    await ctx.db.source.deleteMany({ where: { fileId: source.fileId! } });
    await ctx.db.mediaFile.delete({ where: { id: source.fileId! } });
    expect(await ctx.db.audioIndex.count()).toBe(0);
  });
});
