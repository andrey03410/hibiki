import { useEffect, useState } from "react";
import type { ItemDto } from "@hibiki/contracts";
import { usePlayerCommands, usePlaylistShuffleState } from "./player";

const key = "hibiki.playlistShuffle";
type Store = Pick<Storage, "getItem" | "setItem">;

function browserStore(): Store | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

/** Per-device choice for playlists that are not playing right now. */
export function readPlaylistShuffle(id: string, store = browserStore()): boolean {
  try {
    const saved: unknown = JSON.parse(store?.getItem(key) ?? "{}");
    return !!saved && typeof saved === "object" && (saved as Record<string, unknown>)[id] === true;
  } catch {
    return false;
  }
}

export function writePlaylistShuffle(id: string, on: boolean, store = browserStore()) {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(key) ?? "{}");
    const saved = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed as Record<string, unknown> } : {};
    if (on) saved[id] = true;
    else delete saved[id];
    store?.setItem(key, JSON.stringify(saved));
  } catch { /* private mode or full storage: the choice lasts until reload */ }
}

/** A random start for «play» when the playlist is shuffled. */
export function shuffledStartIndex(length: number, shuffled: boolean, random = Math.random) {
  return shuffled && length > 1 ? Math.floor(random() * length) : 0;
}

/**
 * The first entry of a shuffled start, drawn from the whole playlist order, not
 * only from the rows loaded so far. A row outside them is read on demand; if that
 * fails, a loaded row is used.
 */
export async function shuffledStart(
  order: readonly string[], loaded: ItemDto[], read: (id: string) => Promise<ItemDto | null | undefined>, random = Math.random,
): Promise<{ entries: ItemDto[]; index: number }> {
  if (!order.length) return { entries: loaded, index: shuffledStartIndex(loaded.length, true, random) };
  const id = order[Math.floor(random() * order.length)]!;
  const at = loaded.findIndex(item => item.id === id);
  if (at >= 0) return { entries: loaded, index: at };
  const item = await read(id).catch(() => undefined);
  return item?.id === id ? { entries: [...loaded, item], index: loaded.length } : { entries: loaded, index: shuffledStartIndex(loaded.length, true, random) };
}

/**
 * The playlist page switch. While this playlist plays it shows and changes the
 * player queue; otherwise it remembers the choice for the next start.
 */
export function usePlaylistShuffle(playlistId: string, playingHere?: boolean) {
  const queue = usePlaylistShuffleState(playingHere === undefined ? playlistId : null);
  const state = playingHere === false ? "idle" : queue;
  const player = usePlayerCommands();
  const [saved, setSaved] = useState(() => readPlaylistShuffle(playlistId));
  const shuffled = state === "idle" ? saved : state === "shuffled";
  useEffect(() => {
    if (state === "idle") return;
    const on = state === "shuffled";
    setSaved(on);
    writePlaylistShuffle(playlistId, on);
  }, [playlistId, state]);
  function toggle() {
    const next = !shuffled;
    // A queue that is still loading ignores the switch: keep the page in step with it.
    if (state !== "idle" && !player.setShuffle(next)) return;
    setSaved(next);
    writePlaylistShuffle(playlistId, next);
  }
  return { shuffled, toggle };
}
