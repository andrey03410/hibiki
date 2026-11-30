import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { open as openZip, type ZipFile } from "yauzl";
import { layoutZip, parseZipRange, type ZipEntry } from "./export-zip";

const run = promisify(execFile);
const createdAt = "2026-11-30T12:33:45.000Z";

function buffered(name: string, text: string): ZipEntry {
  const buffer = Buffer.from(text);
  return { name, size: buffer.length, crc32: crc32(buffer), source: { buffer } };
}

async function collect(stream: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe("stored ZIP downloads", () => {
  it("streams independent byte ranges across files and into the central directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hibiki-zip-range-"));
    try {
      const first = join(directory, "first");
      const second = join(directory, "second");
      await writeFile(first, "first payload");
      await writeFile(second, "kept--discard--also kept");
      const header = Buffer.from("header:");
      const layout = layoutZip([
        buffered("manifest.json", "{}"),
        { name: "first", size: 13, crc32: crc32("first payload"), source: { path: first, bytes: 13 } },
        { name: "second", size: 20, crc32: crc32("header:keptalso kept"), source: {
          path: second, bytes: 24, view: { header, bytes: 20, slices: [
            { virtual: 7, source: 0, length: 4 },
            { virtual: 11, source: 15, length: 9 },
          ] },
        } },
      ], createdAt);
      const full = await collect(layout.stream());
      expect(full.length).toBe(layout.bytes);
      const secondPayload = full.indexOf("header:keptalso kept");
      expect(secondPayload).toBeGreaterThan(0);

      const ranges = [[0, 7], [31, 115], [110, 164], [layout.bytes - 55, layout.bytes - 1]];
      let seed = 28;
      for (let i = 0; i < 12; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const start = seed % full.length;
        const end = Math.min(start + (seed >>> 16) % 128, full.length - 1);
        ranges.push([start, end]);
      }
      for (const [start, end] of ranges) {
        expect(await collect(layout.stream(start, end))).toEqual(full.subarray(start, end + 1));
      }

      await rm(first);
      expect(await collect(layout.stream(secondPayload + 8, secondPayload + 16)))
        .toEqual(Buffer.from("eptalso k"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("passes unzip -t for ZIP64 sizes, offsets, and Cyrillic entry names", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hibiki-zip64-"));
    try {
      const payload = join(directory, "sparse.bin");
      const archive = join(directory, "copy.zip");
      const size = 4 * 1024 ** 3;
      await writeFile(payload, "");
      await truncate(payload, size);
      const manifest = buffered("manifest.json", "{}");
      const bigFile: ZipEntry = {
        name: "files/большой.bin",
        size,
        crc32: 0xd202ef8d, // CRC-32 of 2^32 zero bytes.
        source: { path: payload, bytes: size },
      };
      const smallFile = buffered("files/001 - Музыка.mp3", "audio payload");
      const layout = layoutZip([manifest, bigFile, smallFile], createdAt);
      expect(layout.bytes).toBeGreaterThan(size);
      // Retain the long zero sequence as a sparse hole. The independent
      // extractor still reads it all and validates the actual ZIP CRCs.
      const zerosStart = 30 + Buffer.byteLength(manifest.name) + manifest.size
        + 30 + Buffer.byteLength(bigFile.name) + 20;
      await pipeline(layout.stream(0, zerosStart + 7), createWriteStream(archive, { flags: "wx" }));
      await pipeline(layout.stream(zerosStart + size - 8), createWriteStream(archive, {
        flags: "r+",
        start: zerosStart + size - 8,
      }));
      await run("unzip", ["-t", archive]);
      // Older Info-ZIP builds display the UTF-8 name in their OEM code page.
      const { stdout } = await run("unzip", ["-p", archive, "files/001*"]);
      expect(stdout).toBe("audio payload");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("makes the exact 16-bit entry-count sentinel readable as ZIP64", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hibiki-zip-count-"));
    try {
      const count = 0xffff;
      const archive = join(directory, "entries.zip");
      const empty = Buffer.alloc(0);
      const entries = Array.from({ length: count }, (_, index) => ({
        name: `files/${index}.txt`, size: 0, crc32: 0, source: { buffer: empty },
      }));
      await pipeline(layoutZip(entries, createdAt).stream(), createWriteStream(archive, { flags: "wx" }));
      const zip = await new Promise<ZipFile>((resolve, reject) => {
        openZip(archive, { lazyEntries: true }, (error, value) => error ? reject(error) : resolve(value!));
      });
      try {
        expect(zip.entryCount).toBe(count);
      } finally {
        zip.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("ZIP Range headers", () => {
  const etag = '"example"';
  const total = 5 * 1024 ** 3;
  const full = { start: 0, end: total - 1, partial: false };

  it("supports inclusive, open-ended and suffix requests with a strong If-Range", () => {
    expect(parseZipRange("bytes=4294967297-4294967301", etag, etag, total))
      .toEqual({ start: 4294967297, end: 4294967301, partial: true });
    expect(parseZipRange("bytes=4294967297-", undefined, etag, total))
      .toEqual({ start: 4294967297, end: total - 1, partial: true });
    expect(parseZipRange("Bytes=-5", undefined, etag, total))
      .toEqual({ start: total - 5, end: total - 1, partial: true });
    expect(parseZipRange("bytes=5-99999999999999999999999", undefined, etag, total))
      .toEqual({ start: 5, end: total - 1, partial: true });
  });

  it("falls back to the full response if the representation changed", () => {
    expect(parseZipRange(undefined, undefined, etag, total)).toEqual(full);
    expect(parseZipRange("bytes=5-", '"other"', etag, total)).toEqual(full);
    expect(parseZipRange("bytes=5-", 'W/"example"', etag, total)).toEqual(full);
    expect(parseZipRange("bytes=0-1,5-9", undefined, etag, total)).toEqual(full);
    expect(parseZipRange("items=0-1", undefined, etag, total)).toEqual(full);
  });

  it.each(["bytes=-0", "bytes=-", "bytes=8-7", "bytes=99999999999999999999-",
    "bytes=5368709120-"])("rejects unsupported or invalid %s", header => {
    expect(parseZipRange(header, undefined, etag, total)).toBeNull();
  });
});
