import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "./db";
import { invariant } from "./errors";

const id = z.string().min(1).max(256);
export const noteTarget = z.object({ type: z.enum(["item", "source", "playlist", "tag"]), id });
export const noteInput = z.object({ text: z.string().max(4000).nullable() }).strict();
export type NoteTarget = z.infer<typeof noteTarget>;

/** Notes of the owner by kind: id → text. Site and MCP read the same index. */
export async function listNotes(db: Db, ownerId: string) {
  const where = { ownerId, note: { not: null } };
  const select = { id: true, note: true } as const;
  const [item, source, playlist, tag] = await Promise.all([
    db.item.findMany({ where, select }),
    db.source.findMany({ where: { ...where, item: { ownerId } }, select }),
    db.playlist.findMany({ where, select }),
    db.tag.findMany({ where, select }),
  ]);
  const index = (rows: { id: string; note: string | null }[]) =>
    Object.fromEntries(rows.flatMap(({ id, note }) => note?.trim() ? [[id, note]] : []));
  return { item: index(item), source: index(source), playlist: index(playlist), tag: index(tag) };
}

export async function setNote(db: Db, ownerId: string, target: NoteTarget, text: string | null) {
  const note = text?.trim() ? text : null;
  const update = { where: { id: target.id, ownerId }, data: { note } };
  const write = {
    item: () => db.item.updateMany(update),
    source: () => db.source.updateMany({ ...update, where: { ...update.where, item: { ownerId } } }),
    playlist: () => db.playlist.updateMany(update),
    tag: () => db.tag.updateMany(update),
  }[target.type];
  const result = await write();
  invariant(result.count === 1, 404, "not_found", "Объект заметки не найден");
  return { text: note };
}
const favoriteInput = z.object({ favorite: z.boolean() }).strict();

export function browserOwner(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "private, no-store");
  invariant(!request.headers.authorization, 403, "browser_session_required", "Войдите в Hibiki через браузер");
  invariant(request.user && request.cookies.hibiki_session, 401, "unauthorized", "Войдите в Hibiki");
  return request.user.id;
}

export function registerNotes(app: FastifyInstance, db: Db) {
  app.get("/api/notes", async (request, reply) => listNotes(db, browserOwner(request, reply)));

  app.put("/api/notes/:type/:id", async (request, reply) => {
    const ownerId = browserOwner(request, reply);
    return setNote(db, ownerId, noteTarget.parse(request.params), noteInput.parse(request.body).text);
  });

  app.patch("/api/items/:id/favorite", async (request, reply) => {
    const ownerId = browserOwner(request, reply);
    const target = z.object({ id }).parse(request.params);
    const { favorite } = favoriteInput.parse(request.body);
    const result = await db.item.updateMany({ where: { id: target.id, ownerId }, data: { favorite } });
    invariant(result.count === 1, 404, "not_found", "Запись не найдена");
    return { favorite };
  });
}
