import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { HttpError, invariant } from "./errors";

export const IMPORT_CHUNK_BYTES = 64 * 1024 ** 2;
const MAX_MANIFEST = 16 * 1024 ** 2;
const MAX_FILE = 4 * 1024 ** 3;
const MAX_ITEMS = 100_003;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const UTF8 = 1 << 11;
const DESCRIPTOR = 1 << 3;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const DATA_DESCRIPTOR = 0x08074b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP_END = 0x06054b50;
const MANIFEST = "manifest.json";
const PLAYLIST = "playlist.m3u8";
const ATTEMPTS = "analytics/attempts.jsonl";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const empty = Buffer.alloc(0);

export type StreamManifest = {
  files: { path: string; bytes: number; hash: string; included: boolean }[];
  analytics?: { attemptsPath: string; bytes?: number; sha256?: string };
  share?: { playlistBytes?: number };
  kind?: "backup" | "share";
};
export type StreamImportEntry = { name: string; size: number; sha256?: string };
export type StreamImportCallbacks<T extends StreamManifest> = {
  validateManifest(raw: unknown): T;
  onManifest?(manifest: T): Promise<void>;
  beforeFile?(entry: StreamImportEntry, manifest: T): Promise<void>;
  onFile?(entry: StreamImportEntry, stagedPath: string, manifest: T): Promise<void>;
  onComplete?(manifest: T, files: Map<string, string>, archiveHash: string): Promise<void>;
};
export type StreamImportStatus = { offset: number; nextOffset: number; complete: boolean; total?: number };
export type ImportContentRange = { start: number; end: number; total: number };

type ZipRecord = {
  name: string;
  offset: number;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  size: number;
};
type VerifiedRecord = ZipRecord & { hash: string };
type PendingFile = { record: ZipRecord; written: number; crc: number; sha256?: string };
type Directory = { start: number; count: number; end?: number; zip64?: number; locator?: boolean };
type State = {
  total: number;
  cursor: number;
  checkpoint: number;
  pending?: string;
  records: VerifiedRecord[];
  current?: PendingFile;
  directory?: Directory;
  archiveHash?: string;
  published?: boolean;
};

function valid(condition: unknown, message = "Повреждённый архив Hibiki"): asserts condition {
  invariant(condition, 400, "archive_invalid", message);
}

function decode(data: Buffer): string {
  try { return utf8.decode(data); }
  catch { throw new HttpError(400, "archive_invalid", "В архиве некорректный UTF-8"); }
}

function parseJson(data: Buffer): unknown {
  try { return JSON.parse(decode(data)); }
  catch { throw new HttpError(400, "archive_invalid", "Не удалось прочитать манифест архива"); }
}

function uint64(data: Buffer, offset: number): number {
  valid(offset + 8 <= data.length);
  const value = Number(data.readBigUInt64LE(offset));
  valid(Number.isSafeInteger(value));
  return value;
}

function zip64Values(extra: Buffer, sizes: number[]): number[] {
  let fields: Buffer | undefined;
  for (let offset = 0; offset < extra.length;) {
    valid(offset + 4 <= extra.length);
    const key = extra.readUInt16LE(offset);
    const end = offset + 4 + extra.readUInt16LE(offset + 2);
    valid(end <= extra.length);
    if (key === 1) {
      valid(!fields);
      fields = extra.subarray(offset + 4, end);
    }
    offset = end;
  }
  let offset = 0;
  return sizes.map(size => {
    if (size !== UINT32_MAX) return size;
    valid(fields, "В архиве отсутствуют поля ZIP64");
    const value = uint64(fields, offset);
    offset += 8;
    return value;
  });
}

