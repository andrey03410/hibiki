import { lstat, mkdir, open, realpath, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { z } from "zod";
import { HttpError } from "./errors";
import { layoutZip, type ZipEntry } from "./export-zip";
import { readOnlyMediaFlags } from "./media-playback";
import { storagePath } from "./portability";

const bytes = z.int().nonnegative();
const planSchema = z.strictObject({ version: z.literal(1), encoded: z.string(), size: bytes });
const entriesSchema = z.array(z.strictObject({
  name: z.string(),
  size: bytes,
  crc32: z.int().min(0).max(0xffffffff),
  source: z.union([
    z.strictObject({ encoded: z.string() }),
    z.strictObject({
      path: z.string(),
      bytes,
      view: z.strictObject({
        header: z.string(),
        headerSize: bytes,
        bytes,
        slices: z.array(z.strictObject({
          virtual: bytes, source: bytes, length: z.int().positive(),
        })).max(500_000),
      }).optional(),
    }),
  ]),
})).max(100_003);

function planPath(id: string, attempt: number) {
  if (!/^[\w-]{1,200}$/.test(id) || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("Некорректный идентификатор плана экспорта");
  }
  return `jobs/${id}/export-${attempt}/plan.json`;
}

function pack(buffer: Buffer) {
  return deflateRawSync(buffer).toString("base64");
}

function unpack(encoded: string, size: number) {
  const buffer = inflateRawSync(Buffer.from(encoded, "base64"), { maxOutputLength: Math.max(1, size) });
  if (buffer.length !== size) throw new Error("Некорректный размер элемента плана");
  return buffer;
}

export async function saveExportPlan(
  storageRoot: string, id: string, attempt: number, createdAt: string, entries: ZipEntry[],
) {
  const zip = layoutZip(entries, createdAt);
  const configuredRoot = resolve(storageRoot);
  const root = await realpath(storageRoot);
  const target = join(root, planPath(id, attempt));
  const data = entries.map(({ source, ...entry }) => {
    if ("buffer" in source) return { ...entry, source: { encoded: pack(source.buffer) } };
    const absolute = resolve(root, source.path);
    const filename = [root, configuredRoot].map(base => relative(base, absolute).split(sep).join("/"))
      .find(name => name && !isAbsolute(name) && name !== ".." && !name.startsWith("../"));
    if (!filename) throw new Error("Файл экспорта находится за пределами хранилища");
    const view = source.view;
    return { ...entry, source: {
      path: filename, bytes: source.bytes,
      ...(view && { view: {
        header: pack(view.header),
        headerSize: view.header.length,
        bytes: view.bytes,
        slices: view.slices,
      } }),
    } };
  });
  // Compress the directory metadata too: it repeats path prefixes, IDs and hashes.
  const payload = Buffer.from(JSON.stringify(data));
  const json = JSON.stringify({ version: 1, size: payload.length, encoded: pack(payload) });
  await mkdir(dirname(target), { recursive: true });
  const file = await open(target, "wx", 0o600);
  try {
    try {
      await file.writeFile(json);
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return zip.bytes;
}

export async function readExportPlan(storageRoot: string, id: string, attempt: number, createdAt: string) {
  try {
    const target = await storagePath(storageRoot, planPath(id, attempt));
    const handle = await open(target, readOnlyMediaFlags);
    const plan = await handle.readFile("utf8").finally(() => handle.close());
    const envelope = planSchema.parse(JSON.parse(plan));
    const packed = entriesSchema.parse(JSON.parse(unpack(envelope.encoded, envelope.size).toString("utf8")));
    const entries: ZipEntry[] = [];
    const files = new Map<string, { path: string; size: number }>();
    for (const { source, ...entry } of packed) {
      if ("encoded" in source) {
        const buffer = unpack(source.encoded, entry.size);
        if (crc32(buffer) !== entry.crc32) throw new Error("Некорректная контрольная сумма плана");
        entries.push({ ...entry, source: { buffer } });
        continue;
      }

      let actual = files.get(source.path);
      if (!actual) {
        const path = await storagePath(storageRoot, source.path);
        actual = { path, size: (await lstat(path)).size };
        files.set(source.path, actual);
      }
      if (actual.size !== source.bytes) throw new Error("Размер файла изменился");
      const view = source.view;
      const file: ZipEntry["source"] = { path: actual.path, bytes: actual.size };
      if (view) {
        if (view.bytes !== entry.size || view.headerSize > entry.size) throw new Error("Некорректный размер видеоряда");
        const header = unpack(view.header, view.headerSize);
        let end = header.length;
        for (const slice of view.slices) {
          if (slice.virtual !== end || slice.source + slice.length > source.bytes) {
            throw new Error("Некорректные диапазоны видеоряда");
          }
          end += slice.length;
        }
        if (end !== view.bytes) throw new Error("Некорректный размер видеоряда");
        file.view = { header, bytes: view.bytes, slices: view.slices };
      }
      entries.push({ ...entry, source: file });
    }
    return layoutZip(entries, createdAt);
  } catch {
    throw new HttpError(410, "export_stale", "Файлы копии изменились или план удалён. Создайте копию заново.");
  }
}

export async function removeExportPlan(storageRoot: string, id: string, attempt: number) {
  const target = join(storageRoot, planPath(id, attempt));
  await rm(target, { force: true });
  await rmdir(dirname(target)).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
  });
}
