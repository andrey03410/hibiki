import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { ConsumerProjectUses, ConsumerRefState, ExternalUseDetails, ExternalUseDto, ItemDto } from "@hibiki/contracts";
import { z } from "zod";
import type { Db } from "./db";
import { HttpError } from "./errors";
import { consumerTitle } from "./consumers";
import { consumerItems } from "./consumer-library";
import { retireUnusedFiles } from "./file-retirement";
import { lockStorage, recoverWriters } from "./storage-writer";

type Tx = Prisma.TransactionClient;
type UseRow = Prisma.ExternalUseGetPayload<object>;
export type ExternalImpact = { itemIds?: string[]; fileIds?: string[]; visualTrackIds?: string[] };

const CHUNK = 500;
function chunks<T>(values: T[]) {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += CHUNK) result.push(values.slice(i, i + CHUNK));
  return result;
}

function useDto(row: UseRow): ExternalUseDto {
  return {
    consumer: row.consumer, consumerTitle: consumerTitle(row.consumer), projectId: row.projectId,
    projectTitle: row.projectTitle, url: row.projectUrl, state: row.state === "published" ? "published" : "draft",
  };
}
/** One entry per project, published projects first, with the exact files it names. */
function projectUses(rows: UseRow[]) {
  const projects = new Map<string, ExternalUseDto>();
  for (const row of rows) {
    const key = row.consumer + "\n" + row.projectId;
    const project = projects.get(key) ?? useDto(row);
    if (row.fileId && !project.fileIds?.includes(row.fileId)) project.fileIds = [...project.fileIds ?? [], row.fileId];
    projects.set(key, project);
  }
  return [...projects.values()].sort((a, b) =>
    Number(b.state === "published") - Number(a.state === "published") ||
    a.consumerTitle.localeCompare(b.consumerTitle, "ru") || a.projectTitle.localeCompare(b.projectTitle, "ru"));
}

async function useRows(tx: Tx, ownerId: string, impact: ExternalImpact) {
  const rows = new Map<string, UseRow>();
  const fields = [["itemId", impact.itemIds], ["fileId", impact.fileIds], ["visualTrackId", impact.visualTrackIds]] as const;
  for (const [field, values] of fields) {
    const unique = [...new Set((values ?? []).filter(Boolean))];
    for (const part of chunks(unique))
      for (const row of await tx.externalUse.findMany({ where: { ownerId, [field]: { in: part } } })) rows.set(row.id, row);
  }
  return [...rows.values()];
}

/** `?acknowledgeExternalUse=1` of a DELETE request without a body. */
export function acknowledgedQuery(query: unknown) {
  const value = (query as Record<string, unknown> | undefined)?.acknowledgeExternalUse;
  return value === "1" || value === "true";
}
/** The same flag in a JSON body or a query string; the site and MCP send it after the owner's answer. */
export const acknowledgeFlag = z.union([z.boolean(), z.enum(["1", "true", "0", "false"]).transform(value => value === "1" || value === "true")])
  .optional().describe("true — владелец видел список externalUses и подтвердил действие");

/** Marks of connected services grouped by record, for warnings on the site and in MCP. */
export async function externalUsesFor(tx: Tx, ownerId: string, impact: ExternalImpact): Promise<ExternalUseDetails["items"]> {
  const rows = await useRows(tx, ownerId, impact);
  if (!rows.length) return [];
  const byItem = new Map<string, UseRow[]>();
  for (const row of rows) byItem.set(row.itemId, [...byItem.get(row.itemId) ?? [], row]);
  const titles = new Map((await tx.item.findMany({ where: { ownerId, id: { in: [...byItem.keys()] } }, select: { id: true, title: true } }))
    .map(item => [item.id, item.title]));
  return [...byItem].map(([itemId, uses]) => ({ itemId, title: titles.get(itemId) ?? itemId, uses: projectUses(uses) }))
    .sort((a, b) => Number(b.uses.some(use => use.state === "published")) - Number(a.uses.some(use => use.state === "published")) ||
      a.title.localeCompare(b.title, "ru"));
}

/**
 * Refuses a change that affects records used by connected services unless the owner has
 * acknowledged it (owner decision P04: the explicit decision is carried out even if the
 * service loses its source). Runs inside the transaction of the change itself.
 */
export async function guardExternalUse(tx: Tx, ownerId: string, impact: ExternalImpact, acknowledged = false) {
  if (acknowledged) return;
  const items = await externalUsesFor(tx, ownerId, impact);
  if (!items.length) return;
  const names = items.slice(0, 3).map(item => `«${item.title}»`).join(", ") + (items.length > 3 ? ` и ещё ${items.length - 3}` : "");
  throw new HttpError(409, "external_use",
    `Записи используются в других сервисах: ${names}. Покажите список владельцу и повторите с подтверждением.`,
    { items } satisfies ExternalUseDetails);
}

