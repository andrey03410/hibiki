import { randomUUID } from "node:crypto";
import { link, lstat, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Job } from "@prisma/client";
import type { Db } from "./db";
import { HttpError, invariant } from "./errors";
import { applications, lockPreview } from "./import-archives";
import { checkItems, ownerAccess, release, reserve, retain, type Access } from "./kaname";
import type { LibraryService } from "./library";
import {
  archiveRequiresBrowser, checkArchive, fileChecksum, inspectArchiveFile, mappedId, planArchiveTags, previewArchive,
  storagePath, validateManifest, type CheckedArchive, type ImportPreview, type PortableManifest,
} from "./portability";
import { IMPORT_CHUNK_BYTES, StreamImport, type ImportContentRange, type StreamImportEntry } from "./stream-import";
import { ensureFreeSpace } from "./upload-policy";

const expiry = 7 * 24 * 60 * 60 * 1000;
const leaseDuration = 5 * 60 * 1000;
const uploading = "uploading";
const expiring = "stream-expiring";
const activeUploads = new Set<string>();
type UploadResult = { uploading?: boolean; requiresPrivateAccess?: boolean; preview?: ImportPreview; archiveHash?: string };
const uploadResult = (job: Job): UploadResult => JSON.parse(job.resultJson ?? "{}");
const isEnded = (job: Job) => job.archiveState === "released" || job.archiveState === expiring;

function includesMedia(manifest: PortableManifest) {
  return manifest.files.filter(file => file.included);
}

async function matchPreview(
  library: LibraryService, ownerId: string, manifest: PortableManifest, preview: ImportPreview,
): Promise<ImportPreview> {
  const existing = await library.snapshot(ownerId, false, undefined, false);
  const identities = new Map<string, (typeof existing.items)[number]>();
  const byId = new Map(existing.items.map(item => [item.id, item]));
  for (const item of existing.items) for (const source of item.sources) {
    if (source.provider === "youtube" && source.externalId) identities.set("youtube:" + source.externalId, item);
    if (source.hash) identities.set("local:" + source.hash, item);
  }
  const files = new Map(manifest.files.map(file => [file.id, file.hash]));
  let duplicateItems = 0;
  let conflict = false;
  for (const item of manifest.items) {
    const youtube = item.sources.filter(source => source.provider === "youtube");
    const matched = new Set(youtube.map(source => identities.get("youtube:" + source.externalId)).filter(Boolean));
    const prior = byId.get(mappedId(ownerId, manifest.origin, "item", item.id));
    if (prior) matched.add(prior);
    if (manifest.kind === "share" || youtube.length === 0) {
      for (const source of item.sources) {
        if (!source.fileId) continue;
        const found = identities.get("local:" + files.get(source.fileId));
        if (found) matched.add(found);
      }
    }
    if (matched.size > 1) {
      conflict = true;
      preview.issues.push(`Источники «${item.title}» принадлежат разным записям целевой медиатеки`);
    }
    if (matched.size) {
      duplicateItems++;
      const found = matched.values().next().value;
      if (found && found.title !== item.title) preview.issues.push(
        `При импорте «${item.title}» сохранится существующее название «${found.title}»`,
      );
    }
  }
  let duplicateTags = 0;
  try { duplicateTags = planArchiveTags(ownerId, manifest, existing.tags).filter(tag => tag.existing).length; }
  catch (error) {
    conflict = true;
    preview.issues.push("Конфликт каталога тегов: " + (error as Error).message);
  }
  const playlistNames = new Set(existing.playlists.map(playlist => playlist.title));
  preview.canApply = preview.canApply && !conflict;
  preview.duplicates = {
    items: duplicateItems,
    tags: duplicateTags,
    playlists: manifest.playlists.filter(playlist => playlistNames.has(playlist.title)).length,
  };
  return preview;
}

export class StreamBackups {
  constructor(
    private readonly db: Db,
    private readonly library: LibraryService,
    private readonly storageRoot: string,
  ) {}

  private directory(id: string) {
    invariant(/^[a-z0-9_-]{1,100}$/i.test(id), 404, "job_not_found", "Задание не найдено");
    return path.join(this.storageRoot, "jobs", id, "stream");
  }

  private async owned(ownerId: string, id: string, browser: boolean): Promise<Job> {
    this.directory(id);
    const job = await this.db.job.findFirst({
      where: { id, ownerId, kind: "import", ...(browser ? {} : { browserOnly: false }) },
    });
    const input = JSON.parse(job?.inputJson ?? "{}");
    invariant(job && input.streamed === true && !input.apply, 404, "job_not_found", "Задание не найдено");
    invariant(!isEnded(job), 410, "import_expired", "Срок хранения загруженного архива истёк. Загрузите его заново");
    return job;
  }

