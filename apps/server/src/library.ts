import { ensureFreeSpace } from "./upload-policy";
import { canRunHeavy, ownerAccess, checkItems, startHeavyStorage, finishHeavyStorage, requireHeavy, moveReservedFile, reserve, release } from "./kaname";
import { discardReservation, lockStorage, recoverWriters } from "./storage-writer";
import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { videoStreams } from "./visual-media";
import { visualFields, visualSelect } from "./visual-fields";
import { bindOwnSound, cleanupPreviousVisual } from "./visuals";
import { retireUnusedFiles } from "./file-retirement";
import { playbackFields } from "./media-playback";
import { QUALITY_VERSION, itemAudioQuality, parseStoredQuality, qualityData, withOrigin } from "./media-quality";
import type { Db } from "./db";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { HttpError, invariant } from "./errors";
import { ArtworkService, artworkVersion, removeUnusedArtwork } from "./artwork";
import {
  stageMediaCopy,
  hashFile,
  storagePath,
  inspectAudioTrack,
  inspectFile,
  inspectQuality,
  preparePlayback,
  type MediaInspection,
} from "./media";
import type {
  ItemDto,
  MediaQualityDto,
  MediaStreamsQualityDto,
  JobDto,
  LibraryDto,
  PlaylistDefinition,
  PlaylistDto,
  PlaylistPlaybackDto,
  TagInput,
  ItemPatch,
  Performance,
  Voice,
} from "@hibiki/contracts";
import { MAX_BATCH_ITEMS, missingClassification, playbackModeSchema, playlistDefinitionSchema } from "@hibiki/contracts";
import { collectReferences, InvalidPlaylistError, resolvePlaylist, usesPrivateHistory } from "@hibiki/core";

import { decorateExternalUses, guardExternalUse, releaseKeptTracks, tracksFreedBy } from "./external-uses";
import { listTags, tagDto, saveTag } from "./taxonomy";
import { decorateSharedItems } from "./sharing";

export const itemInclude = {
  visual: { select: visualSelect },
  sources: { include: { file: true } },
  tags: { include: { tag: true } },
} as const;

export function requireHistoryAccess(definition: PlaylistDefinition, browser: boolean) {
  invariant(
    browser || !usesPrivateHistory(definition),
    403, "browser_only", "Создавайте правила по личной истории в браузере",
  );
}
function ownedItemInclude(ownerId: string) {
  return {
    visual: itemInclude.visual,
    sources: { ...itemInclude.sources, where: { ownerId, OR: [{ fileId: null }, { file: { ownerId } }] } },
    tags: { ...itemInclude.tags, where: { tag: { ownerId } } },
  };
}
type IncludedItem = Pick<Prisma.ItemGetPayload<object>,
  "id" | "ownerId" | "title" | "originalTitle" | "kind" | "duration" | "favorite" | "preferredSourceId" |
  "createdAt" | "updatedAt" | "performance" | "voices" | "visualRevision" | "coverId"
> & { visual?: Prisma.ItemVisualGetPayload<{select: typeof visualSelect}> | null; sources: Array<any>; tags: Array<any> };
type QualityWrite = { id: string; path: string; version: number; data: ReturnType<typeof qualityData> };
const qualityFileSelect = {
  id: true, ownerId: true, path: true, bytes: true, quality: true, qualityVersion: true, originFileId: true, createdAt: true,
} as const;
const itemCoverUrl = (id: string, version?: string) => `/api/items/${encodeURIComponent(id)}/artwork?v=${version}`;
export const playlistCoverUrl = (id: string, coverId: string) => `/api/playlists/${encodeURIComponent(id)}/cover?v=${coverId}`;
export function itemDto(row: IncludedItem): ItemDto {
  const coverVersion = row.coverId ?? artworkVersion(row.sources);
  const sources = sourceDtos(row, coverVersion);
  const audioQuality = itemAudioQuality(sources, row.preferredSourceId, row.visual?.soundSourceId);
  return {
    ...(audioQuality && { audioQuality }),
    ...(row.coverId && { coverUrl: itemCoverUrl(row.id, row.coverId) }),
    ...(row.visual?.soundSourceId === null && { clipWithoutSound: true as const }),
    ...visualFields(row, "/api/items/" + row.id, row.sources.find(s => s.id === row.visual?.soundSourceId && s.ownerId === row.ownerId)?.id),
    id: row.id,
    title: row.title,
    originalTitle: row.originalTitle,
    kind: row.kind as "audio" | "video",
    duration: row.duration,
    favorite: row.favorite,
    preferredSourceId: row.preferredSourceId ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    tags: row.tags.map(({ tag }) => tagDto(tag)),
    performance: row.performance as Performance,
    voices: JSON.parse(row.voices),
    sources,
  };
}
function sourceDtos(row: IncludedItem, coverVersion: ReturnType<typeof artworkVersion>): ItemDto["sources"] {
  return row.sources.map((source) => {
    const quality = source.provider === "local" ? parseStoredQuality(source.file?.quality) : undefined;
    return {
      ...(quality && { quality }),
      id: source.id,
      provider: source.provider,
      externalId: source.externalId ?? undefined,
      url: source.url ?? undefined,
      status: source.status,
      reason: source.reason ?? undefined,
      thumbnail:
        row.coverId || (source.provider === "local" && source.file?.kind === "audio")
          ? itemCoverUrl(row.id, coverVersion)
          : (source.thumbnail ?? undefined),
      fileId: source.fileId ?? undefined,
      mime: source.file?.mime,
      bytes: source.file ? Number(source.file.bytes) : undefined,
      hash: source.file?.hash,
      hasAudio:
        source.provider === "local" ? (source.file?.hasAudio ?? undefined) : undefined,
      ...(source.file && playbackFields(source.file, `/files/${source.fileId}`)),
      ...(row.visual?.soundFile?.ownerId === row.ownerId && row.visual.soundSourceId === source.id && {
        audioStreamUrl: "/api/items/" + row.id + "/sound/" + row.visualRevision, audioMime: row.visual.soundFile.mime, audioBytes: Number(row.visual.soundFile.bytes),
      }),
      streamUrl: source.fileId ? `/files/${source.fileId}` : undefined,
    };
  });
}
// A large playlist repeats the same tag directory on many tracks. Read and
// decode each owned tag once instead of materializing one joined row per use.
async function batchItems(tx: Prisma.TransactionClient, ownerId: string, ids: string[]) {
  const [rows, groups] = await Promise.all([
    tx.item.findMany({where:{ownerId,id:{in:ids}}, include:{visual:itemInclude.visual,sources:ownedItemInclude(ownerId).sources}}),
    tx.$queryRaw<{itemId:string; assigned:string}[]>`
      SELECT itemId, json_group_array(tagId ORDER BY tagId) AS assigned FROM ItemTag
      WHERE itemId IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      GROUP BY itemId`,
  ]);
  const assignments = new Map(groups.map(row => [row.itemId, JSON.parse(row.assigned) as string[]]));
  const tagIds = new Set<string>();
  for (const row of rows) for (const id of assignments.get(row.id) ?? []) tagIds.add(id);
  const tags = tagIds.size ? await tx.tag.findMany({where:{ownerId,id:{in:[...tagIds]}}}) : [];
  const directory = new Map(tags.map(tag => [tag.id, tagDto(tag)]));
  return rows.map(row => {
    const item = itemDto({...row, tags:[]});
    item.tags = (assignments.get(row.id) ?? []).flatMap(id => directory.get(id) ?? []);
    return item;
  });
}

export async function hydrateLibraryItems(tx: Prisma.TransactionClient, ownerId: string, ids: string[], includeShared: false): Promise<ItemDto[]>;
export async function hydrateLibraryItems(tx: Prisma.TransactionClient, ownerId: string, ids: string[], includeShared: true, library: LibraryService, batch?: boolean): Promise<ItemDto[]>;
export async function hydrateLibraryItems(tx: Prisma.TransactionClient, ownerId: string, ids: string[], includeShared: boolean, library?: LibraryService, batch = ids.length >= 24) {
  if (!ids.length) return [];
  const owned = batch ? await batchItems(tx, ownerId, ids) : (await tx.item.findMany({
    where: { ownerId, id: { in: ids } },
    include: ownedItemInclude(ownerId),
  })).map(itemDto);
  const byId = new Map(owned.map(item => [item.id, item]));
  const items = await decorateExternalUses(tx, ownerId, ids.flatMap(id => byId.get(id) ?? []));
  return includeShared && library ? decorateSharedItems(tx, ownerId, items, library) : items;
}

function* playlistCoverCandidates(items: ItemDto[]) {
  for (const item of items) {
    for (const { provider, thumbnail, externalId } of item.sources) {
      if (thumbnail && thumbnail.split("?")[0] === `/api/items/${encodeURIComponent(item.id)}/artwork`)
        yield { url: `${thumbnail}${thumbnail.includes("?") ? "&" : "?"}size=cover`, itemId: item.id };
      else if (provider === "youtube" && thumbnail && externalId && /^[\w-]{11}$/.test(externalId))
        yield { url: `https://i.ytimg.com/vi/${externalId}/sddefault.jpg` };
    }
  }
}

async function playlistHistory(db: Prisma.TransactionClient, ownerId: string, itemIds?: string[]) {
  const rows = await db.listeningSummary.findMany({
    where: { ownerId, ...(itemIds && { itemId: { in: itemIds } }) },
    select: { itemId: true, launches: true, completed: true, skipped: true, lastStartedAt: true },
  });
  return new Map(rows.map(entry => [entry.itemId, entry]));
}

