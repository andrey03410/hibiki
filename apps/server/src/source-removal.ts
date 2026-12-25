import type { Prisma } from "@prisma/client";
import type { Db } from "./db";
import { HttpError, invariant } from "./errors";
import { removeUnusedArtwork } from "./artwork";
import { retireUnusedFiles } from "./file-retirement";
import { lockStorage, recoverWriters } from "./storage-writer";
import { guardExternalUse } from "./external-uses";
import type { ShareService } from "./sharing";

export type SourceRef = { itemId: string; sourceId: string };
export const MAX_SOURCE_DELETIONS = 500;
/** Codes of the deletion rules that protect a file; skipProtected keeps such sources. */
const protectedCodes = new Set(["last_source", "visual_sound", "source_original"]);

/**
 * Deletes own local sources inside the caller's transaction, which holds lockStorage.
 * With skipProtected a source guarded by a deletion rule stays and is reported in kept;
 * otherwise the first refusal aborts the caller's transaction.
 */
export async function removeSourcesTx(
  tx: Prisma.TransactionClient,
  ownerId: string,
  refs: SourceRef[],
  { skipProtected = false, received }: { skipProtected?: boolean; received?: ReceivedReader } = {},
) {
  const fileIds: Array<string | null> = [];
  const items = new Map<string, { preferredSourceId: string | null; sharedSound?: true }>();
  const kept: Array<SourceRef & { reason: string }> = [];
  let deleted = 0;
  // An all-or-nothing batch is judged by what it leaves, whatever the order of its pairs.
  const going = new Set(skipProtected ? [] : refs.map(ref => ref.sourceId));
  for (const { itemId, sourceId } of refs) {
    try {
      const { fileIds: removed, ...state } = await removeOne(tx, ownerId, itemId, sourceId, going, received);
      fileIds.push(...removed);
      items.set(itemId, { ...items.get(itemId), ...state });
      deleted++;
    } catch (error) {
      if (!skipProtected || !(error instanceof HttpError) || !protectedCodes.has(error.code)) throw error;
      kept.push({ itemId, sourceId, reason: error.code });
    }
  }
  const retired = await retireUnusedFiles(tx, ownerId, fileIds);
  return {
    deleted,
    freedBytes: retired.bytes,
    removedFiles: retired.count,
    hashes: retired.hashes,
    items: [...items].map(([itemId, state]) => ({ itemId, ...state })),
    kept,
  };
}

type ReceivedReader = ReturnType<Awaited<ReturnType<ShareService["receivedSounds"]>>>;

async function removeOne(tx: Prisma.TransactionClient, ownerId: string, itemId: string, sourceId: string,
  going: ReadonlySet<string>, reader?: ReceivedReader) {
  const source = await tx.source.findFirst({
    where: { id: sourceId, itemId, ownerId, item: { ownerId } },
    include: { item: { select: { preferredSourceId: true } } },
  });
  invariant(source, 404, "source_not_found", `Источник ${sourceId} не найден в записи ${itemId}`);
  invariant(source.provider === "local" && source.fileId, 422, "source_not_local",
    "Удалить можно только локальный файл. Ссылки YouTube остаются у записи.");
  const others = await tx.source.findMany({
    where: { ownerId, itemId, id: { notIn: [...going, sourceId] } },
    include: { file: { select: { kind: true, duration: true, audioScore: true, originFileId: true } } },
  });
  const playable = others.filter((other) => other.status === "available");
  const visual = await tx.itemVisual.findFirst({ where: { itemId, soundSourceId: sourceId }, select: { soundFileId: true } });
  // The last own sound of a received record may go while the author's one is open.
  const received = !playable.some(other => other.provider === "local") ? await reader?.sound(itemId) : undefined;
  invariant(playable.length > 0 || received?.soundId, 409, "last_source",
    "Это последний доступный источник записи. Удалите запись целиком или сначала добавьте другой источник.");
  invariant(!visual || received?.soundId, 409, "visual_sound", "Этот файл даёт звук видеоряду. Сначала снимите видеоряд записи.");
  if (reader && received?.soundId) {
    const saved = await reader.savedByOthers(itemId);
    invariant(!saved, 409, "copy_in_use",
      `Запись ${itemId} отдельно сохранили другие слушатели (${saved}), без вашего файла они её потеряют. Сначала отзовите ссылку, по которой её сохранили.`);
    invariant(received.reshare || !await reader.isPublished(itemId), 409, "copy_in_use",
      `Запись ${itemId} открыта по вашей ссылке, а автор не разрешил делиться ей дальше. Попросите разрешение или уберите её из общего доступа.`);
  }
  const elsewhere = await tx.source.count({ where: { ownerId, fileId: source.fileId, id: { not: sourceId } } });
  if (!elsewhere) {
    const copy = await tx.source.findFirst({
      where: { ownerId, id: { notIn: [...going, sourceId] }, file: { ownerId, originFileId: source.fileId } },
      select: { id: true },
    });
    invariant(!copy, 409, "source_original",
      "Это оригинал подготовленной копии. Без него запись потеряет исходное качество.");
  }
  let preferredSourceId = source.item.preferredSourceId;
  if (preferredSourceId === sourceId && playable.length) {
    // Best remaining sound first: local by quality, then YouTube.
    const next = [...playable].sort((a, b) =>
      Number(b.provider === "local") - Number(a.provider === "local") ||
      (b.file?.audioScore ?? -1) - (a.file?.audioScore ?? -1))[0]!;
    preferredSourceId = next.id;
    await tx.item.update({
      where: { id: itemId },
      data: next.file
        ? { preferredSourceId, duration: next.file.duration, kind: next.file.kind }
        : { preferredSourceId },
    });
  }
  if (visual) {
    // Before the source goes: its removal would cascade to the clip.
    await tx.itemVisual.update({ where: { itemId }, data: { soundSourceId: null, soundFileId: null } });
    await tx.item.update({ where: { id: itemId }, data: { visualRevision: { increment: 1 } } });
  }
  if (!playable.length && received) {
    preferredSourceId = null;
    await tx.item.update({ where: { id: itemId }, data: { preferredSourceId, duration: received.duration, kind: received.kind } });
  }
  await tx.source.delete({ where: { id: sourceId } });
  return { fileIds: [source.fileId, visual?.soundFileId ?? null], preferredSourceId, ...(visual && { sharedSound: true as const }) };
}

