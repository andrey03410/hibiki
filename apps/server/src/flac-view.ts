import type { FileHandle } from "node:fs/promises";
import { readBytes, type AudioView } from "./mp4-audio";

export const flacViewVersion = 3;
const seekPointBytes = 18;
const maxPoints = 512;
const searchBytes = 128 * 1024;
const maskTag = "WAVEFORMATEXTENSIBLE_CHANNEL_MASK=";

type Frame = { offset: number; sample: number; samples: number };
type FlacLayout = {
  start: number;
  streamInfo: Buffer;
  sampleCount: number;
  pointCount: number;
  pointsEvery: number;
  headerBytes: number;
  channelMask?: Buffer;
};

// Keep a technical Vorbis comment if it defines a non-default speaker layout.
function readChannelMask(comments: Buffer): Buffer | undefined {
  if (comments.length < 8) return;
  let offset = 4 + comments.readUInt32LE(0);
  if (offset + 4 > comments.length) return;
  const count = comments.readUInt32LE(offset);
  offset += 4;
  for (let i = 0; i < count && offset + 4 <= comments.length; i++) {
    const length = comments.readUInt32LE(offset);
    offset += 4;
    if (offset + length > comments.length) return;
    const field = comments.subarray(offset, offset + length);
    if (field.subarray(0, maskTag.length).toString("ascii").toUpperCase() === maskTag) {
      const result = Buffer.alloc(12 + field.length);
      result.writeUInt32LE(1, 4);
      result.writeUInt32LE(field.length, 8);
      field.copy(result, 12);
      return result;
    }
    offset += length;
  }
}

function crc8(data: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 128 ? 7 : 0)) & 255;
  }
  return crc;
}

const crc16Table = Array.from({ length: 256 }, (_, value) => {
  let crc = value << 8;
  for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x8005 : 0)) & 0xffff;
  return crc;
});

function frameChecksum(data: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++) crc = ((crc << 8) ^ crc16Table[(crc >>> 8) ^ data[i]!]!) & 0xffff;
  return crc === 0;
}

function readFrame(data: Buffer, offset: number, fixedBlock: number): Frame | undefined {
  if (offset + 6 > data.length || data[offset] !== 0xff || (data[offset + 1]! & 0xfe) !== 0xf8) return;
  const block = data[offset + 2]! >> 4;
  const rate = data[offset + 2]! & 15;
  const channels = data[offset + 3]! >> 4;
  if (!block || rate === 15 || channels > 10 || (data[offset + 3]! & 1) || (data[offset + 3]! & 14) === 6) return;
  const variable = (data[offset + 1]! & 1) === 1;
  let at = offset + 4;
  const first = data[at++]!;
  let digits = 0;
  for (let mask = 128; first & mask; mask >>= 1) digits++;
  if (digits === 1 || digits > (variable ? 7 : 6) || at + digits > data.length) return;
  let number = digits ? first & (127 >> digits) : first;
  for (let i = 1; i < digits; i++) {
    const continuation = data[at++]!;
    if ((continuation & 192) !== 128) return;
    number = number * 64 + (continuation & 63);
  }
  if (digits && number < [0, 0, 128, 2048, 65536, 2097152, 67108864, 2147483648][digits]!) return;
  let samples: number;
  if (block === 6 || block === 7) {
    const length = block - 5;
    if (at + length >= data.length) return;
    samples = data.readUIntBE(at, length) + 1;
    at += length;
  } else if (block <= 5) samples = block === 1 ? 192 : 576 << (block - 2);
  else samples = 256 << (block - 8);
  if (rate >= 12) at += rate === 12 ? 1 : 2;
  if (at >= data.length || samples > 65535 || crc8(data, offset, at) !== data[at]) return;
  return { offset, sample: variable ? number : number * fixedBlock, samples };
}

