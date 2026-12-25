import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { consumerProjectUsesSchema, consumerUseSchema, librarySearchSchema, tagGroupSchema } from "@hibiki/contracts";
import { checkRefs, replaceProjectUses } from "./external-uses";
import type { Services } from "./app";
import type { ArtworkService } from "./artwork";
import { artworkQuery } from "./artwork";
import { invariant } from "./errors";
import { canRunHeavy } from "./kaname";
import { McpMediaPages } from "./library-pages";
import { consumerItems, consumerTag } from "./consumer-library";
import { authenticateConsumer, CONSUMER_PREFIX, consumers, consumerUser, SIGNED_URL_MAX_SECONDS, verifyFileSignature } from "./consumers";
import { storagePath } from "./media";
import { sendMediaFile } from "./media-response";

const id = z.string().min(1).max(256);
const LIMITS = { search: 200, items: 200, uses: 5000, refs: 5000 } as const;
const searchInput = librarySearchSchema.partial().extend({
  tagId: id.optional(),
  cursor: id.optional(),
  limit: z.number().int().min(1).max(LIMITS.search).default(50),
}).strict();

/**
 * Read access of connected services to a participant's library (feature 31). The routes
 * authorize themselves: the service key, then the participant and their Hibiki assignment.
 */
export function registerConsumerRoutes(app: FastifyInstance, s: Services, artwork: ArtworkService) {
  const pages = new McpMediaPages();
  const { db } = s;
  // Reports misconfigured CONSUMER_<ID>_TOKEN at startup; requests read the keys again.
  consumers();
  async function caller(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const consumer = authenticateConsumer(request.headers.authorization);
    const subject = request.headers["x-kaname-subject"];
    const { user, access } = await consumerUser(db, typeof subject === "string" ? subject : undefined);
    return { consumer, ownerId: user.id, access };
  }
  const route = (path: string) => CONSUMER_PREFIX + "/" + path;

  app.get(route("capabilities"), async (request, reply) => {
    reply.header("cache-control", "no-store");
    const consumer = authenticateConsumer(request.headers.authorization);
    // The subject is optional here, so a service can check its key and the network path alone.
    if (request.headers["x-kaname-subject"] !== undefined) await caller(request, reply);
    return {
      consumer: { id: consumer.id, title: consumer.title },
      tagGroups: tagGroupSchema.options,
      filters: Object.keys(searchInput.shape).filter(name => !["cursor", "limit"].includes(name)),
      limits: LIMITS,
      signedUrlMaxSeconds: SIGNED_URL_MAX_SECONDS,
    };
  });

  app.post(route("search"), async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    const { cursor, limit, tagId, ...search } = searchInput.parse(request.body ?? {});
    const tagIds = [...new Set([...(search.tagIds ?? []), ...(tagId ? [tagId] : [])])];
    const filters = librarySearchSchema.parse({ ...search, tagIds });
    return db.$transaction(async tx => {
      const results = await pages.read(tx, ownerId, filters, s.library, limit, cursor);
      const ids = results.slice(0, limit);
      return { items: await consumerItems(tx, ownerId, ids), nextCursor: results.length > limit ? ids.at(-1)! : null };
    });
  });

  app.post(route("items"), async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    const { ids } = z.object({ ids: z.array(id).min(1).max(LIMITS.items) }).strict().parse(request.body);
    const unique = [...new Set(ids)];
    return db.$transaction(async tx => {
      const items = await consumerItems(tx, ownerId, unique);
      const found = new Set(items.map(item => item.id));
      return { items, missing: unique.filter(itemId => !found.has(itemId)) };
    });
  });

  app.get(route("tags"), async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    const tags = await db.tag.findMany({ where: { ownerId, archived: false } });
    return { tags: tags.map(consumerTag).sort((a, b) => a.name.localeCompare(b.name, "ru") || a.id.localeCompare(b.id)) };
  });

  app.get(route("playlists"), async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    return db.$transaction(async tx => {
      const rows = await tx.playlist.findMany({
        where: { ownerId }, orderBy: { createdAt: "asc" }, select: { id: true, title: true, trackCount: true, manual: true },
      });
      const playlists = [];
      // The stored count is refreshed in the background; a fresh playlist is counted now.
      for (const row of rows) playlists.push({ ...row, trackCount: row.trackCount ??
        await s.library.playlistIds(tx, ownerId, row.id).then(ids => ids.length, () => null) });
      return { playlists };
    });
  });

  app.get(route("playlists/:id/items"), async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    const { id: playlistId } = z.object({ id }).parse(request.params);
    const { offset, limit } = z.object({
      offset: z.coerce.number().int().nonnegative().default(0),
      limit: z.coerce.number().int().min(1).max(LIMITS.items).default(50),
    }).strict().parse(request.query);
    return db.$transaction(async tx => {
      const playlist = await tx.playlist.findFirst({ where: { id: playlistId, ownerId }, select: { id: true, title: true } });
      invariant(playlist, 404, "playlist_not_found", "Плейлист не найден");
      const ids = await s.library.playlistIds(tx, ownerId, playlistId);
      const end = offset + limit;
      return {
        playlist, items: await consumerItems(tx, ownerId, ids.slice(offset, end)),
        total: ids.length, nextOffset: end < ids.length ? end : null,
      };
    });
  });

  app.get(route("items/:id/artwork"), async (request, reply) => {
    const { ownerId, access } = await caller(request, reply);
    const { id: itemId } = z.object({ id }).parse(request.params);
    const { size } = artworkQuery.parse(request.query);
    const cover = await artwork.get(ownerId, itemId, canRunHeavy(access) ? size : undefined);
    reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
    if (cover.etag) reply.header("etag", cover.etag);
    return reply.type(cover.mime).send(cover.bytes);
  });

  const projectParams = z.object({ projectId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
  app.put(route("projects/:projectId/uses"), { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const { consumer, ownerId } = await caller(request, reply);
    const { projectId } = projectParams.parse(request.params);
    const input = consumerProjectUsesSchema.extend({ uses: consumerProjectUsesSchema.shape.uses.max(LIMITS.uses) }).parse(request.body);
    const { stored, ignored } = await replaceProjectUses(db, ownerId, consumer.id, projectId, input);
    return { stored, ignored };
  });
  app.delete(route("projects/:projectId/uses"), async (request, reply) => {
    const { consumer, ownerId } = await caller(request, reply);
    const { projectId } = projectParams.parse(request.params);
    const { removed } = await replaceProjectUses(db, ownerId, consumer.id, projectId, { title: "-", url: "https://-", state: "draft", uses: [] });
    return { removed };
  });
  app.post(route("refs/check"), { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const { ownerId } = await caller(request, reply);
    const { refs } = z.object({ refs: z.array(consumerUseSchema).max(LIMITS.refs) }).strict().parse(request.body);
    return { refs: await db.$transaction(tx => checkRefs(tx, ownerId, refs), { timeout: 60_000 }) };
  });

  // Files are read by FFmpeg and a headless browser while rendering, so a plain signed URL
  // carries the authorization instead of headers. Nothing is stored for a link.
  for (const stream of [false, true])
    app.route({
      method: ["GET", "HEAD"],
      url: route(stream ? "files/:fileId/stream/:index" : "files/:fileId"),
      async handler(request, reply) {
        reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
        const { subject } = verifyFileSignature(request.query as Record<string, unknown>, request.url.split("?")[0]!);
        const { user } = await consumerUser(db, subject);
        const params = z.object({ fileId: id, index: z.coerce.number().int().nonnegative().max(1000).optional() })
          .parse(request.params);
        const file = await db.mediaFile.findFirst({ where: { id: params.fileId, ownerId: user.id } });
        invariant(file && !file.path.startsWith("missing/"), 404, "file_not_found", "Файл не найден");
        if (!stream) reply.header("etag", `"${file.hash}"`);
        return sendMediaFile(db, request, reply, storagePath(s.storageRoot, file.path), file, stream ? params.index! : false);
      },
    });
}
