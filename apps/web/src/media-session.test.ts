import { describe, expect, it } from "vitest";
import type { ItemDto } from "@hibiki/contracts";
import { sessionMetadata, sessionPosition } from "./media-session";

const item = (patch: Partial<ItemDto>) => ({
  title: "Долгое эхо", kind: "audio", tags: [], sources: [], ...patch,
}) as Pick<ItemDto, "title" | "kind" | "tags" | "sources">;
const tag = (name: string, group: string, archived = false) => ({ id: name, name, color: "#fff", group, archived }) as ItemDto["tags"][number];

describe("lock screen metadata", () => {
  it("shows the artists, the source and the cover of the item", () => {
    const meta = sessionMetadata(item({
      tags: [tag("Юи", "artist"), tag("Мио", "artist"), tag("Старый", "artist", true), tag("K-On!", "source"), tag("OST", "kind")],
      sources: [{ provider: "local", thumbnail: "/api/items/a/artwork" } as ItemDto["sources"][number]],
    }));
    expect(meta).toEqual({
      title: "Долгое эхо", artist: "Юи, Мио", album: "K-On!",
      artwork: [{ src: "/api/items/a/artwork?size=cover" }],
    });
  });

  it("falls back to the app name and the media kind without tags or a cover", () => {
    expect(sessionMetadata(item({ kind: "video" }))).toEqual({ title: "Долгое эхо", artist: "Hibiki", album: "Видео", artwork: [] });
  });
});

describe("lock screen position", () => {
  it("is clamped into the track and skipped while the duration is unknown", () => {
    expect(sessionPosition(12, 18)).toEqual({ duration: 18, playbackRate: 1, position: 12 });
    expect(sessionPosition(30, 18)?.position).toBe(18);
    expect(sessionPosition(Number.NaN, 18)?.position).toBe(0);
    expect(sessionPosition(5, 0)).toBeNull();
    expect(sessionPosition(5, Number.POSITIVE_INFINITY)).toBeNull();
  });
});