function safeMediaName(name: string): boolean {
  return /^files\/[^/\\:*?"<>|\x00-\x1f\x7f]+$/u.test(name) &&
    ![".", ".."].includes(name.slice(6)) && Buffer.byteLength(name) < 512;
}

function expectedEntries(manifest: StreamManifest) {
  const entries = new Map<string, { size?: number; hash?: string }>();
  for (const file of manifest.files) {
    valid(safeMediaName(file.path), "В архиве небезопасное имя файла");
    valid(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= MAX_FILE);
    valid(/^[a-f0-9]{64}$/.test(file.hash));
    if (!file.included) continue;
    valid(!entries.has(file.path), "Повторяющийся файл в манифесте");
    entries.set(file.path, { size: file.bytes, hash: file.hash });
  }
  if (manifest.analytics) {
    valid(manifest.kind === "backup" && manifest.analytics.attemptsPath === ATTEMPTS);
    entries.set(ATTEMPTS, { size: manifest.analytics.bytes, hash: manifest.analytics.sha256 });
  }
  if (manifest.kind === "share") entries.set(PLAYLIST, { size: manifest.share?.playlistBytes });
  valid(entries.size + 1 <= MAX_ITEMS, "В архиве слишком много элементов");
  return entries;
}

function zipName(buffer: Buffer, flag: number): string {
  valid((flag & UTF8) || buffer.every(byte => byte < 0x80), "Ожидается имя файла ZIP в UTF-8");
  return decode(buffer);
}

function localHeader(buffer: Buffer, offset: number): { length: number; record: ZipRecord } | undefined {
  if (buffer.length < 30) return;
  valid(buffer.readUInt32LE() === LOCAL);
  const flags = buffer.readUInt16LE(6);
  const method = buffer.readUInt16LE(8);
  const filenameLength = buffer.readUInt16LE(26);
  const length = 30 + filenameLength + buffer.readUInt16LE(28);
  valid(filenameLength > 0 && filenameLength <= 512);
  if (buffer.length < length) return;
  const name = zipName(buffer.subarray(30, 30 + filenameLength), flags);
  if (offset === 0 && name !== MANIFEST)
    throw new HttpError(400, "archive_manifest_first", "Манифест должен быть первым файлом ZIP. Выберите обычную загрузку архива");
  valid((flags & ~(UTF8 | DESCRIPTOR | (method === 8 ? 6 : 0))) === 0, "Архив зашифрован или использует неподдерживаемые параметры");
  valid(method === 0 || (name === MANIFEST && method === 8), "Файлы Hibiki должны храниться в ZIP без дополнительного сжатия");
  const [size, compressed] = zip64Values(buffer.subarray(30 + filenameLength, length), [
    buffer.readUInt32LE(22), buffer.readUInt32LE(18),
  ]);
  if (name === MANIFEST)
    valid(!(flags & DESCRIPTOR) && size <= MAX_MANIFEST && compressed <= MAX_MANIFEST,
      "Манифест архива должен иметь известный размер до 16 МиБ");
  return { length, record: { name, offset, flags, method, size, compressed, crc: buffer.readUInt32LE(14) } };
}

function centralRecord(buffer: Buffer, record: ZipRecord | undefined): number {
  valid(record, "Лишняя запись в центральном каталоге архива");
  if (buffer.length < 46) return 0;
  const filenameLength = buffer.readUInt16LE(28);
  const extraEnd = 46 + filenameLength + buffer.readUInt16LE(30);
  const length = extraEnd + buffer.readUInt16LE(32);
  if (buffer.length < length) return 0;
  const flags = buffer.readUInt16LE(8);
  valid(
    buffer.readUInt16LE(34) === 0 &&
    ((buffer.readUInt32LE(38) >>> 16) & 0xf000) !== 0xa000 &&
    flags === record.flags && buffer.readUInt16LE(10) === record.method &&
    buffer.readUInt32LE(16) === record.crc &&
    zipName(buffer.subarray(46, 46 + filenameLength), flags) === record.name,
    "Центральный каталог не совпадает с данными архива",
  );
  const [size, compressed, offset] = zip64Values(buffer.subarray(46 + filenameLength, extraEnd), [
    buffer.readUInt32LE(24), buffer.readUInt32LE(20), buffer.readUInt32LE(42),
  ]);
  valid(size === record.size && compressed === record.compressed && offset === record.offset,
    "Размер или расположение файла не совпадает с центральным каталогом");
  return length;
}

function endRecord(buffer: Buffer, state: State): number {
  const directory = state.directory!;
  const recordCount = state.records.length;
  valid(directory.count === recordCount, "Архив содержит неполный центральный каталог");
  const signature = buffer.readUInt32LE();
  const size = (directory.end ?? state.cursor) - directory.start;
  if (signature === ZIP64_END) {
    valid(directory.zip64 === undefined);
    if (buffer.length < 12) return 0;
    const length = 12 + uint64(buffer, 4);
    valid(length >= 56 && length <= 0x10000);
    if (buffer.length < length) return 0;
    valid(buffer.readUInt32LE(16) === 0 && buffer.readUInt32LE(20) === 0 &&
      uint64(buffer, 24) === recordCount && uint64(buffer, 32) === recordCount &&
      uint64(buffer, 40) === size && uint64(buffer, 48) === directory.start);
    directory.end = state.cursor;
    directory.zip64 = state.cursor;
    return length;
  }
  if (signature === ZIP64_LOCATOR) {
    valid(directory.zip64 !== undefined && !directory.locator);
    if (buffer.length < 20) return 0;
    valid(buffer.readUInt32LE(4) === 0 && uint64(buffer, 8) === directory.zip64 &&
      buffer.readUInt32LE(16) === 1);
    directory.locator = true;
    return 20;
  }
  valid(signature === ZIP_END && (directory.zip64 === undefined || directory.locator));
  if (buffer.length < 22) return 0;
  const length = 22 + buffer.readUInt16LE(20);
  if (buffer.length < length) return 0;
  const count = buffer.readUInt16LE(10);
  const endSize = buffer.readUInt32LE(12);
  const start = buffer.readUInt32LE(16);
  const zip64 = directory.zip64 !== undefined;
  valid(buffer.readUInt16LE(4) === 0 && buffer.readUInt16LE(6) === 0 &&
    buffer.readUInt16LE(8) === count &&
    (count === recordCount || (zip64 && count === UINT16_MAX)) &&
    (endSize === size || (zip64 && endSize === UINT32_MAX)) &&
    (start === directory.start || (zip64 && start === UINT32_MAX)));
  valid(state.cursor + length === state.total, "После центрального каталога остались лишние байты");
  state.archiveHash = createHash("sha256").update(JSON.stringify(state.records.map(r => [r.name, r.size, r.hash]))).digest("hex");
  return length;
}

function archiveStatus(state?: State): StreamImportStatus {
  if (!state) return { offset: 0, nextOffset: 0, complete: false };
  return {
    offset: state.checkpoint,
    nextOffset: state.cursor + (state.pending ? Buffer.byteLength(state.pending, "base64") : 0),
    complete: state.published === true,
    total: state.total,
  };
}

function stagedPath(root: string, record: ZipRecord, index: number): string {
  const extension = /^\.[a-z0-9]{1,8}$/i.test(path.extname(record.name)) ? path.extname(record.name) : "";
  return path.join(root, record.name === MANIFEST ? MANIFEST : `entry-${index}${extension}`);
}

async function checksum(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 ** 2, signal })) hash.update(chunk);
  return hash.digest("hex");
}