/**
 * Visual tracks an explicit change frees: no record outside `leaving` shows them. Their marks,
 * possibly on other records sharing the track by signature, belong in the warning.
 */
export async function tracksFreedBy(tx: Tx, ownerId: string, trackIds: string[], leaving: string[]) {
  const freed: string[] = [];
  for (const part of chunks([...new Set(trackIds)]))
    for (const track of await tx.visualTrack.findMany({
      where: { id: { in: part }, ownerId, assignments: { none: { itemId: { notIn: leaving } } } }, select: { id: true },
    })) freed.push(track.id);
  return freed;
}

/** File ids of the owner that a connected service refers to; such files are not freed as a side effect. */
export async function externallyUsedFiles(tx: Tx, ownerId: string, fileIds: string[]) {
  const used = new Set<string>();
  for (const part of chunks([...new Set(fileIds)]))
    for (const row of await tx.externalUse.findMany({ where: { ownerId, fileId: { in: part } }, select: { fileId: true } }))
      used.add(row.fileId!);
  return used;
}
export async function externallyUsedTrack(tx: Tx, ownerId: string, visualTrackId: string) {
  return !!await tx.externalUse.findFirst({ where: { ownerId, visualTrackId }, select: { id: true } });
}

/**
 * Removes visual tracks that only a service mark kept (decision T07): no record shows
 * them and no mark refers to them any more. Their files leave disk when nothing else uses them.
 */
export async function releaseKeptTracks(tx: Tx, ownerId: string, trackIds: string[]) {
  const files: string[] = [];
  for (const part of chunks([...new Set(trackIds)])) {
    const tracks = await tx.visualTrack.findMany({
      where: { id: { in: part }, ownerId, assignments: { none: {} } }, select: { id: true, fileId: true },
    });
    for (const track of tracks) {
      if (await externallyUsedTrack(tx, ownerId, track.id)) continue;
      await tx.visualTrack.delete({ where: { id: track.id } });
      files.push(track.fileId);
    }
  }
  return retireUnusedFiles(tx, ownerId, files);
}

/**
 * Replaces the whole set of marks of one project in one transaction. Records the owner does
 * not have are skipped and returned in `ignored`. An empty set removes the project.
 */
export async function replaceProjectUses(db: Db, ownerId: string, consumer: string, projectId: string, input: ConsumerProjectUses) {
  const unique = [...new Map(input.uses.map(use => [[use.itemId, use.fileId ?? "", use.visualTrackId ?? ""].join("\n"), use])).values()];
  const result = await db.$transaction(async tx => {
    await lockStorage(tx);
    const itemIds = [...new Set(unique.map(use => use.itemId))];
    const owned = new Set<string>();
    for (const part of chunks(itemIds))
      for (const item of await tx.item.findMany({ where: { ownerId, id: { in: part } }, select: { id: true } })) owned.add(item.id);
    const kept = unique.filter(use => owned.has(use.itemId));
    const where = { ownerId, consumer, projectId };
    const previous = await tx.externalUse.findMany({ where });
    const key = (use: { itemId: string; fileId?: string | null; visualTrackId?: string | null }) =>
      [use.itemId, use.fileId ?? "", use.visualTrackId ?? ""].join("\n");
    const before = new Set(previous.map(key)), after = new Set(kept.map(key));
    const changedSet = before.size !== after.size || [...after].some(entry => !before.has(entry));
    const project = previous[0];
    const changedProject = !!project && (project.projectTitle !== input.title || project.projectUrl !== input.url || project.state !== input.state);
    if (changedSet || changedProject) {
      await tx.externalUse.deleteMany({ where });
      for (const part of chunks(kept))
        await tx.externalUse.createMany({ data: part.map(use => ({
          id: randomUUID(), ownerId, consumer, projectId, projectTitle: input.title, projectUrl: input.url, state: input.state,
          itemId: use.itemId, fileId: use.fileId ?? null, visualTrackId: use.visualTrackId ?? null,
        })) });
      // The site refreshes its rows by the usage revision; the library revision (previews,
      // batch edits, playlist counts) does not depend on marks.
      await tx.user.update({ where: { id: ownerId }, data: { usageRevision: { increment: 1 } } });
    }
    const dropped = previous.flatMap(row => row.visualTrackId && !kept.some(use => use.visualTrackId === row.visualTrackId) ? [row.visualTrackId] : []);
    const released = dropped.length ? await releaseKeptTracks(tx, ownerId, dropped) : { count: 0 };
    return { stored: kept.length, removed: previous.length, ignored: itemIds.filter(id => !owned.has(id)), released: released.count };
  }, { timeout: 120_000 });
  if (result.released) await recoverWriters(db, ownerId);
  return result;
}

