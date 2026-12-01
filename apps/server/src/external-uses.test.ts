import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumerRefStateSchema } from "@hibiki/contracts";
import { replaceSource } from "./source-selection";
import { setVisual } from "./visuals";
import { consumerFixture, type ConsumerFixture } from "./consumer-test-utils";

let f: ConsumerFixture;
beforeEach(async () => { f = await consumerFixture(); });
afterEach(async () => { await f.close(); });

const project = (uses: unknown[], extra: Record<string, unknown> = {}) =>
  ({ title: "Пикер цундере", url: "https://douga.example/projects/p1", state: "published", uses, ...extra });

describe("project marks", () => {
  it("replaces the whole set of a project and skips records the participant does not have", async () => {
    const fileId = f.song.sources[0]!.fileId!;
    const first = await f.call("PUT", "projects/p1/uses", project([
      { itemId: f.song.id, fileId }, { itemId: f.song.id, fileId }, { itemId: f.plain.id },
      { itemId: f.foreign.id }, { itemId: "nope" },
    ]));
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toEqual({ stored: 2, ignored: [f.foreign.id, "nope"] });
    const rows = await f.db.externalUse.findMany({ orderBy: { itemId: "asc" } });
    expect(rows.map(row => [row.consumer, row.projectId, row.state, row.projectTitle])).toEqual([
      ["douga", "p1", "published", "Пикер цундере"], ["douga", "p1", "published", "Пикер цундере"],
    ]);
    expect(await f.db.externalUse.count({ where: { ownerId: f.otherUserId } })).toBe(0);
    await f.call("PUT", "projects/p2/uses", project([{ itemId: f.plain.id }], { state: "draft" }));
    expect((await f.call("PUT", "projects/p1/uses", project([{ itemId: f.clip.id }], { state: "draft" }))).json())
      .toEqual({ stored: 1, ignored: [] });
    expect((await f.db.externalUse.findMany({ where: { projectId: "p1" } })).map(row => [row.itemId, row.state]))
      .toEqual([[f.clip.id, "draft"]]);
    expect(await f.db.externalUse.count({ where: { projectId: "p2" } })).toBe(1);
    expect((await f.call("PUT", "projects/p1/uses", project([]))).json()).toEqual({ stored: 0, ignored: [] });
    expect(await f.db.externalUse.count({ where: { projectId: "p1" } })).toBe(0);
    expect((await f.call("DELETE", "projects/p2/uses")).json()).toEqual({ removed: 1 });
    expect((await f.call("DELETE", "projects/p2/uses")).json()).toEqual({ removed: 0 });
  });

  it("validates the project and keeps marks per participant", async () => {
    for (const [path, body] of [
      ["projects/bad id/uses", project([])],
      ["projects/p1/uses", project([], { url: "javascript:alert(1)" })],
      ["projects/p1/uses", project([], { state: "archived" })],
      ["projects/p1/uses", project([], { title: "" })],
      ["projects/p1/uses", project(Array.from({ length: 5001 }, () => ({ itemId: f.song.id })))],
    ] as const) {
      const response = await f.call("PUT", encodeURI(path), body);
      expect([response.statusCode, response.json().error.code]).toEqual([400, "validation"]);
    }
    await f.call("PUT", "projects/p1/uses", project([{ itemId: f.foreign.id }]), { "x-kaname-subject": "bob" });
    expect(await f.db.externalUse.count({ where: { ownerId: f.otherUserId } })).toBe(1);
    expect(await f.db.externalUse.count({ where: { ownerId: f.userId } })).toBe(0);
  });

  it("finds the marks of a deleted record by an index led by itemId", async () => {
    const plan = await f.db.$queryRawUnsafe<{ detail: string }[]>(`EXPLAIN QUERY PLAN DELETE FROM "ExternalUse" WHERE "itemId" = 'x'`);
    expect(plan.map(row => row.detail).join(" ")).toMatch(/USING (COVERING )?INDEX ExternalUse_itemId_idx/);
  });

  it("forgets the marks of a deleted record", async () => {
    await f.call("PUT", "projects/p1/uses", project([{ itemId: f.plain.id }, { itemId: f.song.id }]));
    await f.db.item.delete({ where: { id: f.plain.id } });
    expect((await f.db.externalUse.findMany()).map(row => row.itemId)).toEqual([f.song.id]);
  });
});

