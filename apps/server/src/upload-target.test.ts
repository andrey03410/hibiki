import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import ffmpeg from "ffmpeg-static";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "./app";
import { testContext, wav } from "./test-utils";

let ctx: Awaited<ReturnType<typeof testContext>>;
let app: Awaited<ReturnType<typeof createApp>>;
let endpoint: string;
const clients: Client[] = [];
beforeEach(async () => {
  ctx = await testContext();
  app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  process.env.PUBLIC_URL = endpoint;
});
afterEach(async () => {
  delete process.env.PUBLIC_URL;
  await Promise.all(clients.splice(0).map(client => client.close()));
  await app.close();
  await ctx.close();
});

async function connect(owner = ctx.userId) {
  const { token } = await app.auth.createToken(owner, "upload-target-test");
  const client = new Client({ name: "upload-target-test", version: "1" });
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
async function localItem(seconds: number) {
  const path = join(ctx.root, `lossy-${seconds}.wav`);
  await writeFile(path, wav(seconds));
  return (await ctx.library.importLocal(ctx.userId, path)).item;
}
async function flac(seconds: number) {
  const input = join(ctx.root, `master-${seconds}.wav`);
  const output = join(ctx.root, `master-${seconds}.flac`);
  await writeFile(input, wav(seconds));
  execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", input, "-af", "volume=0.5", "-c:a", "flac", output]);
  return readFile(output);
}
async function post(url: string, bytes: Buffer, name: string) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)]), name);
  const response = await fetch(url, { method: "POST", body: form });
  return { status: response.status, body: await response.json() };
}

it("uploads FLAC files straight into existing cards and retires the previous files", async () => {
  const first = await localItem(1);
  const second = await localItem(2);
  const oldFiles = await ctx.db.mediaFile.findMany({ where: { ownerId: ctx.userId } });
  await ctx.db.item.update({ where: { id: first.id }, data: { title: "My title", favorite: true } });
  const call = await connect();
  const begun = await call("media_upload_begin", {
    operationId: "flac-pass",
    files: [
      { itemId: first.id, name: "one.flac", retirePrevious: true },
      { itemId: second.id, name: "two.flac", retirePrevious: true },
    ],
  });
  expect(begun.uploads).toHaveLength(2);
  for (const [index, upload] of begun.uploads.entries()) {
    const response = await post(upload.uploadUrl, await flac(index + 1), upload.name);
    expect(response.status).toBe(200);
    expect(response.body.items[0].id).toBe(upload.itemId);
  }
  const status = await call("media_upload_status", { operationId: "flac-pass" });
  expect(status).toMatchObject({ total: 2, applied: 2, failed: 0, pending: 0 });
  expect(await ctx.db.item.count({ where: { ownerId: ctx.userId } })).toBe(2);
  for (const item of [first, second]) {
    const card = await ctx.library.getItem(ctx.userId, item.id, true);
    expect(card.sources).toHaveLength(1);
    expect(card.preferredSourceId).toBe(card.sources[0].id);
    expect(card.sources[0].quality?.audio?.codec).toBe("flac");
  }
  const card = await ctx.db.item.findUniqueOrThrow({ where: { id: first.id } });
  expect(card).toMatchObject({ title: "My title", favorite: true });
  expect(await ctx.db.mediaFile.count({ where: { id: { in: oldFiles.map(file => file.id) } } })).toBe(0);

  const repeated = await call("media_upload_begin", {
    operationId: "flac-pass", files: [{ itemId: first.id }, { itemId: second.id }],
  });
  expect(repeated.uploads.map((upload: { state: string; uploadUrl?: string }) => [upload.state, upload.uploadUrl]))
    .toEqual([["applied", undefined], ["applied", undefined]]);
});

it("keeps the current preferred source and older files unless asked", async () => {
  const item = await localItem(1);
  const call = await connect();
  const begun = await call("media_upload_begin", { files: [{ itemId: item.id, makePreferred: false }] });
  await post(begun.uploads[0].uploadUrl, await flac(1), "alt.flac");
  const card = await ctx.library.getItem(ctx.userId, item.id, true);
  expect(card.sources).toHaveLength(2);
  expect(card.preferredSourceId).toBe(item.preferredSourceId);
});

it("refuses foreign cards before issuing links and reports failed uploads", async () => {
  const theirs = await ctx.db.item.create({
    data: { id: "theirs", ownerId: ctx.otherUserId, kind: "audio", title: "x", originalTitle: "x" },
  });
  const call = await connect();
  expect(await call("media_upload_begin", { files: [{ itemId: theirs.id }] }))
    .toMatchObject({ error: { code: "item_not_found" } });
  const item = await localItem(1);
  expect(await call("media_upload_begin", { files: [{ itemId: item.id }, { itemId: item.id }] }))
    .toMatchObject({ error: { code: "duplicate_item" } });
  const begun = await call("media_upload_begin", { operationId: "broken", files: [{ itemId: item.id }] });
  const response = await post(begun.uploads[0].uploadUrl, Buffer.from("not media"), "bad.flac");
  expect(response.status).toBeGreaterThanOrEqual(400);
  const status = await call("media_upload_status", { operationId: "broken" });
  expect(status).toMatchObject({ failed: 1, applied: 0 });
  expect(status.files[0].error.code).toBe("unplayable_upload");
  const card = await ctx.library.getItem(ctx.userId, item.id, true);
  expect(card.sources).toHaveLength(1);
  expect(card.preferredSourceId).toBe(item.preferredSourceId);
  expect(await ctx.db.mediaFile.count({ where: { ownerId: ctx.userId } })).toBe(1);
  const { readdir } = await import("node:fs/promises");
  const stored = await readdir(join(ctx.root, "media", ctx.userId), { recursive: true }).catch(() => []);
  expect(stored.filter(name => /\.[a-z0-9]+$/i.test(String(name)))).toHaveLength(1);
});

it("applies the first file of a target link and ignores extra parts without reporting failure", async () => {
  const item = await localItem(1);
  const call = await connect();
  const begun = await call("media_upload_begin", { operationId: "extra", files: [{ itemId: item.id, retirePrevious: true }] });
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(await flac(1))]), "one.flac");
  form.append("file", new Blob([new Uint8Array(await flac(2))]), "two.flac");
  const response = await fetch(begun.uploads[0].uploadUrl, { method: "POST", body: form });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ignoredFiles: 1 });
  expect(await call("media_upload_status", { operationId: "extra" })).toMatchObject({ applied: 1, failed: 0 });
  const card = await ctx.library.getItem(ctx.userId, item.id, true);
  expect(card.sources).toHaveLength(1);
  expect(card.sources[0].quality?.audio?.codec).toBe("flac");
});