function rewind(state: State) {
  state.cursor = state.checkpoint;
  delete state.pending;
  delete state.current;
  delete state.directory;
  delete state.archiveHash;
  delete state.published;
}

// Hash only once in the normal path. A process restart can recover by hashing
// the current staging file once after it finishes, without storing hash internals.
const hashes = new Map<string, { offset: number; written: number; hash: Hash }>();

class StreamReader<T extends StreamManifest> {
  private manifest?: T;
  private expected?: ReturnType<typeof expectedEntries>;
  private seen: Set<string>;
  private file?: FileHandle;
  private hash?: Hash;
  private pending: Buffer;
  private readonly part: string;

  constructor(
    private readonly root: string,
    private readonly callbacks: StreamImportCallbacks<T>,
    readonly state: State,
  ) {
    this.seen = new Set(state.records.map(record => record.name));
    this.pending = state.pending ? Buffer.from(state.pending, "base64") : empty;
    this.part = path.join(root, "incoming.part");
    const saved = hashes.get(root);
    if (saved && state.current?.record.offset === saved.offset && state.current.written === saved.written)
      this.hash = saved.hash;
    hashes.delete(root);
  }

  rememberHash() {
    const current = this.state.current;
    if (!this.hash || !current) return;
    if (hashes.size >= 64) hashes.delete(hashes.keys().next().value!);
    hashes.set(this.root, { offset: current.record.offset, written: current.written, hash: this.hash });
  }

