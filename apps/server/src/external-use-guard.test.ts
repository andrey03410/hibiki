import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { copyFile, writeFile } from "node:fs/promises";
import { wav } from "./test-utils";
import { applyLocalSources, replaceSource } from "./source-selection";
import { attachUploadToItem } from "./upload-targets";
import { reserve } from "./kaname";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
let cookies: { hibiki_session: string };
beforeEach(async () => {
  f = await consumerFixture();
  cookies = { hibiki_session: await f.app.auth.createSession(f.userId) };
});
afterEach(async () => { await f.close(); });

const use = (uses: unknown[], projectId = "p1", state = "published") => f.call("PUT", `projects/${projectId}/uses`, {
  title: "Пикер цундере", url: "https://douga.example/p/" + projectId, state, uses,
});
const site = (method: "DELETE" | "POST" | "PUT", url: string, payload?: object) =>
  f.app.inject({ method, url: "/api" + url, cookies, ...(payload && { payload }) });
const refusal = (response: { statusCode: number; json(): any }) => {
  expect(response.statusCode).toBe(409);
  expect(response.json().error.code).toBe("external_use");
  return response.json().error.details.items as Array<{ itemId: string; title: string; uses: any[] }>;
};
async function wavFile(name: string, seconds: number) {
  const path = join(f.root, name);
  await writeFile(path, wav(seconds));
  return path;
}
/** The song gets a second local file that plays; the first one is what Douga uses. */
async function upgraded() {
  const known = new Set(f.song.sources.map(source => source.id));
  const added = (await f.library.importLocal(f.userId, await wavFile("better.wav", 3), { itemId: f.song.id })).item
    .sources.find(source => !known.has(source.id))!;
  return { old: f.song.sources[0]!, added };
}

