import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { consumerItemSchema, consumerTagSchema, type ConsumerItem } from "@hibiki/contracts";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
beforeEach(async () => { f = await consumerFixture(); });
afterEach(async () => { await f.close(); });

const items = (body: { items: ConsumerItem[] }) => body.items.map(item => consumerItemSchema.parse(item));
const titles = (body: { items: ConsumerItem[] }) => items(body).map(item => item.title);

describe("service library reads", () => {
  it("requires the service key and a known participant", async () => {
    expect((await f.call("POST", "search", {}, { authorization: undefined })).json())
      .toEqual({ error: { code: "consumer_token", message: expect.any(String) } });
    expect((await f.call("POST", "search", {}, { authorization: "Bearer wrong" })).statusCode).toBe(401);
    const noSubject = await f.call("POST", "search", {}, { "x-kaname-subject": undefined });
    expect([noSubject.statusCode, noSubject.json().error.code]).toEqual([403, "consumer_subject"]);
    expect((await f.call("POST", "search", {}, { "x-kaname-subject": "nobody" })).statusCode).toBe(403);
    const ok = await f.call("GET", "capabilities", undefined, { "x-kaname-subject": undefined });
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toMatchObject({
      consumer: { id: "douga", title: "Douga" }, tagGroups: ["source", "artist", "genre", "mood", "extra"],
      limits: { search: 200, items: 200, uses: 5000, refs: 5000 }, signedUrlMaxSeconds: 86400,
    });
    expect(ok.json().filters).toEqual(expect.arrayContaining(["query", "tagIds", "tagId", "performanceFilter", "kind"]));
  });

  it("searches with the MCP filters and pages by cursor", async () => {
    const all = await f.call("POST", "search", { sort: "title-asc" });
    expect(all.headers["cache-control"]).toBe("no-store");
    expect(titles(all.json())).toEqual(["aLIEz", "Clip", "Plain"]);
    expect(titles((await f.call("POST", "search", { tagId: f.tags.aldnoah.id })).json())).toEqual(["aLIEz"]);
    expect(titles((await f.call("POST", "search", { tagIds: [f.tags.a1.id] })).json())).toEqual(["aLIEz"]);
    expect(titles((await f.call("POST", "search", { performanceFilter: "female" })).json())).toEqual(["aLIEz"]);
    expect(titles((await f.call("POST", "search", { kind: "video" })).json())).toEqual(["Clip"]);
    const first = (await f.call("POST", "search", { sort: "title-asc", limit: 2 })).json();
    expect(titles(first)).toEqual(["aLIEz", "Clip"]);
    expect(first.nextCursor).toBe(f.clip.id);
    const second = (await f.call("POST", "search", { sort: "title-asc", limit: 2, cursor: first.nextCursor })).json();
    expect([titles(second), second.nextCursor]).toEqual([["Plain"], null]);
    expect((await f.call("POST", "search", { limit: 201 })).json().error.code).toBe("validation");
  });

  it("describes a record with its tag path, artists, files and artwork", async () => {
    const body = (await f.call("POST", "items", { ids: [f.song.id, f.foreign.id, "nope", f.clip.id] })).json();
    expect(body.missing).toEqual([f.foreign.id, "nope"]);
    const [song, clip] = items(body);
    expect(song).toMatchObject({
      id: f.song.id, title: "aLIEz", kind: "audio", performance: "vocal", voices: ["female"], favorite: false,
      sourcePath: ["Аниме", "A-1 Pictures", "ALDNOAH.ZERO"], artists: ["Sawano Hiroyuki"], extras: ["Опенинг"],
      visual: null, playable: true, artworkPath: `/internal/consumer/v1/items/${f.song.id}/artwork`,
    });
    expect(song.files).toHaveLength(1);
    expect(song.preferred).toEqual(song.files[0]);
    expect(song.preferred).toMatchObject({ sourceId: f.song.sources[0]!.id, mime: "audio/wav", kind: "audio", hasAudio: true });
    expect(song.preferred!.quality).toMatchObject({ class: "lossless" });
    expect(clip).toMatchObject({ kind: "video", artworkPath: null, preferred: { kind: "video", width: 64, height: 48 } });
    expect(song.tags.map(tag => tag.name).sort()).toEqual(["ALDNOAH.ZERO", "Sawano Hiroyuki", "Опенинг"]);
  });

  it("lists active tags and own playlists with their composition", async () => {
    const archived = await f.library.createTag(f.userId, { name: "Old", group: "extra", archived: true });
    const tags = ((await f.call("GET", "tags")).json().tags as unknown[]).map(tag => consumerTagSchema.parse(tag));
    expect(tags.map(tag => tag.name)).toEqual(expect.arrayContaining(["Аниме", "A-1 Pictures", "Опенинг"]));
    expect(tags.find(tag => tag.id === archived.id)).toBeUndefined();
    expect(tags.find(tag => tag.id === f.tags.a1.id)?.parentIds).toEqual([f.tags.anime.id]);
    await f.library.savePlaylist(f.otherUserId, { title: "Bob's", definition: { version: 1, sort: "source", rule: { type: "items", ids: [f.foreign.id] } } });
    const playlists = (await f.call("GET", "playlists")).json().playlists;
    expect(playlists).toEqual([{ id: f.playlist.id, title: "Mix", trackCount: 3, manual: expect.any(Boolean) }]);
    const page = (await f.call("GET", `playlists/${f.playlist.id}/items?offset=1&limit=1`)).json();
    expect(page).toMatchObject({ playlist: { id: f.playlist.id, title: "Mix" }, total: 3, nextOffset: 2 });
    expect(titles(page)).toEqual(["Plain"]);
    expect((await f.call("GET", `playlists/${f.playlist.id}/items?offset=2`)).json().nextOffset).toBeNull();
    const foreign = await f.library.listPlaylists(f.otherUserId);
    const hidden = await f.call("GET", `playlists/${foreign[0]!.id}/items`);
    expect([hidden.statusCode, hidden.json().error.code]).toEqual([404, "playlist_not_found"]);
  });

  it("serves the cover of an own record only", async () => {
    const cover = join(f.root, "cover.png");
    await f.run(["-f", "lavfi", "-i", "color=c=red:s=32x32", "-frames:v", "1", cover]);
    const mp3 = join(f.root, "covered.mp3");
    await f.run(["-f", "lavfi", "-i", "sine=frequency=300:duration=1", "-i", cover, "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-c:v", "copy", "-id3v2_version", "3", "-disposition:v", "attached_pic", mp3]);
    const covered = (await f.library.importLocal(f.userId, mp3, { title: "Covered" })).item;
    const image = await f.call("GET", `items/${covered.id}/artwork?size=thumb`);
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toMatch(/^image\//);
    expect((await f.call("GET", `items/${f.plain.id}/artwork`)).json().error.code).toBe("artwork_not_found");
    expect((await f.call("GET", `items/${f.foreign.id}/artwork`)).json().error.code).toBe("item_not_found");
  });
});
