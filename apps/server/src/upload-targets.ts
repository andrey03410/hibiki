import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import { MAX_BATCH_ITEMS, type ItemDto } from "@hibiki/contracts";
import type { Db } from "./db";
import type { LibraryService } from "./library";
import { invariant } from "./errors";
import { detachForReplacement } from "./visuals";
import { afterSourceRemoval, removeSourcesTx } from "./source-removal";
import { recoverWriters } from "./storage-writer";
import { externallyUsedFiles, guardExternalUse } from "./external-uses";

/** Upload of one file into an existing item instead of a new one. */
export interface UploadTarget {
  itemId: string;
  makePreferred: boolean;
  retirePrevious: boolean;
  clearVisualRevision?: number;
  /** The owner saw where the record is used by connected services (checked when the link was issued). */
  acknowledgeExternalUse?: boolean;
}

const id = z.string().min(1).max(256);
export const uploadFileSchema = z.object({
  itemId: id.optional().describe("Запись, к которой файл станет новым источником. Без itemId — новая запись"),
  name: z.string().max(500).optional().describe("Метка для отчёта, например имя файла"),
  makePreferred: z.boolean().default(true).describe("Сделать загруженный файл основным источником записи"),
  retirePrevious: z.boolean().default(false)
    .describe("Удалить прежние локальные файлы записи по правилам media_delete_sources; защищённые остаются в kept"),
  clearVisualRevision: z.number().int().nonnegative().optional()
    .describe("Текущая visualRevision записи, если у неё есть видеоряд и основной звук меняется"),
}).strict();
export type UploadFileRequest = z.infer<typeof uploadFileSchema>;

export type UploadState = "pending" | "applied" | "failed";
export interface UploadEntry {
  index: number;
  key: string;
  itemId?: string;
  name?: string;
  state: UploadState;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}
interface UploadBatch {
  ownerId: string;
  operationId: string;
  expires: number;
  entries: UploadEntry[];
}

/** In-process registry of multi-file upload grants; lives as long as the grants themselves. */
export class UploadBatches {
  private batches = new Map<string, UploadBatch>();
  private byKey = new Map<string, UploadEntry>();

  private sweep(now = Date.now()) {
    for (const [name, batch] of this.batches) {
      if (batch.expires >= now) continue;
      this.batches.delete(name);
      for (const entry of batch.entries) this.byKey.delete(entry.key);
    }
  }
  private name(ownerId: string, operationId: string) {
    return createHash("sha256").update(ownerId + "\n" + operationId).digest("hex");
  }
  find(ownerId: string, operationId: string) {
    this.sweep();
    return this.batches.get(this.name(ownerId, operationId));
  }
  create(ownerId: string, operationId: string, files: UploadFileRequest[], expires: number) {
    const batch: UploadBatch = {
      ownerId, operationId, expires,
      entries: files.map((file, index) => ({
        index, key: randomBytes(32).toString("base64url"), itemId: file.itemId, name: file.name, state: "pending",
      })),
    };
    this.batches.set(this.name(ownerId, operationId), batch);
    for (const entry of batch.entries) this.byKey.set(entry.key, entry);
    return batch;
  }
  entry(key: string) {
    return this.byKey.get(key);
  }
  finish(key: string, outcome: { result: Record<string, unknown> } | { error: { code: string; message: string } }) {
    const entry = this.byKey.get(key);
    if (!entry) return;
    if ("result" in outcome) Object.assign(entry, { state: "applied", result: outcome.result, error: undefined });
    else Object.assign(entry, { state: "failed", error: outcome.error });
  }
  status(ownerId: string, operationId: string) {
    const batch = this.find(ownerId, operationId);
    invariant(batch && batch.ownerId === ownerId, 404, "upload_batch_not_found", "Пакет загрузки не найден или истёк");
    const count = (state: UploadState) => batch.entries.filter(entry => entry.state === state).length;
    return {
      operationId,
      expiresAt: new Date(batch.expires).toISOString(),
      total: batch.entries.length,
      pending: count("pending"),
      applied: count("applied"),
      failed: count("failed"),
      files: batch.entries.map(({ key: _, ...entry }) => entry),
    };
  }
}

export function checkUploadFiles(files: UploadFileRequest[]) {
  invariant(files.length > 0 && files.length <= MAX_BATCH_ITEMS, 400, "upload_count",
    `Укажите от 1 до ${MAX_BATCH_ITEMS} файлов`);
  // Two uploads into one card would race: the later one could retire the earlier fresh file.
  const seen = new Set<string>();
  for (const file of files) {
    if (!file.itemId) continue;
    invariant(!seen.has(file.itemId), 400, "duplicate_item", `Медиа ${file.itemId} указано в пакете дважды`);
    seen.add(file.itemId);
  }
}

