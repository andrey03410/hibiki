import type { ExternalUseDetails, ExternalUseDto, ItemDto } from "@hibiki/contracts";
import { ApiError } from "./api";

export type ExternalUseItem = ExternalUseDetails["items"][number];

const isUse = (value: unknown): value is ExternalUseDto => {
  const use = value as Partial<ExternalUseDto> | null;
  return !!use && typeof use.consumer === "string" && typeof use.consumerTitle === "string" &&
    typeof use.projectId === "string" && typeof use.projectTitle === "string" && typeof use.url === "string" &&
    (use.state === "draft" || use.state === "published");
};

/** The records and projects of an `external_use` refusal, or null for any other error. */
export function externalUseItems(error: unknown): ExternalUseItem[] | null {
  if (!(error instanceof ApiError) || error.code !== "external_use") return null;
  const items = (error.details as { items?: unknown } | undefined)?.items;
  if (!Array.isArray(items)) return null;
  return items.flatMap(entry => {
    const item = entry as Partial<ExternalUseItem> | null;
    if (!item || typeof item.itemId !== "string" || typeof item.title !== "string" || !Array.isArray(item.uses)) return [];
    return [{ itemId: item.itemId, title: item.title, uses: item.uses.filter(isUse) }];
  });
}

/** DELETE and upload requests carry the owner's answer in the query string. */
export function acknowledgedPath(path: string, acknowledged: boolean) {
  return acknowledged ? path + (path.includes("?") ? "&" : "?") + "acknowledgeExternalUse=1" : path;
}

export function sortedUses(uses: ExternalUseDto[]) {
  return [...uses].sort((a, b) => Number(b.state === "published") - Number(a.state === "published") ||
    a.consumerTitle.localeCompare(b.consumerTitle, "ru") || a.projectTitle.localeCompare(b.projectTitle, "ru"));
}
export const useStateLabel = (state: ExternalUseDto["state"]) => state === "published" ? "опубликовано" : "черновик";

function projects(count: number) {
  const n = count % 100, last = n % 10;
  return `${count} ${n >= 11 && n <= 14 ? "проектов" : last === 1 ? "проект" : last >= 2 && last <= 4 ? "проекта" : "проектов"}`;
}

/** The library row badge: service names and the number of projects. */
export function externalUseBadge(uses: ExternalUseDto[] | undefined) {
  if (!uses?.length) return null;
  const services = [...new Set(uses.map(use => use.consumerTitle))].join(", ");
  const published = uses.filter(use => use.state === "published").length;
  return {
    label: `${services} · ${uses.length}`,
    title: `Используется в ${services}: ${projects(uses.length)}${published ? `, опубликован ${published}` : ""}`,
  };
}

/** Projects that use exactly this file; an empty list leaves the server's refusal to name them. */
export function sourceExternalUses(item: Pick<ItemDto, "id" | "title" | "externalUses">,
  source: { fileId?: string; externalUse?: true }): ExternalUseItem[] {
  if (!source.externalUse || !source.fileId) return [];
  const uses = item.externalUses?.filter(use => use.fileIds?.includes(source.fileId!)) ?? [];
  return uses.length ? [{ itemId: item.id, title: item.title, uses }] : [];
}

export function itemExternalUses(item: Pick<ItemDto, "id" | "title" | "externalUses">): ExternalUseItem[] {
  return item.externalUses?.length ? [{ itemId: item.id, title: item.title, uses: item.externalUses }] : [];
}
