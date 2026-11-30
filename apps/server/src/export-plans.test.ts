import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { layoutZip, type ZipEntry } from "./export-zip";
import { readExportPlan, removeExportPlan, saveExportPlan } from "./export-plans";

const createdAt = "2026-11-30T12:33:45.000Z";
const manifest = Buffer.from('{"format":"hibiki","version":3}');

function inline(name: string, buffer: Buffer): ZipEntry {
  return { name, size: buffer.length, crc32: crc32(buffer), source: { buffer } };
}

async function collect(stream: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe("export plan storage", () => {
  it("rebuilds the same ranged ZIP from a portable, private plan", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibiki-export-plan-"));
    try {
      const media = join(root, "media");
      await mkdir(media);
      const source = join(media, "original.mp4");
      await writeFile(source, "prefix-donor");
      const header = Buffer.from("mp4:");
      const videoView = {
        header, bytes: 9, slices: [{ virtual: 4, source: 7, length: 5 }],
        duration: 1.25, identity: [Buffer.from("track identity")],
      };
      const entries: ZipEntry[] = [
        inline("manifest.json", manifest),
        { name: "files/001 - Видео.mp4", size: 9, crc32: crc32("mp4:donor"), source: {
          path: source, bytes: 12,
          view: videoView,
        } },
      ];
      const expected = layoutZip(entries, createdAt);
      expect(await saveExportPlan(root, "job", 2, createdAt, entries)).toBe(expected.bytes);
      const directory = join(root, "jobs", "job", "export-2");
      expect(await readdir(directory)).toEqual(["plan.json"]);
      const payload = await readFile(join(directory, "plan.json"), "utf8");
      expect(payload).not.toContain(root);
      expect(payload).not.toContain(manifest.toString("base64"));
      expect(payload).not.toContain(header.toString("base64"));
      if (process.platform !== "win32") expect((await stat(join(directory, "plan.json"))).mode & 0o777).toBe(0o600);

      const loaded = await readExportPlan(root, "job", 2, createdAt);
      expect(loaded.bytes).toBe(expected.bytes);
      expect(await collect(loaded.stream(48, 110))).toEqual(await collect(expected.stream(48, 110)));
      await expect(saveExportPlan(root, "job", 2, createdAt, [inline("manifest.json", Buffer.from("{}"))]))
        .rejects.toMatchObject({ code: "EEXIST" });
      expect((await readExportPlan(root, "job", 2, createdAt)).bytes).toBe(expected.bytes);
      const legacy = join(directory, "library.hibiki.zip");
      await writeFile(legacy, "legacy export");
      await removeExportPlan(root, "job", 2);
      expect(await readFile(legacy, "utf8")).toBe("legacy export");
      await expect(readExportPlan(root, "job", 2, createdAt)).rejects.toMatchObject({ status: 410 });
      expect(await readFile(source, "utf8")).toBe("prefix-donor");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects the plan before streaming when a file changed or was removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibiki-export-missing-"));
    try {
      const path = join(root, "source");
      await writeFile(path, "music");
      await saveExportPlan(root, "job", 1, createdAt, [
        inline("manifest.json", manifest),
        { name: "files/music.mp3", size: 5, crc32: crc32("music"), source: { path, bytes: 5 } },
      ]);
      await writeFile(path, "longer than before");
      await expect(readExportPlan(root, "job", 1, createdAt)).rejects.toMatchObject({ status: 410 });
      await rm(path);
      await expect(readExportPlan(root, "job", 1, createdAt)).rejects.toMatchObject({ status: 410 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a symlink substituted for a prepared source", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibiki-export-link-"));
    try {
      const source = join(root, "original");
      const replacement = join(root, "replacement");
      await writeFile(source, "music");
      await writeFile(replacement, "other");
      await saveExportPlan(root, "job", 1, createdAt, [
        { name: "files/music.mp3", size: 5, crc32: crc32("music"), source: { path: source, bytes: 5 } },
      ]);
      await rm(source);
      await symlink(replacement, source);
      await expect(readExportPlan(root, "job", 1, createdAt)).rejects.toMatchObject({ status: 410 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a damaged plan whose decoded metadata exceeds its declared size", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibiki-export-damaged-"));
    try {
      await saveExportPlan(root, "job", 1, createdAt, [inline("manifest.json", manifest)]);
      const path = join(root, "jobs", "job", "export-1", "plan.json");
      const plan = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...plan, size: 1 }));
      await expect(readExportPlan(root, "job", 1, createdAt)).rejects.toMatchObject({ status: 410 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a full plan for 3,000 records below a MiB without copying media", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibiki-export-compact-"));
    try {
      const items = [];
      const media: ZipEntry[] = [];
      const files = [];
      const owner = "febcae01-8987-4d75-b308-dcb4f1f55981";
      for (let index = 0; index < 3000; index++) {
        const hash = createHash("sha256").update("track-" + index).digest("hex");
        const id = hash.slice(0, 36);
        const title = "Песня для проверки полной копии " + index;
        const name = `files/${id}.mp3`;
        items.push({
          id, title, originalTitle: "Original song " + index, kind: "audio", duration: 185,
          createdAt, sources: [{ id: hash.slice(16, 48), fileId: id, provider: "local", status: "available" }],
          tagIds: ["ost-songs", "music"],
        });
        const bytes = 1024 ** 2;
        files.push({ id, path: name, hash, bytes, mime: "audio/mpeg", kind: "audio", duration: 185, included: true });
        media.push({ name, size: bytes, crc32: Number.parseInt(hash.slice(-8), 16),
          source: { path: join(root, "media", owner, hash + ".mp3"), bytes } });
      }
      const records = { items, files };
      const bytes = await saveExportPlan(root, "job", 1, createdAt, [
        inline("manifest.json", Buffer.from(JSON.stringify(records))), ...media,
      ]);
      expect(bytes).toBeGreaterThan(3_000 * 1024 ** 2);
      const directory = join(root, "jobs", "job", "export-1");
      expect(await readdir(directory)).toEqual(["plan.json"]);
      expect((await stat(join(directory, "plan.json"))).size).toBeLessThan(1024 ** 2);
      expect(await readdir(root)).toEqual(["jobs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
