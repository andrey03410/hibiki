import type { Prisma } from "@prisma/client";
import type { ConsumerFile, OfflineFile, OfflineLibrary } from "@hibiki/contracts";
import { consumerItems } from "./consumer-library";
import type { Db } from "./db";
import { audioViewVersion } from "./mp4-audio";

type Tx = Prisma.TransactionClient;
type ViewRow = { id: string; mime: string; hasAudio: boolean | null; audioViewBytes: bigint | null; audioViewVersion: number };

/**
 * Audio-only view of an MP4 video (/files/:id/audio, lossless remux of the original track).
 * The size is the one stored by import or the worker; a file not inspected yet gets null bytes
 * (the route builds the view on request), a file inspected without an audio track gets no view.
 */
function audioView(file: ConsumerFile, row: ViewRow | undefined): OfflineFile["audio"] {
  if (file.kind !== "video" || !row || row.mime !== "video/mp4" || row.hasAudio === false) return null;
  const url = `/files/${encodeURIComponent(file.fileId)}/audio`;
  const inspected = row.audioViewVersion > 0 && row.audioViewVersion <= audioViewVersion;
  if (!inspected) return row.hasAudio ? { url, mime: "audio/mp4", bytes: null } : null;
  return row.audioViewBytes ? { url, mime: "audio/mp4", bytes: Number(row.audioViewBytes) } : null;
}

/** IN lists stay under the bound-parameter limit of the SQLite driver (as elsewhere, 500 per query). */
const batch = 500;
async function viewRows(tx: Tx, ownerId: string, ids: string[]) {
  const rows = new Map<string, ViewRow>();
  for (let at = 0; at < ids.length; at += batch) {
    for (const row of await tx.mediaFile.findMany({
      where: { ownerId, id: { in: ids.slice(at, at + batch) } },
      select: { id: true, mime: true, hasAudio: true, audioViewBytes: true, audioViewVersion: true },
    })) rows.set(row.id, row);
  }
  return rows;
}

/**
 * Everything the Ougi app needs to keep the owner's library on the phone (feature 34, Ougi T04):
 * compact cards of all own records with own files only (borrowed sources stay out), each file with
 * its download URL and the audio-only view of a video, the site's cover route and the revision.
 *
 * The revision is read first and every batch is a short transaction of its own, so the shared
 * SQLite connection is not held for the whole library: a change made while the snapshot is built
 * may already be in it, and the next sync sees a newer revision and reads again.
 */
export async function offlineLibrary(db: Db, ownerId: string): Promise<OfflineLibrary> {
  const { libraryRevision } = await db.user.findUniqueOrThrow({ where: { id: ownerId }, select: { libraryRevision: true } });
  const ids = (await db.item.findMany({
    where: { ownerId }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })).map(row => row.id);
  const items: OfflineLibrary["items"] = [];
  for (let at = 0; at < ids.length; at += batch) {
    const { cards, views } = await db.$transaction(async tx => {
      const cards = await consumerItems(tx, ownerId, ids.slice(at, at + batch));
      return { cards, views: await viewRows(tx, ownerId, [...new Set(cards.flatMap(card => card.files.map(file => file.fileId)))]) };
    });
    const offlineFile = (file: ConsumerFile): OfflineFile => ({
      ...file, url: `/files/${encodeURIComponent(file.fileId)}`, audio: audioView(file, views.get(file.fileId)),
    });
    for (const card of cards) {
      const files = card.files.map(offlineFile);
      items.push({
        ...card,
        files,
        preferred: card.preferred ? files.find(file => file.fileId === card.preferred!.fileId) ?? null : null,
        artworkPath: card.artworkPath ? `/api/items/${encodeURIComponent(card.id)}/artwork?size=cover` : null,
      });
    }
  }
  return { revision: String(libraryRevision), generatedAt: new Date().toISOString(), items };
}
