import { createHash } from "node:crypto";
import { librarySearchSchema } from "@hibiki/contracts";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Db } from "./db";
import { invariant } from "./errors";
import type { LibraryService } from "./library";
import { searchLibraryIds } from "./library-pages";

const id = z.string().min(1).max(200);
const batchSize = 200;

function portableRelations(ownerId: string) {
  return {
    sources: { where: { ownerId }, orderBy: { id: "asc" as const } },
    tags: true, sharedTrack: { select: { recipientItemId: true } },
    visual: { include: { visualTrack: true } },
  } satisfies Prisma.ItemInclude;
}

export async function portableItems(
  tx: Prisma.TransactionClient, ownerId: string, selection?: string[], signal?: AbortSignal,
) {
  type PortableItem = Prisma.ItemGetPayload<{ include: ReturnType<typeof portableRelations> }>;
  const ids = selection ?? (await tx.item.findMany({
    where: { ownerId }, orderBy: { id: "asc" }, select: { id: true },
  })).map(item => item.id);
  const items: PortableItem[] = [];
  for (let start = 0; start < ids.length; start += batchSize) {
    signal?.throwIfAborted();
    items.push(...await tx.item.findMany({
      where: { ownerId, id: { in: ids.slice(start, start + batchSize) } },
      orderBy: { id: "asc" },
      include: portableRelations(ownerId),
    }));
  }
  return items;
}

export const exportInputFields = {
  mode: z.enum(["light", "full", "share"]).optional(),
  includeFiles: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
  includeAnalytics: z.boolean().optional(),
  includeHistorySummary: z.boolean().optional(),
  playlistId: id.optional(),
  itemIds: z.array(id).min(1).max(10_000).optional(),
  filter: librarySearchSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
};

export const exportInputSchema = z.strictObject(exportInputFields);
export const exportEstimateSchema = exportInputSchema.extend({
  offset: z.coerce.number().int().nonnegative().max(100_000).default(0),
});

export type ExportOptions = {
  mode: "light" | "full" | "share";
  includeNotes: boolean;
  includeAnalytics: boolean;
  privateDataExcluded?: boolean;
  selection?: string[];
  selectionKey?: string;
  title?: string;
};

