import { describe, expect, it } from "vitest";
import type { ItemDto } from "@hibiki/contracts";
import { readPlaylistShuffle, shuffledStart, shuffledStartIndex, writePlaylistShuffle } from "./playlist-shuffle";

function memory(initial?: string) {
  const values = new Map<string, string>(initial === undefined ? [] : [["hibiki.playlistShuffle", initial]]);
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, values };
}

describe("playlist shuffle preference", () => {
  it("remembers the choice per playlist and forgets turned-off ones", () => {
    const store = memory();
    expect(readPlaylistShuffle("a", store)).toBe(false);
    writePlaylistShuffle("a", true, store);
    writePlaylistShuffle("b", true, store);
    expect(readPlaylistShuffle("a", store)).toBe(true);
    writePlaylistShuffle("a", false, store);
    expect(readPlaylistShuffle("a", store)).toBe(false);
    expect(JSON.parse(store.values.get("hibiki.playlistShuffle")!)).toEqual({ b: true });
  });
  it("treats broken or missing storage as «in order»", () => {
    expect(readPlaylistShuffle("a", memory("not json"))).toBe(false);
    expect(readPlaylistShuffle("a", memory("[true]"))).toBe(false);
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readPlaylistShuffle("a", throwing)).toBe(false);
    expect(() => writePlaylistShuffle("a", true, throwing)).not.toThrow();
    const broken = memory("[1]");
    writePlaylistShuffle("a", true, broken);
    expect(readPlaylistShuffle("a", broken)).toBe(true);
  });
  it("starts a shuffled playlist at a random entry", () => {
    expect(shuffledStartIndex(10, false, () => 0.99)).toBe(0);
    expect(shuffledStartIndex(10, true, () => 0.99)).toBe(9);
    expect(shuffledStartIndex(1, true, () => 0.99)).toBe(0);
  });
  it("draws the first shuffled entry from the whole order, reading an unloaded row", async () => {
    const row = (id: string) => ({ id }) as ItemDto;
    const loaded = [row("a"), row("b")];
    const order = ["a", "b", "c", "d"];
    expect(await shuffledStart(order, loaded, async () => null, () => 0.3)).toEqual({ entries: loaded, index: 1 });
    expect(await shuffledStart(order, loaded, async id => row(id), () => 0.9)).toEqual({ entries: [...loaded, row("d")], index: 2 });
    const failed = await shuffledStart(order, loaded, async () => { throw new Error("offline"); }, () => 0.9);
    expect(failed.entries).toBe(loaded);
    expect(failed.index).toBe(1);
  });
});