/** Removes artwork of retired files after the transaction; worker maintenance retries failures. */
export async function afterSourceRemoval(db: Db, root: string, ownerId: string, hashes: string[]) {
  await recoverWriters(db, ownerId);
  await Promise.all(hashes.map((hash) => removeUnusedArtwork(db, root, ownerId, hash).catch(() => {})));
}

/**
 * Deletes own local sources while keeping their items, tags, playlists and history.
 * All pairs succeed together or none does. A file leaves disk and quota once nothing
 * else refers to it.
 */
export async function deleteSources(db: Db, root: string, ownerId: string, requested: SourceRef[],
  { acknowledgeExternalUse = false, sharing }: {
    acknowledgeExternalUse?: boolean; sharing?: Pick<ShareService, "receivedSounds">;
  } = {}) {
  const refs = [...new Map(requested.map(ref => [ref.itemId + "\n" + ref.sourceId, ref])).values()];
  invariant(refs.length > 0 && refs.length <= MAX_SOURCE_DELETIONS, 400, "source_count",
    `Укажите от 1 до ${MAX_SOURCE_DELETIONS} источников`);
  // Only records that lose their last own sound depend on the author, and on Kaname answering for them.
  const going = refs.map(ref => ref.sourceId);
  const kept = await db.source.findMany({
    where: { ownerId, itemId: { in: refs.map(ref => ref.itemId) }, id: { notIn: going }, provider: "local", status: "available" },
    select: { itemId: true },
  });
  const keepsSound = new Set(kept.map(source => source.itemId));
  const received = await sharing?.receivedSounds(ownerId, refs.map(ref => ref.itemId).filter(id => !keepsSound.has(id)));
  const result = await db.$transaction(async (tx) => {
    await lockStorage(tx);
    // Only marks on exactly these files matter: other files of the record stay for the service.
    const files = await tx.source.findMany({
      where: { ownerId, OR: refs.map(ref => ({ id: ref.sourceId, itemId: ref.itemId })), fileId: { not: null } },
      select: { fileId: true },
    });
    // The deletion rules refuse first; the warning comes only for a deletion that can happen,
    // and its refusal rolls the removal back with the transaction.
    const result = await removeSourcesTx(tx, ownerId, refs, { received: received?.(tx) });
    await guardExternalUse(tx, ownerId, { fileIds: files.map(file => file.fileId!) }, acknowledgeExternalUse);
    return result;
  }, { timeout: 120_000 });
  await afterSourceRemoval(db, root, ownerId, result.hashes);
  const { hashes: _, kept: __, ...summary } = result;
  return summary;
}