  async close() {
    const file = this.file;
    this.file = undefined;
    await file?.close();
  }

  async readManifest(): Promise<T> {
    if (!this.manifest) {
      this.manifest = this.callbacks.validateManifest(parseJson(await readFile(path.join(this.root, MANIFEST))));
      this.expected = expectedEntries(this.manifest);
    }
    return this.manifest;
  }

  files(): Map<string, string> {
    return new Map(this.state.records.slice(1).map(
      (record, index) => [record.name, stagedPath(this.root, record, index + 1)],
    ));
  }

  private async start(record: ZipRecord) {
    valid(!this.seen.has(record.name), "Повторяющийся файл в архиве");
    let sha256: string | undefined;
    if (record.name !== MANIFEST) {
      const manifest = await this.readManifest();
      const expected = this.expected!.get(record.name);
      valid(expected, "В архиве есть файл вне манифеста");
      if (record.flags & DESCRIPTOR) {
        valid(expected.size !== undefined &&
          (record.size === 0 || record.size === expected.size) &&
          (record.compressed === 0 || record.compressed === expected.size),
          "В ZIP отсутствует размер файла");
        record.size = expected.size;
        record.compressed = expected.size;
      }
      valid(record.compressed === record.size && record.size <= (record.name === PLAYLIST ? MAX_MANIFEST : MAX_FILE) &&
        (expected.size === undefined || record.size === expected.size), "Размер файла не совпадает с манифестом");
      sha256 = expected.hash;
      await this.callbacks.beforeFile?.({ name: record.name, size: record.size, sha256 }, manifest);
    }
    if (record.method === 0) valid(record.compressed === record.size, "Некорректный размер несжатого элемента");
    this.hash = record.name === MANIFEST ? undefined : createHash("sha256");
    this.state.current = { record, written: 0, crc: 0, sha256 };
    await rm(this.part, { force: true });
  }

  private async finish(current: PendingFile) {
    const { record, sha256 } = current;
    const index = this.state.records.length;
    const target = stagedPath(this.root, record, index);
    this.file ??= await open(this.part, current.written === 0 ? "w" : "r+", 0o600);
    await this.file.truncate(record.compressed);
    await this.close();
    let hash: string;
    if (record.name === MANIFEST) {
      let manifestBytes = await readFile(this.part);
      if (record.method === 8) {
        try { manifestBytes = inflateRawSync(manifestBytes, { maxOutputLength: MAX_MANIFEST }); }
        catch { throw new HttpError(400, "archive_invalid", "Не удалось распаковать манифест архива"); }
      }
      valid(manifestBytes.length === record.size && crc32(manifestBytes) === record.crc,
        "Контрольная сумма манифеста не совпадает");
      this.manifest = this.callbacks.validateManifest(parseJson(manifestBytes));
      this.expected = expectedEntries(this.manifest);
      await this.callbacks.onManifest?.(this.manifest);
      hash = createHash("sha256").update(manifestBytes).digest("hex");
      await writeFile(this.part, manifestBytes, { mode: 0o600 });
      await rename(this.part, target);
    } else {
      valid(current.crc === record.crc, "Контрольная сумма файла не совпадает");
      hash = this.hash?.digest("hex") ?? await checksum(this.part);
      valid(!sha256 || hash === sha256, "Не совпадает хэш файла");
      await rename(this.part, target);
      try {
        if (this.callbacks.onFile) await this.callbacks.onFile({ name: record.name, size: record.size, sha256: hash }, target, await this.readManifest());
      } catch (error) {
        await rm(target, { force: true });
        throw error;
      }
    }
    this.hash = undefined;
    this.state.records.push({ ...record, hash });
    this.seen.add(record.name);
    this.state.checkpoint = this.state.cursor;
    delete this.state.current;
  }