/** Asks before issuing links that will make a new main source of used records. */
export async function checkUploadExternalUse(db: Db, ownerId: string, files: UploadFileRequest[], acknowledged = false) {
  const ids = [...new Set(files.flatMap(file => file.itemId && file.makePreferred ? [file.itemId] : []))];
  if (ids.length) await guardExternalUse(db, ownerId, { itemIds: ids }, acknowledged);
}

export async function checkUploadTargets(db: Db, ownerId: string, files: UploadFileRequest[]) {
  const ids = [...new Set(files.flatMap(file => file.itemId ? [file.itemId] : []))];
  for (let start = 0; start < ids.length; start += 500) {
    const slice = ids.slice(start, start + 500);
    const found = new Set((await db.item.findMany({ where: { ownerId, id: { in: slice } }, select: { id: true } }))
      .map(row => row.id));
    const missing = slice.find(itemId => !found.has(itemId));
    invariant(!missing, 404, "item_not_found", `Медиа ${missing} не найдено`);
  }
}

/**
 * Adds an uploaded file as a source of an existing own item. The file keeps its original
 * quality; an incompatible codec gets a prepared playback copy as on the site. Choosing the
 * preferred source and retiring older local files happen in the same transaction that
 * publishes the file, so a failure leaves the previous source working.
 */
export async function attachUploadToItem(
  db: Db,
  library: LibraryService,
  root: string,
  ownerId: string,
  filePath: string,
  reservation: string,
  target: UploadTarget,
): Promise<{ item: ItemDto; sourceId: string; preferred: boolean; reused: boolean;
  retired: { deleted: number; removedFiles: number; freedBytes: number; kept: Array<{ sourceId: string; reason: string }> } }> {
  let sourceId = "";
  let hashes: string[] = [];
  let retired = { deleted: 0, removedFiles: 0, freedBytes: 0, kept: [] as Array<{ sourceId: string; reason: string }> };
  const imported = await library.importLocal(ownerId, filePath, {
    itemId: target.itemId,
    uploadReservation: reservation,
    applyReplacement: async (tx, attached) => {
      sourceId = attached;
      const source = await tx.source.findFirstOrThrow({
        where: { id: attached, ownerId, itemId: target.itemId },
        include: { file: { select: { id: true, originFileId: true, duration: true, kind: true, hasAudio: true } } },
      });
      // A file the decoder cannot read must never replace a working source.
      invariant(source.file && source.file.duration && (source.file.hasAudio || source.file.kind === "video"),
        422, "unplayable_upload", "Файл не распознан как аудио или видео. Прежний источник записи не изменён.");
      if (target.makePreferred) {
        await guardExternalUse(tx, ownerId, { itemIds: [target.itemId] }, target.acknowledgeExternalUse);
        await detachForReplacement(tx, ownerId, target.itemId, target.clearVisualRevision);
        await tx.item.update({
          where: { id: target.itemId, ownerId },
          data: {
            preferredSourceId: attached,
            ...(source.file && { duration: source.file.duration, kind: source.file.kind }),
          },
        });
      }
      if (!target.retirePrevious) return;
      // The new file, its original and its prepared copy are never "previous" files.
      const fresh = new Set([source.file?.id, source.file?.originFileId].filter((v): v is string => !!v));
      const copies = await tx.mediaFile.findMany({
        where: { ownerId, originFileId: { in: [...fresh] } }, select: { id: true },
      });
      for (const copy of copies) fresh.add(copy.id);
      const previous = await tx.source.findMany({
        where: { ownerId, itemId: target.itemId, provider: "local", fileId: { not: null, notIn: [...fresh] } },
        select: { id: true, fileId: true },
      });
      // A file a connected service refers to stays in the card as an extra source (decision P05).
      const used = await externallyUsedFiles(tx, ownerId, previous.map(row => row.fileId!));
      const removed = await removeSourcesTx(tx, ownerId,
        previous.filter(row => !used.has(row.fileId!)).map(row => ({ itemId: target.itemId, sourceId: row.id })), { skipProtected: true });
      removed.kept.push(...previous.filter(row => used.has(row.fileId!))
        .map(row => ({ itemId: target.itemId, sourceId: row.id, reason: "external_use" })));
      hashes = removed.hashes;
      retired = {
        deleted: removed.deleted, removedFiles: removed.removedFiles, freedBytes: removed.freedBytes,
        kept: removed.kept.map(({ sourceId: kept, reason }) => ({ sourceId: kept, reason })),
      };
    },
  });
  if (hashes.length) await afterSourceRemoval(db, root, ownerId, hashes);
  if (target.clearVisualRevision !== undefined) await recoverWriters(db, ownerId);
  return {
    item: imported.item, sourceId, reused: imported.reused, preferred: target.makePreferred, retired,
  };
}
