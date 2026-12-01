import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "./app";
import { testContext } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let endpoint: string;
const clients: Client[] = [];
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await app.close();
  await ctx.close();
});
async function connect(owner = ctx.userId) {
  const { token } = await app.auth.createToken(owner, "parity-test");
  const client = new Client({ name: "parity-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint), {
    requestInit: { headers: { authorization: "Bearer " + token } },
  }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse((result.content as { text: string }[])[0].text);
    return result.isError ? { error: body.error } : body;
  };
}
const item = (id: string, ownerId = ctx.userId) =>
  ctx.db.item.create({ data: { id, ownerId, kind: "audio", title: id, originalTitle: id } });

it("marks favorites, edits tags by difference and deletes items in batches", async () => {
  for (const id of ["a", "b", "c"]) await item(id);
  const call = await connect();
  const tag = await call("tag_save", { name: "OST" });
  const updated = await call("media_update_many", { changes: [
    { id: "a", favorite: true, addTagIds: [tag.id] },
    { id: "b", favorite: true, addTagIds: [tag.id] },
  ] });
  expect(updated).toMatchObject({ updated: 2 });
  expect(updated.items[0]).toHaveProperty("title");
  const favorites = await call("media_list", { favoriteOnly: true, view: "summary" });
  expect(favorites.items.map((entry: { id: string }) => entry.id).sort()).toEqual(["a", "b"]);
  const read = await call("media_get", { itemIds: ["a", "c", "missing"] });
  expect(read.items.map((entry: { id: string }) => entry.id).sort()).toEqual(["a", "c"]);
  expect(read.missing).toEqual(["missing"]);
  expect(await call("media_delete_many", { itemIds: ["b", "c"], confirm: true })).toEqual({ deleted: 2 });
  expect(await ctx.db.item.count()).toBe(1);
});

it("edits a playlist point by point with a revision check", async () => {
  for (const id of ["a", "b", "c", "d"]) await item(id);
  const call = await connect();
  const saved = await call("playlist_save", {
    title: "Road", definition: { version: 1, sort: "source", manualOrder: ["a", "b"], rule: { type: "items", ids: ["a", "b"] } },
  });
  const added = await call("playlist_edit_items", { playlistId: saved.id, expectedRevision: saved.revision, add: ["c"], after: "a" });
  expect(added.definition.manualOrder).toEqual(["a", "c", "b"]);
  expect(await call("playlist_edit_items", { playlistId: saved.id, expectedRevision: saved.revision, add: ["d"] }))
    .toMatchObject({ error: { code: "playlist_changed" } });
  const excluded = await call("playlist_edit_items", { playlistId: saved.id, expectedRevision: added.revision, exclude: ["b"], add: ["d"] });
  expect(excluded.definition.rule.type).toBe("difference");
  const explained = await call("playlist_explain", { playlistId: saved.id, itemId: "b" });
  expect(explained.included).toBe(false);
  const ordered = await call("playlist_get", { playlistId: saved.id });
  expect(ordered.resolved.items.map((entry: { id: string }) => entry.id)).toEqual(["a", "c", "d"]);
  expect(await call("playlist_edit_items", { playlistId: saved.id, expectedRevision: excluded.revision, add: ["nope"] }))
    .toMatchObject({ error: { code: "item_not_found" } });
});

it("reads and writes personal notes and history, including history rules", async () => {
  await item("a");
  const call = await connect();
  expect(await call("note_set", { type: "item", targetId: "a", text: "from the agent" })).toEqual({ text: "from the agent" });
  expect((await call("notes_list")).item).toEqual({ a: "from the agent" });
  expect(await call("note_set", { type: "item", targetId: "foreign", text: "x" })).toMatchObject({ error: { code: "not_found" } });
  expect(await call("history_summary")).toBeTypeOf("object");
  expect(await call("history_summary", { itemId: "a" })).toHaveProperty("summary");
  expect(await call("history_attempts", { limit: 5 })).toMatchObject({ attempts: [], nextCursor: null });
  expect(await call("history_preference")).toHaveProperty("enabled", true);
  expect(await call("history_cleanup_preview", { context: true })).toEqual({ periods: [] });
  expect(await call("history_reset", { confirm: true })).toEqual({ ok: true });
  const rule = await call("playlist_save", {
    title: "Not yet heard", definition: { version: 1, sort: "source", rule: { type: "history", condition: "never-started" } },
  });
  expect(rule.id).toBeTruthy();
  const edited = await call("playlist_edit_items", { playlistId: rule.id, expectedRevision: rule.revision, exclude: ["a"] });
  expect(edited.definition.rule.type).toBe("difference");
});

it("reviews proposed replacements, sync preferences, classification and saved shares", async () => {
  await item("a");
  const call = await connect();
  const proposal = await call("media_propose_replacement", {
    itemId: "a", url: "https://www.youtube.com/watch?v=abcdefghijk", reason: "Full version",
  });
  const listed = await call("media_proposals_list", {});
  expect(listed.proposals.map((row: { id: string }) => row.id)).toEqual([proposal.id]);
  expect(await call("media_proposal_decline", { itemId: "a", proposalId: proposal.id })).toEqual({ ok: true });
  expect((await call("media_proposals_list", { itemId: "a" })).proposals).toEqual([]);
  expect(await call("youtube_sync_preference", { mode: "review" })).toEqual({ mode: "review" });
  expect(await call("youtube_sync_preference")).toEqual({ mode: "review" });
  expect(await call("youtube_notices")).toEqual({ notices: [] });
  expect(await call("classification_latest")).toEqual({ batch: null });
  expect(await call("shared_playlist_remove", { id: "unknown" })).toHaveProperty("error");
  const other = await connect(ctx.otherUserId);
  expect(await other("media_proposals_list", { itemId: "a" })).toMatchObject({ error: { code: "item_not_found" } });
});