describe("warning before changes of used records", () => {
  it("refuses to delete a used record without acknowledgement and deletes it with one", async () => {
    await use([{ itemId: f.song.id, fileId: f.song.sources[0]!.fileId }]);
    await use([{ itemId: f.song.id }], "p0", "draft");
    const items = refusal(await site("DELETE", `/items/${f.song.id}`));
    expect(items).toEqual([{ itemId: f.song.id, title: "aLIEz", uses: [
      { consumer: "douga", consumerTitle: "Douga", projectId: "p1", projectTitle: "Пикер цундере", url: "https://douga.example/p/p1", state: "published", fileIds: [f.song.sources[0]!.fileId] },
      { consumer: "douga", consumerTitle: "Douga", projectId: "p0", projectTitle: "Пикер цундере", url: "https://douga.example/p/p0", state: "draft" },
    ] }]);
    expect(await f.db.item.count({ where: { id: f.song.id } })).toBe(1);
    expect((await site("DELETE", `/items/${f.plain.id}`)).statusCode).toBe(200);
    expect((await site("DELETE", `/items/${f.song.id}?acknowledgeExternalUse=1`)).statusCode).toBe(200);
    expect(await f.db.item.count({ where: { id: f.song.id } })).toBe(0);
    expect(await f.db.externalUse.count()).toBe(0);
    await use([{ itemId: f.clip.id }]);
    await expect(f.library.deleteItems(f.userId, [f.clip.id])).rejects.toMatchObject({ code: "external_use" });
    await f.library.deleteItems(f.userId, [f.clip.id], { acknowledgeExternalUse: true });
  });

  it("warns before deleting exactly the file a service uses", async () => {
    const { old, added } = await upgraded();
    await replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: added.id });
    await use([{ itemId: f.song.id, fileId: old.fileId }]);
    refusal(await site("DELETE", `/items/${f.song.id}/sources/${old.id}`));
    expect(await f.db.source.count({ where: { id: old.id } })).toBe(1);
    const ok = await site("DELETE", `/items/${f.song.id}/sources/${old.id}?acknowledgeExternalUse=1`);
    expect(ok.statusCode).toBe(200);
    expect(await f.db.mediaFile.count({ where: { id: old.fileId } })).toBe(0);
    await use([{ itemId: f.song.id }]);
    const another = (await f.library.importLocal(f.userId, await wavFile("third.wav", 4), { itemId: f.song.id })).item
      .sources.find(source => source.id !== added.id)!;
    expect((await site("DELETE", `/items/${f.song.id}/sources/${another.id}`)).statusCode).toBe(200);
  });

  it("warns before a new main source and keeps the old file as a source", async () => {
    const { old, added } = await upgraded();
    await use([{ itemId: f.song.id, fileId: old.fileId }]);
    const before = (await f.db.item.findUniqueOrThrow({ where: { id: f.song.id } })).preferredSourceId;
    await expect(replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: added.id }))
      .rejects.toMatchObject({ code: "external_use", details: { items: [{ itemId: f.song.id }] } });
    await expect(applyLocalSources(f.db, f.root, f.userId, [{ itemId: f.song.id, sourceId: added.id }]))
      .rejects.toMatchObject({ code: "external_use" });
    expect((await f.db.item.findUniqueOrThrow({ where: { id: f.song.id } })).preferredSourceId).toBe(before);
    await replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: added.id, acknowledgeExternalUse: true });
    await applyLocalSources(f.db, f.root, f.userId, [{ itemId: f.song.id, sourceId: old.id }], true);
    expect((await f.db.item.findUniqueOrThrow({ where: { id: f.song.id } })).preferredSourceId).toBe(old.id);
  });

  it("asks only after the change itself is valid and not for a no-op", async () => {
    const only = f.song.sources[0]!;
    await replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: only.id });
    await use([{ itemId: f.song.id, fileId: only.fileId }]);
    const last = await site("DELETE", `/items/${f.song.id}/sources/${only.id}`);
    expect([last.statusCode, last.json().error.code]).toEqual([409, "last_source"]);
    expect((await site("DELETE", `/items/${f.song.id}/sources/nope`)).json().error.code).toBe("source_not_found");
    await expect(replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: "nope" })).rejects.toMatchObject({ code: "source_not_found" });
    await expect(applyLocalSources(f.db, f.root, f.userId, [{ itemId: f.song.id, sourceId: "nope" }])).rejects.toMatchObject({ code: "source_not_found" });
    expect(await replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: only.id })).toMatchObject({ status: "applied", sourceId: only.id });
    expect(await applyLocalSources(f.db, f.root, f.userId, [{ itemId: f.song.id, sourceId: only.id }])).toMatchObject([{ sourceId: only.id }]);
    await site("PUT", `/items/${f.song.id}/visual`, { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id, acknowledgeExternalUse: true });
    await expect(replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: f.plain.sources[0]!.id }))
      .rejects.toMatchObject({ code: "visual_attached" });
    await expect(applyLocalSources(f.db, f.root, f.userId, [{ itemId: f.song.id, sourceId: f.plain.sources[0]!.id }]))
      .rejects.toMatchObject({ code: "visual_attached" });
    await expect(replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: f.plain.sources[0]!.id, clearVisualRevision: 1 }))
      .rejects.toMatchObject({ code: "external_use" });
  });

  it("asks before confirming a proposed file and leaves the proposal pending", async () => {
    await use([{ itemId: f.song.id, fileId: f.song.sources[0]!.fileId }]);
    const staged = await f.app.inject({
      method: "POST", url: `/api/items/${f.song.id}/replacements/preview`, cookies,
      headers: { "content-type": "multipart/form-data; boundary=hibiki" },
      payload: Buffer.concat([
        Buffer.from(`--hibiki\r\nContent-Disposition: form-data; name="file"; filename="full.wav"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        wav(4), Buffer.from("\r\n--hibiki--\r\n"),
      ]),
    });
    const proposal = staged.json().proposal.id;
    const confirm = `/items/${f.song.id}/replacements/${proposal}/confirm`;
    refusal(await site("POST", confirm, {}));
    expect((await f.db.sourceProposal.findUniqueOrThrow({ where: { id: proposal } })).status).toBe("pending");
    expect((await site("POST", confirm, { acknowledgeExternalUse: true })).statusCode).toBe(200);
    const sources = await f.db.source.findMany({ where: { itemId: f.song.id } });
    expect(sources.map(source => source.fileId)).toContain(f.song.sources[0]!.fileId);
    expect((await f.db.item.findUniqueOrThrow({ where: { id: f.song.id } })).preferredSourceId).not.toBe(f.song.sources[0]!.id);
  });

  it("keeps a used file when an upload into the card retires previous files", async () => {
    const { old, added } = await upgraded();
    await use([{ itemId: f.song.id, fileId: old.fileId }]);
    const upload = async (acknowledgeExternalUse?: boolean) => {
      const path = await wavFile("upload-" + Math.random() + ".wav", 5);
      const hold = await reserve(f.db, f.userId, 0, null);
      const copy = path.replace(/\.wav$/, "-in.wav");
      await copyFile(path, copy);
      return attachUploadToItem(f.db, f.library, f.root, f.userId, copy, hold,
        { itemId: f.song.id, makePreferred: true, retirePrevious: true, acknowledgeExternalUse });
    };
    await expect(upload()).rejects.toMatchObject({ code: "external_use" });
    const result = await upload(true);
    expect(result.retired.kept).toEqual([{ sourceId: old.id, reason: "external_use" }]);
    expect(result.retired.deleted).toBe(1);
    expect(await f.db.source.count({ where: { id: old.id } })).toBe(1);
    expect(await f.db.source.count({ where: { id: added.id } })).toBe(0);
    expect(result.item.preferredSourceId).toBe(result.sourceId);
    expect(result.item.sources.find(source => source.id === old.id)?.externalUse).toBe(true);
  });
});

describe("visual track of a used song", () => {
  async function secondClip() {
    const path = join(f.root, "clip2.mp4");
    await f.run(["-f", "lavfi", "-i", "testsrc=size=64x48:rate=25:d=1", "-f", "lavfi", "-i", "sine=frequency=700:duration=1",
      "-c:v", "libx264", "-c:a", "aac", path]);
    return (await f.library.importLocal(f.userId, path, { title: "Clip 2" })).item;
  }
  const url = () => `/items/${f.song.id}/visual`;
  const revision = async () => (await f.db.item.findUniqueOrThrow({ where: { id: f.song.id } })).visualRevision;

  it("warns before setting or clearing it and keeps a replaced track while a service uses it", async () => {
    await use([{ itemId: f.song.id }]);
    const assign = (visualSourceId: string, ack?: boolean) => site("PUT", url(), {
      expectedRevision: 0, visualSourceId, ...(ack !== undefined && { acknowledgeExternalUse: ack }),
    });
    refusal(await assign(f.clip.sources[0]!.id));
    refusal(await site("POST", url() + "/prepare", { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id }));
    expect((await assign(f.clip.sources[0]!.id, true)).statusCode).toBe(200);
    const first = (await f.db.itemVisual.findUniqueOrThrow({ where: { itemId: f.song.id } })).visualTrackId;
    await use([{ itemId: f.song.id, visualTrackId: first }]);

    const clip2 = await secondClip();
    const prepared = await site("POST", url() + "/prepare",
      { expectedRevision: 1, visualSourceId: clip2.sources[0]!.id, acknowledgeExternalUse: true });
    expect(prepared.statusCode).toBe(200);
    await f.app.jobs.runOnce();
    expect(await revision()).toBe(2);
    expect(await f.db.visualTrack.count({ where: { id: first } })).toBe(1);
    const [ref] = (await f.call("POST", "refs/check", { refs: [{ itemId: f.song.id, visualTrackId: first }] })).json().refs;
    expect(ref.status).toBe("replaced");
    const current = ref.item.visual;
    const path = current.streamIndex === null ? `files/${current.fileId}` : `files/${current.fileId}/stream/${current.streamIndex}`;
    expect((await f.app.inject({ method: "GET", url: f.signedUrl(path) })).statusCode).toBe(200);
    const kept = await f.db.visualTrack.findUniqueOrThrow({ where: { id: first } });
    const keptPath = kept.streamIndex === null ? `files/${kept.fileId}` : `files/${kept.fileId}/stream/${kept.streamIndex}`;
    expect((await f.app.inject({ method: "GET", url: f.signedUrl(keptPath) })).statusCode).toBe(200);

    await use([{ itemId: f.song.id }]);
    expect(await f.db.visualTrack.count({ where: { id: first } })).toBe(0);

    refusal(await site("DELETE", url(), { expectedRevision: 2 }));
    expect((await site("DELETE", url(), { expectedRevision: 2, acknowledgeExternalUse: true })).statusCode).toBe(200);
    expect(await f.db.itemVisual.count()).toBe(0);
  });

  it("frees a kept track when the used song is deleted", async () => {
    await use([{ itemId: f.song.id }]);
    await site("PUT", url(), { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id, acknowledgeExternalUse: true });
    const first = (await f.db.itemVisual.findUniqueOrThrow({ where: { itemId: f.song.id } })).visualTrackId;
    await use([{ itemId: f.song.id, visualTrackId: first }]);
    const clip2 = await secondClip();
    await site("PUT", url(), { expectedRevision: 1, visualSourceId: clip2.sources[0]!.id, acknowledgeExternalUse: true });
    expect(await f.db.visualTrack.count({ where: { id: first } })).toBe(1);
    await f.library.deleteItems(f.userId, [f.song.id], { acknowledgeExternalUse: true });
    expect(await f.db.visualTrack.count()).toBe(0);
  });

  it("warns with the projects of another record that uses the track an explicit change frees", async () => {
    const second = (await f.library.importLocal(f.userId, await wavFile("second.wav", 6), { title: "Second" })).item;
    const assign = (itemId: string) => f.app.inject({ method: "PUT", url: `/api/items/${itemId}/visual`, cookies,
      payload: { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id } });
    expect((await assign(f.song.id)).statusCode).toBe(200);
    expect((await assign(second.id)).statusCode).toBe(200);
    const track = (await f.db.itemVisual.findUniqueOrThrow({ where: { itemId: f.song.id } })).visualTrackId;
    expect((await f.db.itemVisual.findUniqueOrThrow({ where: { itemId: second.id } })).visualTrackId).toBe(track);
    await use([{ itemId: f.plain.id, visualTrackId: track }]);
    // The second song still shows the track, so clearing the first frees nothing: no question.
    expect((await site("DELETE", url(), { expectedRevision: 1 })).statusCode).toBe(200);
    const clear = `/items/${second.id}/visual`;
    expect(refusal(await site("DELETE", clear, { expectedRevision: 1 })).map(item => item.itemId)).toEqual([f.plain.id]);
    await expect(f.library.deleteItems(f.userId, [second.id]))
      .rejects.toMatchObject({ code: "external_use", details: { items: [{ itemId: f.plain.id }] } });
    expect(await f.db.visualTrack.count({ where: { id: track } })).toBe(1);
    expect((await site("DELETE", clear, { expectedRevision: 1, acknowledgeExternalUse: true })).statusCode).toBe(200);
    expect(await f.db.visualTrack.count({ where: { id: track } })).toBe(0);
  });

  it("asks before a visual upload link", async () => {
    await use([{ itemId: f.song.id }]);
    const response = await f.app.inject({
      method: "POST", url: `/api/items/${f.song.id}/visual/upload?expectedRevision=0`, cookies,
      headers: { "content-type": "multipart/form-data; boundary=hibiki" },
      payload: Buffer.from("--hibiki--\r\n"),
    });
    refusal(response);
  });
});