  private async data(buffer: Buffer, current: PendingFile): Promise<number> {
    const remaining = current.record.compressed - current.written;
    if (remaining) {
      const chunk = buffer.subarray(0, remaining);
      this.file ??= await open(this.part, current.written === 0 ? "w" : "r+", 0o600);
      for (let written = 0; written < chunk.length;) {
        const result = await this.file.write(chunk, written, chunk.length - written, current.written + written);
        if (result.bytesWritten === 0) throw new Error("Не удалось записать файл архива");
        written += result.bytesWritten;
      }
      if (current.record.method === 0) current.crc = crc32(chunk, current.crc);
      this.hash?.update(chunk);
      current.written += chunk.length;
      this.state.cursor += chunk.length;
      return chunk.length;
    }
    const { record } = current;
    let descriptor = 0;
    if (record.flags & DESCRIPTOR) {
      const wide = record.offset >= UINT32_MAX || record.size >= UINT32_MAX;
      descriptor = wide ? 24 : 16;
      if (buffer.length < descriptor) return 0;
      const compressed = wide ? uint64(buffer, 8) : buffer.readUInt32LE(8);
      const size = wide ? uint64(buffer, 16) : buffer.readUInt32LE(12);
      valid(buffer.readUInt32LE() === DATA_DESCRIPTOR &&
        compressed === record.compressed && size === record.size, "Некорректный дескриптор файла ZIP");
      record.crc = buffer.readUInt32LE(4);
      this.state.cursor += descriptor;
    }
    await this.finish(current);
    return descriptor;
  }

  async consume(chunk: Buffer) {
    let buffer = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = empty;
    while (buffer.length || this.state.current) {
      if (this.state.archiveHash) valid(!buffer.length);
      const current = this.state.current;
      if (current) {
        if (!buffer.length && current.written !== current.record.compressed) break;
        const consumed = await this.data(buffer, current);
        if (!consumed && this.state.current) break;
        buffer = buffer.subarray(consumed);
        continue;
      }
      if (buffer.length < 4) break;
      const signature = buffer.readUInt32LE();
      if (!this.state.directory && signature === LOCAL) {
        const result = localHeader(buffer, this.state.cursor);
        if (!result) break;
        await this.start(result.record);
        this.state.cursor += result.length;
        buffer = buffer.subarray(result.length);
        continue;
      }
      if (!this.state.directory) {
        valid(this.state.records.length > 0, "В архиве нет manifest.json");
        await this.readManifest();
        valid(this.state.records.length === this.expected!.size + 1 && this.seen.size === this.state.records.length,
          "В архиве отсутствуют файлы, объявленные в манифесте");
        this.state.directory = { start: this.state.cursor, count: 0 };
      }
      const directory = this.state.directory;
      const length = signature === CENTRAL && directory.zip64 === undefined
        ? centralRecord(buffer, this.state.records[directory.count])
        : endRecord(buffer, this.state);
      if (!length) break;
      if (signature === CENTRAL) directory.count++;
      this.state.cursor += length;
      buffer = buffer.subarray(length);
    }
    this.pending = Buffer.from(buffer);
    this.state.pending = this.pending.length ? this.pending.toString("base64") : undefined;
  }
}

const writing = new Set<string>();
export class StreamImport<T extends StreamManifest> {
  private readonly root: string;
  private readonly journal: string;

  constructor(directory: string, private readonly callbacks: StreamImportCallbacks<T>) {
    this.root = path.resolve(directory);
    this.journal = path.join(this.root, "upload-state.json");
  }