export async function resolveExport(
  db: Db,
  library: LibraryService,
  ownerId: string,
  input: z.infer<typeof exportInputSchema>,
  browser: boolean,
): Promise<ExportOptions> {
  const mode = input.mode ?? (input.includeFiles ? "full" : "light");
  const selectionCount = [input.playlistId, input.itemIds, input.filter].filter(Boolean).length;
  invariant(selectionCount === (mode === "share" ? 1 : 0), 400, "export_selection",
    "Для подборки выберите плейлист, записи или фильтр");
  const includeNotes = mode !== "share" && (input.includeNotes ?? Boolean(input.mode));
  const includeAnalytics = mode !== "share" && (input.includeAnalytics ?? input.includeHistorySummary ?? Boolean(input.mode));
  const allowed = browser || (await library.getSettings(ownerId)).agentPrivateBackups === true;
  // Legacy browser callers retain their original explicit private export permission contract.
  invariant(input.mode || allowed || !(includeNotes || includeAnalytics), 403, "browser_only",
    "Личные данные доступны после разрешения в разделе «Перенос»");
  const options: ExportOptions = {
    mode, includeNotes: allowed && includeNotes, includeAnalytics: allowed && includeAnalytics,
    ...(!allowed && (includeNotes || includeAnalytics) && { privateDataExcluded: true }),
  };
  if (mode !== "share") return options;
  return db.$transaction(async tx => {
    let selection: string[], title = input.title;
    if (input.playlistId) {
      const playlist = await tx.playlist.findFirst({ where: { id: input.playlistId, ownerId }, select: { title: true, definitionJson: true } });
      invariant(playlist, 404, "playlist_not_found", "Плейлист не найден");
      if (!browser) {
        const { requireHistoryAccess } = await import("./library");
        requireHistoryAccess(JSON.parse(playlist.definitionJson), false);
      }
      selection = await library.playlistIds(tx, ownerId, input.playlistId);
      title ??= playlist.title.slice(0, 200);
    } else if (input.itemIds) {
      selection = [...new Set(input.itemIds)];
      const [result] = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) AS count FROM Item
        WHERE ownerId = ${ownerId} AND id IN (SELECT value FROM json_each(${JSON.stringify(selection)}))`;
      invariant(Number(result.count) === selection.length, 404, "item_not_found", "Некоторые записи не найдены в вашей медиатеке");
    } else {
      selection = await searchLibraryIds(tx, ownerId, input.filter!, library, input.filter!.timeZone, browser);
    }
    invariant(selection.length <= 10_000, 413, "export_selection_size", "Подборка может содержать до 10 000 записей");
    const key = input.playlistId ? ["playlist", input.playlistId]
      : input.filter ? ["filter", input.filter] : ["items", selection];
    return {
      ...options, selection, title: title || "Подборка",
      selectionKey: "share:" + createHash("sha256").update(JSON.stringify(key)).digest("hex"),
    };
  });
}

type ExportSource = { id: string; provider: string; fileId: string | null; status: string; reason: string | null };
type OwnedFile = { id: string; path: string; originFileId: string | null };

export function shareSources<T extends ExportSource>(
  sources: T[], preferred: string | null, sound: string | null | undefined, files: Map<string, OwnedFile>,
): T[] {
  const local = sources.filter(source => source.provider === "local" && source.fileId &&
    files.has(source.fileId) && !files.get(source.fileId)!.path.startsWith("missing/"));
  const selected = local.find(source => source.id === preferred && source.status === "available")
    ?? local.find(source => source.status === "available") ?? local.find(source => source.reason === "unsupported_codec");
  const selectedFile = selected?.fileId && files.get(selected.fileId);
  const ids = new Set<string | null | undefined>([selected?.id, sound]);
  if (selectedFile) {
    for (const source of local) {
      const file = files.get(source.fileId!);
      if (file && (file.originFileId === selectedFile.id || selectedFile.originFileId === file.id)) ids.add(source.id);
    }
  }
  return sources.filter(source => source.provider === "youtube" || ids.has(source.id));
}

async function estimateShare(db: Db, ownerId: string, selection: string[]) {
  return db.$transaction(async tx => {
    const files = new Map((await tx.mediaFile.findMany({
      where: { ownerId, NOT: { path: { startsWith: "missing/" } } },
      select: { id: true, path: true, originFileId: true, bytes: true },
    })).map(file => [file.id, file]));
    const rows = await portableItems(tx, ownerId, selection);
    const included = new Set<string>();
    const skipped: MissingFile[] = [];
    for (const item of rows) {
      const sources = shareSources(item.sources, item.preferredSourceId, item.visual?.soundSourceId, files);
      const withFile = sources.filter(source => source.fileId && files.has(source.fileId));
      if (!withFile.length && !sources.some(source => source.provider === "youtube")) {
        skipped.push({ itemId: item.id, title: item.title, reason: missingReason(false, !!item.sharedTrack) });
        continue;
      }
      for (const source of withFile) included.add(source.fileId!);
      if (item.visual && withFile.some(source => source.id === item.visual!.soundSourceId)) {
        if (item.visual.soundFileId) included.add(item.visual.soundFileId);
        // A standalone virtual track will reuse only the video ranges of this donor.
        included.add(item.visual.visualTrack.fileId);
      }
    }
    return { skipped, items: rows.length - skipped.length,
      bytes: [...included].reduce((total, id) => total + Number(files.get(id)?.bytes ?? 0), 0) };
  });
}

export type MissingFileReason = "youtube_only" | "shared_only" | "no_source";
type MissingFile = { itemId: string; title: string; reason: MissingFileReason };

export function missingReason(hasYoutube: boolean, shared: boolean): MissingFileReason {
  return hasYoutube ? "youtube_only" : shared ? "shared_only" : "no_source";
}

export function countMissing(items: MissingFile[]) {
  const counts = { youtube_only: 0, shared_only: 0, no_source: 0 };
  for (const { reason } of items) counts[reason]++;
  return counts;
}

export async function estimateExport(db: Db, ownerId: string, options: ExportOptions, offset = 0) {
  const sourceItems = await db.$queryRaw<Array<{
    id: string; title: string; hasLocal: number; hasYoutube: number; shared: number;
  }>>`
    SELECT i.id, i.title,
      EXISTS (SELECT 1 FROM Source s JOIN MediaFile f ON f.id=s.fileId AND f.ownerId=i.ownerId
        WHERE s.itemId=i.id AND s.ownerId=i.ownerId AND f.path NOT LIKE 'missing/%') AS hasLocal,
      EXISTS (SELECT 1 FROM Source s WHERE s.itemId=i.id AND s.ownerId=i.ownerId AND s.provider='youtube') AS hasYoutube,
      EXISTS (SELECT 1 FROM SharedTrack s WHERE s.recipientItemId=i.id AND s.recipientId=i.ownerId) AS shared
    FROM Item i WHERE i.ownerId=${ownerId} ORDER BY i.title COLLATE NOCASE, i.id
  `;
  const selected = options.selection && new Set(options.selection);
  const items = selected ? sourceItems.filter(item => selected.has(item.id)) : sourceItems;
  const missing = items.filter(item => !item.hasLocal).map(item => ({
    itemId: item.id, title: item.title, reason: missingReason(!!item.hasYoutube, !!item.shared),
  }));
  const share = options.mode === "share" ? await estimateShare(db, ownerId, options.selection ?? []) : undefined;
  const lightBytes = options.mode === "light" ? (await db.$queryRaw<Array<{ bytes: number | bigint }>>`
    SELECT 512
      + (SELECT coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(originalTitle AS BLOB)) + 200), 0) FROM Item WHERE ownerId=${ownerId})
      + (SELECT count(*) * 160 FROM Source WHERE ownerId=${ownerId})
      + (SELECT count(*) * 170 FROM Tag WHERE ownerId=${ownerId})
      + (SELECT coalesce(sum(length(CAST(definitionJson AS BLOB)) + 160),0) FROM Playlist WHERE ownerId=${ownerId})
      + CASE WHEN ${options.includeAnalytics} THEN (SELECT coalesce(sum(bytes),0) FROM ListeningAttempt WHERE ownerId=${ownerId}) ELSE 0 END
      AS bytes`)[0].bytes : 0;
  const bytes = share ? share.bytes : options.mode === "light" ? lightBytes : (await db.mediaFile.aggregate({
    where: { ownerId, NOT: { path: { startsWith: "missing/" } }, OR: [
      { sources: { some: { ownerId, item: { ownerId, ...(selected && { id: { in: [...selected] } }) } } } },
      { visualSounds: { some: { item: { ownerId, ...(selected && { id: { in: [...selected] } }) } } } },
      { visualTracks: { some: { ownerId, assignments: { some: { item: {
        ownerId, ...(selected && { id: { in: [...selected] } }),
      } } } } } },
    ] },
    _sum: { bytes: true },
  }))._sum.bytes;
  return {
    items: share?.items ?? items.length, bytes: Number(bytes ?? 0), skipped: share?.skipped ?? [],
    withoutFile: countMissing(missing),
    withoutFileItems: missing.slice(offset, offset + 50),
    nextOffset: offset + 50 < missing.length ? offset + 50 : null,
    ...(options.privateDataExcluded && { privateDataExcluded: true }),
  };
}