  private async checkPrivacy(ownerId: string, browser: boolean, privateArchive = false) {
    if (!browser && privateArchive)
      invariant((await this.library.getSettings(ownerId)).agentPrivateBackups === true,
        403, "browser_only", "Архив с личными данными импортируется только из браузера. Разрешение для агента можно включить в настройках переноса");
  }

  private async reserveArchive(ownerId: string, id: string, manifest: PortableManifest, access: Access | null) {
    const files = includesMedia(manifest);
    const unique = new Map(files.map(file => [file.hash, file]));
    const hashes = [...unique.keys()];
    const sameOwner = new Set<string>();
    const reusable = new Set<string>();
    const device = (await stat(this.storageRoot)).dev;
    for (let i = 0; i < hashes.length; i += 250) {
      const rows = await this.db.mediaFile.findMany({
        where: { hash: { in: hashes.slice(i, i + 250) }, NOT: { path: { startsWith: "missing/" } } },
        select: { ownerId: true, path: true, hash: true },
      });
      for (const candidate of rows) {
        if (reusable.has(candidate.hash) && (candidate.ownerId !== ownerId || sameOwner.has(candidate.hash))) continue;
        const info = await storagePath(this.storageRoot, candidate.path).then(file => lstat(file)).catch(() => undefined);
        if (!info?.isFile() || info.size !== unique.get(candidate.hash)!.bytes) continue;
        if (candidate.ownerId === ownerId) sameOwner.add(candidate.hash);
        if (info.dev === device) reusable.add(candidate.hash);
      }
    }
    let newBytes = 0;
    let largestLink = 0;
    for (const file of files) {
      if (reusable.has(file.hash)) largestLink = Math.max(largestLink, file.bytes);
      else newBytes += file.bytes;
    }
    await ensureFreeSpace(this.storageRoot, newBytes + largestLink + (manifest.analytics?.bytes ?? 0) +
      (manifest.share?.playlistBytes ?? 0));

    const charge = [...unique.values()].reduce((sum, file) => sum + (sameOwner.has(file.hash) ? 0 : file.bytes), 0);
    const hold = "stream-" + id;
    const previous = await this.db.kanameStorage.findUnique({ where: { id: hold } });
    invariant(!previous || previous.ownerId === ownerId, 409, "storage_owner", "Резерв принадлежит другому аккаунту");
    const difference = charge - Number(previous?.bytes ?? 0);
    if (!previous || difference > 0) await reserve(this.db, ownerId, difference, access, hold);
    if (difference < 0) await this.db.kanameStorage.updateMany({ where: { id: hold, ownerId }, data: { bytes: BigInt(charge) } });
    await retain(this.db, hold);
  }

