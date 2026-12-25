import { execFile } from "node:child_process";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { AuthService } from "./auth";
import { JobsService } from "./jobs";
import { buildOggView, oggPage } from "./ogg-view";
import { testContext } from "./test-utils";

const run = promisify(execFile);
let ctx: Awaited<ReturnType<typeof testContext>>;
beforeEach(async () => { ctx = await testContext(); });
afterEach(async () => { await ctx.close(); });

function pages(data: Buffer) {
  const result = [];
  for (let at = 0; at < data.length;) {
    const count = data[at + 26]!, lacing = data.subarray(at + 27, at + 27 + count);
    const body = at + 27 + count, end = body + lacing.reduce((sum, n) => sum + n, 0);
    result.push({ at, flags: data[at + 5]!, granule: data.readBigInt64LE(at + 6), serial: data.readUInt32LE(at + 14),
      sequence: data.readUInt32LE(at + 18), lacing, body: data.subarray(body, end), raw: data.subarray(at, end) });
    at = end;
  }
  return result;
}
const lace = (packet: Buffer) => [...Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
const field = (text: string) => { const b = Buffer.from(text); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };

/** The owner's files: a tag editor wrote a cover without its size into the comments over several pages. */
async function ogg(codec: "libvorbis" | "libopus", fields: string[]) {
  const path = join(ctx.root, "source.ogg");
  await run(String(ffmpeg), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-ac", "2", "-c:a", codec, path]);
  const data = await readFile(path), all = pages(data);
  const packets: Buffer[] = [];
  let part: Buffer[] = [], next = 1;
  for (; packets.length < (codec === "libvorbis" ? 2 : 1); next++) {
    let at = 0;
    for (const n of all[next]!.lacing) {
      part.push(all[next]!.body.subarray(at, at += n));
      if (n < 255) { packets.push(Buffer.concat(part)); part = []; }
    }
  }
  const magic = codec === "libvorbis" ? 7 : 8;
  const vendor = magic + 4 + packets[0]!.readUInt32LE(magic);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(fields.length);
  packets[0] = Buffer.concat([packets[0]!.subarray(0, vendor), count, ...fields.map(field), Buffer.from(codec === "libvorbis" ? [1] : [])]);
  const body = Buffer.concat(packets);
  const lacing = packets.flatMap(lace), result = [all[0]!.raw];
  let at = 0, sequence = 1, continued = false;
  while (lacing.length) {
    const chunk = lacing.splice(0, 200), length = chunk.reduce((sum, n) => sum + n, 0);
    result.push(oggPage({ flags: continued ? 1 : 0, granule: 0n, serial: all[0]!.serial, sequence: sequence++, lacing: chunk }, body.subarray(at, at += length)));
    continued = chunk.at(-1) === 255;
  }
  const headerPages = sequence;
  for (const page of all.slice(next))
    result.push(oggPage({ ...page, sequence: sequence++, lacing: [...page.lacing] }, page.body));
  return { data: Buffer.concat(result), headerPages };
}
const picture = (size = 0) => {
  const block = Buffer.alloc(42 + 150_000, 7);
  block.fill(0, 0, 42);
  block.writeUInt32BE(3, 0); block.writeUInt32BE(10, 4); block.write("image/jpeg", 8);
  block.writeUInt32BE(size, 22); block.writeUInt32BE(size, 26); block.writeUInt32BE(150_000, 38);
  return "METADATA_BLOCK_PICTURE=" + block.toString("base64");
};
async function view(data: Buffer) {
  const path = join(ctx.root, "input.ogg");
  await writeFile(path, data);
  const handle = await open(path);
  try { return await buildOggView(handle, data.length); } finally { await handle.close(); }
}
const pcm = async (data: Buffer) => {
  const path = join(ctx.root, "decode.ogg");
  await writeFile(path, data);
  return (await run(String(ffmpeg), ["-v", "error", "-xerror", "-i", path, "-map", "0:a", "-f", "md5", "-"])).stdout;
};

describe("Ogg without its embedded cover", () => {
  it.each(["libvorbis", "libopus"] as const)("keeps every sound page of %s byte for byte", async codec => {
    const { data, headerPages } = await ogg(codec, ["TITLE=Проверка", picture(), "R128_TRACK_GAIN=-5"]);
    const original = pages(data), result = (await view(data))!;
    const start = original[headerPages]!.at;
    expect(result.slices).toEqual([{ source: start, virtual: result.header.length, length: data.length - start }]);
    expect(result.bytes).toBe(result.header.length + data.length - start);
    expect(result.header.length).toBeLessThan(10_000);
    const light = Buffer.concat([result.header, data.subarray(start)]);
    const after = pages(light);
    // Decoders see one stream without a gap in page numbers and with valid checksums.
    expect(after.every((page, i) => !i || page.sequence === after[i - 1]!.sequence + 1)).toBe(true);
    for (const page of after) expect(oggPage({ ...page, lacing: [...page.lacing] }, page.body)).toEqual(page.raw);
    expect(after[0]!.flags & 2).toBe(2);
    expect(light.includes("METADATA_BLOCK_PICTURE")).toBe(false);
    expect(light.includes("TITLE=Проверка") && light.includes("R128_TRACK_GAIN=-5")).toBe(true);
    expect(await pcm(light)).toBe(await pcm(data));
  });

  it("splits long comments over pages and drops every picture field in any letter case", async () => {
    const { data } = await ogg("libvorbis", ["COMMENT=" + "я".repeat(60_000), picture().toLowerCase().replace(/=.*/, "=AAAA"), "CoverArt=AAAA", picture(800)]);
    const result = (await view(data))!;
    const light = Buffer.concat([result.header, data.subarray(result.slices[0]!.source)]);
    expect(pages(light).filter(page => page.at < result.header.length).length).toBeGreaterThan(2);
    expect(/coverart|picture/i.test(result.header.toString("latin1"))).toBe(false);
    expect(await pcm(light)).toBe(await pcm(data));
  });

  it("leaves files without a cover, damaged and foreign files alone", async () => {
    const plain = await ogg("libvorbis", ["TITLE=x"]);
    expect(await view(plain.data)).toBeNull();
    const { data } = await ogg("libvorbis", [picture()]);
    for (const length of [0, 20, 58, 300, 60_000, 200_000]) expect(await view(data.subarray(0, length))).toBeNull();
    const wrongCount = Buffer.from(data);
    wrongCount.writeUInt32LE(0xffffffff, wrongCount.indexOf("METADATA_BLOCK_PICTURE") - 8);
    expect(await view(wrongCount)).toBeNull();
    const otherStream = Buffer.from(data);
    otherStream.writeUInt32LE(1234, pages(data)[2]!.at + 14);
    expect(await view(otherStream)).toBeNull();
    expect(await view(Buffer.from("OggS not really an Ogg file, just some text to read here"))).toBeNull();
  });

  it("refuses a file with an absurd number of comments", async () => {
    const { data } = await ogg("libvorbis", [...Array<string>(100_001).fill(""), picture()]);
    expect(await view(data)).toBeNull();
  });

  it("gives the player the light address, serves ranges and keeps the original", async () => {
    const { data } = await ogg("libvorbis", ["TITLE=x", picture()]);
    const input = join(ctx.root, "cover.ogg");
    await writeFile(input, data);
    const { item } = await ctx.library.importLocal(ctx.userId, input);
    const source = item.sources[0]!;
    expect(source).toMatchObject({ mime: "audio/ogg", bytes: data.length, audioMime: "audio/ogg", audioStreamUrl: source.streamUrl + "/audio" });
    const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
    try {
      const cookie = "hibiki_session=" + await new AuthService(ctx.db).createSession(ctx.userId);
      const get = (url: string, range?: string) => app.inject({ url, headers: { cookie, ...(range && { range }) } });
      const light = await get(source.audioStreamUrl!);
      expect(light.headers["content-type"]).toBe("audio/ogg");
      expect(light.rawPayload.length).toBe(source.audioBytes);
      expect(source.audioViewStart).toBeLessThan(10_000);
      const tail = await get(source.audioStreamUrl!, "bytes=" + (source.audioBytes! - 5_000) + "-");
      expect(tail.statusCode).toBe(206);
      expect(tail.rawPayload.equals(data.subarray(-5_000))).toBe(true);
      expect(light.headers.etag).not.toBe((await get(source.streamUrl!)).headers.etag);
      expect((await get(source.streamUrl!)).rawPayload.equals(data)).toBe(true);
    } finally { await app.close(); }
  });

  it("finds covers of files imported before", async () => {
    const { data } = await ogg("libvorbis", [picture()]);
    const input = join(ctx.root, "cover.ogg");
    await writeFile(input, data);
    const { item } = await ctx.library.importLocal(ctx.userId, input);
    const source = item.sources[0]!;
    await ctx.db.mediaFile.update({ where: { id: source.fileId! },
      data: { audioViewVersion: 2, audioViewBytes: null, audioViewStart: null, audioStart: 0n } });
    expect((await ctx.library.getItem(ctx.userId, item.id)).sources[0]!.audioStreamUrl).toBeUndefined();
    const jobs = new JobsService(ctx.db, ctx.library, ctx.root);
    try {
      expect(await jobs.backfillPlayback()).toEqual({ updated: 1, skipped: 0 });
      expect(await jobs.backfillPlayback()).toEqual({ updated: 0, skipped: 0 });
    } finally { await jobs.stop(); }
    expect((await ctx.library.getItem(ctx.userId, item.id)).sources[0]).toMatchObject({ audioStreamUrl: source.audioStreamUrl, audioBytes: source.audioBytes });
  });
});
