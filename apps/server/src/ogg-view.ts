import type { FileHandle } from "node:fs/promises";
import { readBytes, type AudioView } from "./mp4-audio";

export const oggViewVersion = 3;
// Large enough for any real cover, small enough to read in one request.
const maxHeaderBytes = 24 * 1024 ** 2;
// A crafted file can hold millions of empty comments, and each one costs an object.
const maxComments = 10_000;
const pictureField = /^(?:metadata_block_picture|coverart|coverartmime)=/i;

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value << 24;
  for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0);
  return crc >>> 0;
});

type PageHeader = { flags: number; granule: bigint; serial: number; sequence: number; lacing: number[] };
export function oggPage({ flags, granule, serial, sequence, lacing }: PageHeader, body: Buffer) {
  const page = Buffer.alloc(27 + lacing.length + body.length);
  page.write("OggS");
  page[5] = flags;
  page.writeBigInt64LE(granule, 6);
  page.writeUInt32LE(serial, 14);
  page.writeUInt32LE(sequence >>> 0, 18);
  page[26] = lacing.length;
  page.set(lacing, 27);
  body.copy(page, 27 + lacing.length);
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ crcTable[(crc >>> 24) ^ byte]!) >>> 0;
  page.writeUInt32LE(crc, 22);
  return page;
}

function readPage(data: Buffer, at: number) {
  if (at + 27 > data.length || data.toString("latin1", at, at + 4) !== "OggS" || data[at + 4] !== 0) return;
  const body = at + 27 + data[at + 26]!;
  if (body > data.length) return;
  const lacing = [...data.subarray(at + 27, body)];
  const end = body + lacing.reduce((sum, length) => sum + length, 0);
  return { flags: data[at + 5]!, granule: data.readBigInt64LE(at + 6), serial: data.readUInt32LE(at + 14),
    sequence: data.readUInt32LE(at + 18), lacing, body, end };
}

/** The comment packet without pictures, or nothing if there is no picture to remove. */
function withoutPictures(packet: Buffer, magic: string) {
  if (packet.toString("latin1", 0, magic.length) !== magic || packet.length < magic.length + 8) return;
  const countAt = magic.length + 4 + packet.readUInt32LE(magic.length);
  if (countAt + 4 > packet.length) return;
  const total = packet.readUInt32LE(countAt);
  if (total > maxComments) return;
  const kept: Buffer[] = [];
  let at = countAt + 4, read = 0;
  for (; read < total && at + 4 <= packet.length; read++) {
    const end = at + 4 + packet.readUInt32LE(at);
    if (end > packet.length) return;
    if (!pictureField.test(packet.toString("latin1", at + 4, Math.min(end, at + 32)))) kept.push(packet.subarray(at, end));
    at = end;
  }
  if (read !== total || kept.length === total) return;
  const count = Buffer.alloc(4);
  count.writeUInt32LE(kept.length);
  return Buffer.concat([packet.subarray(0, countAt), count, ...kept, packet.subarray(at)]);
}

/**
 * Tag editors store a cover in the Ogg comments without its size. Chromium takes it for a video
 * stream and reads about a minute of sound looking for that size before it plays. The view repeats
 * the headers without pictures; every page with sound comes from the original unchanged.
 */
export async function buildOggView(file: FileHandle, size: number): Promise<AudioView | null> {
  let data = Buffer.alloc(0);
  // Most files have no picture and are decided by the first read.
  const page = async (at: number) => {
    for (;;) {
      const found = readPage(data, at);
      if (found && found.end <= data.length) return found;
      if (data.length >= Math.min(size, maxHeaderBytes) || (!found && at + 27 + 255 <= data.length)) return;
      const more = Math.min(size, maxHeaderBytes, Math.max(64 * 1024, data.length * 2)) - data.length;
      data = Buffer.concat([data, await readBytes(file, data.length, more)]);
    }
  };
  const first = await page(0);
  if (!first || !(first.flags & 2) || first.lacing.length !== 1) return null;
  const identity = data.toString("latin1", first.body, first.end);
  const magic = identity.startsWith("\x01vorbis") ? "\x03vorbis" : identity.startsWith("OpusHead") ? "OpusTags" : undefined;
  if (!magic) return null;
  const wanted = magic === "OpusTags" ? 1 : 2;
  const packets: Buffer[] = [];
  let parts: Buffer[] = [];
  let start = first.end;
  while (packets.length < wanted) {
    const next = await page(start);
    if (!next || next.serial !== first.serial || next.flags & 6 || !!(next.flags & 1) !== parts.length > 0) return null;
    let at = next.body;
    for (const length of next.lacing) {
      // Sound has to begin on its own page, otherwise it cannot be kept unchanged.
      if (packets.length === wanted) return null;
      parts.push(data.subarray(at, at += length));
      if (length < 255) { packets.push(Buffer.concat(parts)); parts = []; }
    }
    start = next.end;
  }
  const comments = withoutPictures(packets[0]!, magic);
  const sound = comments && await page(start);
  if (!sound || sound.serial !== first.serial || sound.flags & 3) return null;

  packets[0] = comments;
  const lacing = packets.flatMap(packet => [...Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255]);
  const body = Buffer.concat(packets);
  const pageCount = 1 + Math.ceil(lacing.length / 255);
  // Page numbers run into the first page with sound, which keeps its own number.
  let sequence = sound.sequence - pageCount;
  const { serial } = first;
  const header = [oggPage({ ...first, sequence: sequence++ }, data.subarray(first.body, first.end))];
  for (let i = 0, at = 0, continued = false; i < lacing.length; i += 255) {
    const chunk = lacing.slice(i, i + 255);
    const length = chunk.reduce((sum, n) => sum + n, 0);
    header.push(oggPage({ flags: continued ? 1 : 0, granule: chunk.some(n => n < 255) ? 0n : -1n, serial,
      sequence: sequence++, lacing: chunk }, body.subarray(at, at += length)));
    continued = chunk.at(-1) === 255;
  }
  const result = Buffer.concat(header), length = size - start;
  return { header: result, slices: [{ source: start, virtual: result.length, length }], bytes: result.length + length };
}
