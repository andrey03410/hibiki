import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { offlineLibrarySchema, type OfflineLibrary } from "@hibiki/contracts";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
let alice: { cookie: string };
let bob: { cookie: string };
beforeEach(async () => {
  f = await consumerFixture();
  alice = { cookie: "hibiki_session=" + await f.app.auth.createSession(f.userId) };
  bob = { cookie: "hibiki_session=" + await f.app.auth.createSession(f.otherUserId) };
});
afterEach(async () => f.close());

const snapshot = async (headers: Record<string, string>) => {
  const response = await f.app.inject({ method: "GET", url: "/api/offline/library", headers });
  expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  return offlineLibrarySchema.parse(response.json()) as OfflineLibrary;
};

it("lists every own record with download URLs, covers and the revision", async () => {
  const library = await snapshot(alice);
  const user = await f.db.user.findUniqueOrThrow({ where: { id: f.userId } });
  expect(library.revision).toBe(String(user.libraryRevision));
  expect(library.items.map(item => item.id)).toEqual([f.song.id, f.plain.id, f.clip.id]);
  expect(library.items.some(item => item.id === f.foreign.id)).toBe(false);

  const song = library.items[0];
  expect(song).toMatchObject({ title: "aLIEz", playable: true, sourcePath: ["Аниме", "A-1 Pictures", "ALDNOAH.ZERO"],
    artworkPath: `/api/items/${f.song.id}/artwork?size=cover` });
  expect(song.files).toHaveLength(1);
  expect(song.files[0]).toMatchObject({ kind: "audio", url: `/files/${song.files[0].fileId}`, audio: null });
  expect(song.preferred).toEqual(song.files[0]);

  const clip = library.items[2];
  expect(clip.artworkPath).toBeNull();
  const video = clip.files[0];
  expect(video).toMatchObject({ kind: "video", mime: "video/mp4", url: `/files/${video.fileId}` });
  expect(video.audio).toMatchObject({ url: `/files/${video.fileId}/audio`, mime: "audio/mp4" });
  expect(video.audio!.bytes).toBeGreaterThan(0);

  // The URLs work for the same owner, and the stated sizes are the served sizes.
  const file = await f.app.inject({ method: "HEAD", url: video.url, headers: alice });
  expect(Number(file.headers["content-length"])).toBe(video.bytes);
  const audio = await f.app.inject({ method: "HEAD", url: video.audio!.url, headers: alice });
  expect(audio.statusCode).toBe(200);
  expect(Number(audio.headers["content-length"])).toBe(video.audio!.bytes);
  // Another owner cannot use them.
  expect((await f.app.inject({ method: "HEAD", url: video.url, headers: bob })).statusCode).toBe(404);
});

it("reports a video not inspected yet with an unknown audio size", async () => {
  const video = (await snapshot(alice)).items[2].files[0];
  await f.db.mediaFile.update({ where: { id: video.fileId }, data: { audioViewVersion: 0, audioViewBytes: null } });
  expect((await snapshot(alice)).items[2].files[0].audio).toEqual({ url: `/files/${video.fileId}/audio`, mime: "audio/mp4", bytes: null });
  await f.db.mediaFile.update({ where: { id: video.fileId }, data: { hasAudio: false } });
  expect((await snapshot(alice)).items[2].files[0].audio).toBeNull();
});

it("keeps owners apart and does not offer borrowed files", async () => {
  const issued = await f.app.sharing.create(f.userId, "item", f.song.id);
  const saved = await f.app.sharing.save(f.otherUserId, new URL(issued.url!).pathname.split("/").at(-1)!);
  const library = await snapshot(bob);
  expect(library.items.map(item => item.id).sort()).toEqual([f.foreign.id, saved.id].sort());
  const borrowed = library.items.find(item => item.id === saved.id)!;
  expect(borrowed).toMatchObject({ playable: false, files: [], preferred: null, artworkPath: null });
  const aliceFiles = new Set((await snapshot(alice)).items.flatMap(item => item.files.map(file => file.fileId)));
  expect(library.items.flatMap(item => item.files).some(file => aliceFiles.has(file.fileId))).toBe(false);
  expect((await f.app.inject({ method: "GET", url: "/api/offline/library" })).statusCode).toBe(401);
});

it("builds a snapshot of 3000 records in one pass", async () => {
  const owner = "carol-" + randomUUID();
  await f.db.user.create({ data: { id: owner, login: "carol", passwordHash: "test" } });
  const tags = Array.from({ length: 40 }, (_, i) => ({ id: randomUUID(), ownerId: owner, name: "Tag " + i, group: i < 10 ? "source" : "artist" }));
  await f.db.tag.createMany({ data: tags });
  const items = [], files = [], sources = [], links = [];
  for (let i = 0; i < 3000; i++) {
    const itemId = randomUUID(), fileId = randomUUID(), sourceId = randomUUID();
    const video = i % 10 === 0;
    items.push({ id: itemId, ownerId: owner, title: "Track " + i, originalTitle: "Track " + i, kind: video ? "video" : "audio",
      duration: 180, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000) });
    files.push({ id: fileId, ownerId: owner, hash: i.toString(16).padStart(64, "0"), path: `media/${owner}/${fileId}`,
      mime: video ? "video/mp4" : "audio/flac", bytes: BigInt(5_000_000 + i), kind: video ? "video" : "audio", hasAudio: true,
      duration: 180, ...(video && { audioViewVersion: 2, audioViewBytes: BigInt(2_000_000 + i), audioViewStart: 1000n }) });
    sources.push({ id: sourceId, ownerId: owner, itemId, key: "local:" + fileId, provider: "local", status: "available", fileId });
    links.push({ itemId, tagId: tags[i % 10].id }, { itemId, tagId: tags[10 + (i % 30)].id });
  }
  await f.db.item.createMany({ data: items });
  await f.db.mediaFile.createMany({ data: files });
  await f.db.source.createMany({ data: sources });
  await f.db.itemTag.createMany({ data: links });
  const carol = { cookie: "hibiki_session=" + await f.app.auth.createSession(owner) };

  await snapshot(carol); // warm-up: the first request pays for prepared statements.
  const runs = [];
  let library!: OfflineLibrary;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    library = await snapshot(carol);
    runs.push(performance.now() - started);
  }
  const body = JSON.stringify(library).length;
  console.info(`offline snapshot 3000 items: ${runs.map(ms => ms.toFixed(0)).join("/")} ms, ${(body / 1024).toFixed(0)} KiB`);
  expect(library.items).toHaveLength(3000);
  expect(library.items[0].title).toBe("Track 0");
  expect(library.items.filter(item => item.files[0]?.audio?.bytes)).toHaveLength(300);
  expect(Math.min(...runs)).toBeLessThan(3000);
}, 60_000);
