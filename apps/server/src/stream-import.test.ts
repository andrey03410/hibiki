import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { ZipFile } from "yazl";
import { afterEach, describe, expect, it } from "vitest";
import { StreamImport } from "./stream-import";
import { ensureFreeSpace } from "./upload-policy";

const body = Buffer.from("real fixture bytes".repeat(120));
const fileName = "files/001 - Музыка.mp3";
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture(options: { legacy?: boolean; reordered?: boolean; wrongDigest?: boolean; zip64?: boolean } = {}) {
  const manifest = { files: [{ path: fileName, bytes: body.length, hash: sha256(options.wrongDigest ? Buffer.alloc(0) : body), included: true }] };
  const zip = new ZipFile();
  const addManifest = () => zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "manifest.json", { compress: options.legacy ?? false });
  const addFile = () => {
    if (options.legacy) zip.addReadStream(Readable.from([body]), fileName, { compress: false });
    else zip.addBuffer(body, fileName, { compress: false });
  };
  if (options.reordered) { addFile(); addManifest(); }
  else { addManifest(); addFile(); }
  zip.end({ forceZip64Format: options.zip64 ?? false });
  const segments: Buffer[] = [];
  for await (const segment of zip.outputStream as unknown as AsyncIterable<Buffer>) segments.push(segment);
  return Buffer.concat(segments);
}

async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), "hibiki-stream-import-"));
  directories.push(directory);
  const received: string[] = [];
  const callbacks = {
    validateManifest(value: unknown) {
      return value as { files: Array<{ path: string; bytes: number; hash: string; included: boolean }> };
    },
    async onManifest() { received.push("manifest"); },
    async onFile(entry: { name: string }) { received.push(entry.name); },
    async onComplete() { received.push("complete"); },
  };
  return { directory, callbacks, received, upload: new StreamImport(directory, callbacks) };
}

async function* chunks(data: Buffer, size = 37) {
  for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size);
}

async function put(upload: Awaited<ReturnType<typeof setup>>["upload"], zip: Buffer, start: number, end = zip.length - 1) {
  return upload.put({ start, end, total: zip.length }, chunks(zip.subarray(start, end + 1)));
}

describe("streaming ZIP import", () => {
  it("shows the manifest before completion and resumes a partial entry across process state", async () => {
    const { directory, callbacks, received, upload } = await setup();
    const zip = await fixture({ zip64: true });
    const partial = await put(upload, zip, 0, 355);
    expect(received).toEqual(["manifest"]);
    expect(partial).toMatchObject({ complete: false, nextOffset: 356 });
    expect(partial.offset).toBeGreaterThan(0);
    expect(partial.offset).toBeLessThan(partial.nextOffset);

    const resumed = new StreamImport(directory, callbacks);
    expect(await resumed.status()).toEqual(partial);
    await expect(put(resumed, zip, partial.nextOffset)).resolves.toMatchObject({ complete: true, offset: zip.length, nextOffset: zip.length });
    const imported = await resumed.read();
    expect(await readFile(imported.files.get(fileName)!)).toEqual(body);
    expect(received).toEqual(["manifest", fileName, "complete"]);
    expect(await readdir(directory)).not.toContain("input.zip");
  });

  it("rewinds a failed request to its last verified entry", async () => {
    const { upload, received } = await setup();
    const zip = await fixture();
    const interrupted = async function* () {
      yield zip.subarray(0, 391);
      throw new Error("connection lost");
    };
    await expect(upload.put({ start: 0, end: 500, total: zip.length }, interrupted())).rejects.toThrow("connection lost");
    const checkpoint = await upload.status();
    expect(checkpoint.nextOffset).toBe(checkpoint.offset);
    expect(checkpoint.offset).toBeGreaterThan(0);
    await expect(put(upload, zip, checkpoint.offset)).resolves.toMatchObject({ complete: true });
    expect(received).toEqual(["manifest", fileName, "complete"]);
  });

  it("imports a compressed legacy manifest and media with a signed data descriptor", async () => {
    const { upload } = await setup();
    await expect(put(upload, await fixture({ legacy: true }), 0)).resolves.toMatchObject({ complete: true });
    expect(await readFile((await upload.read()).files.get(fileName)!)).toEqual(body);
  });

  it("checks stored media hashes and independently compares the central directory", async () => {
    const { upload } = await setup();
    const invalid = await fixture({ wrongDigest: true });
    await expect(put(upload, invalid, 0)).rejects.toMatchObject({ code: "archive_invalid" });

    const { upload: other } = await setup();
    const wrongCentral = Buffer.from(await fixture());
    const centralOffset = wrongCentral.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    wrongCentral.writeUInt32LE(0, centralOffset + 16);
    await expect(put(other, wrongCentral, 0)).rejects.toMatchObject({ code: "archive_invalid" });
    expect((await other.status()).complete).toBe(false);
  });

  it("validates data before announcing that the preview is ready", async () => {
    const { directory, callbacks } = await setup();
    const zip = await fixture();
    let publishedHash = "";
    const upload = new StreamImport(directory, {
      ...callbacks,
      async onComplete(_manifest, files, archiveHash) {
        expect((await upload.read()).archiveHash).toBe(archiveHash);
        expect(await readFile(files.get(fileName)!)).toEqual(body);
        publishedHash = archiveHash;
      },
    });
    const file = path.join(directory, "external-fixture.zip");
    await writeFile(file, zip);
    await expect(upload.importFile(file)).resolves.toMatchObject({ complete: true });
    const imported = await upload.read();
    expect(imported.archiveHash).toBe(publishedHash);
    await writeFile(imported.files.get(fileName)!, Buffer.alloc(body.length));
    await expect(upload.read()).rejects.toMatchObject({ code: "archive_invalid" });
  });

  it("rejects short upload chunks and makes a valid retry possible", async () => {
    const { upload } = await setup();
    const zip = await fixture();
    await expect(upload.put({ start: 0, end: 100, total: zip.length }, chunks(zip.subarray(0, 100))))
      .rejects.toMatchObject({ code: "import_interrupted" });
    expect((await upload.status()).offset).toBe(0);
    await expect(put(upload, zip, 0)).resolves.toMatchObject({ complete: true });
  });

  it("distinguishes archives that need the legacy upload path", async () => {
    const { upload } = await setup();
    await expect(put(upload, await fixture({ reordered: true }), 0)).rejects.toMatchObject({ code: "archive_manifest_first" });
  });

  it("rejects a write that would leave less than the free-space threshold", async () => {
    const { directory } = await setup();
    await expect(ensureFreeSpace(directory, Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({ code: "insufficient_disk_space" });
  });
});
