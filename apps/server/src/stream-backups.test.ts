import { createHash } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { layoutZip } from "./export-zip";
import { StreamBackups } from "./stream-backups";
import { testContext, wav } from "./test-utils";

function archive(bytes: Buffer, note?: string, share = false) {
  const now = new Date().toISOString();
  const manifest = {
    format: "hibiki", version: 1, origin: "test-backup", createdAt: now,
    items: [{
      id: "song", title: "Песня", originalTitle: "Песня", kind: "audio",
      createdAt: now, duration: null, sources: [{ id: "source", fileId: "file", provider: "local", status: "available" }],
      tagIds: [], note,
    }],
    tags: [], playlists: [],
    files: [{
      id: "file", path: "files/sound.wav", hash: createHash("sha256").update(bytes).digest("hex"),
      mime: "audio/wav", bytes: bytes.length, kind: "audio", duration: null, included: true,
    }],
    settings: { volume: 0.8, repeat: "off", shuffle: false, queue: [], queueIndex: 0 },
  };
  const shareName = "files/001 - Трек.wav";
  const playlist = Buffer.from(`#EXTM3U
${shareName}
`);
  const raw = share ? {
    format: "hibiki", version: 3, kind: "share", appVersion: "1", origin: manifest.origin, createdAt: now,
    share: { title: "Подборка", sharedBy: "Друг", order: ["song"], playlistBytes: playlist.length },
    items: [{
      id: "song", title: "Песня", originalTitle: "Песня", kind: "audio", createdAt: now, duration: null,
      sources: [...manifest.items[0].sources, { id: "yt", provider: "youtube", status: "available", externalId: "abcdefghijk" }],
    }],
    files: [{ ...manifest.files[0], path: shareName }], visualTracks: [],
  } : manifest;
  return layoutZip([
    ["manifest.json", Buffer.from(JSON.stringify(raw))] as const,
    [share ? shareName : "files/sound.wav", bytes] as const,
    ...(share ? [["playlist.m3u8", playlist] as const] : []),
  ].map(([name, buffer]) => ({ name, size: buffer.length, crc32: crc32(buffer), source: { buffer } })), now);
}

it("shows preview before the complete archive and physically deduplicates between accounts", async () => {
  const ctx = await testContext();
  try {
    const sample = wav();
    const localPath = join(ctx.root, "sound.wav");
    await writeFile(localPath, sample);
    const donor = await ctx.library.importLocal(ctx.userId, localPath);
    const original = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: donor.item.sources[0].fileId } });
    const backups = new StreamBackups(ctx.db, ctx.library, ctx.root);
    const grant = await backups.begin(ctx.otherUserId, true);
    const zip = archive(sample);
    const offset = 1_000;
    await expect(backups.put(ctx.otherUserId, grant.jobId, true, { start: 0, end: offset - 1, total: zip.bytes }, zip.stream(0, offset - 1)))
      .resolves.toMatchObject({ done: false, offset });
    expect(JSON.parse((await ctx.db.job.findUniqueOrThrow({ where: { id: grant.jobId } })).resultJson!))
      .toMatchObject({ preview: { canApply: false, counts: { items: 1, files: 1 } } });
    await expect(backups.status(ctx.userId, grant.jobId, true)).rejects.toMatchObject({ status: 404 });

    await expect(backups.put(ctx.otherUserId, grant.jobId, true, { start: offset, end: zip.bytes - 1, total: zip.bytes }, zip.stream(offset)))
      .resolves.toMatchObject({ done: true, offset: zip.bytes });
    const { files, preview } = await backups.read(ctx.otherUserId, grant.jobId, true);
    expect(preview.canApply).toBe(true);
    expect((await lstat(files.get("files/sound.wav")!.path)).ino).toBe((await lstat(join(ctx.root, original.path))).ino);
    expect((await ctx.db.kanameStorage.findUniqueOrThrow({ where: { id: "stream-" + grant.jobId } })).bytes).toBe(BigInt(sample.length));
    await ctx.db.job.update({ where: { id: grant.jobId }, data: { updatedAt: new Date(0) } });
    await backups.expire();
    await expect(backups.read(ctx.otherUserId, grant.jobId, true)).rejects.toMatchObject({ status: 410 });
    expect(await ctx.db.kanameStorage.findUnique({ where: { id: "stream-" + grant.jobId } })).toBeNull();
    expect(await lstat(join(ctx.root, original.path))).toMatchObject({ nlink: 1 });
  } finally { await ctx.close(); }
});

it("checks private-data permission when an agent uploads and applies an archive", async () => {
  const ctx = await testContext();
  try {
    const backups = new StreamBackups(ctx.db, ctx.library, ctx.root);
    const grant = await backups.begin(ctx.userId, false);
    const zip = archive(wav(), "Личные заметки");
    const upload = () => backups.put(ctx.userId, grant.jobId, false, { start: 0, end: zip.bytes - 1, total: zip.bytes }, zip.stream());
    await expect(upload()).rejects.toMatchObject({ code: "browser_only" });
    await ctx.library.setSettings(ctx.userId, { agentPrivateBackups: true });
    await expect(upload()).resolves.toMatchObject({ done: true });
    await ctx.library.setSettings(ctx.userId, { agentPrivateBackups: false });
    await expect(backups.read(ctx.userId, grant.jobId, false)).rejects.toMatchObject({ code: "browser_only" });
    await expect(backups.read(ctx.userId, grant.jobId, true)).resolves.toMatchObject({ preview: { canApply: true } });
  } finally { await ctx.close(); }
});

