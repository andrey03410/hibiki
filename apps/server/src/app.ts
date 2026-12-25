import { discardReservation } from "./storage-writer";
import { accountStorage } from "./account-storage";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticFiles from "@fastify/static";
import { existsSync, createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { resolve, join, extname, basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import type { ItemDto, UserDto } from "@hibiki/contracts";
import { librarySearchSchema, itemPatchSchema, playlistDefinitionSchema, tagInputSchema } from "@hibiki/contracts";
import type { Db } from "./db";
import { canRunHeavy, env, kanameEnabled, markActivity, meterStorage, ownerAccess, requireHeavy, withCachedAccess } from "./kaname";
import { appTokenOwner, isAppToken } from "./app-tokens";
import { registerKaname } from "./kaname-routes";
import { AuthService } from "./auth";
import { hydrateLibraryItems, LibraryService } from "./library";
import { JobsService } from "./jobs";
import { HttpError, invariant } from "./errors";
import { allowedLocalPath, storagePath } from "./media";
import { sendMediaFile } from "./media-response";
import { registerMcp } from "./mcp";
import { receiveVisualUpload, visualGrant, visualUploadOptions, type VisualUpload } from "./visual-upload";
import { ensureFreeSpace, uploadPolicy } from "./upload-policy";
import { exportEstimateSchema } from "./backup-options";
import { parseZipRange } from "./export-zip";
import type { Readable } from "node:stream";
import { artworkQuery, ArtworkService } from "./artwork";
import { receiveCoverUpload, type CoverTarget } from "./covers";
import { registerNotes } from "./notes";
import { browserOnlyOwner, personalAccess, personalOwner } from "./request-access";
import { registerClassification } from "./classification";
import { registerLibraryPages, searchLibraryIds } from "./library-pages";
import { registerReplacement, ReplacementActions } from "./replacement";
import { deleteSources } from "./source-removal";
import { HistoryActions, registerHistory } from "./history";
import { registerYoutubeSync, YoutubeSyncService } from "./youtube-sync";
import { ShareService } from "./sharing";
import { registerVisuals } from "./visual-routes";
import { registerSharing } from "./sharing-routes";
import { AgentCallJournal } from "./agent-calls";
import { attachUploadToItem, UploadBatches, type UploadTarget } from "./upload-targets";
import { registerConsumerRoutes } from "./consumer-routes";
import { acknowledgedQuery } from "./external-uses";
import { offlineLibrary } from "./offline-library";

declare module "fastify" {
  interface FastifyRequest {
    user: UserDto | null;
  }
  interface FastifyInstance {
    auth: AuthService;
    library: LibraryService;
    jobs: JobsService;
    sharing: ShareService;
    routeTable: Array<{ method: string; url: string }>;
  }
}
export interface UploadGrant {
  ownerId: string;
  expires: number;
  archive: boolean;
  visual?: VisualUpload;
  cover?: CoverTarget;
  streamId?: string;
  /** Existing item the uploaded file joins as a source (media_upload_begin files[].itemId). */
  target?: UploadTarget;
  /** Key of this grant inside a multi-file upload batch, for media_upload_status. */
  batchKey?: string;
}
export interface Services {
  db: Db;
  auth: AuthService;
  library: LibraryService;
  jobs: JobsService;
  sharing: ShareService;
  storageRoot: string;
  uploadGrants: Map<string, UploadGrant>;
  uploadBatches: UploadBatches;
  replacements: ReplacementActions;
  history: HistoryActions;
  youtubeSync: YoutubeSyncService;
  agentCalls: AgentCallJournal;
}
const playlistInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000).optional(),
    definition: playlistDefinitionSchema,
  })
  .strict();
const idOf = (request: { params: unknown }) =>
  z.object({ id: z.string() }).parse(request.params).id;