  private async reuseFile(ownerId: string, entry: StreamImportEntry, filePath: string, signal?: AbortSignal) {
    const candidates = await this.db.mediaFile.findMany({
      where: { hash: entry.sha256, bytes: BigInt(entry.size), NOT: { path: { startsWith: "missing/" } } },
      select: { path: true, ownerId: true },
    });
    candidates.sort((a, b) => Number(b.ownerId === ownerId) - Number(a.ownerId === ownerId));
    const temporary = filePath + ".link";
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      await rm(temporary, { force: true });
      try {
        const original = await storagePath(this.storageRoot, candidate.path);
        await link(original, temporary);
        if (await fileChecksum(temporary, signal) !== entry.sha256) continue;
        await rename(temporary, filePath);
        return;
      } catch (error) {
        signal?.throwIfAborted();
      } finally {
        await rm(temporary, { force: true });
      }
    }
    // The received and verified file remains staged when linking is unavailable.
  }

  private processor(ownerId: string, id: string, browser: boolean, access: Access | null, options: {
    upload?: boolean;
    signal?: AbortSignal;
  } = {}) {
    const { upload, signal } = options;
    const reader: StreamImport<PortableManifest> = new StreamImport(this.directory(id), {
      validateManifest,
      onManifest: async manifest => {
        signal?.throwIfAborted();
        const requiresPrivateAccess = archiveRequiresBrowser(manifest);
        await this.checkPrivacy(ownerId, browser, requiresPrivateAccess);
        const preview = await matchPreview(this.library, ownerId, manifest, previewArchive(manifest));
        await checkItems(this.db, ownerId, preview.counts.items - (preview.duplicates?.items ?? 0), access);
        await this.reserveArchive(ownerId, id, manifest, access);
        if (upload) {
          const saved = await this.db.job.updateMany({
            where: { id, ownerId, archiveState: uploading, state: "running", cancelRequested: false },
            data: { resultJson: JSON.stringify({ uploading: true, preview, requiresPrivateAccess } satisfies UploadResult) },
          });
          invariant(saved.count === 1, 409, "import_cancelled", "Загрузка отменена");
        }
      },
      beforeFile: async entry => {
        signal?.throwIfAborted();
        await ensureFreeSpace(this.storageRoot, entry.size);
      },
      onFile: async (entry, staged, manifest) => {
        signal?.throwIfAborted();
        if (!entry.name.startsWith("files/")) return;
        await inspectArchiveFile(manifest, entry.name, { path: staged, hash: entry.sha256!, bytes: entry.size }, signal);
        await this.reuseFile(ownerId, entry, staged, signal);
      },
      onComplete: upload ? async (_manifest, _files, archiveHash) => {
        const { preview, manifest } = await this.checked(ownerId, browser, await reader.read(false, signal), signal);
        const result = { preview, archiveHash, requiresPrivateAccess: archiveRequiresBrowser(manifest) };
        const saved = await this.db.job.updateMany({
          where: { id, ownerId, archiveState: uploading, state: "running", cancelRequested: false },
          data: { state: "done", progress: 1, completed: 100, total: 100, leaseUntil: null,
            archiveState: null, error: null, resultJson: JSON.stringify(result) },
        });
        invariant(saved.count === 1, 409, "import_cancelled", "Загрузка отменена");
      } : undefined,
    });
    return reader;
  }

  private async checked(
    ownerId: string, browser: boolean,
    value: Awaited<ReturnType<StreamImport<PortableManifest>["read"]>>, signal?: AbortSignal,
  ): Promise<CheckedArchive> {
    await this.checkPrivacy(ownerId, browser, archiveRequiresBrowser(value.manifest));
    const result = await checkArchive(value.manifest, value.entries, value.archiveHash, signal, true);
    await matchPreview(this.library, ownerId, result.manifest, result.preview);
    return result;
  }

  async begin(ownerId: string, browser: boolean) {
    await ownerAccess(this.db, ownerId);
    await ensureFreeSpace(this.storageRoot);
    const id = randomUUID();
    await this.db.job.create({ data: {
      id, ownerId, kind: "import", state: "queued", browserOnly: browser, archiveState: uploading,
      inputJson: JSON.stringify({ streamed: true }), resultJson: JSON.stringify({ uploading: true }),
    } });
    return { uploadUrl: `/api/imports/${id}/upload`, chunkBytes: IMPORT_CHUNK_BYTES, jobId: id };
  }

  async status(ownerId: string, id: string, browser: boolean) {
    const job = await this.owned(ownerId, id, browser);
    invariant(!job.cancelRequested && job.state !== "cancelled", 410, "import_cancelled", "Загрузка отменена");
    await this.checkPrivacy(ownerId, browser, uploadResult(job).requiresPrivateAccess);
    const status = await new StreamImport(this.directory(id), { validateManifest }).status();
    const complete = job.state === "done";
    return complete && status.total !== undefined ? { ...status, offset: status.total, complete } : status;
  }

  async put(ownerId: string, id: string, browser: boolean, range: ImportContentRange, stream: AsyncIterable<Buffer>) {
    const job = await this.owned(ownerId, id, browser);
    invariant(!job.cancelRequested && job.state !== "cancelled", 410, "import_cancelled", "Загрузка отменена");
    await this.checkPrivacy(ownerId, browser, uploadResult(job).requiresPrivateAccess);
    if (job.state === "done") {
      const status = await this.status(ownerId, id, browser);
      invariant(status.total === range.total, 409, "import_size", "Размер архива изменился");
      return { offset: status.offset, done: true, jobId: id };
    }
    const access = await ownerAccess(this.db, ownerId);
    const key = this.directory(id);
    invariant(!activeUploads.has(key), 409, "import_busy", "Предыдущая часть архива ещё обрабатывается");
    activeUploads.add(key);
    const controller = new AbortController();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let renewal = Promise.resolve();
    const lease = () => new Date(Date.now() + leaseDuration);
    const where = { id, ownerId, archiveState: uploading, state: "running", cancelRequested: false };
    try {
      const claimed = await this.db.job.updateMany({
        where: { ...where, state: { in: ["queued", "running"] },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }] },
        data: { state: "running", leaseUntil: lease() },
      });
      invariant(claimed.count === 1, 409, "import_busy", "Предыдущая часть архива ещё обрабатывается");
      heartbeat = setInterval(() => {
        renewal = renewal.then(async () => {
          const renewed = await this.db.job.updateMany({ where, data: { leaseUntil: lease() } });
          if (!renewed.count) controller.abort(new HttpError(409, "import_cancelled", "Загрузка отменена"));
        }).catch(error => { controller.abort(error); });
      }, 30_000);
      heartbeat.unref();
      const input = async function* () {
        for await (const chunk of stream) {
          controller.signal.throwIfAborted();
          yield chunk;
        }
        controller.signal.throwIfAborted();
      };
      const result = await this.processor(ownerId, id, browser, access, { upload: true, signal: controller.signal })
        .put(range, input());
      if (!result.complete) {
        const progress = result.nextOffset / range.total;
        await this.db.job.updateMany({ where, data: { progress, completed: Math.floor(progress * 100), total: 100 } });
      }
      return { offset: result.nextOffset, done: result.complete, jobId: id };
    } finally {
      try {
        if (heartbeat) {
          clearInterval(heartbeat);
          await renewal;
          await this.db.job.updateMany({ where, data: { state: "queued", leaseUntil: null } });
          await this.db.job.updateMany({
            where: { ...where, cancelRequested: true }, data: { state: "cancelled", leaseUntil: null },
          });
        }
      } finally {
        activeUploads.delete(key);
      }
    }
  }

  async local(ownerId: string, id: string, browser: boolean, file: string, signal?: AbortSignal) {
    await this.owned(ownerId, id, browser);
    const reader = this.processor(ownerId, id, browser, await ownerAccess(this.db, ownerId), { signal });
    await ensureFreeSpace(this.storageRoot);
    await reader.importFile(file, signal);
    const { preview, archiveHash, manifest } = await this.checked(ownerId, browser, await reader.read(false, signal), signal);
    return { preview, archiveHash, requiresPrivateAccess: archiveRequiresBrowser(manifest) };
  }

  async read(ownerId: string, id: string, browser: boolean, signal?: AbortSignal) {
    const job = await this.owned(ownerId, id, browser);
    invariant(job.state === "done", 409, "import_incomplete", "Загрузка архива ещё не завершена");
    await this.checkPrivacy(ownerId, browser, uploadResult(job).requiresPrivateAccess);
    const reader = new StreamImport(this.directory(id), { validateManifest });
    return this.checked(ownerId, browser, await reader.read(true, signal), signal);
  }

  async expire() {
    const now = new Date();
    const stale = new Date(+now - expiry);
    const candidates = await this.db.$queryRaw<{ id: string; ownerId: string }[]>`
      SELECT id, ownerId FROM Job WHERE kind = 'import'
        AND json_extract(inputJson, '$.streamed') = 1 AND json_extract(inputJson, '$.apply') IS NOT 1
        AND (archiveState = ${expiring} OR (
          (archiveState IS NULL OR archiveState = ${uploading})
          AND (leaseUntil IS NULL OR leaseUntil <= ${now.toISOString()})
          AND (cancelRequested = 1 OR (updatedAt <= ${stale.toISOString()} AND
            (archiveState = ${uploading} OR state IN ('done', 'failed', 'cancelled'))))
        ))
    `;
    for (const { id, ownerId } of candidates) {
      if (activeUploads.has(this.directory(id))) continue;
      const claimed = await this.db.$transaction(async tx => {
        await lockPreview(tx, ownerId, id);
        const job = await tx.job.findFirst({ where: { id, ownerId } });
        if (!job) return false;
        if (job.archiveState === expiring) return true;
        if (isEnded(job) || (job.leaseUntil && job.leaseUntil > now) ||
            (!job.cancelRequested && job.updatedAt > stale)) return false;
        if ((await applications(tx, ownerId, id)).some(app => app.state === "queued" || app.state === "running")) return false;
        await tx.job.update({ where: { id }, data: { archiveState: expiring, state: "cancelled",
          cancelRequested: true, leaseUntil: null, error: "Срок хранения загруженного архива истёк" } });
        return true;
      });
      if (!claimed) continue;
      try {
        await rm(this.directory(id), { recursive: true, force: true });
        await this.db.$transaction(async tx => {
          await lockPreview(tx, ownerId, id);
          await release(tx, "stream-" + id);
          await tx.job.updateMany({ where: { id, ownerId, archiveState: expiring }, data: { archiveState: "released" } });
        });
      } catch {
        // The committed intent will be picked up again on the next cleanup pass.
      }
    }
  }
}