export function playlistDto(row: {
  id: string;
  title: string;
  description: string;
  definitionJson: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  youtubeLink?: { playlistId: string } | null;
  coverId?: string | null;
}): PlaylistDto {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    definition: playlistDefinitionSchema.parse(JSON.parse(row.definitionJson)),
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.youtubeLink ? { youtubeLinked: true } : {}),
    ...(row.coverId ? { coverUrl: playlistCoverUrl(row.id, row.coverId) } : {}),
  };
}
export function jobDto(row: {
  id: string;
  kind: string;
  state: string;
  progress: number;
  completed: number;
  total: number;
  attempt: number;
  error: string | null;
  resultJson: string | null;
  createdAt: Date;
  updatedAt: Date;
}): JobDto {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state as JobDto["state"],
    progress: row.progress,
    completed: row.completed,
    total: row.total,
    attempt: row.attempt,
    error: row.error ?? undefined,
    result: row.resultJson ? JSON.parse(row.resultJson) : undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
export class LibraryService {
  private readonly artwork: ArtworkService;
  private readonly liveQueues = new Map<string, {
    version: number; changeToken: string; calculatedAt: number; validUntil: number; ids: string[];
  }>();

  constructor(
    public db: Db,
    public storageRoot: string,
  ) {
    this.artwork = new ArtworkService(db, storageRoot);
  }

  private async playlistCoverUrls(
    ownerId: string, items: ItemDto[], localChecks: Map<string, boolean>, size?: "thumb", signal?: AbortSignal,
  ) {
    const covers = new Set<string>();
    let hasLocal = false;
    for (const { url, itemId } of playlistCoverCandidates(items)) {
      signal?.throwIfAborted();
      if (itemId) {
        if (hasLocal) continue;
        if (!localChecks.has(itemId)) {
          const available = await this.artwork.get(ownerId, itemId, size).then(() => true, error => {
            if (error instanceof HttpError && error.status === 404) return false;
            throw error;
          });
          localChecks.set(itemId, available);
        }
        if (!localChecks.get(itemId)) continue;
        hasLocal = true;
      }
      covers.add(url);
      if (covers.size === 3) break;
    }
    return [...covers];
  }
  async backfillAudioTracks(signal?: AbortSignal) {
    const batchSize = 64;
    let after: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const files = await this.db.mediaFile.findMany({
        where: { hasAudio: null, id: after === undefined ? undefined : { gt: after } },
        select: { id: true, ownerId: true, path: true, bytes: true },
        orderBy: { id: "asc" },
        take: batchSize,
      });
      for (const file of files) {
        signal?.throwIfAborted();
        let hasAudio: boolean;
        try {
          await ownerAccess(this.db, file.ownerId);
          const path = storagePath(this.storageRoot, file.path);
          const info = await stat(path, { bigint: true });
          if (!info.isFile() || info.size !== file.bytes) continue;
          hasAudio = await inspectAudioTrack(path, signal);
        } catch {
          signal?.throwIfAborted();
          continue;
        }
        signal?.throwIfAborted();
        await this.db.mediaFile.updateMany({
          where: { id: file.id, path: file.path, hasAudio: null },
          data: { hasAudio },
        });
      }
      if (files.length < batchSize) return;
      after = files.at(-1)?.id;
    }
  }
  /** Measure stored files that predate the current quality analysis. Media bytes are only read. */
  async backfillQuality(signal?: AbortSignal) {
    let updated = 0, skipped = 0;
    let after: string | undefined;
    // Qualities measured in this run, by file ID, for prepared copies of the same originals.
    const measured = new Map<string, MediaQualityDto | null>();
    for (;;) {
      signal?.throwIfAborted();
      const files = await this.db.mediaFile.findMany({
        where: { qualityVersion: { lt: QUALITY_VERSION }, id: after === undefined ? undefined : { gt: after } },
        select: qualityFileSelect, orderBy: { id: "asc" }, take: 64,
      });
      const writes: QualityWrite[] = [];
      for (const file of files) {
        if (measured.has(file.id)) continue;
        if (!await this.measureQuality(file, measured, writes, signal)) skipped++;
      }
      // One transaction per batch: the MediaFile trigger bumps the library revision,
      // so open listings see one change per batch instead of one per file.
      if (writes.length) {
        signal?.throwIfAborted();
        const results = await this.db.$transaction(writes.map(write => this.db.mediaFile.updateMany({
          where: { id: write.id, path: write.path, qualityVersion: write.version }, data: write.data,
        })));
        updated += results.reduce((sum, result) => sum + result.count, 0);
      }
      if (files.length < 64) return { updated, skipped };
      after = files.at(-1)!.id;
    }
  }
  /** Measure one file and queue its write; false leaves it for a later run. */
  private async measureQuality(file: Prisma.MediaFileGetPayload<{ select: typeof qualityFileSelect }>,
    measured: Map<string, MediaQualityDto | null>, writes: QualityWrite[], signal?: AbortSignal, nested = false): Promise<boolean> {
    signal?.throwIfAborted();
    let quality: MediaStreamsQualityDto | null;
    try {
      await ownerAccess(this.db, file.ownerId);
      const path = storagePath(this.storageRoot, file.path);
      const info = await stat(path, { bigint: true });
      if (!info.isFile() || info.size !== file.bytes) return false;
      try {
        quality = await inspectQuality(path, signal);
      } catch (error) {
        // A readable file without streams is final; timeouts and I/O errors are retried later.
        if (!(error instanceof HttpError && error.code === "invalid_media")) throw error;
        quality = null;
      }
    } catch {
      signal?.throwIfAborted();
      return false;
    }
    const originId = file.originFileId ?? (file.qualityVersion === 0 ? await this.legacyOrigin(file) : null);
    let origin: { id: string; quality: MediaQualityDto | null } | null = null;
    if (originId && measured.has(originId)) {
      origin = { id: originId, quality: measured.get(originId)! };
    } else if (originId) {
      const row = await this.db.mediaFile.findFirst({ where: { id: originId, ownerId: file.ownerId }, select: qualityFileSelect });
      if (row && row.qualityVersion >= QUALITY_VERSION) origin = { id: row.id, quality: parseStoredQuality(row.quality) ?? null };
      else if (row) {
        // Without its original a copy would pass for its own codec (ADPCM prepared as FLAC
        // is not lossless), so it waits until the original is measured.
        if (nested || !await this.measureQuality(row, measured, writes, signal, true)) return false;
        origin = { id: row.id, quality: measured.get(row.id) ?? null };
      }
    }
    signal?.throwIfAborted();
    const stored = quality ? withOrigin(quality, origin?.quality) : null;
    measured.set(file.id, stored);
    writes.push({ id: file.id, path: file.path, version: file.qualityVersion, data: qualityData(stored, origin?.id ?? null) });
    return true;
  }
  // Prepared copies made before `originFileId` existed: the same import transaction
  // stored the unsupported original of the same item a moment apart.
  private async legacyOrigin(file: { id: string; ownerId: string; createdAt: Date }) {
    const at = file.createdAt.toISOString();
    const [row] = await this.db.$queryRaw<{ id: string }[]>`
      SELECT o.fileId AS id FROM Source s
      JOIN Source o ON o.itemId = s.itemId AND o.ownerId = s.ownerId AND o.provider = 'local'
        AND o.reason = 'unsupported_codec' AND o.fileId IS NOT NULL AND o.fileId <> s.fileId
      JOIN MediaFile f ON f.id = o.fileId AND f.ownerId = o.ownerId
      WHERE s.fileId = ${file.id} AND s.ownerId = ${file.ownerId} AND s.provider = 'local' AND s.status = 'available'
        AND abs(julianday(f.createdAt) - julianday(${at})) < 10.0 / 1440
      ORDER BY abs(julianday(f.createdAt) - julianday(${at})) LIMIT 1`;
    return row?.id ?? null;
  }
  async snapshot(ownerId: string, browserJobs = false, onInvalidPlaylist?: (id: string) => void, includeShared = true): Promise<LibraryDto> {
    if (!includeShared) return this.snapshotWith(ownerId, this.db, browserJobs, onInvalidPlaylist);
    return this.db.$transaction(async tx => {
      const snapshot = await this.snapshotWith(ownerId, tx, browserJobs, onInvalidPlaylist);
      return { ...snapshot, items: await decorateSharedItems(tx, ownerId, snapshot.items, this) };
    });
  }
  private async snapshotWith(
    ownerId: string,
    db: Prisma.TransactionClient,
    browserJobs = false,
    onInvalidPlaylist?: (id: string) => void,
  ): Promise<LibraryDto> {
    const [identities, tags, playlistRows, jobs] = await Promise.all([
      db.item.findMany({
        where: { ownerId },
        select: { id: true },
        orderBy: { createdAt: "desc" },
      }),
      listTags(db, ownerId, true),
      db.playlist.findMany({
        where: { ownerId },
        include: { youtubeLink: { select: { playlistId: true } } },
        orderBy: { createdAt: "asc" },
      }),
      db.job.findMany({
        where: { ownerId, ...(browserJobs ? {} : { browserOnly: false }) },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);
    const items: ItemDto[] = [];
    for (let start = 0; start < identities.length; start += 150) {
      const ids = identities.slice(start, start + 150).map(item => item.id);
      const rows = await db.item.findMany({ where: { ownerId, id: { in: ids } }, include: ownedItemInclude(ownerId) });
      const byId = new Map(rows.map(item => [item.id, item]));
      for (const id of ids) {
        const item = byId.get(id);
        if (item) items.push(itemDto(item));
      }
    }
    const playlists: PlaylistDto[] = [];
    for (const row of playlistRows) {
      try {
        playlists.push(playlistDto(row));
      } catch (error) {
        if (!onInvalidPlaylist || !(error instanceof SyntaxError || error instanceof ZodError)) throw error;
        onInvalidPlaylist(row.id);
      }
    }
    return {
      items,
      tags,
      playlists,
      jobs: jobs.map(jobDto),
    };
  }
  async getItem(ownerId: string, id: string, includeStreams = false) {
    const item = await this.db.$transaction(tx => this.ownedItem(tx, ownerId, id));
    if (includeStreams && item.sources.some(source => !source.shared && source.fileId && source.mime?.startsWith("video/"))) {
      const sources = await this.db.source.findMany({
        where:{itemId:id,ownerId,provider:"local",file:{ownerId,kind:"video",NOT:{path:{startsWith:"missing/"}}}},
        select:{id:true,file:{select:{path:true}}},
      });
      for (const row of sources) {
        const source = item.sources.find(s => s.id === row.id);
        if (row.file && source) source.videoStreams = await videoStreams(storagePath(this.storageRoot,row.file.path))
          .then(streams => streams.map(({index,codec}) => ({index,codec}))).catch(() => []);
      }
    }
    return item;
  }
  private async ownedItem(tx: Prisma.TransactionClient, ownerId: string, id: string) {
    const [item] = await hydrateLibraryItems(tx, ownerId, [id], true, this);
    invariant(item, 404, "item_not_found", "Медиа не найдено");
    return item;
  }
  async importLocal(
    ownerId: string,
    filePath: string,
    options: {
      title?: string;
      uploadReservation?: string;
      itemId?: string;
      signal?: AbortSignal;
      validateAccess?: (tx: Prisma.TransactionClient) => Promise<void>;
      prepareValidateAccess?: () => Promise<(tx: Prisma.TransactionClient) => Promise<void>>;
      applyReplacement?: (tx: Prisma.TransactionClient, sourceId: string) => Promise<void>;
    } = {},
  ): Promise<{ item: ItemDto; reused: boolean }> {
    let access = await ownerAccess(this.db, ownerId);
    if (options.itemId) invariant(await this.db.item.findFirst({
      where: { id: options.itemId, ownerId }, select: { id: true },
    }), 404, "item_not_found", "Медиа не найдено");
    const media = await inspectFile(filePath, { signal: options.signal });
    const canonicalKey = `local:${media.hash}`;
    const canonical = await this.db.source.findUnique({
      where: { ownerId_key: { ownerId, key: canonicalKey } },
    });
    const prior =
      options.itemId && canonical?.itemId !== options.itemId
        ? await this.db.source.findUnique({
            where: {
              ownerId_key: {
                ownerId,
                key: `${canonicalKey}:${options.itemId}`,
              },
            },
          })
        : canonical;
    const fileIntact = async (
      file: { path: string; hash: string; bytes: bigint } | null,
    ) => {
      if (!file) return false;
      try {
        const path = storagePath(this.storageRoot, file.path);
        const info = await stat(path);
        return (
          info.isFile() &&
          BigInt(info.size) === file.bytes &&
          (await hashFile(path, options.signal)) === file.hash
        );
      } catch (error) {
        options.signal?.throwIfAborted();
        return false;
      }
    };
    if (prior) {
      const original = prior.fileId
        ? await this.db.mediaFile.findFirst({ where: { id: prior.fileId, ownerId } })
        : null;
      if (original && await fileIntact(original)) {
        let reusable = media.browserCompatible && prior.status === "available";
        if (!options.applyReplacement && !media.browserCompatible && prior.reason === "unsupported_codec") {
          const playbackSources = await this.db.source.findMany({
            where: { itemId: prior.itemId, ownerId, provider: "local", status: "available", file: { ownerId } },
            include: { file: true },
          });
          for (const { file } of playbackSources) {
            if (await fileIntact(file)) {
              reusable = true;
              break;
            }
          }
        }
        if (reusable) {
          const validateAccess = await options.prepareValidateAccess?.() ?? options.validateAccess;
          return this.db.$transaction(async tx => {
            options.signal?.throwIfAborted();
            await validateAccess?.(tx);
            options.signal?.throwIfAborted();
            // A parallel source deletion may have retired the reused file after the checks above.
            await lockStorage(tx);
            invariant(
              await tx.source.findFirst({ where: { id: prior.id, ownerId, fileId: original.id }, select: { id: true } }) &&
              await tx.mediaFile.findFirst({ where: { id: original.id, ownerId, path: original.path }, select: { id: true } }) &&
              (media.browserCompatible || await tx.source.findFirst({
                where: { itemId: prior.itemId, ownerId, provider: "local", status: "available" }, select: { id: true },
              })),
              409, "source_changed", "Источник изменился во время импорта. Повторите загрузку файла.");
            if (original.hasAudio !== media.hasAudio || !original.hintsVersion || !original.audioViewVersion || original.qualityVersion !== QUALITY_VERSION)
              await tx.mediaFile.update({ where: { id: original.id }, data: { hasAudio: media.hasAudio, ...media.playback,
                ...qualityData(media.quality, original.originFileId) } });
            if (options.applyReplacement) {
              invariant(await tx.source.findFirst({
                where: { id: prior.id, ownerId, itemId: options.itemId, status: "available" },
              }), 409, "source_changed", "Источник изменился, проверьте файл снова");
              await options.applyReplacement(tx, prior.id);
            }
            if (options.itemId) await bindOwnSound(tx, ownerId, options.itemId, prior.id, !options.applyReplacement);
            return { item: await this.ownedItem(tx, ownerId, prior.itemId), reused: true };
          });
        }
      }
    }
    if (!media.browserCompatible) requireHeavy(access);
    const playbackHold = randomUUID();
    const workDir = join(this.storageRoot, "tmp", "playback", playbackHold);
    const staged = new Map<string, Awaited<ReturnType<typeof stageMediaCopy>>>();
    const reservation = randomUUID();
    let committed = false;
    try {
      if (!media.browserCompatible) {
        await ensureFreeSpace(this.storageRoot, media.bytes);
        await startHeavyStorage(this.db, ownerId, access, playbackHold, workDir);
      }
      const prepared = await preparePlayback(filePath, media, workDir, { signal: options.signal });
      if (prepared) await finishHeavyStorage(this.db, ownerId, playbackHold, workDir);
      const candidates = [{ path: filePath, media }, ...(prepared ? [prepared] : [])];
      for (const candidate of candidates) {
        const info = candidate.media;
        if (staged.has(info.hash)) continue;
        const known = await this.db.mediaFile.findUnique({ where: { ownerId_hash: { ownerId, hash: info.hash } } });
        if (await fileIntact(known)) continue;
        const transferred = candidate.path === prepared?.path ? playbackHold : options.uploadReservation;
        let move = false;
        if (transferred) {
          const hold = await this.db.kanameStorage.findFirst({ where: { id: transferred, ownerId, bytes: BigInt(info.bytes) } });
          const full = resolve(candidate.path);
          const paths: string[] = JSON.parse(hold?.workPaths ?? "[]");
          move = !!hold && (paths.some(name => {
            const path = storagePath(this.storageRoot, name);
            return full === path || full.startsWith(path + sep);
          }) || (!!options.itemId && transferred.startsWith("stage-") && !!await this.db.sourceProposal.count({
            where: { id: transferred.slice(6), ownerId, itemId: options.itemId,
              stagedPath: relative(resolve(this.storageRoot), full), status: "applying" },
          })));
        }
        staged.set(info.hash, await stageMediaCopy(this.storageRoot, ownerId, info.hash, info.ext, candidate.path,
          info.bytes, async (paths, bytes) => {
            if (bytes > 0) await ensureFreeSpace(this.storageRoot, bytes);
            return reserve(this.db, ownerId, bytes, access, reservation, paths);
          },
          move ? rename => moveReservedFile(this.db, ownerId, info.bytes, transferred!, reservation, rename) : undefined));
      }
      access = await ownerAccess(this.db, ownerId);
      if (prepared) requireHeavy(access);
      invariant(!options.applyReplacement || prepared || media.browserCompatible,
        422, "no_playable_source", "Не удалось подготовить файл к воспроизведению");
      const title = (options.title?.trim() || media.title).slice(0, 500);
      const validateAccess = await options.prepareValidateAccess?.() ?? options.validateAccess;
      const result = await this.db.$transaction(async (tx) => {
        await lockStorage(tx);
        // Re-check under the write transaction: parallel imports may finish probing together.
        const currentCanonical = await tx.source.findUnique({
          where: { ownerId_key: { ownerId, key: canonicalKey } },
        });
        const itemId =
          options.itemId ?? currentCanonical?.itemId ?? randomUUID();
        const key =
          currentCanonical && currentCanonical.itemId !== itemId
            ? `${canonicalKey}:${itemId}`
            : canonicalKey;
        const current = await tx.source.findUnique({
          where: { ownerId_key: { ownerId, key } },
        });
        const reused = Boolean(current);
        await checkItems(tx, ownerId, !options.itemId && !current ? 1 : 0, access);
        const store = async (info: MediaInspection, origin?: { id: string; quality: MediaQualityDto | null }) => {
          let file = await tx.mediaFile.findUnique({
            where: { ownerId_hash: { ownerId, hash: info.hash } },
          });
          const measured = qualityData(withOrigin(info.quality, origin?.quality), origin?.id ?? null);
          const copy = staged.get(info.hash);
          if (copy) {
            const path = file && !file.path.startsWith("missing/") ? file.path : copy.path;
            await copy.publish(storagePath(this.storageRoot, path));
            file = await tx.mediaFile.upsert({
              where: { ownerId_hash: { ownerId, hash: info.hash } },
              create: {
                id: randomUUID(),
                ownerId,
                hash: info.hash,
                path,
                mime: info.mime,
                bytes: info.bytes,
                kind: info.kind,
                duration: info.duration,
                hasAudio: info.hasAudio,
                ...info.playback,
                ...measured,
              },
              update: {
                path,
                mime: info.mime,
                bytes: info.bytes,
                kind: info.kind,
                duration: info.duration,
                hasAudio: info.hasAudio,
                ...info.playback,
                ...measured,
              },
            });
          } else if (file && (file.hasAudio !== info.hasAudio || !file.hintsVersion || !file.audioViewVersion
            || file.qualityVersion !== QUALITY_VERSION || (origin && file.originFileId !== origin.id))) {
            file = await tx.mediaFile.update({
              where: { id: file.id },
              data: { hasAudio: info.hasAudio, ...info.playback, ...measured },
            });
          }
          invariant(file, 409, "file_changed", "Состав хранилища изменился, повторите импорт");
          return file;
        };
        options.signal?.throwIfAborted();
        await validateAccess?.(tx);
        options.signal?.throwIfAborted();
        const file = await store(media);
        const playback = prepared
          ? await store(prepared.media, { id: file.id, quality: parseStoredQuality(file.quality) ?? null })
          : undefined;
        if (!options.itemId && !current)
          await tx.item.create({
            data: {
              id: itemId,
              ownerId,
              title,
              originalTitle: media.title,
              kind: media.kind,
              duration: media.duration,
            },
          });
        else if (!options.applyReplacement)
          await tx.item.update({
            where: { id: itemId },
            data: { duration: media.duration ?? undefined },
          });
        const originalState = {
          status: media.browserCompatible ? "available" : "unavailable",
          reason: media.browserCompatible ? null : "unsupported_codec",
          fileId: file.id,
          checkedAt: new Date(),
        };
        const originalSource = await tx.source.upsert({
          where: { ownerId_key: { ownerId, key } },
          create: {
            id: randomUUID(),
            ownerId,
            itemId,
            key,
            provider: "local",
            ...originalState,
          },
          update: originalState,
        });
        let preferredSource = originalSource;
        if (playback) {
          const playbackKey = `local:${playback.hash}`;
          const existing = await tx.source.findUnique({
            where: { ownerId_key: { ownerId, key: playbackKey } },
          });
          const key =
            existing && existing.itemId !== itemId
              ? `${playbackKey}:${itemId}`
              : playbackKey;
          preferredSource = await tx.source.upsert({
            where: { ownerId_key: { ownerId, key } },
            create: {
              id: randomUUID(),
              ownerId,
              itemId,
              key,
              provider: "local",
              fileId: playback.id,
              status: "available",
              checkedAt: new Date(),
            },
            update: {
              status: "available",
              reason: null,
              fileId: playback.id,
              checkedAt: new Date(),
            },
          });
        }
        if (options.applyReplacement) await options.applyReplacement(tx, preferredSource.id);
        if (options.itemId) await bindOwnSound(tx, ownerId, itemId, preferredSource.id, !options.applyReplacement);
        options.signal?.throwIfAborted();
        if (staged.get(media.hash)?.moved) await release(tx, options.uploadReservation);
        if (prepared && staged.get(prepared.media.hash)?.moved) await release(tx, playbackHold);
        await release(tx, reservation);
        return { itemId, reused };
      }, { timeout: 120000 });
      committed = true;
      return {
        item: await this.getItem(ownerId, result.itemId),
        reused: result.reused,
      };
    } finally {
      try {
        if (!committed) await discardReservation(this.db, ownerId, reservation);
      } finally {
        await discardReservation(this.db, ownerId, playbackHold);
        if (!media.browserCompatible) await rm(workDir, { recursive: true, force: true });
      }
    }
  }
  async upsertYoutube(
    ownerId: string,
    metadata: {
      externalId: string;
      title?: string;
      duration?: number;
      thumbnail?: string;
      available?: boolean;
      reason?: string;
    },
  ): Promise<{ item: ItemDto; reused: boolean }> {
    invariant(
      /^[\w-]{11}$/.test(metadata.externalId),
      400,
      "youtube_id",
      "Некорректный ID YouTube",
    );
    const access = await ownerAccess(this.db, ownerId);
    const key = `youtube:${metadata.externalId}`;
    const row = await this.db.$transaction(async (tx) => {
      const prior = await tx.source.findUnique({
        where: { ownerId_key: { ownerId, key } },
        include: { item: true },
      });
      await checkItems(tx, ownerId, prior ? 0 : 1, access);
      const meaningful =
        metadata.title?.trim() &&
        !/^\[?(private|deleted|unavailable) video\]?$/i.test(
          metadata.title.trim(),
        );
      const title = meaningful
        ? metadata.title!.trim().slice(0, 500)
        : prior?.item.originalTitle || `YouTube · ${metadata.externalId}`;
      const state =
        metadata.available === false
          ? "unavailable"
          : metadata.available === true
            ? "available"
            : (prior?.status ?? "unknown");
      const item = prior
        ? await tx.item.update({
            where: { id: prior.itemId },
            data: {
                ...(meaningful && !prior.item.preferredSourceId
                ? {
                    originalTitle: title,
                    ...(prior.item.title === prior.item.originalTitle
                      ? { title }
                      : {}),
                  }
                : {}),
              duration: prior.item.preferredSourceId ? undefined : metadata.duration ?? undefined,
            },
          })
        : await tx.item.create({
            data: {
              id: randomUUID(),
              ownerId,
              title,
              originalTitle: title,
              kind: "video",
              duration: metadata.duration ?? null,
            },
          });
      await tx.source.upsert({
        where: { ownerId_key: { ownerId, key } },
        create: {
          id: randomUUID(),
          ownerId,
          itemId: item.id,
          key,
          provider: "youtube",
          externalId: metadata.externalId,
          url: `https://www.youtube.com/watch?v=${metadata.externalId}`,
          status: state,
          reason: metadata.reason,
          checkedAt: new Date(),
          thumbnail:
            metadata.thumbnail ??
            `https://i.ytimg.com/vi/${metadata.externalId}/hqdefault.jpg`,
        },
        update: {
          status: state,
          reason: metadata.reason ?? null,
          thumbnail: metadata.thumbnail ?? undefined,
          checkedAt: new Date(),
        },
      });
      return { id: item.id, reused: Boolean(prior) };
    });
    return {
      item: await this.getItem(ownerId, row.id),
      reused: row.reused,
    };
  }
  async updateItem(ownerId: string, id: string, input: ItemPatch) {
    const [item] = await this.updateItems(ownerId, [{ ...input, id }]);
    return item;
  }

  updateItems(ownerId: string, changes: Array<ItemPatch & { id: string }>, expectedRevision?: string): Promise<ItemDto[]>;
  updateItems(ownerId: string, changes: Array<ItemPatch & { id: string }>, expectedRevision: string | undefined, hydrate: false): Promise<string[]>;
  /** All changes apply together or none. One read of the batch, tag links written per batch. */
  async updateItems(ownerId: string, changes: Array<ItemPatch & { id: string }>, expectedRevision?: string, hydrate = true) {
    invariant(changes.length <= 10_000, 400, "item_count", "Слишком много изменений за один раз");
    const ids = changes.map(change => change.id);
    invariant(new Set(ids).size === ids.length, 400, "duplicate_item", "Каждая запись может встречаться в пакете один раз");
    for (const input of changes) {
      invariant(input.tagIds === undefined || (input.addTagIds === undefined && input.removeTagIds === undefined),
        400, "tag_patch", "Укажите либо tagIds целиком, либо addTagIds/removeTagIds");
      if (input.title !== undefined)
        invariant(input.title.trim() && input.title.length <= 500, 400, "invalid_title",
          "Название должно содержать от 1 до 500 символов");
    }
    return this.db.$transaction(async tx => {
      if (expectedRevision !== undefined) {
        const { libraryRevision } = await tx.user.findUniqueOrThrow({ where: { id: ownerId }, select: { libraryRevision: true } });
        invariant(String(libraryRevision) === expectedRevision, 409, "library_changed", "Медиатека изменилась, обновите предпросмотр");
      }
      const rows = new Map<string, { performance: string; voices: string; tags: Array<any> }>();
      for (let start = 0; start < ids.length; start += 500) {
        for (const row of await tx.item.findMany({
          where: { ownerId, id: { in: ids.slice(start, start + 500) } },
          select: { id: true, performance: true, voices: true, tags: ownedItemInclude(ownerId).tags },
        })) rows.set(row.id, row);
      }
      const missing = ids.find(id => !rows.has(id));
      invariant(!missing, 404, "item_not_found", ids.length === 1 ? "Медиа не найдено" : `Медиа ${missing} не найдено`);
      const requestedTags = new Set(changes.flatMap(input => [...input.tagIds ?? [], ...input.addTagIds ?? []]));
      const known = new Map((await tx.tag.findMany({ where: { ownerId, id: { in: [...requestedTags] } } })).map(tag => [tag.id, tag]));
      invariant(known.size === requestedTags.size, 404, "tag_not_found", "Один из тегов не найден");
      const additions: Array<{ itemId: string; tagId: string }> = [];
      for (const input of changes) {
        const { id } = input;
        const current = rows.get(id)!;
        let tags = current.tags.map(({ tag }) => tag);
        const existing = new Set(tags.map(tag => tag.id));
        let target: Set<string> | undefined;
        if (input.tagIds !== undefined)
          target = new Set([...input.tagIds, ...tags.filter(tag => tag.archived).map(tag => tag.id)]);
        else if (input.addTagIds?.length || input.removeTagIds?.length) {
          const removed = new Set(input.removeTagIds ?? []);
          target = new Set([...existing, ...input.addTagIds ?? []].filter(tagId => !removed.has(tagId)));
        }
        if (target) {
          const kept = new Map(tags.map(tag => [tag.id, tag]));
          tags = [...target].map(tagId => kept.get(tagId) ?? known.get(tagId)!);
          const dropped = [...existing].filter(tagId => !target.has(tagId));
          if (dropped.length) await tx.itemTag.deleteMany({ where: { itemId: id, tagId: { in: dropped } } });
          additions.push(...[...target].filter(tagId => !existing.has(tagId)).map(tagId => ({ itemId: id, tagId })));
        }
        const performance = input.performance ?? current.performance as Performance;
        const voices: Voice[] = performance === "vocal"
          ? [...new Set<Voice>(input.voices ?? JSON.parse(current.voices))] : [];
        if (input.completeClassification) {
          const missing = missingClassification(tags.map(tagDto), performance, voices);
          const names = { source: "источник", artist: "исполнитель", genre: "жанр", mood: "настроение", performance: "исполнение", voice: "голос" };
          invariant(!missing.length, 422, "incomplete_classification",
            "Для завершения разметки укажите: " + missing.map(field => names[field]).join(", "));
        }
        await tx.item.update({
          where: { id }, data: { title: input.title?.trim(), performance, voices: JSON.stringify(voices), favorite: input.favorite },
          select: { id: true },
        });
      }
      for (let start = 0; start < additions.length; start += 500)
        await tx.itemTag.createMany({ data: additions.slice(start, start + 500) });
      if (!hydrate) return ids;
      const results: ItemDto[] = [];
      for (let start = 0; start < ids.length; start += 150) {
        const loaded = new Map((await tx.item.findMany({
          where: { ownerId, id: { in: ids.slice(start, start + 150) } }, include: ownedItemInclude(ownerId),
        })).map(row => [row.id, itemDto(row)]));
        results.push(...ids.slice(start, start + 150).map(id => loaded.get(id)!));
      }
      return decorateSharedItems(tx, ownerId, results, this);
    }, { timeout: 120_000 });
  }
  async deleteItem(ownerId: string, id: string, acknowledgeExternalUse = false) {
    await this.deleteItems(ownerId, [id], { acknowledgeExternalUse });
  }

  /**
   * Deletes own items together: all or none. Reads only the requested items and the
   * owner's playlist definitions, never a snapshot of the whole library.
   */
  async deleteItems(ownerId: string, requested: string[], { acknowledgeExternalUse = false } = {}) {
    const ids = [...new Set(requested)];
    invariant(ids.length > 0 && ids.length <= MAX_BATCH_ITEMS, 400, "item_count",
      `Укажите от 1 до ${MAX_BATCH_ITEMS} записей`);
    const removedHashes = await this.db.$transaction(async (tx) => {
      const found = await tx.item.findMany({ where: { ownerId, id: { in: ids } }, select: { id: true } });
      const missing = ids.find(id => !found.some(item => item.id === id));
      invariant(!missing, 404, "item_not_found", ids.length === 1 ? "Медиа не найдено" : `Медиа ${missing} не найдено`);
      const wanted = new Set(ids);
      const playlists = (await tx.playlist.findMany({
        where: { ownerId }, select: { id: true, title: true, definitionJson: true },
      })).flatMap(row => {
        const parsed = playlistDefinitionSchema.safeParse(JSON.parse(row.definitionJson));
        if (parsed.success) return [{ ...row, definition: parsed.data }];
        // An unreadable definition might still reference the item: refuse rather than leave a dangling id.
        invariant(![...wanted].some(id => row.definitionJson.includes(JSON.stringify(id))), 409, "item_in_use",
          `Медиа упоминается в плейлисте «${row.title}», который не удаётся прочитать`);
        return [];
      });
      const uses = playlists.filter(p => collectReferences(p.definition.rule).itemIds.some(id => wanted.has(id)));
      invariant(
        !uses.length,
        409,
        "item_in_use",
        `Медиа используется в плейлистах: ${uses.map((p) => p.title).join(", ")}`,
      );
      const visuals = await tx.itemVisual.findMany({ where: { itemId: { in: ids } } });
      await guardExternalUse(tx, ownerId, {
        itemIds: ids, visualTrackIds: await tracksFreedBy(tx, ownerId, visuals.map(visual => visual.visualTrackId), ids),
      }, acknowledgeExternalUse);
      for (const playlist of playlists) {
        if (!playlist.definition.manualOrder?.some(id => wanted.has(id))) continue;
        const definition = {
          ...playlist.definition,
          manualOrder: playlist.definition.manualOrder.filter(itemId => !wanted.has(itemId)),
        };
        await tx.playlist.update({
          where: { id: playlist.id },
          data: {
            definitionJson: JSON.stringify(definition),
            revision: { increment: 1 },
          },
        });
      }
      await lockStorage(tx);
      const sources = await tx.source.findMany({
        where: { ownerId, itemId: { in: ids } }, select: { fileId: true, file: { select: { hash: true } } },
      });
      // Tracks kept only for a service's mark on these items go together with the marks.
      const kept = (await tx.externalUse.findMany({ where: { ownerId, itemId: { in: ids }, visualTrackId: { not: null } },
        select: { visualTrackId: true } })).map(row => row.visualTrackId!);
      await tx.item.deleteMany({ where: { ownerId, id: { in: ids } } });
      for (const visual of visuals) await cleanupPreviousVisual(tx, ownerId, visual, false);
      if (kept.length) await releaseKeptTracks(tx, ownerId, kept);
      // Files of the deleted items leave disk and quota unless another item uses them.
      await retireUnusedFiles(tx, ownerId, sources.map(source => source.fileId));
      const settings = await tx.setting.findUnique({
        where: { userId: ownerId },
      });
      if (settings)
        await this.writeSettings(ownerId, JSON.parse(settings.json), tx);
      return [...new Set(sources.flatMap(source => source.file?.hash ?? []))];
    }, { timeout: 120_000 });
    await recoverWriters(this.db, ownerId);
    // Worker maintenance retries after a transient filesystem failure.
    await Promise.all(removedHashes.map(hash => removeUnusedArtwork(this.db, this.storageRoot, ownerId, hash).catch(() => {})));
    return { deleted: ids.length };
  }
  listTags(ownerId: string, includeArchived = false) {
    return listTags(this.db, ownerId, includeArchived);
  }
  createTag(ownerId: string, input: TagInput) {
    return this.db.$transaction(tx => saveTag(tx, ownerId, input));
  }
  updateTag(ownerId: string, id: string, input: Partial<TagInput>) {
    return this.db.$transaction(tx => saveTag(tx, ownerId, input, id));
  }
  async deleteTag(ownerId: string, id: string) {
    await this.db.$transaction(async tx => {
      const tags = await listTags(tx, ownerId, true);
      invariant(tags.some(tag => tag.id === id), 404, "tag_not_found", "Тег не найден");
      invariant(!tags.some(tag => tag.parentIds?.includes(id)), 409, "tag_in_use", "Сначала переместите дочерние теги");
      const playlists = await tx.playlist.findMany({ where: { ownerId } });
      const uses = playlists.map(playlistDto).filter(p => collectReferences(p.definition.rule).tagIds.includes(id));
      invariant(!uses.length, 409, "tag_in_use", `Тег используется в плейлистах: ${uses.map(p => p.title).join(", ")}`);
      invariant(!await tx.youtubeLink.findFirst({ where: { ownerId, tagId: id } }),
        409, "tag_in_use", "Тег используется в синхронизации YouTube");
      await tx.tag.delete({ where: { id } });
    });
  }
  async savePlaylist(
    ownerId: string,
    input: {
      title: string;
      description?: string;
      definition: PlaylistDefinition;
    },
    id?: string,
    browser = true,
    expectedRevision?: number,
  ) {
    invariant(
      input.title.trim() && input.title.length <= 200,
      400,
      "invalid_title",
      "Название плейлиста: от 1 до 200 символов",
    );
    const definition = playlistDefinitionSchema.parse(input.definition);
    requireHistoryAccess(definition, browser);
    const row = await this.db.$transaction(async (tx) => {
      if (id) {
        const existing = await tx.playlist.findFirst({ where: { id, ownerId } });
        invariant(
          existing,
          404,
          "playlist_not_found",
          "Плейлист не найден",
        );
        if (await tx.youtubeLink.findUnique({ where: { playlistId: id }, select: { playlistId: true } }))
          invariant(
            existing.definitionJson === JSON.stringify(definition),
            409,
            "linked_playlist",
            "Состав связанного плейлиста меняется на вкладке YouTube",
          );
      }
      await this.evaluateRuleRows(tx, ownerId, definition, id);
      const data = {
        title: input.title.trim(),
        description: input.description?.slice(0, 2000) ?? "",
        definitionJson: JSON.stringify(definition),
      };
      if (id && expectedRevision !== undefined) {
        // Compare-and-set inside the write: an edit computed from an older definition never overwrites a newer save.
        const { count } = await tx.playlist.updateMany({
          where: { id, ownerId, revision: expectedRevision },
          data: { ...data, revision: { increment: 1 } },
        });
        invariant(count === 1, 409, "playlist_changed",
          "Плейлист изменился. Получите его заново через playlist_get.");
        return tx.playlist.findUniqueOrThrow({ where: { id }, include: { youtubeLink: { select: { playlistId: true } } } });
      }
      return id
        ? tx.playlist.update({
            where: { id },
            data: { ...data, revision: { increment: 1 } },
            include: { youtubeLink: { select: { playlistId: true } } },
          })
        : tx.playlist.create({ data: { id: randomUUID(), ownerId, ...data } });
    });
    return playlistDto(row);
  }
  async listPlaylists(ownerId: string) {
    const rows = await this.db.playlist.findMany({
      where: { ownerId }, include: { youtubeLink: { select: { playlistId: true } } }, orderBy: { createdAt: "asc" },
    });
    return rows.map(playlistDto);
  }
  async refreshDuePlaylistCounts(now = new Date(), signal?: AbortSignal) {
    const work = await this.db.playlistCountWork.findFirst({
      where: { OR: [
        { dueAt: { lte: BigInt(+now) } },
        { dueAt: null, OR: [
          { publishedVersion: null },
          { NOT: { publishedVersion: { equals: this.db.playlistCountWork.fields.version } } },
        ] },
      ] }, orderBy: [{ dueAt: "asc" }, { ownerId: "asc" }],
    });
    if (!work) return false;
    const { ownerId, version, dueAt } = work;
    const claim = { ownerId, version, dueAt, publishedVersion: work.publishedVersion, validUntil: work.validUntil };
    try {
      const access = await ownerAccess(this.db, ownerId);
      const coverSize = canRunHeavy(access) ? "thumb" : undefined;
      signal?.throwIfAborted();
      type Card = { count: number; covers: string[]; ids: string[] };
      const cards = new Map<string, Card | null>();
      const localCoverChecks = new Map<string, boolean>();
      const [snapshot, history] = await Promise.all([
        this.snapshot(ownerId, false, id => cards.set(id, null), false),
        playlistHistory(this.db, ownerId),
      ]);
      let nextCutoff = Infinity;
      const inputs = {
        ...snapshot, history, now,
        onFutureHistoryCutoff: (at: number) => { nextCutoff = Math.min(nextCutoff, at); },
      };
      for (const playlist of snapshot.playlists) {
        signal?.throwIfAborted();
        try {
          const { items, total } = resolvePlaylist(playlist.definition, inputs, playlist.id);
          cards.set(playlist.id, {
            count: total,
            covers: await this.playlistCoverUrls(ownerId, items, localCoverChecks, coverSize, signal),
            ids: items.map(item => item.id),
          });
        } catch (error) {
          if (!(error instanceof InvalidPlaylistError)) throw error;
          cards.set(playlist.id, null);
        }
      }
      const watchHistory = snapshot.playlists.some(p => usesPrivateHistory(p.definition));
      const validUntil = Number.isFinite(nextCutoff) ? BigInt(nextCutoff) : null;
      await this.db.$transaction(async tx => {
        // Publish counts, covers and queue orders from the same snapshot. A
        // concurrent library edit or worker publication invalidates this claim.
        const current = await tx.playlistCountWork.updateMany({
          where: claim,
          data: { dueAt: validUntil, publishedVersion: version, validUntil, watchHistory },
        });
        if (!current.count) return;
        await tx.$executeRaw`UPDATE Playlist SET trackCount = json_extract(card.value, '$.count'),
          coverUrlsJson = json_extract(card.value, '$.covers'), queueIdsJson = json_extract(card.value, '$.ids')
          FROM json_each(${JSON.stringify(Object.fromEntries(cards))}) AS card
          WHERE Playlist.ownerId = ${ownerId} AND Playlist.id = card.key
            AND (trackCount IS NOT json_extract(card.value, '$.count')
              OR coverUrlsJson IS NOT json_extract(card.value, '$.covers')
              OR queueIdsJson IS NOT json_extract(card.value, '$.ids'))`;
      });
    } catch (error) {
      signal?.throwIfAborted();
      await this.db.playlistCountWork.updateMany({
        where: claim,
        data: { dueAt: BigInt(+now + 60_000) },
      });
      if (!(error instanceof HttpError && error.status === 403)) throw error;
    }
    return true;
  }
  // Walk the requested IDs first. Without CROSS JOIN, SQLite scans the owner's
  // library once per visible ID. Simple owned items can read tags, file hints and
  // playback URLs together; sharing, attached videos and source ordering use
  // the same live projection as the full library.
  async itemWindow(tx: Prisma.TransactionClient, ownerId: string, ids: string[]) {
    if (!ids.length) return [];
    type WindowRow = Omit<IncludedItem, "sources" | "tags"> & {
      sourcesJson: string | null; tagsJson: string | null; needsProjection: bigint;
    };
    const rows = await tx.$queryRaw<WindowRow[]>`
      WITH window AS MATERIALIZED (
        SELECT i.id, i.ownerId, i.title, i.originalTitle, i.kind, i.duration, i.favorite, i.preferredSourceId,
          i.createdAt, i.updatedAt, i.performance, i.voices, i.visualRevision, i.coverId, member.key AS position,
          (v.itemId IS NOT NULL OR t.recipientItemId IS NOT NULL OR EXISTS (
            SELECT 1 FROM Source s WHERE s.itemId = i.id LIMIT 1 OFFSET 1)) AS needsProjection
        FROM json_each(${JSON.stringify(ids)}) member CROSS JOIN Item i ON i.id = member.value AND i.ownerId = ${ownerId}
        LEFT JOIN ItemVisual v ON v.itemId = i.id LEFT JOIN SharedTrack t ON t.recipientItemId = i.id
      ) SELECT i.*, CASE WHEN NOT needsProjection THEN (SELECT json_group_array(json_object('id',s.id,'ownerId',s.ownerId,'provider',s.provider,
          'externalId',s.externalId,'url',s.url,'status',s.status,'reason',s.reason,'thumbnail',s.thumbnail,
          'fileId',s.fileId,'file',CASE WHEN f.id IS NOT NULL THEN json_object(
            'hash',f.hash,'kind',f.kind,'bytes',f.bytes,'mime',f.mime,'hasAudio',
            json(CASE f.hasAudio WHEN 0 THEN 'false' WHEN 1 THEN 'true' ELSE 'null' END),
            'audioStart',f.audioStart,'tailStart',f.tailStart,'hintsVersion',f.hintsVersion,
            'audioViewStart',f.audioViewStart,'audioViewBytes',f.audioViewBytes,'audioViewVersion',f.audioViewVersion,
            'quality',f.quality) END))
          FROM Source s LEFT JOIN MediaFile f ON f.id = s.fileId AND f.ownerId = i.ownerId
          WHERE s.itemId = i.id AND s.ownerId = i.ownerId AND (s.fileId IS NULL OR f.id IS NOT NULL)) END AS sourcesJson,
        CASE WHEN NOT needsProjection AND ${ids.length >= 24} THEN (SELECT json_group_array(json_object('tag', json_object('id',g.id,'name',g.name,'label',g.label,
          'color',g.color,'group',g."group",'legacyFlat',g.legacyFlat,'aliases',g.aliases,'parentIds',g.parentIds,
          'archived',json(CASE WHEN g.archived THEN 'true' ELSE 'false' END))) ORDER BY g.id)
          FROM ItemTag it JOIN Tag g ON g.id = it.tagId AND g.ownerId = i.ownerId WHERE it.itemId = i.id) END AS tagsJson
      FROM window i ORDER BY i.position`;
    const smallTags = new Map<string, IncludedItem["tags"]>();
    // Match the ORM's assignment order on small pages. Large batches already
    // order tags by ID in batchItems.
    if (ids.length < 24 && rows.some(row => row.needsProjection)) {
      return hydrateLibraryItems(tx, ownerId, ids, true, this);
    }
    if (ids.length < 24) {
      const owned = [...new Set(rows.map(row => row.id))];
      const assignments = owned.length ? await tx.$queryRaw<(Parameters<typeof tagDto>[0] & {itemId: string})[]>`
        SELECT it.itemId, g.id, g.name, g.label, g.color, g."group", g.legacyFlat, g.aliases, g.parentIds, g.archived
        FROM ItemTag it LEFT JOIN Tag g ON g.id = it.tagId
        WHERE g.ownerId = ${ownerId} AND g.id IS NOT NULL AND it.itemId IN (${Prisma.join(owned)})` : [];
      for (const entry of assignments) {
        const assigned = smallTags.get(entry.itemId) ?? [];
        assigned.push({tag: entry});
        smallTags.set(entry.itemId, assigned);
      }
    }
    const projected = await hydrateLibraryItems(tx, ownerId, rows.filter(row => row.needsProjection).map(row => row.id), true, this, ids.length >= 24);
    const byId = new Map(projected.map(item => [item.id, item]));
    const simple = rows.flatMap(row => row.needsProjection ? [] : [itemDto({ ...row,
      createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt), favorite: Boolean(row.favorite),
      sources: JSON.parse(row.sourcesJson!), tags: row.tagsJson ? JSON.parse(row.tagsJson) : smallTags.get(row.id) ?? [],
    })]);
    for (const item of await decorateExternalUses(tx, ownerId, simple)) byId.set(item.id, item);
    return rows.flatMap(row => byId.get(row.id) ?? []);
  }
  async playlistPlayback(ownerId: string, id: string): Promise<PlaylistPlaybackDto> {
    return this.db.$transaction(async tx => {
      const ids = await this.playlistIds(tx, ownerId, id);
      return { ids, items: await this.itemWindow(tx, ownerId, ids.slice(0, 8)) };
    });
  }
  async playlistIds(tx: Prisma.TransactionClient, ownerId: string, id: string, now = new Date()): Promise<string[]> {
    const row = await tx.playlist.findFirst({ where: { ownerId, id }, select: { queueIdsJson: true } });
    invariant(row, 404, "playlist_not_found", "Плейлист не найден");
    const work = await tx.playlistCountWork.findUnique({ where: { ownerId } });
    const nowMs = now.getTime();
    const fresh = work && work.publishedVersion === work.version &&
      (work.validUntil === null || work.validUntil > BigInt(nowMs));
    if (fresh && row.queueIdsJson !== null) return JSON.parse(row.queueIdsJson) as string[];

    const key = JSON.stringify([ownerId, id]);
    const cached = this.liveQueues.get(key);
    if (cached && work && cached.version === work.version && cached.changeToken === work.changeToken &&
        cached.calculatedAt <= nowMs && nowMs < cached.validUntil) return [...cached.ids];

    const { ids, validUntil } = await this.livePlaylistIds(tx, ownerId, id, now);
    if (work?.changeToken && ids.length <= 100_000) {
      this.liveQueues.delete(key);
      if (this.liveQueues.size >= 8) this.liveQueues.delete(this.liveQueues.keys().next().value!);
      this.liveQueues.set(key, { version: work.version, changeToken: work.changeToken, calculatedAt: nowMs, validUntil, ids: [...ids] });
    }
    return ids;
  }
  private async livePlaylistIds(tx: Prisma.TransactionClient, ownerId: string, id: string, now: Date) {
    const row = await tx.playlist.findFirstOrThrow({ where: { id, ownerId }, select: { definitionJson: true } });
    let definition: PlaylistDefinition;
    try {
      definition = playlistDefinitionSchema.parse(JSON.parse(row.definitionJson));
    } catch (error) {
      throw new HttpError(422, "invalid_playlist", (error as Error).message);
    }
    const { result, validUntil } = await this.evaluateRuleRows(tx, ownerId, definition, id, now);
    return { ids: result.items.map(item => item.id), validUntil };
  }
  private async evaluateRuleRows(
    tx: Prisma.TransactionClient, ownerId: string, definition: PlaylistDefinition, id?: string, now = new Date(),
  ) {
    const { rule, manualOrder } = definition;
    const references = collectReferences(rule);
    const nested = references.playlistIds.length > 0;
    const rows = nested ? await tx.playlist.findMany({
      where: { ownerId }, select: { id: true, title: true, definitionJson: true },
    }) : [];
    const playlists = rows.flatMap(row => {
      try {
        return [{ id: row.id, title: row.title, definition: playlistDefinitionSchema.parse(JSON.parse(row.definitionJson)) }];
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof ZodError)) throw error;
        return [];
      }
    });
    const manualIds = rule.type === "items" ? [...new Set([...rule.ids, ...(manualOrder ?? [])])] : undefined;
    let candidates: Prisma.Sql | undefined;
    if (manualIds) {
      candidates = Prisma.sql`i.id IN (SELECT value FROM json_each(${JSON.stringify(manualIds)}))`;
    } else if (rule.type === "favorite") {
      candidates = Prisma.sql`i.favorite = 1`;
    } else if (rule.type === "tag" && !rule.descendants) {
      candidates = Prisma.sql`i.id IN (SELECT itemId FROM ItemTag WHERE tagId = ${rule.id})`;
    } else if (rule.type === "filter" && rule.kind) {
      candidates = Prisma.sql`i.kind = ${rule.kind}`;
    }
    // manualOrder can name valid items outside a dynamic rule's current result.
    if (candidates && !manualIds && manualOrder?.length) {
      candidates = Prisma.sql`(${candidates} OR i.id IN (SELECT value FROM json_each(${JSON.stringify(manualOrder)})))`;
    }
    const [rowsForRules, tags, history] = await Promise.all([
      tx.$queryRaw<(Pick<ItemDto, "id" | "title" | "kind" | "duration" | "favorite"> & {
        createdAt: Date; tagIds: string; local: bigint;
      })[]>`
        SELECT i.id, i.title, i.kind, i.duration, i.favorite, i.createdAt,
          (SELECT json_group_array(t.id) FROM ItemTag AS it JOIN Tag AS t ON t.id = it.tagId
            WHERE it.itemId = i.id AND t.ownerId = i.ownerId) AS tagIds,
          EXISTS (SELECT 1 FROM Source AS s WHERE s.itemId = i.id AND s.ownerId = i.ownerId
            AND s.provider = 'local' AND s.status = 'available'
            AND (s.fileId IS NULL OR EXISTS (SELECT 1 FROM MediaFile AS f WHERE f.id = s.fileId AND f.ownerId = i.ownerId))) AS local
        FROM Item AS i WHERE i.ownerId = ${ownerId} ${candidates ? Prisma.sql`AND ${candidates}` : Prisma.empty}
        ${manualIds ? Prisma.empty : Prisma.sql`ORDER BY i.createdAt DESC`}`,
      nested || references.tagIds.length ? listTags(tx, ownerId, true) : [],
      nested || usesPrivateHistory(definition) ? playlistHistory(tx, ownerId, manualIds) : undefined,
    ]);
    const items = rowsForRules.map(({ tagIds, local, createdAt, ...item }) => ({
      ...item, createdAt: new Date(createdAt).toISOString(),
      tags: (JSON.parse(tagIds) as string[]).map(id => ({ id })),
      sources: local ? [{ provider: "local", status: "available" } as const] : [],
    }));
    try {
      let validUntil = Infinity;
      const result = resolvePlaylist(definition, {
        items, tags, playlists, history, now,
        onFutureHistoryCutoff: at => { validUntil = Math.min(validUntil, at); },
      }, id);
      const hasHistoryRules = usesPrivateHistory({ ...definition, sort: "source" }, new Map(playlists.map(p => [p.id, p])));
      return { result, hasHistoryRules, usesHistory: definition.sort === "last-started" || hasHistoryRules, validUntil };
    } catch (error) {
      if (!(error instanceof InvalidPlaylistError)) throw error;
      throw new HttpError(422, "invalid_playlist", error.message);
    }
  }
  async previewCards(ownerId: string, definition: PlaylistDefinition, id?: string) {
    return this.db.$transaction(async tx => {
      if (id) await this.getPlaylist(ownerId, id, tx);
      const { result, hasHistoryRules } = await this.evaluateRuleRows(tx, ownerId, definition, id);
      return {...result, hasHistoryRules, items: result.items.map(({id, title, kind}) => ({id, title, kind}))};
    });
  }
  async preview(ownerId: string, definition: PlaylistDefinition, id?: string, browser = true) {
    const checked = playlistDefinitionSchema.parse(definition);
    requireHistoryAccess(checked, browser);
    return this.db.$transaction(async tx => {
      if (id)
        invariant(
          await tx.playlist.findFirst({ where: { id, ownerId } }),
          404,
          "playlist_not_found",
          "Плейлист не найден",
        );
      return (await this.evaluatePlaylist(tx, ownerId, checked, id, browser)).resolved;
    });
  }
  private async coverBeyondWindow(tx: Prisma.TransactionClient, ownerId: string, tail: string[]) {
    const candidates = await tx.$queryRaw<{ id: string }[]>`
      SELECT member.value AS id FROM json_each(${JSON.stringify(tail)}) AS member
      WHERE EXISTS (SELECT 1 FROM Item AS i WHERE i.id = member.value AND i.ownerId = ${ownerId} AND i.coverId IS NOT NULL)
      OR EXISTS (SELECT 1 FROM Source AS s LEFT JOIN MediaFile AS f ON f.id = s.fileId AND f.ownerId = s.ownerId
        WHERE s.itemId = member.value AND s.ownerId = ${ownerId} AND (s.fileId IS NULL OR f.id IS NOT NULL)
        AND (s.thumbnail <> '' OR (s.provider = 'local' AND f.kind = 'audio')))
      OR EXISTS (SELECT 1 FROM SharedTrack AS t
        JOIN SharedTrackGrant AS g ON g.recipientItemId = t.recipientItemId
        JOIN ShareLink AS l ON l.id = g.shareLinkId AND l.ownerId = t.originOwnerId
        WHERE t.recipientItemId = member.value AND t.recipientId = ${ownerId}
        AND l.revokedAt IS NULL AND (l.expiresAt IS NULL OR l.expiresAt > ${new Date().toISOString()})
        AND EXISTS (SELECT 1 FROM Source AS origin WHERE origin.itemId = t.originItemId AND origin.ownerId = t.originOwnerId
          AND ((origin.provider = 'youtube' AND origin.fileId IS NULL AND origin.externalId IS NOT NULL)
            OR (origin.provider = 'local' AND EXISTS (
              SELECT 1 FROM MediaFile AS f WHERE f.id = origin.fileId AND f.ownerId = origin.ownerId AND f.kind = 'audio')))))
      ORDER BY member.key`;
    let shared = false;
    for (let start = 0; start < candidates.length; start += 8) {
      const batch = candidates.slice(start, start + 8).map(row => row.id);
      for (const item of await hydrateLibraryItems(tx, ownerId, batch, true, this)) {
        shared ||= !!item.shared;
        const source = item.sources.find(s => s.thumbnail);
        if (source) return { url: source.thumbnail, shared };
      }
    }
    return { shared, url: undefined };
  }
  private async evaluatePlaylist(
    tx: Prisma.TransactionClient,
    ownerId: string,
    definition: PlaylistDefinition,
    id: string | undefined,
    browser: boolean,
    limit?: number,
  ) {
    const { result, usesHistory, validUntil } = await this.evaluateRuleRows(tx, ownerId, definition, id);
    const ids = result.items.map(item => item.id);
    const items = limit === undefined ? await hydrateLibraryItems(tx, ownerId, ids, true, this)
      : await this.itemWindow(tx, ownerId, ids.slice(0, limit));
    const cover = limit !== undefined && ids.length > limit && !items.some(i => i.sources.some(s => s.thumbnail))
      ? await this.coverBeyondWindow(tx, ownerId, ids.slice(limit)) : undefined;
    const resolved = { ...result, items, ...(limit !== undefined && { excluded: [] }),
      ...(!browser && usesHistory && { reasons: {}, excluded: [] }) };
    return { ids, cover, resolved, usesHistory, serverNow: Date.now(), validUntil: Number.isFinite(validUntil) ? validUntil : null,
      excludedCount: result.excluded.length };
  }
  /** IDs among the given ones that belong to the owner. */
  async ownedItemIds(ownerId: string, ids: string[]) {
    const owned = new Set<string>();
    for (let start = 0; start < ids.length; start += 500)
      for (const row of await this.db.item.findMany({
        where: { ownerId, id: { in: ids.slice(start, start + 500) } }, select: { id: true },
      })) owned.add(row.id);
    return owned;
  }
  async getPlaylist(ownerId: string, id: string, tx: Prisma.TransactionClient = this.db) {
    const row = await tx.playlist.findFirst({ where: { id, ownerId }, select: {
      id: true, title: true, description: true, definitionJson: true, revision: true, coverId: true,
      createdAt: true, updatedAt: true, youtubeLink: { select: { playlistId: true } },
    } });
    invariant(row, 404, "playlist_not_found", "Плейлист не найден");
    return playlistDto(row);
  }
  async playlistDetail(ownerId: string, id: string, browser = true, limit?: number) {
    return this.db.$transaction(async tx => {
      const playlist = await this.getPlaylist(ownerId, id, tx);
      const work = limit === undefined ? null : await tx.playlistCountWork.findUniqueOrThrow({
        where: { ownerId }, select: { changeToken: true },
      });
      return { playlist, changeToken: work?.changeToken, ...await this.evaluatePlaylist(tx, ownerId, playlist.definition, id, browser, limit) };
    });
  }
  async playlistRows(ownerId: string, id: string, offset: number, changeToken: string, validUntil: number | null) {
    return this.db.$transaction(async tx => {
      const work = await tx.playlistCountWork.findUnique({ where: { ownerId }, select: { changeToken: true } });
      const now = new Date();
      invariant(work?.changeToken === changeToken && (validUntil === null || +now < validUntil),
        409, "playlist_changed", "Состав плейлиста изменился");
      const ids = await this.playlistIds(tx, ownerId, id, now);
      return { items: await this.itemWindow(tx, ownerId, ids.slice(offset, offset + 100)) };
    });
  }
  async playlistExclusions(ownerId: string, id: string, offset: number) {
    return this.db.$transaction(async tx => {
      const playlist = await this.getPlaylist(ownerId, id, tx);
      const { result } = await this.evaluateRuleRows(tx, ownerId, playlist.definition, id);
      return { total: result.excluded.length, entries: result.excluded.slice(offset, offset + 100) };
    });
  }
  async resolve(ownerId: string, id: string, browser = true) {
    return (await this.playlistDetail(ownerId, id, browser)).resolved;
  }
  async deletePlaylist(ownerId: string, id: string) {
    const playlists = await this.listPlaylists(ownerId);
    invariant(
      playlists.some((p) => p.id === id),
      404,
      "playlist_not_found",
      "Плейлист не найден",
    );
    const uses = playlists.filter(
      (p) =>
        p.id !== id &&
        collectReferences(p.definition.rule).playlistIds.includes(id),
    );
    invariant(
      !uses.length,
      409,
      "playlist_in_use",
      `Плейлист используется в: ${uses.map((p) => p.title).join(", ")}`,
    );
    await this.db.playlist.delete({ where: { id } });
  }
  async getSettings(ownerId: string): Promise<Record<string, unknown>> {
    const row = await this.db.setting.findUnique({
      where: { userId: ownerId },
    });
    return row ? JSON.parse(row.json) : {};
  }
  async setSettings(ownerId: string, value: Record<string, unknown>) {
    invariant(
      JSON.stringify(value).length < 1024 * 1024,
      413,
      "settings_too_large",
      "Настройки слишком велики",
    );
    playbackModeSchema.optional().parse(value.mode);
    return this.db.$transaction(async (tx) => {
      const current = await tx.setting.findUnique({
        where: { userId: ownerId },
      });
      const next = { ...(current ? JSON.parse(current.json) : {}), ...value };
      if (["queue", "originalQueue", "queuePlaylistIds"].some(key => Object.hasOwn(value, key))) {
        return this.writeSettings(ownerId, next, tx);
      }
      const queue: string[] = Array.isArray(next.queue) ? next.queue : [];
      const index = Number.isFinite(next.queueIndex) ? Math.floor(next.queueIndex) : 0;
      next.queueIndex = Math.max(0, Math.min(index, queue.length - 1));
      next.queue = queue;
      const id = queue[next.queueIndex];
      const currentItem = id && await tx.item.findFirst({ where: { id, ownerId }, select: { duration: true } });
      next.position = currentItem && Number.isFinite(next.position)
        ? Math.max(0, Math.min(next.position, currentItem.duration ?? Infinity)) : 0;
      return this.persistSettings(ownerId, next, tx);
    });
  }
  private async writeSettings(
    ownerId: string,
    next: Record<string, unknown>,
    tx: Prisma.TransactionClient,
  ) {
    const owned = await tx.item.findMany({
      where: { ownerId },
      select: { id: true, duration: true },
    });
    const allowed = new Map(owned.map((item) => [item.id, item]));
    const oldQueue: unknown[] = Array.isArray(next.queue) ? next.queue : [];
    const oldIndex =
      typeof next.queueIndex === "number" && Number.isFinite(next.queueIndex)
        ? Math.max(
            0,
            Math.min(
              Math.max(0, oldQueue.length - 1),
              Math.floor(next.queueIndex),
            ),
          )
        : 0;
    const currentId = oldQueue[oldIndex];
    const isRetained = (id: unknown): id is string =>
      typeof id === "string" && allowed.has(id);
    const queue = oldQueue.filter(isRetained);
    const retained =
      typeof currentId === "string" ? queue.indexOf(currentId) : -1;
    // Prefer the next retained occurrence, then the preceding end of the queue.
    const nextIndex =
      retained >= 0
        ? retained
        : Math.min(
            oldQueue.slice(0, oldIndex).filter(isRetained).length,
            Math.max(0, queue.length - 1),
          );
    const duration = allowed.get(queue[nextIndex] ?? "")?.duration;
    let position =
      retained >= 0 &&
      typeof next.position === "number" &&
      Number.isFinite(next.position)
        ? Math.max(0, next.position)
        : 0;
    if (duration != null && Number.isFinite(duration))
      position = Math.min(position, duration);
    Object.assign(next, { queue, queueIndex: nextIndex, position });
    if (next.originalQueue !== undefined)
      next.originalQueue = Array.isArray(next.originalQueue)
        ? next.originalQueue.filter(
            (id): id is string => typeof id === "string" && allowed.has(id),
          )
        : [];
    if (next.queuePlaylistIds !== undefined) {
      const ownersPlaylists = new Set((await tx.playlist.findMany({ where: { ownerId }, select: { id: true } }))
        .map((playlist) => playlist.id));
      const queueIds = new Set(queue);
      const contexts = next.queuePlaylistIds;
      next.queuePlaylistIds = Object.fromEntries(
        contexts && typeof contexts === "object" && !Array.isArray(contexts)
          ? Object.entries(contexts).filter(([itemId, playlistId]) =>
              queueIds.has(itemId) && typeof playlistId === "string" && ownersPlaylists.has(playlistId),
            )
          : [],
      );
    }
    return this.persistSettings(ownerId, next, tx);
  }
  private async persistSettings(ownerId: string, next: Record<string, unknown>, tx: Prisma.TransactionClient) {
    const json = JSON.stringify(next);
    invariant(json.length < 1024 * 1024, 413, "settings_too_large", "Настройки слишком велики");
    await tx.setting.upsert({
      where: { userId: ownerId }, create: { userId: ownerId, json }, update: { json },
    });
    return next;
  }
}