export async function createApp(options: { db: Db; storageRoot: string; webRoot?: string }) {
  const { db, storageRoot } = options;
  const auth = new AuthService(db);
  const library = new LibraryService(db, storageRoot);
  const artwork = new ArtworkService(db, storageRoot);
  const jobs = new JobsService(db, library, storageRoot);
  const sharing = new ShareService(db, library);
  const s: Services = {
    db,
    auth,
    library,
    jobs,
    sharing,
    storageRoot,
    uploadGrants: new Map(),
    uploadBatches: new UploadBatches(),
    replacements: new ReplacementActions(db, library, storageRoot),
    history: new HistoryActions(db),
    youtubeSync: new YoutubeSyncService(db),
    agentCalls: new AgentCallJournal(db),
  };
  const app = Object.assign(
    Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024, requestTimeout: 0 }),
    { auth, library, jobs, sharing },
  );
  app.decorateRequest("user", null);
  app.decorateRequest("access", null);
  app.decorateRequest("tokenKind", null);
  // The parity test compares every site route with the MCP tool registry (parity.ts).
  const routeTable: Array<{ method: string; url: string }> = [];
  app.decorate("routeTable", routeTable);
  app.addHook("onRoute", route => {
    for (const method of [route.method].flat()) routeTable.push({ method, url: route.url });
  });
  app.addHook("onReady", async () => s.agentCalls.start());
  app.addHook("onClose", async () => s.agentCalls.stop());
  await app.register(cookie);
  await app.register(multipart, uploadPolicy(false));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        error: {
          code: "validation",
          message: error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
        },
      });
    if (error instanceof HttpError)
      return reply
        .code(error.status)
        .send({ error: { code: error.code, message: error.message, ...(error.details !== undefined && { details: error.details }) } });
    const e = error as { code?: string; statusCode?: number; message: string };
    if (e.code === "P2002")
      return reply.code(409).send({
        error: { code: "conflict", message: "Такая запись уже существует" },
      });
    const status =
      e.statusCode && e.statusCode >= 400 && e.statusCode < 500
        ? e.statusCode
        : /not found|не найден/i.test(e.message)
          ? 404
          : 400;
    return reply.code(status).send({
      error: {
        code: e.code ?? "operation_failed",
        message: e.message.slice(0, 1000),
      },
    });
  });
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (
      origin &&
      (request.url.startsWith("/mcp") ||
        !["GET", "HEAD", "OPTIONS"].includes(request.method))
    ) {
      const allowed = new Set([
        process.env.KANAME_SITE_URL ?? process.env.PUBLIC_URL ?? "http://localhost:8790",
        "http://localhost:5174",
        "http://127.0.0.1:8790",
        "http://127.0.0.1:5174",
      ]);
      invariant(
        allowed.has(origin),
        403,
        "origin_forbidden",
        "Запрос с этого сайта запрещён",
      );
    }
    if (!request.url.startsWith("/api/") && !request.url.startsWith("/files/"))
      return;
    if (["/api/auth/kaname/login", "/api/auth/kaname/callback", "/api/auth/logout"].includes(request.url.split("?")[0])) return;
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const secret = header.slice(7);
      if (kanameEnabled() && isAppToken(secret)) {
        // The Ougi app with its Kaname access token (feature 35) acts as the owner personally.
        request.user = await withCachedAccess(() => appTokenOwner(db, auth, secret)).catch(error => {
          if (error instanceof HttpError && error.code === "token_invalid")
            reply.header("www-authenticate", 'Bearer realm="hibiki", error="invalid_token"');
          throw error;
        });
        request.tokenKind = "app";
      } else {
        // A personal token of the agent (hib_…) keeps its restricted access outside MCP.
        request.user = await auth.userByToken(secret);
        request.tokenKind = request.user ? "agent" : null;
      }
    } else request.user = await auth.userBySession(request.cookies.hibiki_session);
    if (request.user && kanameEnabled()) {
      const started = performance.now();
      const user = request.user;
      // The app reuses a positive answer of Kaname for a minute, as the agent in MCP does.
      request.access = request.tokenKind === "app"
        ? await withCachedAccess(() => ownerAccess(db, user.id))
        : await ownerAccess(db, user.id);
      if (request.headers.range || request.method === "HEAD")
        reply.header("server-timing", `kaname;dur=${(performance.now() - started).toFixed(1)}`);
      const path = request.url.split("?")[0];
      const sharedStream = /^\/api\/(?:shared(?:-items|-playlists)?|items)\/.*\/(?:sources|sound|visual)\//.test(path);
      const libraryReading = /^\/api\/(library(?:\/(?:page|ids))?|items(?:\/[^/]+)?|playlists\/(?:preview|[^/]+\/(?:playback|resolve|detail|rows)))$/.test(path);
      if (libraryReading) await sharing.prefetchForViewer(request.user.id);
      if (path.startsWith("/files/") || sharedStream || path === "/api/settings" || !["GET", "HEAD", "OPTIONS"].includes(request.method))
        await markActivity(db, request.user.id);
    }
    const workspace = request.headers["x-hibiki-workspace"];
    if (workspace !== undefined && workspace !== request.user?.id) {
      throw new HttpError(409, "workspace_changed", "Аккаунт изменился. Открываем его медиатеку.");
    }
    const publicRoute =
      request.url.split("?")[0] === "/api/me" ||
      request.url.startsWith("/api/auth/") ||
      request.url.startsWith("/api/uploads/");
    if (!publicRoute)
      invariant(request.user, 401, "unauthorized", "Войдите в Hibiki");
  });
  const setSession = async (reply: any, userId: string, kaname = false) => {
    const secret = await auth.createSession(userId, kaname);
    reply.setCookie("hibiki_session", secret, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: (kaname ? env("KANAME_SITE_URL") : process.env.PUBLIC_URL ?? "").startsWith("https:"),
      maxAge: 30 * 86400,
    });
  };
  registerKaname(app, db, auth, setSession);
  app.get("/api/me", async (request) => ({
    user: request.user,
    setupRequired: !kanameEnabled() && (await db.user.count()) === 0,
    ...(kanameEnabled() ? { kanameEnabled: true } : {}),
  }));
  for (const action of ["register", "login"] as const)
    app.post(`/api/auth/${action}`, async (request, reply) => {
      if (action === "register" && process.env.PROVISIONED_ACCOUNTS_ONLY === "1")
        throw new HttpError(403, "registration_closed", "Аккаунты создаёт администратор");
      const input = z
        .object({ login: z.string().max(100), password: z.string().max(200) })
        .parse(request.body);
      const user = await auth[action](input.login, input.password);
      await setSession(reply, user.id);
      return { user };
    });
  app.post("/api/auth/logout", async (request, reply) => {
    await auth.logout(request.cookies.hibiki_session);
    reply.clearCookie("hibiki_session", { path: "/" });
    return { ok: true };
  });
  app.get("/api/offline/library", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return offlineLibrary(db, request.user!.id);
  });
  app.get("/api/library", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return library.snapshot(request.user!.id, personalAccess(request));
  });
  app.get("/api/items", async (request) => {
    const query = z
      .object({
        query: z.string().optional(),
        tagId: z.string().optional(),
        kind: z.enum(["audio", "video"]).optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(request.query);
    const ownerId = request.user!.id;
    const filters = librarySearchSchema.parse({query: query.query, kind: query.kind, tagIds: query.tagId ? [query.tagId] : []});
    return db.$transaction(async tx => {
      let ids = await searchLibraryIds(tx, ownerId, filters, library, undefined, personalAccess(request));
      if (query.cursor) {
        const index = ids.indexOf(query.cursor);
        invariant(index >= 0, 400, "cursor", "Курсор не найден");
        ids = ids.slice(index + 1);
      }
      const page = ids.slice(0, query.limit);
      return {
        items: await hydrateLibraryItems(tx, ownerId, page, true, library),
        nextCursor: ids.length > page.length ? page.at(-1) : null,
      };
    });
  });
  app.get("/api/items/:id", (request) =>
    library.getItem(request.user!.id, idOf(request), true),
  );
  app.post("/api/items/:id/shared-copy", (request) => {
    const options = z.object({ mode: z.enum(["audio", "video"]).optional() }).strict().parse(request.body ?? {});
    return jobs.create(request.user!.id, "shared-copy", { itemId: idOf(request), ...options });
  });
  for (const [url, kind] of [["/api/items/:id/artwork", "get"], ["/api/playlists/:id/cover", "playlist"]] as const) app.get(url, async (request, reply) => {
    reply
      .header("cache-control", "private, no-cache")
      .header("vary", "Cookie, Authorization")
      .header("x-content-type-options", "nosniff");
    const { size, v } = artworkQuery.parse(request.query);
    const thumbnail = canRunHeavy(request.access) ? size : undefined;
    const cover = await artwork[kind](request.user!.id, idOf(request), thumbnail);
    if (v && v === cover.version) reply.header("cache-control", "private, max-age=31536000, immutable");
    if (cover.etag) {
      reply.header("etag", cover.etag);
      const validators = request.headers["if-none-match"]?.split(",").map(tag => tag.trim().replace(/^W\//, ""));
      if (validators?.includes("*") || validators?.includes(cover.etag)) return reply.code(304).send();
    }
    return reply.type(cover.mime).send(cover.bytes);
  });
  app.patch("/api/items/:id", (request) =>
    library.updateItem(
      request.user!.id,
      idOf(request),
      itemPatchSchema.parse(request.body),
    ),
  );
  app.post("/api/items/batch", { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
    const { changes, expectedRevision } = z.object({
      changes: z.array(itemPatchSchema.extend({ id: z.string().min(1).max(256) })).max(10_000),
      expectedRevision: z.string().regex(/^\d+$/).optional(),
    }).parse(request.body);
    return { items: await library.updateItems(request.user!.id, changes, expectedRevision) };
  });
  app.delete("/api/items/:id", async (request) => {
    await library.deleteItem(request.user!.id, idOf(request), acknowledgedQuery(request.query));
    return { ok: true };
  });
  app.delete("/api/items/:id/sources/:sourceId", async (request) => {
    const { id, sourceId } = z.object({ id: z.string().min(1).max(256), sourceId: z.string().min(1).max(256) })
      .parse(request.params);
    const result = await deleteSources(db, storageRoot, request.user!.id, [{ itemId: id, sourceId }],
      { acknowledgeExternalUse: acknowledgedQuery(request.query), sharing });
    return { deleted: result.deleted, freedBytes: result.freedBytes, item: await library.getItem(request.user!.id, id) };
  });
  app.post("/api/items/import-local", async (request) => {
    requireHeavy(request.access);
    const { paths } = z
      .object({ paths: z.array(z.string()).min(1).max(50) })
      .parse(request.body);
    const items = [];
    for (const path of paths)
      items.push(
        (
          await library.importLocal(
            request.user!.id,
            await allowedLocalPath(path),
          )
        ).item,
      );
    return { items };
  });
  const receiveUpload = async (
    request: any,
    ownerId: string,
    archive = false,
    target?: UploadTarget,
  ) => {
    const access = await ownerAccess(db, ownerId);
    const estimate = Number(request.headers["content-length"]);
    await ensureFreeSpace(storageRoot, Number.isSafeInteger(estimate) && estimate > 0 ? estimate : 0);
    const dir = join(storageRoot, "uploads", ownerId);
    await mkdir(dir, { recursive: true });
    const items = [];
    let archiveJob;
    let attached: Awaited<ReturnType<typeof attachUploadToItem>> | undefined;
    let ignoredFiles = 0;
    for await (const part of request.parts(uploadPolicy(archive))) {
      if (part.type !== "file") continue;
      if (target && attached) {
        // A target link accepts one file. Extra parts are drained, not reported as a failure of the applied one.
        ignoredFiles++;
        part.file.resume();
        continue;
      }
      const filename =
        basename(part.filename.replaceAll("\\", "/"))
          .replace(/[\x00-\x1f\x7f]/g, "_")
          .slice(-240) || "upload";
      const ext = extname(filename).toLowerCase();
      invariant(
        !archive || ext === ".zip",
        400,
        "archive_required",
        "Выберите архив .zip библиотеки Hibiki",
      );
      const hold = "upload-" + randomUUID();
      const temporaryDir = join(dir, hold);
      await mkdir(temporaryDir);
      const tmp = join(temporaryDir, filename);
      try {
        await pipeline(part.file, async function* (source) {
          for await (const chunk of source) {
            await ensureFreeSpace(storageRoot, chunk.length);
            yield chunk;
          }
        }, meterStorage(db, ownerId, access, hold, temporaryDir), createWriteStream(tmp, { flags: "wx" }));
        invariant(
          !part.file.truncated,
          413,
          "file_too_large",
          archive ? "Архив превышает 20 ГиБ" : "Файл превышает 2 ГиБ",
        );
        if (archive) {
          invariant(!archiveJob, 400, "one_archive", "Загрузите один архив");
          archiveJob = await jobs.create(ownerId, "import", {
            archivePath: tmp,
          }, personalAccess(request), hold);
        } else if (target) {
          attached = await attachUploadToItem(db, library, storageRoot, ownerId, tmp, hold, target);
        } else
          items.push(
            (await library.importLocal(ownerId, tmp, { uploadReservation: hold }))
              .item,
          );
      } finally {
        try {
          await rm(temporaryDir, { recursive: true, force: true });
        } finally {
          // A failed ZIP handoff may have moved the upload into its job directory.
          await discardReservation(db, ownerId, hold);
        }
      }
    }
    invariant(
      archive ? archiveJob : attached ?? items.length,
      400,
      "file_required",
      "Выберите файл",
    );
    if (attached) {
      const { item, ...rest } = attached;
      return { items: [item], ...rest, ...(ignoredFiles ? { ignoredFiles } : {}) };
    }
    return archive ? archiveJob : { items };
  };
  app.post("/api/items/:id/visual/upload", (request) => receiveVisualUpload(request, s, request.user!.id,
    visualGrant(request.user!.id, idOf(request), visualUploadOptions.parse(request.query))));
  app.post("/api/items/upload", (request) =>
    receiveUpload(request, request.user!.id),
  );
  app.get("/api/storage", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return accountStorage(jobs, request.user!.id, request.access ?? null);
  });
  app.post("/api/storage/cleanup", (request) => {
    z.object({ confirm: z.literal(true) }).strict().parse(request.body);
    return jobs.cleanupArchives(request.user!.id);
  });
  app.post("/api/imports/upload", (request) =>
    receiveUpload(request, request.user!.id, true),
  );
  app.post("/api/imports", (request) => jobs.streamBackups.begin(request.user!.id, personalAccess(request)));
  await app.register(async imports => {
    imports.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    for (const url of ["/api/imports/:id/upload", "/api/uploads/:id"]) {
      imports.head(url, async (request, reply) => {
        invariant(request.user, 401, "unauthorized", "Войдите в Hibiki");
        const status = await jobs.streamBackups.status(request.user.id, idOf(request), personalAccess(request));
        return reply.header("Cache-Control", "private, no-store").header("Upload-Offset", status.offset).code(204).send();
      });
      imports.put(url, async (request, reply) => {
        invariant(request.user, 401, "unauthorized", "Войдите в Hibiki");
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(request.headers["content-range"] ?? "");
        invariant(range && request.body && typeof (request.body as Readable).pipe === "function",
          400, "import_range", "Нужны Content-Range и application/octet-stream");
        const [, start, end, total] = range.map(Number);
        reply.header("Cache-Control", "private, no-store");
        const result = await jobs.streamBackups.put(request.user.id, idOf(request), personalAccess(request), { start, end, total }, request.body as Readable);
        if (url === "/api/uploads/:id") s.uploadGrants.delete(idOf(request));
        return result;
      });
    }
  });
  app.post("/api/imports/:id/apply", (request) => {
    const { createPlaylist } = z.strictObject({ createPlaylist: z.boolean().optional() }).parse(request.body ?? {});
    return jobs.applyImport(request.user!.id, idOf(request), personalAccess(request), createPlaylist);
  });
  app.post("/api/uploads/:id", async (request) => {
    const id = idOf(request);
    const grant = s.uploadGrants.get(id);
    s.uploadGrants.delete(id);
    invariant(
      grant && grant.expires > Date.now(),
      401,
      "upload_expired",
      "Ссылка загрузки истекла",
    );
    await ownerAccess(db, grant.ownerId);
    if (grant.streamId) {
      const reserved = await db.job.updateMany({
        where: { id: grant.streamId, ownerId: grant.ownerId, archiveState: "uploading", state: "queued", progress: 0 },
        data: { state: "cancelled", cancelRequested: true },
      });
      invariant(reserved.count === 1, 409, "import_busy", "Загрузка архива уже началась");
    }
    if (grant.cover) return receiveCoverUpload(request, db, grant.ownerId, grant.cover);
    if (grant.visual) return receiveVisualUpload(request, s, grant.ownerId, grant.visual);
    if (!grant.batchKey) return receiveUpload(request, grant.ownerId, grant.archive, grant.target);
    try {
      const result = await receiveUpload(request, grant.ownerId, false, grant.target);
      const { items, ...rest } = result as { items: ItemDto[] };
      s.uploadBatches.finish(grant.batchKey, { result: { itemId: items[0]?.id, ...rest } });
      return result;
    } catch (error) {
      s.uploadBatches.finish(grant.batchKey, { error: {
        code: error instanceof HttpError ? error.code : "upload_failed",
        message: error instanceof Error ? error.message : String(error),
      } });
      throw error;
    }
  });
  app.get("/api/tags", async (request) => ({
    tags: await library.listTags(request.user!.id),
  }));
  app.post("/api/tags", (request) =>
    library.createTag(request.user!.id, tagInputSchema.parse(request.body)),
  );
  app.patch("/api/tags/:id", (request) =>
    library.updateTag(
      request.user!.id,
      idOf(request),
      tagInputSchema.partial().parse(request.body),
    ),
  );
  app.delete("/api/tags/:id", async (request) => {
    await library.deleteTag(request.user!.id, idOf(request));
    return { ok: true };
  });
  app.get("/api/playlists", async (request) => ({
    playlists: await library.listPlaylists(request.user!.id),
  }));
  app.post("/api/playlists/preview", (request, reply) => {
    const input = z
      .object({
        definition: playlistDefinitionSchema,
        playlistId: z.string().optional(),
        cards: z.boolean().optional(),
      })
      .parse(request.body);
    if (input.cards) return library.previewCards(personalOwner(request, reply), input.definition, input.playlistId);
    return library.preview(
      request.user!.id,
      input.definition,
      input.playlistId,
      personalAccess(request),
    );
  });
  app.post("/api/playlists", (request) =>
    library.savePlaylist(request.user!.id, playlistInput.parse(request.body), undefined, personalAccess(request)),
  );
  app.patch("/api/playlists/:id", (request) =>
    library.savePlaylist(
      request.user!.id,
      playlistInput.parse(request.body),
      idOf(request),
      personalAccess(request),
    ),
  );
  app.get("/api/playlists/:id/playback", (request, reply) =>
    library.playlistPlayback(personalOwner(request, reply), idOf(request)),
  );
  app.get("/api/playlists/:id", (request, reply) =>
    library.getPlaylist(personalOwner(request, reply), idOf(request)),
  );
  app.get("/api/playlists/:id/detail", (request, reply) => {
    const ownerId = personalOwner(request, reply);
    const { limit } = z.object({ limit: z.coerce.number().int().positive().default(24) }).parse(request.query);
    return library.playlistDetail(ownerId, idOf(request), true, limit);
  });
  app.post("/api/playlists/:id/rows", (request, reply) => {
    const ownerId = personalOwner(request, reply);
    const { offset, changeToken, validUntil } = z.object({
      offset: z.number().int().nonnegative(), changeToken: z.string().min(1), validUntil: z.number().int().nullable(),
    }).parse(request.body);
    return library.playlistRows(ownerId, idOf(request), offset, changeToken, validUntil);
  });
  app.get("/api/playlists/:id/exclusions", (request, reply) => {
    const ownerId = personalOwner(request, reply);
    const { offset } = z.object({ offset: z.coerce.number().int().nonnegative().default(0) }).parse(request.query);
    return library.playlistExclusions(ownerId, idOf(request), offset);
  });
  app.get("/api/playlists/:id/resolve", (request) =>
    library.resolve(request.user!.id, idOf(request), personalAccess(request)),
  );
  app.delete("/api/playlists/:id", async (request) => {
    await library.deletePlaylist(request.user!.id, idOf(request));
    return { ok: true };
  });
  app.get<{ Querystring: {active?: string} }>("/api/jobs", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return { jobs: await jobs.list(request.user!.id, personalAccess(request), request.query.active === "1") };
  });
  app.post("/api/jobs", (request) => {
    const input = z
      .object({
        kind: z.enum([
          "youtube-import",
          "youtube-download",
          "youtube-refresh",
          "export",
        ]),
        input: z.record(z.string(), z.unknown()).default({}),
      })
      .parse(request.body);
    return jobs.create(request.user!.id, input.kind, input.input, personalAccess(request));
  });
  app.get("/api/jobs/:id", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return jobs.get(request.user!.id, idOf(request), personalAccess(request));
  });
  app.post("/api/jobs/:id/cancel", (request) =>
    jobs.cancel(request.user!.id, idOf(request), personalAccess(request)),
  );
  app.post("/api/jobs/:id/retry", (request) =>
    jobs.retry(request.user!.id, idOf(request), personalAccess(request)),
  );
  app.get("/api/exports/estimate", (request) => {
    const query = z.strictObject({
      mode: z.enum(["light", "full", "share"]), offset: z.string().optional(), selection: z.string().max(20000).optional(),
    }).parse(request.query);
    const { offset, ...input } = exportEstimateSchema.parse({
      ...(query.selection ? JSON.parse(query.selection) : {}), mode: query.mode, offset: query.offset,
    });
    return jobs.estimateExport(request.user!.id, input, personalAccess(request), offset);
  });
  app.post("/api/exports/estimate", (request) => {
    const { offset, ...input } = exportEstimateSchema.parse(request.body);
    return jobs.estimateExport(request.user!.id, input, personalAccess(request), offset);
  });
  app.get("/api/jobs/:id/download", async (request, reply) => {
    const download = await jobs.exportDownload(request.user!.id, idOf(request), personalAccess(request));
    reply
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff")
      .type("application/zip");
    const head = () => {
      reply.hijack();
      reply.raw.statusCode = reply.statusCode;
      for (const [name, value] of Object.entries(reply.getHeaders()))
        if (value !== undefined) reply.raw.setHeader(name, value);
      reply.raw.end();
      return reply;
    };
    if (!download.plan) {
      reply.header("Content-Disposition", 'attachment; filename="hibiki-library.zip"')
        .header("Content-Length", (await stat(download.legacy)).size);
      return request.method === "HEAD" ? head() : reply.send(createReadStream(download.legacy));
    }
    const { plan, fileName, etag } = download;
    reply.header("Content-Disposition", `attachment; filename="hibiki-library.zip"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
      .header("ETag", etag).header("Accept-Ranges", "bytes");
    const range = parseZipRange(request.headers.range, String(request.headers["if-range"] ?? "") || undefined, etag, plan.bytes);
    if (!range) return reply.code(416).header("Content-Range", `bytes */${plan.bytes}`).send();
    const { start, end, partial } = range;
    reply.header("Content-Length", end - start + 1);
    if (partial) reply.code(206).header("Content-Range", `bytes ${start}-${end}/${plan.bytes}`);
    return request.method === "HEAD" ? head() : reply.send(plan.stream(start, end));
  });
  app.get("/api/settings", (request) => library.getSettings(request.user!.id));
  app.put("/api/settings", async (request, reply) => {
    const patch = z.record(z.string(), z.unknown()).parse(request.body);
    if (Object.hasOwn(patch, "agentPrivateBackups")) {
      personalOwner(request, reply);
      z.boolean().parse(patch.agentPrivateBackups);
    }
    const saved = await library.setSettings(request.user!.id, patch);
    return (request.query as { patch?: string }).patch === "1"
      ? Object.fromEntries(Object.keys(patch).map(key => [key, saved[key]])) : saved;
  });
  // Tokens are managed only from the browser: a token must not mint, list or revoke tokens
  // (the Ougi app would otherwise get an MCP token; parity exception «tokens»).
  app.get("/api/tokens", async (request, reply) => ({
    tokens: await auth.listTokens(browserOnlyOwner(request, reply)),
  }));
  app.post("/api/tokens", (request, reply) =>
    auth.createToken(
      browserOnlyOwner(request, reply),
      z
        .object({ name: z.string().max(100).default("Агент") })
        .parse(request.body).name,
    ),
  );
  app.delete("/api/tokens/:id", async (request, reply) => {
    await auth.deleteToken(browserOnlyOwner(request, reply), idOf(request));
    return { ok: true };
  });
  for (const audio of [false, true]) {
    app.route({
      method: ["GET", "HEAD"],
      url: audio ? "/files/:id/audio" : "/files/:id",
      async handler(request, reply) {
        const file = await db.mediaFile.findFirst({
          where: { id: idOf(request), ownerId: request.user!.id },
        });
        invariant(file, 404, "file_not_found", "Файл не найден");
        reply.header("cache-control", kanameEnabled() ? "private, no-store" : "private, max-age=3600")
          .header("x-content-type-options", "nosniff");
        return sendMediaFile(db, request, reply, storagePath(storageRoot, file.path), file, audio);
      },
    });
  }
  registerNotes(app, db);
  registerLibraryPages(app, db, library);
  registerClassification(app, db);
  registerReplacement(app, db, s.replacements, storageRoot);
  registerHistory(app, db, s.history);
  registerYoutubeSync(app, db, library, undefined, s.youtubeSync);
  registerSharing(app, sharing, storageRoot);
  registerVisuals(app, storageRoot);
  registerMcp(app, s);
  registerConsumerRoutes(app, s, artwork);
  const webRoot = options.webRoot ?? resolve("apps/web/dist");
  if (existsSync(join(webRoot, "index.html"))) {
    await app.register(staticFiles, {
      root: webRoot, prefix: "/", cacheControl: false,
      setHeaders(response, filePath) {
        response.header("Cache-Control", filePath.startsWith(join(webRoot, "assets") + "/")
          ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (
        request.method === "GET" &&
        !/^\/(api|files|mcp|internal)(\/|$)/.test(request.url)
      ) {
        if (request.url.startsWith("/share/")) reply.header("referrer-policy", "strict-origin");
        return reply
          .header("Cache-Control", "no-cache")
          .type("text/html")
          .send(createReadStream(join(webRoot, "index.html")));
      }
      return reply
        .code(404)
        .send({ error: { code: "not_found", message: "Не найдено" } });
    });
  }
  return app;
}
