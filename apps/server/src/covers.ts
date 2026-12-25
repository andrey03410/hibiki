import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { ItemDto } from "@hibiki/contracts";
import { ArtworkCache, imageMime, makeRendition } from "./artwork";
import type { Db } from "./db";
import { HttpError, invariant } from "./errors";
import { type Access, canRunHeavy, checkStorage, ownerAccess } from "./kaname";
import { hydrateLibraryItems, type LibraryService } from "./library";
import type { ShareService } from "./sharing";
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

/** Pictures of one answer reach the agent's context, so a request stays small. */
export const COVER_VIEW_LIMIT = 10;
const maxViewBytes = 1.5 * 1024 ** 2;
const youtubeTimeout = 8_000;
/** Records looked through for a playlist whose catalogue tile is not computed or has no picture. */
const playlistWindow = 24;

export interface CoverView {
  itemId?: string;
  playlistId?: string;
  title: string;
  /** own: set by the owner; author: the record came by link; file: embedded in the audio; youtube; none. */
  source: "own" | "author" | "file" | "youtube" | "none";
  /** The record whose picture a playlist without an own cover shows. */
  fromItemId?: string;
  url?: string;
  note?: string;
  picture?: { mime: string; bytes: Buffer };
}
type Shown = Pick<CoverView, "source" | "fromItemId" | "url" | "note" | "picture">;
interface Viewer { library: LibraryService; sharing: ShareService; ownerId: string; access: Access | null }

const none: Shown = { source: "none" };
const missing = (error: unknown) => {
  if (error instanceof HttpError && error.status === 404) return undefined;
  throw error;
};

async function boundedBody(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) return undefined;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxViewBytes) return undefined; // Leaving the loop cancels the download.
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Width from the frame header. */
function jpegWidth(bytes: Buffer) {
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
    const marker = bytes[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return bytes.readUInt16BE(at + 7);
  }
  return 0;
}

/** The host is fixed and the id is checked, so an agent cannot point the server anywhere else. */
async function youtubePicture(externalId: string): Promise<Shown> {
  let url = "";
  for (const size of ["sddefault", "hqdefault"]) {
    url = `https://i.ytimg.com/vi/${externalId}/${size}.jpg`;
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(youtubeTimeout) });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const bytes = await boundedBody(response);
      // An unavailable size can come as a grey 120 px placeholder with status 200; the site skips it too.
      if (bytes && imageMime(bytes) === "image/jpeg" && jpegWidth(bytes) > 120)
        return { source: "youtube", url, picture: { mime: "image/jpeg", bytes } };
    } catch { /* The next size, then the address without a picture. */ }
  }
  return { source: "youtube", url, note: "YouTube не отдал картинку" };
}

async function ownedPicture({ library, access }: Viewer, ownerId: string, itemId: string) {
  return library.artwork.get(ownerId, itemId, canRunHeavy(access) ? "cover" : undefined).catch(missing);
}

/** The picture the site shows in rows: that of the first source with a thumbnail. */
async function itemCover(viewer: Viewer, item: ItemDto): Promise<Shown> {
  const source = item.sources.find(candidate => candidate.thumbnail);
  if (!source) return none;
  if (item.coverUrl || source.thumbnail!.startsWith("/api/items/")) {
    const picture = await ownedPicture(viewer, viewer.ownerId, item.id);
    return picture ? { source: item.coverUrl ? "own" : "file", picture } : none;
  }
  if (source.thumbnail!.startsWith("/api/shared-items/")) {
    const origin = await viewer.sharing.artworkOrigin(viewer.ownerId, { kind: "item", id: item.id }).catch(missing);
    const picture = origin && await ownedPicture(viewer, origin.ownerId, origin.itemId);
    return picture ? { source: "author", picture } : none;
  }
  return source.externalId && /^[\w-]{11}$/.test(source.externalId) ? youtubePicture(source.externalId) : none;
}

async function itemCards({ library, sharing, ownerId }: Viewer, ids: string[]) {
  await sharing.prefetchForViewer(ownerId, ids);
  return library.db.$transaction(tx => hydrateLibraryItems(tx, ownerId, ids, true, library));
}

async function playlistCover(viewer: Viewer, playlist: { id: string; coverId: string | null; coverUrlsJson: string | null }): Promise<Shown> {
  const { library, ownerId, access } = viewer;
  if (playlist.coverId) {
    const picture = await library.artwork.playlist(ownerId, playlist.id, canRunHeavy(access) ? "cover" : undefined).catch(missing);
    if (picture) return { source: "own", picture };
  }
  // The catalogue tile first, then the first record with a picture, as the playlist page does.
  const ids = await library.db.$transaction(tx => library.playlistIds(tx, ownerId, playlist.id));
  const [url = ""] = JSON.parse(playlist.coverUrlsJson ?? "[]") as string[];
  const video = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\//.exec(url)?.[1];
  const tile = video
    ? (await library.db.source.findFirst({ where: { ownerId, provider: "youtube", externalId: video }, select: { itemId: true } }))?.itemId
    : /^\/api\/items\/([^/]+)\/artwork/.exec(url)?.[1];
  // A tile can lag behind an edited playlist until the worker recounts it.
  const candidates = new Set([...(tile && ids.includes(tile) ? [tile] : []), ...ids.slice(0, playlistWindow)]);
  for (const item of await itemCards(viewer, [...candidates])) {
    const shown = await itemCover(viewer, item);
    // A silent YouTube still names the cover; trying other records would show a different one.
    if (shown.source !== "none") return { ...shown, fromItemId: item.id };
  }
  return none;
}

/** Current covers with their pictures, records first, in the order of the request. */
export async function viewCovers(viewer: Viewer, target: CoverTarget): Promise<CoverView[]> {
  const { library: { db }, ownerId } = viewer;
  invariant(target.itemIds.length + target.playlistIds.length <= COVER_VIEW_LIMIT, 400, "cover_view_limit",
    `За один вызов можно посмотреть до ${COVER_VIEW_LIMIT} обложек`);
  const { itemIds, playlistIds } = await checkCoverTarget(db, ownerId, target);
  const playlists = await db.playlist.findMany({
    where: { ownerId, id: { in: playlistIds } }, select: { id: true, title: true, coverId: true, coverUrlsJson: true },
  });
  const views = await Promise.all([
    ...(await itemCards(viewer, itemIds)).map(async item => ({ itemId: item.id, title: item.title, ...await itemCover(viewer, item) })),
    ...playlistIds.flatMap(id => playlists.filter(row => row.id === id)).map(async row =>
      ({ playlistId: row.id, title: row.title, ...await playlistCover(viewer, row) })),
  ]);
  return views.map((view: CoverView) => view.picture && view.picture.bytes.length > maxViewBytes
    ? { ...view, picture: undefined, note: "Картинка слишком большая для ответа" } : view);
}
