import { afterEach, beforeEach, expect, it } from "vitest";
import { setVisual } from "./visuals";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
beforeEach(async () => { f = await consumerFixture(); });
afterEach(async () => { await f.close(); });

const get = (url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
  f.app.inject({ method, url, headers });

it("serves an own file by a signed link with ranges, HEAD and the content hash as ETag", async () => {
  const file = await f.db.mediaFile.findUniqueOrThrow({ where: { id: f.song.sources[0]!.fileId! } });
  const url = f.signedUrl("files/" + file.id);
  const full = await get(url);
  expect(full.statusCode).toBe(200);
  expect(full.headers).toMatchObject({
    "accept-ranges": "bytes", "content-type": "audio/wav", etag: `"${file.hash}"`,
    "cache-control": "private, no-store", "content-length": String(file.bytes),
  });
  expect(full.rawPayload.length).toBe(Number(file.bytes));
  const part = await get(url, { range: "bytes=0-9" });
  expect([part.statusCode, part.headers["content-range"], part.rawPayload.length]).toEqual([206, `bytes 0-9/${file.bytes}`, 10]);
  const head = await get(url, {}, "HEAD");
  expect([head.statusCode, head.headers["content-length"], head.rawPayload.length]).toEqual([200, String(file.bytes), 0]);
  const beyond = await get(url, { range: `bytes=${Number(file.bytes) + 10}-` });
  expect([beyond.statusCode, beyond.headers["content-range"]]).toEqual([416, `bytes */${file.bytes}`]);
});

it("refuses a wrong signature, an expired link and a file of another participant", async () => {
  const fileId = f.song.sources[0]!.fileId!;
  const bad = await get(f.signedUrl("files/" + fileId, { key: "x".repeat(40) }));
  expect([bad.statusCode, bad.json().error.code]).toEqual([401, "consumer_token"]);
  const expired = await get(f.signedUrl("files/" + fileId, { expires: Math.floor(Date.now() / 1000) - 1 }));
  expect([expired.statusCode, expired.json().error.code]).toEqual([410, "consumer_link_expired"]);
  const moved = f.signedUrl("files/" + fileId).replace("files/" + fileId, "files/" + f.plain.sources[0]!.fileId);
  expect((await get(moved)).statusCode).toBe(401);
  const foreignFile = f.foreign.sources[0]!.fileId!;
  const foreign = await get(f.signedUrl("files/" + foreignFile));
  expect([foreign.statusCode, foreign.json().error.code]).toEqual([404, "file_not_found"]);
  expect((await get(f.signedUrl("files/" + foreignFile, { subject: "bob" }))).statusCode).toBe(200);
  expect((await get(f.signedUrl("files/" + fileId, { subject: "nobody" }))).statusCode).toBe(403);
  await f.db.mediaFile.update({ where: { id: fileId }, data: { path: "missing/" + fileId } });
  expect((await get(f.signedUrl("files/" + fileId))).json().error.code).toBe("file_not_found");
});

it("serves the video-only stream of a song's visual track", async () => {
  await setVisual(f.db, f.root, f.userId, f.song.id, { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id });
  const [song] = (await f.call("POST", "items", { ids: [f.song.id] })).json().items;
  expect(song.visual).toMatchObject({ revision: 1, streamIndex: expect.any(Number), width: 64, height: 48 });
  expect(song.visual.fileId).toBe(f.clip.sources[0]!.fileId);
  const response = await get(f.signedUrl(`files/${song.visual.fileId}/stream/${song.visual.streamIndex}`));
  expect([response.statusCode, response.headers["content-type"], response.headers["accept-ranges"]])
    .toEqual([200, "video/mp4", "bytes"]);
  const view = Number(response.headers["content-length"]);
  const clip = await f.db.mediaFile.findUniqueOrThrow({ where: { id: song.visual.fileId } });
  expect(view).toBeGreaterThan(0);
  expect(view).toBeLessThan(Number(clip.bytes));
  expect((await get(f.signedUrl(`files/${f.song.sources[0]!.fileId}/stream/0`))).statusCode).toBe(404);
});
