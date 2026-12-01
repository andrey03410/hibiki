import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { proposeReplacement } from "./replacement";
import { wav } from "./test-utils";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
let client: Client;
beforeEach(async () => {
  f = await consumerFixture();
  const url = await f.app.listen({ host: "127.0.0.1", port: 0 });
  const { token } = await f.app.auth.createToken(f.userId, "external-use-test");
  client = new Client({ name: "external-use-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: "Bearer " + token } } }));
});
afterEach(async () => {
  await client.close();
  await f.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const body = JSON.parse((result.content as { text: string }[])[0]!.text);
  return result.isError ? { isError: true, ...body } : body;
}
const use = (uses: unknown[], projectId = "p1") => f.call("PUT", `projects/${projectId}/uses`, {
  title: "Топ Umineko", url: "https://douga.example/p/" + projectId, state: "published", uses,
});

it("refuses changes of used records with the list and carries them out with one acknowledgement", async () => {
  await use([{ itemId: f.song.id, fileId: f.song.sources[0]!.fileId }, { itemId: f.clip.id }]);
  const refused = await call("media_delete_many", { itemIds: [f.song.id, f.plain.id, f.clip.id], confirm: true });
  expect(refused).toMatchObject({ isError: true, error: { code: "external_use", details: { items: expect.any(Array) } } });
  expect(refused.error.details.items.map((item: { itemId: string }) => item.itemId).sort()).toEqual([f.song.id, f.clip.id].sort());
  expect(refused.error.details.items[0].uses[0]).toEqual({
    consumer: "douga", consumerTitle: "Douga", projectId: "p1", projectTitle: "Топ Umineko",
    url: "https://douga.example/p/p1", state: "published",
    ...(refused.error.details.items[0].itemId === f.song.id && { fileIds: [f.song.sources[0]!.fileId] }),
  });
  expect(await f.db.item.count({ where: { ownerId: f.userId } })).toBe(3);
  const extra = join(f.root, "extra.wav");
  await writeFile(extra, wav(7));
  await f.library.importLocal(f.userId, extra, { itemId: f.song.id });

  for (const [name, args] of [
    ["media_delete", { itemId: f.song.id }],
    ["media_delete_sources", { sources: [{ itemId: f.song.id, sourceId: f.song.sources[0]!.id }], confirm: true }],
    ["media_replace_source", { itemId: f.song.id, sourceId: f.plain.sources[0]!.id }],
    ["media_replace_sources", { changes: [{ itemId: f.song.id, sourceId: f.plain.sources[0]!.id }] }],
    ["media_set_visual", { itemId: f.song.id, expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id }],
    ["media_set_visual", { items: [{ itemId: f.song.id, expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id }] }],
    ["media_visual_upload_begin", { itemId: f.song.id, expectedRevision: 0 }],
    ["media_upload_begin", { files: [{ itemId: f.song.id }] }],
  ] as const) {
    const result = await call(name, args);
    expect([name, result.error?.code]).toEqual([name, "external_use"]);
  }
  // Choosing the source that already plays changes nothing, so nothing is asked.
  const playing = (await f.db.item.findUniqueOrThrow({ where: { id: f.clip.id } })).preferredSourceId
    ?? (await call("media_replace_source", { itemId: f.clip.id, sourceId: f.clip.sources[0]!.id, acknowledgeExternalUse: true })).sourceId;
  expect(await call("media_replace_sources", { changes: [{ itemId: f.clip.id, sourceId: playing }] }))
    .toMatchObject({ applied: [{ itemId: f.clip.id, sourceId: playing }] });
  const proposal = await proposeReplacement(f.db, f.userId, f.song.id, "https://youtu.be/dQw4w9WgXcQ", "Полная версия");
  expect((await call("media_proposal_apply", { itemId: f.song.id, proposalId: proposal.id })).error.code).toBe("external_use");
  // Keeping the old file next to a new one does not change what the service plays.
  expect((await call("media_upload_begin", { files: [{ itemId: f.song.id, makePreferred: false }] })).uploads).toHaveLength(1);
  const links = await call("media_upload_begin", { files: [{ itemId: f.song.id }], acknowledgeExternalUse: true, operationId: "ack" });
  expect(links.uploads[0].uploadUrl).toMatch(/\/api\/uploads\//);

  expect(await call("media_replace_source", { itemId: f.song.id, sourceId: f.plain.sources[0]!.id, acknowledgeExternalUse: true }))
    .toMatchObject({ status: "applied" });
  const visual = await call("media_set_visual", {
    itemId: f.song.id, expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id, acknowledgeExternalUse: true,
  });
  expect(visual.jobId).toBeTruthy();
  await f.app.jobs.runOnce();
  expect((await call("media_clear_visual", { itemId: f.song.id, expectedRevision: 1 })).error.code).toBe("external_use");
  expect(await call("media_clear_visual", { itemId: f.song.id, expectedRevision: 1, acknowledgeExternalUse: true }))
    .toMatchObject({ revision: 2 });
  expect(await call("media_delete_many", { itemIds: [f.song.id, f.plain.id, f.clip.id], confirm: true, acknowledgeExternalUse: true }))
    .toEqual({ deleted: 3 });
});

it("shows where records are used in reads and in external_uses_list", async () => {
  await use([{ itemId: f.song.id, fileId: f.song.sources[0]!.fileId }]);
  await use([{ itemId: f.song.id }, { itemId: f.plain.id }], "p2");
  const item = await call("media_get", { itemId: f.song.id });
  expect(item.externalUses.map((entry: { projectId: string }) => entry.projectId).sort()).toEqual(["p1", "p2"]);
  expect(item.sources[0].externalUse).toBe(true);
  const listed = await call("media_list", { view: "full", sort: "title-asc" });
  const byTitle = Object.fromEntries(listed.items.map((entry: { title: string; externalUses?: unknown[] }) => [entry.title, entry.externalUses?.length ?? 0]));
  expect(byTitle).toEqual({ aLIEz: 2, Plain: 1, Clip: 0 });
  const summary = await call("media_list", { view: "summary" });
  expect(summary.items[0].externalUses).toBeUndefined();

  const all = await call("external_uses_list", {});
  expect(all.items.map((entry: { itemId: string }) => entry.itemId).sort()).toEqual([f.song.id, f.plain.id].sort());
  const song = all.items.find((entry: { itemId: string }) => entry.itemId === f.song.id);
  expect(song).toMatchObject({ title: "aLIEz", fileIds: [f.song.sources[0]!.fileId], visualTrackIds: [] });
  expect((await call("external_uses_list", { itemIds: [f.plain.id] })).items.map((entry: { itemId: string }) => entry.itemId)).toEqual([f.plain.id]);
  expect((await call("external_uses_list", { consumer: "other" })).items).toEqual([]);
  const capabilities = await call("capabilities", { includeCatalog: false });
  expect(capabilities.externalUses).toMatch(/acknowledgeExternalUse/);
});
