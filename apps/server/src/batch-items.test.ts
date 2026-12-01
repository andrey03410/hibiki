import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testContext, wav } from "./test-utils";

describe("batch item operations", () => {
  let ctx: Awaited<ReturnType<typeof testContext>>;
  beforeEach(async () => {
    ctx = await testContext();
  });
  afterEach(async () => {
    await ctx.close();
  });
  const item = (id: string, ownerId = ctx.userId) =>
    ctx.db.item.create({ data: { id, ownerId, kind: "audio", title: id, originalTitle: id } });

  it("deletes several items in one call without a library snapshot and frees their files", async () => {
    const file = join(ctx.root, "tone.wav");
    await writeFile(file, wav());
    const imported = await ctx.library.importLocal(ctx.userId, file);
    await item("b");
    await item("c");
    const snapshot = vi.spyOn(ctx.library as never, "snapshotWith" as never);
    const result = await ctx.library.deleteItems(ctx.userId, [imported.item.id, "b", "c"]);
    expect(result).toEqual({ deleted: 3 });
    expect(snapshot).not.toHaveBeenCalled();
    expect(await ctx.db.item.count({ where: { ownerId: ctx.userId } })).toBe(0);
    expect(await ctx.db.mediaFile.count({ where: { ownerId: ctx.userId } })).toBe(0);
  });

  it("refuses the whole batch when one item is referenced by a playlist rule", async () => {
    await item("a");
    await item("b");
    await ctx.library.savePlaylist(ctx.userId, {
      title: "Uses b", definition: { version: 1, sort: "source", rule: { type: "items", ids: ["b"] } },
    });
    await expect(ctx.library.deleteItems(ctx.userId, ["a", "b"])).rejects.toMatchObject({ code: "item_in_use" });
    expect(await ctx.db.item.count({ where: { ownerId: ctx.userId } })).toBe(2);
  });

  it("removes deleted items from the manual order of playlists", async () => {
    await item("a");
    await item("b");
    await ctx.library.savePlaylist(ctx.userId, {
      title: "Order", definition: { version: 1, sort: "source", manualOrder: ["a", "b"], rule: { type: "filter", local: false } },
    });
    await ctx.library.deleteItems(ctx.userId, ["a"]);
    const row = await ctx.db.playlist.findFirstOrThrow({ where: { ownerId: ctx.userId } });
    expect(JSON.parse(row.definitionJson).manualOrder).toEqual(["b"]);
  });

  it("refuses to delete an item mentioned by a playlist it cannot read", async () => {
    await item("a");
    await item("b");
    await ctx.db.playlist.create({ data: {
      id: "broken", ownerId: ctx.userId, title: "Old schema", definitionJson: JSON.stringify({ version: 0, items: ["a"] }),
    } });
    await expect(ctx.library.deleteItems(ctx.userId, ["a"])).rejects.toMatchObject({ code: "item_in_use" });
    expect(await ctx.library.deleteItems(ctx.userId, ["b"])).toEqual({ deleted: 1 });
  });

  it("saves a playlist only when the expected revision is still current", async () => {
    await item("a");
    const saved = await ctx.library.savePlaylist(ctx.userId, {
      title: "Rev", definition: { version: 1, sort: "source", rule: { type: "items", ids: ["a"] } },
    });
    const input = { title: "Rev", definition: { version: 1 as const, sort: "source" as const, rule: { type: "items" as const, ids: [] } } };
    await ctx.library.savePlaylist(ctx.userId, { ...input, title: "Site" }, saved.id, true);
    await expect(ctx.library.savePlaylist(ctx.userId, input, saved.id, false, saved.revision))
      .rejects.toMatchObject({ code: "playlist_changed" });
    expect((await ctx.library.getPlaylist(ctx.userId, saved.id)).title).toBe("Site");
  });

  it("does not delete foreign or unknown items", async () => {
    await item("mine");
    await item("theirs", ctx.otherUserId);
    await expect(ctx.library.deleteItems(ctx.userId, ["mine", "theirs"])).rejects.toMatchObject({ code: "item_not_found" });
    expect(await ctx.db.item.count()).toBe(2);
  });

  it("marks favorites and adds or removes tags without replacing the rest", async () => {
    await item("a");
    await item("b");
    const ost = await ctx.library.createTag(ctx.userId, { name: "OST" });
    const unsorted = await ctx.library.createTag(ctx.userId, { name: "unsorted" });
    const keep = await ctx.library.createTag(ctx.userId, { name: "keep" });
    await ctx.library.updateItems(ctx.userId, [
      { id: "a", tagIds: [unsorted.id, keep.id] },
      { id: "b", tagIds: [unsorted.id] },
    ]);
    const ids = await ctx.library.updateItems(ctx.userId, [
      { id: "a", addTagIds: [ost.id], removeTagIds: [unsorted.id], favorite: true },
      { id: "b", addTagIds: [ost.id], removeTagIds: [unsorted.id] },
    ], undefined, false);
    expect(ids).toEqual(["a", "b"]);
    const links = await ctx.db.itemTag.findMany({ orderBy: [{ itemId: "asc" }, { tagId: "asc" }] });
    expect(links.filter(link => link.itemId === "a").map(link => link.tagId).sort())
      .toEqual([ost.id, keep.id].sort());
    expect(links.filter(link => link.itemId === "b").map(link => link.tagId)).toEqual([ost.id]);
    expect((await ctx.db.item.findUniqueOrThrow({ where: { id: "a" } })).favorite).toBe(true);
    expect((await ctx.db.item.findUniqueOrThrow({ where: { id: "b" } })).favorite).toBe(false);
  });

  it("rolls back the batch on an unknown tag and rejects ambiguous patches", async () => {
    await item("a");
    await item("b");
    await expect(ctx.library.updateItems(ctx.userId, [
      { id: "a", favorite: true },
      { id: "b", addTagIds: ["nope"] },
    ])).rejects.toMatchObject({ code: "tag_not_found" });
    expect((await ctx.db.item.findUniqueOrThrow({ where: { id: "a" } })).favorite).toBe(false);
    await expect(ctx.library.updateItems(ctx.userId, [{ id: "a", tagIds: [], addTagIds: [] }]))
      .rejects.toMatchObject({ code: "tag_patch" });
    await expect(ctx.library.updateItems(ctx.userId, [{ id: "a" }, { id: "a" }]))
      .rejects.toMatchObject({ code: "duplicate_item" });
  });
});
