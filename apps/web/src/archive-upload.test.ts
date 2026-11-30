import { afterEach, expect, it, vi } from "vitest";
import { ApiError, setWorkspaceOwner } from "./api";
import { uploadArchive } from "./archive-upload";

function zipFile(entry = "manifest.json") {
  const name = new TextEncoder().encode(entry);
  const bytes = new Uint8Array(47);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(26, name.length, true);
  bytes.set(name, 30);
  return new File([bytes], "backup.zip");
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  setWorkspaceOwner(undefined);
});

it("retries from the server's verified offset after an interrupted chunk", async () => {
  setWorkspaceOwner("owner-a");
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get("X-Hibiki-Workspace")).toBe("owner-a");
    const range = headers.get("Content-Range");
    requests.push(range ?? init.method!);
    if (url === "/api/imports") {
      return Response.json({ uploadUrl: "/api/imports/u/upload", chunkBytes: 23, jobId: "u" });
    }
    if (init.method === "HEAD") return new Response(null, { headers: { "Upload-Offset": "10" } });
    if (range === "bytes 0-22/47") return Response.json({ offset: 23, done: false, jobId: "u" });
    if (range === "bytes 23-45/47") throw new TypeError("connection lost");
    if (range === "bytes 10-32/47") return Response.json({ offset: 33, done: false, jobId: "u" });
    if (range === "bytes 33-46/47") return Response.json({ offset: 47, done: true, jobId: "u" });
    throw new Error(`Unexpected request ${url} ${range}`);
  });
  const progress: number[] = [];
  const id = await uploadArchive(zipFile(), "owner-a", {
    storage: memoryStorage(), onProgress: offset => progress.push(offset), signal: new AbortController().signal,
  });
  expect(id).toBe("u");
  expect(requests).toEqual(["POST", "bytes 0-22/47", "bytes 23-45/47", "HEAD", "bytes 10-32/47", "bytes 33-46/47"]);
  expect(progress).toEqual([0, 23, 10, 33, 47]);
});

it("resumes the same bytes after reload and rejects an unrelated file with the same name and size", async () => {
  const storage = memoryStorage();
  const file = zipFile();
  const options = { storage, signal: new AbortController().signal };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/imports") return Response.json({ uploadUrl: "/api/imports/saved/upload", jobId: "saved", chunkBytes: 47 });
    if (init.method === "PUT") return Response.json({ error: { message: "Interruption" } }, { status: 400 });
    throw new Error("Unexpected request");
  });
  await expect(uploadArchive(file, "owner-a", options)).rejects.toBeInstanceOf(ApiError);

  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${url}`);
    if (init.method === "HEAD") return new Response(null, { headers: { "Upload-Offset": "16" } });
    if (url === "/api/imports") return Response.json({ uploadUrl: "/api/imports/new/upload", jobId: "new", chunkBytes: 47 });
    const offset = new Headers(init.headers).get("Content-Range");
    expect(offset).toBe(url.includes("saved") ? "bytes 16-46/47" : "bytes 0-46/47");
    return Response.json({ offset: 47, done: true, jobId: url.includes("saved") ? "saved" : "new" });
  });
  const different = new File([file.slice(0, -1), new Uint8Array([1])], file.name);
  expect(await uploadArchive(different, "owner-a", options)).toBe("new");
  expect(await uploadArchive(file, "owner-a", options)).toBe("saved");
  expect(requests).toEqual([
    "POST /api/imports", "PUT /api/imports/new/upload",
    "HEAD /api/imports/saved/upload", "PUT /api/imports/saved/upload",
  ]);
});

it("uses the multipart compatibility path for archives whose manifest is not first", async () => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("/api/imports/upload");
    expect(init.method).toBe("POST");
    expect((init.body as FormData).get("file")).toBeInstanceOf(File);
    return Response.json({ id: "legacy" });
  });
  expect(await uploadArchive(zipFile("files/test.mp3"), "owner-a", {
    storage: memoryStorage(), signal: new AbortController().signal,
  })).toBe("legacy");
});
