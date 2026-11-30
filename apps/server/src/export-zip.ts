import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { readOnlyMediaFlags } from "./media-playback";
import { readAudioRange, readBytes, type AudioView } from "./mp4-audio";

type Source = { buffer: Buffer } | { path: string; bytes: number; view?: AudioView };
export type ZipEntry = { name: string; size: number; crc32: number; source: Source };

const maxShort = 0xffff;
const maxWord = 0xffffffff;
const utf8 = 1 << 11;
const versionStored = 10;
const versionZip64 = 45;
const readSize = 512 * 1024;

type Segment = { start: number; end: number; source: Source };

function dosTimestamp(createdAt: string) {
  const timestamp = new Date(createdAt);
  if (!Number.isFinite(timestamp.getTime())) throw new Error("Некорректная дата архива");
  const date = new Date(Math.max(Date.UTC(1980, 0, 1),
    Math.min(timestamp.getTime(), Date.UTC(2107, 11, 31, 23, 59, 58))));
  const day = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return { day, time };
}

function zip64Extra(values: number[]) {
  if (!values.length) return Buffer.alloc(0);
  const extra = Buffer.alloc(4 + 8 * values.length);
  extra.writeUInt16LE(1, 0);
  extra.writeUInt16LE(extra.length - 4, 2);
  values.forEach((value, i) => extra.writeBigUInt64LE(BigInt(value), 4 + 8 * i));
  return extra;
}

function entryHeaders(entry: ZipEntry, start: number, { day, time }: ReturnType<typeof dosTimestamp>) {
  const name = Buffer.from(entry.name);
  const wideSize = entry.size >= maxWord;
  const wideStart = start >= maxWord;
  const sizes = wideSize ? [entry.size, entry.size] : [];
  const localExtra = zip64Extra(sizes);
  const centralExtra = zip64Extra(wideStart ? [...sizes, start] : sizes);
  const size = wideSize ? maxWord : entry.size;

  // PKWARE APPNOTE sections 4.3.7 and 4.5.3. The stored entry has no data descriptor.
  const local = Buffer.alloc(30 + name.length + localExtra.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(wideSize ? versionZip64 : versionStored, 4);
  local.writeUInt16LE(utf8, 6);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(day, 12);
  local.writeUInt32LE(entry.crc32, 14);
  local.writeUInt32LE(size, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(localExtra.length, 28);
  name.copy(local, 30);
  localExtra.copy(local, 30 + name.length);

  const central = Buffer.alloc(46 + name.length + centralExtra.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(wideSize || wideStart ? versionZip64 : versionStored, 4);
  central.writeUInt16LE(wideSize || wideStart ? versionZip64 : versionStored, 6);
  central.writeUInt16LE(utf8, 8);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(day, 14);
  central.writeUInt32LE(entry.crc32, 16);
  central.writeUInt32LE(size, 20);
  central.writeUInt32LE(size, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(centralExtra.length, 30);
  central.writeUInt32LE(wideStart ? maxWord : start, 42);
  name.copy(central, 46);
  centralExtra.copy(central, 46 + name.length);
  return { local, central };
}

function endRecords(count: number, offset: number, length: number) {
  const zip64 = count >= maxShort || offset >= maxWord || length >= maxWord;
  const legacy = Buffer.alloc(22);
  legacy.writeUInt32LE(0x06054b50, 0);
  legacy.writeUInt16LE(Math.min(count, maxShort), 8);
  legacy.writeUInt16LE(Math.min(count, maxShort), 10);
  legacy.writeUInt32LE(Math.min(length, maxWord), 12);
  legacy.writeUInt32LE(Math.min(offset, maxWord), 16);
  if (!zip64) return legacy;

  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(versionZip64, 12);
  record.writeUInt16LE(versionZip64, 14);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(length), 40);
  record.writeBigUInt64LE(BigInt(offset), 48);

  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(offset + length), 8);
  locator.writeUInt32LE(1, 16);
  return Buffer.concat([record, locator, legacy]);
}

async function* readSource(source: Source, start: number, end: number) {
  if ("buffer" in source) {
    yield source.buffer.subarray(start, end + 1);
    return;
  }
  const file = await open(source.path, readOnlyMediaFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== source.bytes) throw new Error("Файл экспорта изменился");
    if (source.view) {
      yield* readAudioRange(file, source.view, start, end);
      return;
    }
    for (let offset = start; offset <= end; offset += readSize) {
      yield await readBytes(file, offset, Math.min(end - offset + 1, readSize));
    }
  } finally {
    await file.close();
  }
}

export function layoutZip(entries: ZipEntry[], createdAt: string) {
  const timestamp = dosTimestamp(createdAt);
  const directory: Buffer[] = [];
  const segments: Segment[] = [];
  let bytes = 0;

  function append(source: Source, size: number) {
    if (!size) return;
    const end = bytes + size;
    if (!Number.isSafeInteger(end)) throw new Error("Размер архива превышает допустимый");
    segments.push({ start: bytes, end, source });
    bytes = end;
  }

  const names = new Set<string>();
  for (const entry of entries) {
    const { name, size, source } = entry;
    if (name.includes("\\") || name.includes("\0") || /^[A-Za-z]:/.test(name)
        || name.split("/").some(part => !part || part === "." || part === "..")
        || Buffer.byteLength(name) > maxShort || names.has(name)) {
      throw new Error("Некорректное имя элемента ZIP");
    }
    const sourceSize = "buffer" in source ? source.buffer.length : source.view?.bytes ?? source.bytes;
    if (!Number.isSafeInteger(size) || size < 0 || sourceSize !== size) {
      throw new Error("Некорректный размер элемента ZIP");
    }
    names.add(name);
    const { local, central } = entryHeaders(entry, bytes, timestamp);
    append({ buffer: local }, local.length);
    append(source, size);
    directory.push(central);
  }
  const directoryOffset = bytes;
  for (const buffer of directory) append({ buffer }, buffer.length);
  const footer = endRecords(entries.length, directoryOffset, bytes - directoryOffset);
  append({ buffer: footer }, footer.length);

  async function* parts(start: number, end: number) {
    let low = 0, high = segments.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (segments[mid].end <= start) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < segments.length && segments[i].start <= end; i++) {
      const segment = segments[i];
      yield* readSource(segment.source, Math.max(start, segment.start) - segment.start,
        Math.min(end, segment.end - 1) - segment.start);
    }
  }

  return {
    bytes,
    stream(start = 0, end = bytes - 1) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
          || start < 0 || end >= bytes || end < start) throw new RangeError("Некорректный диапазон ZIP");
      return Readable.from(parts(start, end), { objectMode: false });
    },
  };
}

export function parseZipRange(range: string | undefined, ifRange: string | undefined, etag: string, total: number) {
  const full = { start: 0, end: total - 1, partial: false };
  if (!range || (ifRange !== undefined && (ifRange !== etag || ifRange.startsWith("W/")))) return full;
  // RFC 9110 allows ignoring Range. This endpoint serves a single byte range.
  if (!/^bytes=/i.test(range) || range.includes(",")) return full;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || (!match[1] && !match[2]) || !total) return null;
  const [, first, last] = match;
  const start = first ? Number(first) : Math.max(0, total - Number(last));
  const end = first && last ? Math.min(Number(last), total - 1) : total - 1;
  if (!Number.isSafeInteger(start) || start >= total || start > end) return null;
  return { start, end, partial: true };
}
