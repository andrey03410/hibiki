import type { ItemDto, SourceDto } from "@hibiki/contracts";

/** A local copy of a received record: after deletion the author's file plays instead. */
function movesToSharedSound(item: Pick<ItemDto, "sources">, source: SourceDto) {
  return !item.sources.some(other => other.id !== source.id && !other.shared && other.provider === "local" && other.status === "available") &&
    item.sources.some(other => other.shared && other.provider === "local" && other.status === "available" && other.hasAudio !== false);
}

export function soundAfterDeletion(item: Pick<ItemDto, "sources" | "visual">, source: SourceDto) {
  if (!movesToSharedSound(item, source)) return "";
  return item.visual ? "Клип останется, звук пойдёт из файла автора. " : "Звук пойдёт из файла автора. ";
}

/**
 * Why a source of the recording cannot be deleted on the site: "hidden" for sources that
 * have no delete action at all, a hint for protected files, null when deletion is allowed.
 * The server repeats every check.
 */
export function deleteSourceBlock(item: Pick<ItemDto, "sources" | "visual">, source: SourceDto): "hidden" | string | null {
  if (source.shared || source.provider !== "local") return "hidden";
  const own = item.sources.filter(other => other.id !== source.id && !other.shared && other.status === "available");
  const toShared = movesToSharedSound(item, source);
  // Like the server: another own source or the live sound of the author keeps the recording playable.
  if (!own.length && !toShared) return "hidden";
  if (source.reason === "unsupported_codec" && item.sources.some(other => other.id !== source.id && other.quality?.origin))
    return "Оригинал подготовленной копии: хранит исходное качество, поэтому не удаляется.";
  if (item.visual?.soundSourceId === source.id && !toShared) return "Даёт звук видеоряду. Чтобы удалить файл, сначала снимите видеоряд.";
  return null;
}
