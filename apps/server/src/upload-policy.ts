import { statfs } from "node:fs/promises";
import { invariant } from "./errors";

export const MAX_MEDIA_UPLOAD_BYTES = 2 * 1024 ** 3;
export const MAX_ARCHIVE_UPLOAD_BYTES = 20 * 1024 ** 3;

export async function freeStorageBytes(storageRoot: string) {
  const configured = process.env.HIBIKI_MIN_FREE_BYTES ?? String(1024 ** 3);
  if (!/^\d+$/.test(configured)) throw new Error("HIBIKI_MIN_FREE_BYTES должен быть целым числом байтов");
  const { bavail, bsize } = await statfs(storageRoot, { bigint: true });
  return bavail * bsize - BigInt(configured);
}

export async function ensureFreeSpace(storageRoot: string, additionalBytes = 0) {
  if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0)
    throw new Error("Невозможно оценить место для записи");
  invariant(await freeStorageBytes(storageRoot) >= BigInt(additionalBytes), 507, "insufficient_disk_space",
    "На сервере недостаточно свободного места для загрузки");
}

export function uploadPolicy(archive: boolean) {
  return {
    limits: {
      files: archive ? 1 : 100,
      fileSize: archive ? MAX_ARCHIVE_UPLOAD_BYTES : MAX_MEDIA_UPLOAD_BYTES,
      fields: 20,
    },
    throwFileSizeLimit: false,
  };
}
