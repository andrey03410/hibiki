import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { ArtworkCache, imageMime, makeRendition } from "./artwork";
import type { Db } from "./db";
import { invariant } from "./errors";
import { checkStorage, ownerAccess } from "./kaname";
import { lockStorage } from "./storage-writer";

const maxUploadBytes = 10 * 1024 ** 2;
export const COVER_UPLOAD_BYTES = maxUploadBytes;
/** One picture for several records (an album) and, or, playlists. */
export interface CoverTarget { itemIds: string[]; playlistIds: string[] }

// Decoding stays bounded when an agent sends a whole batch at once.
const normalizing = new ArtworkCache(4, 2);
const batch = 500;

// A batch may arrive all at once. Waiting requests keep their bodies in the socket, not in memory.
const maxBodies = 6, bodyTimeout = 60_000;
let bodies = 0;
const waiting: Array<() => void> = [];
async function withBodySlot<T>(run: () => Promise<T>) {
  if (bodies < maxBodies) bodies++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else bodies--;
  }
}

export async function checkCoverTarget(db: Pick<Db, "item" | "playlist">, ownerId: string, target: CoverTarget) {
  const itemIds = [...new Set(target.itemIds)], playlistIds = [...new Set(target.playlistIds)];
  invariant(itemIds.length + playlistIds.length > 0, 400, "cover_target", "Укажите записи или плейлисты");
  let items = 0;
  for (let at = 0; at < itemIds.length; at += batch)
    items += await db.item.count({ where: { ownerId, id: { in: itemIds.slice(at, at + batch) } } });
  invariant(items === itemIds.length, 404, "item_not_found", "Запись не найдена");
  invariant(await db.playlist.count({ where: { ownerId, id: { in: playlistIds } } }) === playlistIds.length,
    404, "playlist_not_found", "Плейлист не найден");
  return { itemIds, playlistIds };
}

async function assign(tx: Pick<Db, "item" | "playlist">, ownerId: string, target: CoverTarget, coverId: string | null) {
  const { itemIds, playlistIds } = await checkCoverTarget(tx, ownerId, target);
  for (let at = 0; at < itemIds.length; at += batch)
    await tx.item.updateMany({ where: { ownerId, id: { in: itemIds.slice(at, at + batch) } }, data: { coverId } });
  if (playlistIds.length) await tx.playlist.updateMany({ where: { ownerId, id: { in: playlistIds } }, data: { coverId } });
  return { itemIds, playlistIds };
}

/** Stores a picture as WebP up to 1280 px and shows it on every record and playlist of the target. */
export async function setCover(db: Db, ownerId: string, target: CoverTarget, bytes: Buffer) {
  const access = await ownerAccess(db, ownerId);
  const mime = imageMime(bytes);
  invariant(mime, 422, "cover_format", "Нужна картинка JPEG, PNG или WebP");
  const source = createHash("sha256").update(bytes).digest("hex");
  const picture = await normalizing.get(source, () => makeRendition({ mime, bytes }, "stored"));
  invariant(picture, 422, "cover_unreadable", "Картинка не читается или больше 16 мегапикселей");
  const id = createHash("sha256").update(ownerId + "\n").update(picture.bytes).digest("hex");
  const applied = await db.$transaction(async tx => {
    await lockStorage(tx);
    if (!await tx.cover.count({ where: { id } })) {
      await checkStorage(tx, ownerId, access, picture.bytes.length);
      await tx.cover.create({ data: { id, ownerId, size: picture.bytes.length, image: new Uint8Array(picture.bytes) } });
    }
    return assign(tx, ownerId, target, id);
  });
  return { ok: true, ...applied, bytes: picture.bytes.length };
}

/** Returns records and playlists to the cover of their file, video or tracks. */
export async function clearCover(db: Db, ownerId: string, target: CoverTarget) {
  return { ok: true, ...await db.$transaction(tx => assign(tx, ownerId, target, null)) };
}

export async function receiveCoverUpload(request: FastifyRequest, db: Db, ownerId: string, target: CoverTarget) {
  await checkCoverTarget(db, ownerId, target);
  return withBodySlot(async () => {
    // A stalled client must not hold the slot.
    const stalled = setTimeout(() => request.raw.destroy(new Error("Cover upload timed out")), bodyTimeout);
    const chunks: Buffer[] = [];
    try {
      const part = await request.file({ limits: { files: 1, fileSize: maxUploadBytes }, throwFileSizeLimit: false });
      invariant(part?.fieldname === "file", 400, "file_required", "Поместите картинку в поле file");
      for await (const chunk of part.file) chunks.push(chunk as Buffer);
      invariant(!part.file.truncated, 413, "file_too_large", "Картинка превышает 10 МБ");
    } finally {
      clearTimeout(stalled);
    }
    return setCover(db, ownerId, target, Buffer.concat(chunks));
  });
}