export async function inspectFlac(file: FileHandle, size: number): Promise<FlacLayout | undefined> {
  if (size < 48) return;
  const initial = await readBytes(file, 0, 42);
  if (initial.toString("ascii", 0, 4) !== "fLaC" ||
      (initial[4]! & 127) !== 0 || initial.readUIntBE(5, 3) !== 34) return;
  const streamInfo = initial.subarray(8);
  const sampleRate = streamInfo.readUIntBE(10, 3) >>> 4;
  const sampleCount = (streamInfo[13]! & 15) * 2 ** 32 + streamInfo.readUInt32BE(14);
  if (!sampleRate || !sampleCount || !streamInfo.readUInt16BE(2)) return;
  let start = initial.length;
  let last = !!(initial[4]! & 128);
  let channelMask: Buffer | undefined;
  for (let blocks = 0; !last; blocks++) {
    if (blocks >= 128 || start + 4 > size) return;
    const header = await readBytes(file, start, 4);
    const kind = header[0]! & 127;
    const length = header.readUIntBE(1, 3);
    if (!kind || kind === 127 || start + 4 + length >= size) return;
    if (kind === 4) {
      if (length > 1024 * 1024) return;
      channelMask = readChannelMask(await readBytes(file, start + 4, length));
    }
    last = !!(header[0]! & 128);
    start += 4 + length;
  }
  const first = await readBytes(file, start, Math.min(16, size - start));
  if (readFrame(first, 0, streamInfo.readUInt16BE(2))?.sample !== 0) return;
  const pointsEvery = Math.max(sampleRate * 10, Math.ceil(sampleCount / maxPoints));
  const pointCount = Math.max(1, Math.ceil(sampleCount / pointsEvery));
  const headerBytes = 46 + pointCount * seekPointBytes + (channelMask ? 4 + channelMask.length : 0);
  return { start, streamInfo, sampleCount, pointCount, pointsEvery, headerBytes, channelMask };
}

async function searchFrames(file: FileHandle, size: number, layout: FlacLayout, estimated: number, target: number) {
  const offset = Math.max(layout.start, Math.min(size - searchBytes, Math.round(estimated) - searchBytes / 2));
  const data = await readBytes(file, offset, Math.min(searchBytes, size - offset));
  const block = layout.streamInfo.readUInt16BE(2);
  let previous: Frame | undefined;
  let best: Frame | undefined;
  for (let at = 0; at + 6 <= data.length; at++) {
    const current = readFrame(data, at, block);
    if (!current || current.sample >= layout.sampleCount) continue;
    if (previous && current.sample === previous.sample + previous.samples &&
        frameChecksum(data, previous.offset, current.offset)) {
      if (!best || Math.abs(previous.sample - target) < Math.abs(best.sample - target)) best = previous;
    }
    previous = current;
  }
  return best && { ...best, offset: offset + best.offset };
}

export async function buildFlacView(file: FileHandle, size: number): Promise<AudioView | null> {
  const layout = await inspectFlac(file, size);
  if (!layout) return null;
  const { start, pointCount, pointsEvery, headerBytes, channelMask } = layout;
  const first = readFrame(await readBytes(file, start, Math.min(16, size - start)), 0, layout.streamInfo.readUInt16BE(2))!;
  const frames = new Map<number, Frame>([[0, { ...first, offset: start }]]);
  const audioBytes = size - start;
  let previous = frames.get(0)!;
  for (let point = 1; point < pointCount; point++) {
    const target = point * pointsEvery;
    const average = (size - previous.offset) / (layout.sampleCount - previous.sample);
    const estimate = previous.offset + (target - previous.sample) * average;
    const match = await searchFrames(file, size, layout, estimate, target);
    if (!match) continue;
    const corrected = Math.abs(match.sample - target) > pointsEvery / 2
      ? await searchFrames(file, size, layout, match.offset + (target - match.sample) * average, target) : undefined;
    const frame = corrected && Math.abs(corrected.sample - target) < Math.abs(match.sample - target) ? corrected : match;
    if (frame.offset <= previous.offset || frame.sample <= previous.sample) continue;
    frames.set(frame.sample, frame);
    previous = frame;
  }
  const header = Buffer.alloc(headerBytes);
  header.write("fLaC");
  header.writeUIntBE(34, 5, 3);
  layout.streamInfo.copy(header, 8);
  header[42] = channelMask ? 3 : 128 | 3;
  header.writeUIntBE(pointCount * seekPointBytes, 43, 3);
  let offset = 46;
  for (const frame of frames.values()) {
    header.writeBigUInt64BE(BigInt(frame.sample), offset);
    header.writeBigUInt64BE(BigInt(frame.offset - start), offset + 8);
    header.writeUInt16BE(frame.samples, offset + 16);
    offset += seekPointBytes;
  }
  const tableEnd = 46 + pointCount * seekPointBytes;
  for (; offset < tableEnd; offset += seekPointBytes) header.fill(255, offset, offset + 8);
  if (channelMask) {
    header[tableEnd] = 128 | 4;
    header.writeUIntBE(channelMask.length, tableEnd + 1, 3);
    channelMask.copy(header, tableEnd + 4);
  }
  return { header, slices: [{ source: start, virtual: headerBytes, length: audioBytes }], bytes: headerBytes + audioBytes };
}
