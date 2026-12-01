import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { testContext, wav } from "./test-utils";
import { downloadYoutube } from "./youtube";

vi.mock("./youtube", async (original) => ({
  ...(await original<typeof import("./youtube")>()),
  downloadYoutube: vi.fn(),
}));

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let endpoint: string;
const clients: Client[] = [];
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  vi.mocked(downloadYoutube).mockReset().mockImplementation(async (externalId, _mode, directory) => {
    if (externalId === "brokenvideo") throw new Error("video gone");
    await mkdir(directory, { recursive: true });
    const path = join(directory, externalId + ".wav");
    await writeFile(path, wav(1 + externalId.length % 3));
    return path;
  });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await app.close();
  await ctx.close();
});

async function connect() {
  const { token } = await app.auth.createToken(ctx.userId, "batch-test");
  const client = new Client({ name: "batch-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint), {
    requestInit: { headers: { authorization: "Bearer " + token } },
  }));
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse((result.content as { text: string }[])[0].text);
    return result.isError ? { error: body.error } : body;
  };
}
const youtube = async (externalId: string) =>
  (await ctx.library.upsertYoutube(ctx.userId, { externalId, title: externalId, duration: 2, available: true })).item;

it("downloads many YouTube items as one batch with a report per item and retries only failures", async () => {
  const items = await Promise.all(["aaaaaaaaaaa", "bbbbbbbbbbb", "brokenvideo"].map(youtube));
  const call = await connect();
  const batch = await call("media_download", { itemIds: items.map(item => item.id), mode: "audio", operationId: "op-1" });
  expect(batch).toMatchObject({ kind: "batch", jobKind: "youtube-download", total: 3, state: "queued", rejected: [] });
  expect(batch.id).toMatch(/^batch-/);
  const again = await call("media_download", { itemIds: items.map(item => item.id), mode: "audio", operationId: "op-1" });
  expect(again).toMatchObject({ id: batch.id, total: 3, repeated: true });
  expect(await ctx.db.job.count()).toBe(3);

  while (await app.jobs.runOnce());
  const done = await call("job_get", { jobId: batch.id, waitMs: 2000 });
  expect(done).toMatchObject({ state: "failed", done: 2, failed: 1, pending: 0 });
  const failed = done.items.find((entry: { itemId: string }) => entry.itemId === items[2]!.id);
  expect(failed.error).toContain("video gone");
  for (const item of items.slice(0, 2)) {
    const card = await ctx.library.getItem(ctx.userId, item.id);
    expect(card.sources.some(source => source.provider === "local")).toBe(true);
  }
  vi.mocked(downloadYoutube).mockImplementationOnce(async (_id, _mode, directory) => {
    await mkdir(directory, { recursive: true });
    const path = join(directory, "fixed.wav");
    await writeFile(path, wav(2));
    return path;
  });
  const retried = await call("job_retry", { jobId: batch.id });
  expect(retried).toMatchObject({ pending: 1, done: 2 });
  while (await app.jobs.runOnce());
  expect(await call("job_get", { jobId: batch.id })).toMatchObject({ state: "done", done: 3 });
});

it("reports rejected items without failing the rest and reads several jobs at once", async () => {
  const good = await youtube("ccccccccccc");
  const local = join(ctx.root, "plain.wav");
  await writeFile(local, wav(1));
  const plain = (await ctx.library.importLocal(ctx.userId, local)).item;
  const call = await connect();
  const batch = await call("media_download", { itemIds: [good.id, plain.id, "missing"] });
  expect(batch.total).toBe(1);
  expect(batch.rejected.map((entry: { itemId: string }) => entry.itemId).sort()).toEqual(["missing", plain.id].sort());
  const cancelled = await call("job_cancel", { jobId: batch.id });
  expect(cancelled).toMatchObject({ state: "cancelled", cancelled: 1 });
  const many = await call("job_get", { jobIds: [batch.id, batch.items[0].jobId] });
  expect(many.jobs.map((job: { state: string }) => job.state)).toEqual(["cancelled", "cancelled"]);
  expect(await call("job_get", { jobId: "batch-unknown" })).toMatchObject({ error: { code: "job_not_found" } });
});

it("switches several cards to own local files in one transaction", async () => {
  const paths = await Promise.all([1, 2, 3].map(async seconds => {
    const path = join(ctx.root, `f${seconds}.wav`);
    await writeFile(path, wav(seconds));
    return path;
  }));
  const [a, b, donor] = await Promise.all(paths.map(path => ctx.library.importLocal(ctx.userId, path)));
  const call = await connect();
  const refused = await call("media_replace_sources", { changes: [
    { itemId: a!.item.id, sourceId: donor!.item.sources[0]!.id },
    { itemId: b!.item.id, sourceId: "no-such-source" },
  ] });
  expect(refused.remote.rejected[0].itemId).toBe(b!.item.id);
  const switched = await call("media_replace_sources", { changes: [
    { itemId: a!.item.id, sourceId: donor!.item.sources[0]!.id },
    { itemId: b!.item.id, sourceId: donor!.item.sources[0]!.id },
  ] });
  expect(switched.applied.map((entry: { status: string }) => entry.status)).toEqual(["applied", "applied"]);
  for (const item of [a!.item, b!.item]) {
    const card = await ctx.library.getItem(ctx.userId, item.id);
    expect(card.duration).toBe(donor!.item.duration);
  }
});