describe("reference check", () => {
  it("reports ok, replaced and missing references in the requested order", async () => {
    const oldFile = f.song.sources[0]!.fileId!;
    await setVisual(f.db, f.root, f.userId, f.song.id, { expectedRevision: 0, visualSourceId: f.clip.sources[0]!.id });
    const track = (await f.db.itemVisual.findUniqueOrThrow({ where: { itemId: f.song.id } })).visualTrackId;
    const refs = [
      { itemId: f.song.id, fileId: oldFile },
      { itemId: f.song.id, visualTrackId: track },
      { itemId: f.song.id },
      { itemId: f.plain.id, fileId: f.song.sources[0]!.fileId },
      { itemId: f.song.id, fileId: f.foreign.sources[0]!.fileId },
      { itemId: f.foreign.id },
      { itemId: f.song.id, visualTrackId: "gone" },
    ];
    const first = (await f.call("POST", "refs/check", { refs })).json().refs.map((ref: unknown) => consumerRefStateSchema.parse(ref));
    expect(first.map((ref: { status: string }) => ref.status)).toEqual(["ok", "ok", "ok", "replaced", "missing", "missing", "missing"]);
    expect(first[0].item.id).toBe(f.song.id);
    expect(first[5].item).toBeNull();
    const plain = await f.call("POST", "refs/check", { refs: [{ itemId: f.plain.id }] });
    expect(plain.json().refs[0]).toMatchObject({ itemId: f.plain.id, status: "ok" });
    expect(Object.keys(plain.json().refs[0]).sort()).toEqual(["item", "itemId", "status"]);
    await replaceSource(f.db, f.root, f.userId, f.song.id, { sourceId: f.plain.sources[0]!.id, clearVisualRevision: 1 });
    const second = (await f.call("POST", "refs/check", { refs: refs.slice(0, 2) })).json().refs;
    expect(second.map((ref: { status: string }) => ref.status)).toEqual(["replaced", "missing"]);
    expect((await f.call("POST", "refs/check", { refs: Array.from({ length: 5001 }, () => ({ itemId: "x" })) })).statusCode).toBe(400);
  });
});

describe("site freshness", () => {
  it("keeps the library revision and refreshes the overview through a usage revision", async () => {
    const cookies = { hibiki_session: await f.app.auth.createSession(f.userId) };
    const revisions = () => f.db.user.findUniqueOrThrow({ where: { id: f.userId }, select: { libraryRevision: true, usageRevision: true } });
    const overview = (since?: string) => f.app.inject({ method: "GET", cookies,
      url: "/api/library/overview?playlists=summary" + (since ? "&since=" + since : "") });
    const first = (await overview()).json();
    const before = await revisions();
    const body = (title: string) => ({ title, url: "https://douga.example/p/1", state: "draft", uses: [{ itemId: f.song.id }] });
    await f.call("PUT", "projects/p1/uses", body("Пикер"));
    const after = await revisions();
    expect(after.libraryRevision).toBe(before.libraryRevision);
    expect(after.usageRevision).toBe(before.usageRevision + 1);
    const second = await overview(first.overviewToken);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ revision: first.revision, usageRevision: after.usageRevision });
    await f.call("PUT", "projects/p1/uses", body("Пикер"));
    expect((await revisions()).usageRevision).toBe(after.usageRevision);
    expect((await overview(second.json().overviewToken)).statusCode).toBe(204);
    await f.call("PUT", "projects/p1/uses", body("Пикер цундере"));
    expect((await revisions()).usageRevision).toBe(after.usageRevision + 1);
    await f.call("DELETE", "projects/p1/uses");
    expect(await revisions()).toEqual({ libraryRevision: before.libraryRevision, usageRevision: after.usageRevision + 2 });
  });
});
