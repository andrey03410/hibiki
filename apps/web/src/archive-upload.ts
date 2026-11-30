import { ApiError, api, apiResponse } from "./api";

type UploadGrant = { uploadUrl: string; jobId: string; chunkBytes: number };
type UploadResult = { offset: number; done: boolean; jobId: string };
type UploadRecord = UploadGrant & { fingerprint: string; began: number };
type LocalStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type UploadOptions = {
  signal: AbortSignal;
  storage?: LocalStorage;
  onJob?: (id: string) => void;
  onProgress?: (offset: number) => void;
};

function resumableUploads(ownerId: string, fingerprint: string, storage?: LocalStorage) {
  const key = `hibiki:archive-uploads:${ownerId}`;
  const records = (): UploadRecord[] => {
    try {
      const raw = JSON.parse((storage ?? localStorage).getItem(key) ?? "[]");
      return Array.isArray(raw) ? raw.filter(record => Date.now() - record?.began < 7 * 24 * 60 * 60 * 1000) : [];
    } catch {
      return [];
    }
  };
  return {
    get: () => records().find(record => record.fingerprint === fingerprint),
    set(grant?: UploadGrant) {
      try {
        const next = records().filter(record => record.fingerprint !== fingerprint);
        if (grant) next.unshift({ ...grant, fingerprint, began: Date.now() });
        if (next.length) (storage ?? localStorage).setItem(key, JSON.stringify(next.slice(0, 8)));
        else (storage ?? localStorage).removeItem(key);
      } catch {
        // Users can still upload and retry within the current page when browser storage is unavailable.
      }
    },
  };
}

function uploadPath(url: string): string {
  const origin = typeof location === "undefined" ? "http://localhost" : location.origin;
  const parsed = new URL(url, origin);
  if (parsed.origin !== origin || !parsed.pathname.startsWith("/api/"))
    throw new Error("Недопустимый адрес загрузки архива");
  return parsed.pathname.slice(4) + parsed.search;
}

async function checkpoint(path: string, size: number, signal: AbortSignal): Promise<number> {
  const response = await apiResponse(path, { method: "HEAD", signal });
  const value = response.headers.get("Upload-Offset");
  const offset = Number(value);
  if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(offset) || offset > size)
    throw new Error("Сервер вернул неверную позицию загрузки");
  return offset;
}

async function uploadMultipart(file: File, { signal, onJob, onProgress }: UploadOptions) {
  const body = new FormData();
  body.append("file", file);
  const job = await api<{ id: string }>("/imports/upload", "POST", body, undefined, signal);
  onJob?.(job.id);
  onProgress?.(file.size);
  return job.id;
}

function startsWithManifest(bytes: Uint8Array): boolean {
  if (bytes.length < 43) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return header.getUint32(0, true) === 0x04034b50
    && header.getUint16(26, true) === 13
    && new TextDecoder().decode(bytes.subarray(30, 43)) === "manifest.json";
}

async function fileFingerprint(size: number, prefix: Uint8Array<ArrayBuffer>): Promise<string> {
  // Browsers on plain HTTP have no Web Crypto digest. The prefix still identifies
  // the file for this origin, without keeping enough bytes to reconstruct data.
  if (!crypto.subtle) {
    let checksum = 2166136261;
    for (const byte of prefix) checksum = Math.imul(checksum ^ byte, 16777619);
    return size + ":" + (checksum >>> 0).toString(16);
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", prefix));
  return size + ":" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadArchive(file: File, ownerId: string, options: UploadOptions): Promise<string> {
  const { signal, storage, onJob, onProgress } = options;
  const prefix = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  signal.throwIfAborted();
  if (!startsWithManifest(prefix)) return uploadMultipart(file, options);

  const saved = resumableUploads(ownerId, await fileFingerprint(file.size, prefix), storage);
  let grant: UploadGrant | undefined = saved.get(), offset = 0;
  if (grant) {
    try {
      offset = await checkpoint(uploadPath(grant.uploadUrl), file.size, signal);
    } catch (failure) {
      if (!(failure instanceof ApiError) || ![404, 410].includes(failure.status ?? 0)) throw failure;
      saved.set();
      grant = undefined;
    }
  }
  if (!grant) {
    grant = await api<UploadGrant>("/imports", "POST", {}, undefined, signal);
    saved.set(grant);
  }
  if (!Number.isSafeInteger(grant.chunkBytes) || grant.chunkBytes < 1 || !grant.jobId)
    throw new Error("Сервер вернул неверные параметры загрузки");

  const path = uploadPath(grant.uploadUrl);
  onJob?.(grant.jobId);
  onProgress?.(offset);
  let attempts = 0, highWater = offset;
  while (offset < file.size) {
    const end = Math.min(offset + grant.chunkBytes, file.size);
    try {
      const response = await apiResponse(path, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${offset}-${end - 1}/${file.size}` },
        body: file.slice(offset, end),
        signal,
      });
      const result = await response.json() as UploadResult;
      if (result.offset !== end || result.done !== (end === file.size) || result.jobId !== grant.jobId)
        throw new Error("Сервер вернул неверный статус загрузки");
      offset = result.offset;
      if (offset > highWater) {
        attempts = 0;
        highWater = offset;
      }
    } catch (failure) {
      signal.throwIfAborted();
      if (failure instanceof ApiError && failure.code === "archive_manifest_first") {
        saved.set();
        return uploadMultipart(file, options);
      }
      if (failure instanceof ApiError && failure.status !== 409 && (failure.status ?? 0) < 500) throw failure;
      if (++attempts > 2) throw failure;
      offset = await checkpoint(path, file.size, signal);
    }
    onProgress?.(offset);
  }
  saved.set();
  return grant.jobId;
}
