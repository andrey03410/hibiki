import { z } from "zod";
import type { PlaylistDefinition, Rule } from "@hibiki/contracts";
import { MAX_BATCH_ITEMS } from "@hibiki/contracts";
import { invariant } from "./errors";
import type { LibraryService } from "./library";

const id = z.string().min(1).max(256);
export const playlistEditSchema = {
  playlistId: id,
  expectedRevision: z.number().int().positive().describe("revision из playlist_get; при расхождении — конфликт"),
  add: z.array(id).max(MAX_BATCH_ITEMS).optional().describe("Добавить записи в ручной состав"),
  after: id.optional().describe("Поставить добавленные записи в ручном порядке после этой записи"),
  remove: z.array(id).max(MAX_BATCH_ITEMS).optional().describe("Убрать записи из ручного состава"),
  exclude: z.array(id).max(MAX_BATCH_ITEMS).optional().describe("Исключить записи из состава, даже если их добавляют правила"),
  unexclude: z.array(id).max(MAX_BATCH_ITEMS).optional().describe("Снять исключение"),
  order: z.array(id).max(10_000).optional().describe("Полный ручной порядок; сортировка станет source"),
};
export type PlaylistEdit = {
  playlistId: string; expectedRevision: number; add?: string[]; after?: string;
  remove?: string[]; exclude?: string[]; unexclude?: string[]; order?: string[];
};

const unique = (ids: string[]) => [...new Set(ids)];

function withItems(rule: Rule, add: string[]): Rule {
  if (!add.length) return rule;
  if (rule.type === "items") return { ...rule, ids: unique([...rule.ids, ...add]) };
  if (rule.type === "difference") return { ...rule, include: withItems(rule.include, add) };
  if (rule.type === "union") {
    const index = rule.rules.findIndex(child => child.type === "items");
    if (index >= 0) return { ...rule, rules: rule.rules.map((child, at) => at === index ? withItems(child, add) : child) };
    return { ...rule, rules: [...rule.rules, { type: "items", ids: add }] };
  }
  return { type: "union", rules: [rule, { type: "items", ids: add }] };
}

function withoutItems(rule: Rule, remove: Set<string>): Rule {
  if (!remove.size) return rule;
  if (rule.type === "items") return { ...rule, ids: rule.ids.filter(item => !remove.has(item)) };
  if (rule.type === "difference") return { ...rule, include: withoutItems(rule.include, remove) };
  if (rule.type === "union") return { ...rule, rules: rule.rules.map(child => child.type === "items" || child.type === "union"
    ? withoutItems(child, remove) : child) };
  return rule;
}

function withExclusions(rule: Rule, exclude: string[], unexclude: Set<string>): Rule {
  if (rule.type === "difference" && rule.exclude.type === "items") {
    const ids = unique([...rule.exclude.ids, ...exclude]).filter(item => !unexclude.has(item));
    return ids.length ? { ...rule, exclude: { type: "items", ids } } : rule.include;
  }
  if (rule.type === "difference" && exclude.length && rule.exclude.type === "union") {
    const index = rule.exclude.rules.findIndex(child => child.type === "items");
    const rules = index >= 0
      ? rule.exclude.rules.map((child, at) => at === index && child.type === "items"
        ? { ...child, ids: unique([...child.ids, ...exclude]) } : child)
      : [...rule.exclude.rules, { type: "items" as const, ids: exclude }];
    return { ...rule, exclude: { ...rule.exclude, rules } };
  }
  if (!exclude.length) return rule;
  return { type: "difference", include: rule, exclude: { type: "items", ids: unique(exclude) } };
}

/**
 * Point edits of a playlist definition for agents: add, remove, exclude and reorder
 * without rewriting the whole rule. Saved through savePlaylist, so validation, cycle
 * checks and private-history rules stay the same as on the site.
 */
export async function editPlaylistItems(library: LibraryService, ownerId: string, edit: PlaylistEdit, privateAccess = false) {
  const playlist = await library.getPlaylist(ownerId, edit.playlistId);
  invariant(playlist.revision === edit.expectedRevision, 409, "playlist_changed",
    `Плейлист изменился (ревизия ${playlist.revision}). Получите его заново через playlist_get.`);
  const add = unique(edit.add ?? []);
  const remove = new Set(edit.remove ?? []);
  const exclude = unique(edit.exclude ?? []);
  const unexclude = new Set(edit.unexclude ?? []);
  invariant(add.length || remove.size || exclude.length || unexclude.size || edit.order, 400, "playlist_edit",
    "Укажите add, remove, exclude, unexclude или order");
  if (add.length) {
    const own = await library.ownedItemIds(ownerId, add);
    const missing = add.find(item => !own.has(item));
    invariant(!missing, 404, "item_not_found", `Медиа ${missing} не найдено`);
  }
  let rule = withItems(withoutItems(playlist.definition.rule, remove), add.filter(item => !remove.has(item)));
  rule = withExclusions(rule, exclude, unexclude);
  let manualOrder = playlist.definition.manualOrder?.filter(item => !remove.has(item));
  let sort = playlist.definition.sort;
  if (edit.order) {
    manualOrder = unique(edit.order);
    sort = "source";
  } else if (add.length && manualOrder) {
    const fresh = add.filter(item => !manualOrder!.includes(item));
    const at = edit.after ? manualOrder.indexOf(edit.after) : -1;
    manualOrder = at >= 0
      ? [...manualOrder.slice(0, at + 1), ...fresh, ...manualOrder.slice(at + 1)]
      : [...manualOrder, ...fresh];
  } else if (add.length && edit.after) {
    invariant(false, 400, "playlist_order", "after работает только у плейлиста с ручным порядком; передайте order");
  }
  const definition: PlaylistDefinition = { ...playlist.definition, rule, sort, ...(manualOrder ? { manualOrder } : {}) };
  if (!manualOrder) delete definition.manualOrder;
  return library.savePlaylist(ownerId, {
    title: playlist.title, description: playlist.description, definition,
  }, edit.playlistId, privateAccess, edit.expectedRevision);
}