it("resumes an archive over authenticated HTTP, applies it and keeps the second import idempotent", async () => {
  const { createApp } = await import("./app");
  const ctx = await testContext();
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const session = await app.auth.createSession(ctx.otherUserId);
    const head = { cookie: `hibiki_session=${session}` };
    const request = (name: string, init?: RequestInit) =>
      fetch(new URL(name, base), { ...init, headers: { ...head, ...init?.headers } });
    const zip = archive(wav());
    const segments: Buffer[] = [];
    for await (const part of zip.stream()) segments.push(part);
    const bytes = Buffer.concat(segments);
    const begin = async () => {
      const response = await request("/api/imports", { method: "POST" });
      expect(response.status).toBe(200);
      return response.json() as Promise<{ uploadUrl: string; jobId: string }>;
    };
    const put = async (url: string, start: number, end: number) => {
      const response = await request(url, { method: "PUT", headers: {
        "content-type": "application/octet-stream",
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
      }, body: new Uint8Array(bytes.subarray(start, end + 1)) });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result as { offset: number; done: boolean; jobId: string };
    };
    const first = await begin();
    expect(await put(first.uploadUrl, 0, 999)).toMatchObject({ done: false, offset: 1_000 });
    const status = await request(first.uploadUrl, { method: "HEAD" });
    expect(status.status).toBe(204);
    const checkpoint = Number(status.headers.get("upload-offset"));
    expect(checkpoint).toBeGreaterThan(0);
    expect(checkpoint).toBeLessThan(1_000);
    expect(await put(first.uploadUrl, checkpoint, bytes.length - 1)).toMatchObject({ done: true, offset: bytes.length });
    const apply = async (id: string) => {
      const response = await request(`/api/imports/${id}/apply`, { method: "POST" });
      expect(response.status).toBe(200);
      const job = await response.json() as { id: string };
      expect(await app.jobs.runOnce()).toBe(true);
      expect(await app.jobs.get(ctx.otherUserId, job.id, true)).toMatchObject({ state: "done" });
    };
    await apply(first.jobId);
    const second = await begin();
    expect(await put(second.uploadUrl, 0, bytes.length - 1)).toMatchObject({ done: true });
    await apply(second.jobId);
    expect(await ctx.db.item.count({ where: { ownerId: ctx.otherUserId } })).toBe(1);
    expect(await ctx.db.mediaFile.count({ where: { ownerId: ctx.otherUserId } })).toBe(1);
  } finally {
    await app.close();
    await ctx.close();
  }
});

it("finds a shared card by its file even when the archive also contains a YouTube link", async () => {
  const ctx = await testContext();
  try {
    const local = join(ctx.root, "sound.wav");
    const bytes = wav();
    await writeFile(local, bytes);
    await ctx.library.importLocal(ctx.userId, local);
    const backups = new StreamBackups(ctx.db, ctx.library, ctx.root);
    const zip = archive(bytes, undefined, true);
    const upload = async () => {
      const grant = await backups.begin(ctx.userId, true);
      await backups.put(ctx.userId, grant.jobId, true, { start: 0, end: zip.bytes - 1, total: zip.bytes }, zip.stream());
      return (await backups.read(ctx.userId, grant.jobId, true)).preview;
    };
    expect(await upload()).toMatchObject({ canApply: true, duplicates: { items: 1 } });
    await ctx.library.upsertYoutube(ctx.userId, { externalId: "abcdefghijk", title: "Другой трек" });
    expect(await upload()).toMatchObject({ canApply: false,
      issues: expect.arrayContaining([expect.stringContaining("разным записям")]) });
  } finally { await ctx.close(); }
});

it("counts cards without sources from an earlier import as duplicates", async () => {
  const ctx = await testContext();
  try {
    const origin = "test-backup";
    const itemId = "no-source";
    const deterministic = "imp_" + createHash("sha256")
      .update(JSON.stringify([ctx.userId, origin, "item", itemId])).digest("hex").slice(0, 32);
    await ctx.db.item.create({ data: {
      id: deterministic, ownerId: ctx.userId, title: "Импортировано", originalTitle: "Импортировано", kind: "audio",
    } });
    const now = new Date().toISOString();
    const manifest = Buffer.from(JSON.stringify({
      format: "hibiki", version: 1, origin, createdAt: now,
      items: [{ id: itemId, title: "Импортировано", originalTitle: "Импортировано", kind: "audio",
        createdAt: now, duration: null, tagIds: [], sources: [] }],
      tags: [], playlists: [], files: [],
      settings: { volume: 0.8, repeat: "off", shuffle: false, queue: [], queueIndex: 0 },
    }));
    const zip = layoutZip([{ name: "manifest.json", size: manifest.length, crc32: crc32(manifest),
      source: { buffer: manifest } }], now);
    const backups = new StreamBackups(ctx.db, ctx.library, ctx.root);
    const grant = await backups.begin(ctx.userId, true);
    await backups.put(ctx.userId, grant.jobId, true, { start: 0, end: zip.bytes - 1, total: zip.bytes }, zip.stream());
    expect((await backups.read(ctx.userId, grant.jobId, true)).preview).toMatchObject({
      canApply: true, duplicates: { items: 1 },
    });
  } finally { await ctx.close(); }
});
