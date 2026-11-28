import type { ItemDto, SourceDto } from "@hibiki/contracts";

/**
 * Why a source of the recording cannot be deleted on the site: "hidden" for sources that
 * have no delete action at all, a hint for protected files, null when deletion is allowed.
 * The server repeats every check.
 */
export function deleteSourceBlock(item: Pick<ItemDto, "sources" | "visual">, source: SourceDto): "hidden" | string | null {
  if (source.shared || source.provider !== "local") return "hidden";
  // Like the server, only own sources keep the recording playable.
  if (!item.sources.some(other => other.id !== source.id && !other.shared && other.status === "available")) return "hidden";
  if (source.reason === "unsupported_codec" && item.sources.some(other => other.id !== source.id && other.quality?.origin))
    return "Оригинал подготовленной копии: хранит исходное качество, поэтому не удаляется.";
  if (item.visual?.soundSourceId === source.id) return "Даёт звук видеоряду. Чтобы удалить файл, сначала снимите видеоряд.";
  return null;
}