  private async load(): Promise<State | undefined> {
    try { return JSON.parse((await readFile(this.journal)).toString()) as State; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private async save(state: State) {
    const temporary = path.join(this.root, "upload-state.part");
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, this.journal);
  }

  async status(): Promise<StreamImportStatus> {
    return archiveStatus(await this.load());
  }

  async read(verify = true, signal?: AbortSignal): Promise<{
    manifest: T;
    files: Map<string, string>;
    entries: Map<string, { path: string; hash: string; bytes: number }>;
    archiveHash: string;
  }> {
    const state = await this.load();
    invariant(state?.archiveHash, 409, "import_incomplete", "Загрузка архива ещё не завершена");
    const reader = new StreamReader(this.root, this.callbacks, state);
    if (verify) {
      for (const [index, record] of state.records.entries()) {
        signal?.throwIfAborted();
        const file = stagedPath(this.root, record, index);
        const stat = await lstat(file);
        valid(stat.isFile() && stat.size === record.size && await checksum(file, signal) === record.hash,
          "Проверенные данные импорта изменились");
      }
    }
    const files = reader.files();
    const entries = new Map(state.records.slice(1).map(record =>
      [record.name, { path: files.get(record.name)!, hash: record.hash, bytes: record.size }],
    ));
    return { manifest: await reader.readManifest(), files, entries, archiveHash: state.archiveHash };
  }

  async put(range: ImportContentRange, stream: AsyncIterable<Buffer>): Promise<StreamImportStatus> {
    return this.receive(range, stream, IMPORT_CHUNK_BYTES);
  }

  async importFile(file: string, signal?: AbortSignal): Promise<StreamImportStatus> {
    const stat = await lstat(file);
    const size = stat.size;
    valid(stat.isFile() && size > 0, "Архив должен быть обычным непустым файлом");
    const status = await this.status();
    if (status.complete) return status;
    return this.receive(
      { start: status.offset, end: size - 1, total: size },
      createReadStream(file, { start: status.offset, highWaterMark: 1024 ** 2, signal }),
      Infinity,
    );
  }

  private async publish(reader: StreamReader<T>): Promise<StreamImportStatus> {
    const state = reader.state;
    valid(state.archiveHash, "Архив закончился до полного центрального каталога");
    // Commit the validation before exposing the preview as ready to apply.
    // A retry can publish again if the process stopped after saving this state.
    await this.save(state);
    await this.callbacks.onComplete?.(await reader.readManifest(), reader.files(), state.archiveHash);
    state.published = true;
    state.checkpoint = state.total;
    await this.save(state);
    return archiveStatus(state);
  }

  private async receive(range: ImportContentRange, stream: AsyncIterable<Buffer>, limit: number): Promise<StreamImportStatus> {
    const { start, end, total } = range;
    const length = end - start + 1;
    invariant([start, end, total].every(Number.isSafeInteger) && start >= 0 && start <= end &&
      end < total && length <= limit, 400, "import_range", "Некорректный диапазон загрузки архива");
    invariant(!writing.has(this.root), 409, "import_busy", "Предыдущая часть архива ещё обрабатывается");
    writing.add(this.root);
    try {
      const state = await this.load() ?? { total, cursor: 0, checkpoint: 0, records: [] };
      const status = archiveStatus(state);
      invariant(total === state.total, 409, "import_size", "Размер архива изменился. Начните новую загрузку");
      if (status.complete) return status;
      invariant(start === status.nextOffset || start === status.offset, 409, "import_offset",
        `Смещение загрузки изменилось. Продолжите с байта ${status.offset}`);
      if (state.archiveHash) return await this.publish(new StreamReader(this.root, this.callbacks, state));
      if (start !== status.nextOffset) rewind(state);
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const reader = new StreamReader(this.root, this.callbacks, state);
      let bytes = 0;
      try {
        for await (const chunk of stream) {
          bytes += chunk.length;
          invariant(bytes <= length, 400, "import_range", "Получено больше байтов, чем указано в диапазоне загрузки");
          await reader.consume(chunk);
        }
        invariant(bytes === length, 400, "import_interrupted", "Получено меньше байтов, чем указано в диапазоне загрузки");
        await reader.close();
        if (end === total - 1) return await this.publish(reader);
        await this.save(state);
        reader.rememberHash();
        return archiveStatus(state);
      } catch (error) {
        await reader.close();
        rewind(state);
        await rm(path.join(this.root, "incoming.part"), { force: true });
        await this.save(state);
        throw error;
      }
    } finally {
      writing.delete(this.root);
    }
  }
}