/** Current state of references a service keeps, so it can check its project in one call. */
export async function checkRefs(tx: Tx, ownerId: string, refs: Array<{ itemId: string; fileId?: string; visualTrackId?: string }>): Promise<ConsumerRefState[]> {
  const items = new Map<string, Awaited<ReturnType<typeof consumerItems>>[number]>();
  for (const part of chunks([...new Set(refs.map(ref => ref.itemId))]))
    for (const item of await consumerItems(tx, ownerId, part)) items.set(item.id, item);
  const files = new Set<string>(), tracks = new Set<string>();
  for (const part of chunks([...new Set(refs.flatMap(ref => ref.fileId ? [ref.fileId] : []))]))
    for (const file of await tx.mediaFile.findMany({
      where: { ownerId, id: { in: part }, NOT: { path: { startsWith: "missing/" } } }, select: { id: true },
    })) files.add(file.id);
  for (const part of chunks([...new Set(refs.flatMap(ref => ref.visualTrackId ? [ref.visualTrackId] : []))]))
    for (const track of await tx.visualTrack.findMany({ where: { ownerId, id: { in: part } }, select: { id: true } })) tracks.add(track.id);
  return refs.map(ref => {
    const item = items.get(ref.itemId) ?? null;
    const missing = !item || (ref.fileId && !files.has(ref.fileId)) || (ref.visualTrackId && !tracks.has(ref.visualTrackId));
    const replaced = !missing && (ref.visualTrackId
      ? ref.visualTrackId !== item!.visual?.trackId
      : !!ref.fileId && ref.fileId !== item!.preferred?.fileId);
    return {
      itemId: ref.itemId, ...(ref.fileId && { fileId: ref.fileId }), ...(ref.visualTrackId && { visualTrackId: ref.visualTrackId }),
      status: missing ? "missing" : replaced ? "replaced" : "ok", item,
    };
  });
}

/**
 * Adds `externalUses` to own records and `externalUse` to sources whose exact file a service
 * uses. One cheap probe for owners without marks; one query per batch otherwise.
 */
export async function decorateExternalUses<T extends Pick<ItemDto, "id" | "externalUses"> & { sources: Array<{ fileId?: string; externalUse?: true; shared?: true }> }>(
  tx: Tx, ownerId: string, items: T[],
) {
  if (!items.length || !await tx.externalUse.findFirst({ where: { ownerId }, select: { id: true } })) return items;
  const rows = await useRows(tx, ownerId, {
    itemIds: items.map(item => item.id),
    fileIds: items.flatMap(item => item.sources.flatMap(source => source.fileId && !source.shared ? [source.fileId] : [])),
  });
  const byItem = new Map<string, UseRow[]>();
  for (const row of rows) byItem.set(row.itemId, [...byItem.get(row.itemId) ?? [], row]);
  const usedFiles = new Set(rows.flatMap(row => row.fileId ? [row.fileId] : []));
  for (const item of items) {
    const uses = byItem.get(item.id);
    if (uses) item.externalUses = projectUses(uses);
    for (const source of item.sources) if (source.fileId && !source.shared && usedFiles.has(source.fileId)) source.externalUse = true;
  }
  return items;
}

/** external_uses_list: marks of the owner by record, optionally narrowed to records or one service. */
export async function listExternalUses(db: Db, ownerId: string, filter: { itemIds?: string[]; consumer?: string }) {
  return db.$transaction(async tx => {
    const rows = filter.itemIds
      ? await useRows(tx, ownerId, { itemIds: filter.itemIds })
      : await tx.externalUse.findMany({ where: { ownerId }, take: 50_000 });
    const chosen = filter.consumer ? rows.filter(row => row.consumer === filter.consumer) : rows;
    const byItem = new Map<string, UseRow[]>();
    for (const row of chosen) byItem.set(row.itemId, [...byItem.get(row.itemId) ?? [], row]);
    const titles = new Map<string, string>();
    for (const part of chunks([...byItem.keys()]))
      for (const item of await tx.item.findMany({ where: { ownerId, id: { in: part } }, select: { id: true, title: true } }))
        titles.set(item.id, item.title);
    return {
      items: [...byItem].map(([itemId, uses]) => ({
        itemId, title: titles.get(itemId) ?? itemId, uses: projectUses(uses),
        fileIds: [...new Set(uses.flatMap(use => use.fileId ? [use.fileId] : []))],
        visualTrackIds: [...new Set(uses.flatMap(use => use.visualTrackId ? [use.visualTrackId] : []))],
      })),
    };
  });
}
