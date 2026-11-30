/**
 * What the system media controls (lock screen, notification, headset) show for the
 * current queue item (task 29, T12). Pure so it can be tested without a browser.
 */
import type { ItemDto } from "@hibiki/contracts";
import { artworkUrl } from "./ItemArtwork.tsx";
import { groupOf } from "./taxonomy.ts";

export interface SessionMetadata {
  title: string;
  artist: string;
  album: string;
  artwork: { src: string }[];
}

export function sessionMetadata(item: Pick<ItemDto, "title" | "kind" | "tags" | "sources">): SessionMetadata {
  const tags = item.tags.filter(tag => !tag.archived);
  const artists = tags.filter(tag => groupOf(tag) === "artist").map(tag => tag.name);
  const source = tags.find(tag => groupOf(tag) === "source")?.name;
  const cover = artworkUrl(item.sources.find(candidate => candidate.thumbnail), "cover");
  return {
    title: item.title,
    artist: artists.length ? artists.join(", ") : "Hibiki",
    album: source ?? (item.kind === "audio" ? "Аудио" : "Видео"),
    artwork: cover ? [{ src: cover }] : [],
  };
}

/** Position for `setPositionState`; null when the browser would reject it. */
export function sessionPosition(position: number, duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return { duration, playbackRate: 1, position: Math.max(0, Math.min(duration, Number.isFinite(position) ? position : 0)) };
}
