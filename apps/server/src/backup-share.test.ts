import { expect, it } from "vitest";
import { testContext } from "./test-utils";
import { JobsService } from "./jobs";

it("prepares a light backup for download and replaces the previous plan", async () => {
  const ctx = await testContext();
  const jobs = new JobsService(ctx.db, ctx.library, ctx.root);
  try {
    await ctx.library.upsertYoutube(ctx.userId, { externalId: "abcdefghijk", title: "Песня" });
    const first = await jobs.create(ctx.userId, "export", { mode: "light" }, true);
    expect(await jobs.runOnce()).toBe(true);
    expect((await jobs.get(ctx.userId, first.id, true)).result).toMatchObject({
      fileName: expect.stringMatching(/^hibiki-light-.*\.zip$/),
      resumable: true,
    });
    const second = await jobs.create(ctx.userId, "export", { mode: "light" }, true);
    expect(await jobs.runOnce()).toBe(true);
    expect((await jobs.get(ctx.userId, first.id, true)).result).toMatchObject({ replacedBy: second.id });
  } finally {
    await ctx.close();
  }
});

it("downloads and restores a private full copy via ranges and streamed upload", async () => {
  const ctx = await testContext();
  const { createApp } = await import("./app");
  const { writeFile, readdir, stat } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { wav } = await import("./test-utils");
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  try {
    const source = join(ctx.root, "original.wav");
    await writeFile(source, wav());
    const { item } = await ctx.library.importLocal(ctx.userId, source);
    await ctx.db.item.update({ where: { id: item.id }, data: { note: "личная заметка" } });
    await ctx.db.listeningAttempt.create({ data: {
      id: "attempt-1", ownerId: ctx.userId, itemId: item.id, itemTitle: item.title,
      startedAt: new Date("2026-10-01T10:00:00Z"), endedAt: new Date("2026-10-01T10:00:01Z"),
      trigger: "manual", outcome: "completed", reason: "ended", listened: 1, seeks: 0, bytes: 200,
    } });
    const cookies = { hibiki_session: await app.auth.createSession(ctx.userId) };
    const peer = { hibiki_session: await app.auth.createSession(ctx.otherUserId) };
    const exportId = (await app.jobs.create(ctx.userId, "export", { mode: "full" }, true)).id;
    await app.jobs.runOnce();
    const url = `/api/jobs/${exportId}/download`;
    const full = await app.inject({ url, cookies });
    expect(full.statusCode, full.payload.slice(0, 150)).toBe(200);
    const head = await app.inject({ method: "HEAD", url, cookies });
    expect(Number(head.headers["content-length"])).toBe(full.rawPayload.length);
    expect(head.headers["accept-ranges"]).toBe("bytes");
    const suffix = await app.inject({ url, cookies, headers: { range: "bytes=-40", "if-range": String(head.headers.etag) } });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.rawPayload).toEqual(full.rawPayload.subarray(-40));
    expect(await readdir(join(ctx.root, "jobs", exportId, "export-1"))).toEqual(["plan.json"]);
    expect((await app.inject({ url, cookies: peer })).statusCode).toBe(404);
    for (let copy = 0; copy < 2; copy++) {
      const started = await app.inject({ method: "POST", url: "/api/imports", cookies: peer });
      expect(started.statusCode).toBe(200);
      const { uploadUrl, jobId } = started.json();
      const split = 2048;
      const put = (from: number, end: number) => app.inject({
        method: "PUT", url: uploadUrl, cookies: peer, payload: full.rawPayload.subarray(from, end + 1),
        headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-${end}/${full.rawPayload.length}` },
      });
      const first = await put(0, split - 1);
      expect(first.statusCode, first.payload).toBe(200);
      expect(first.json()).toMatchObject({ offset: split, done: false });
      expect((await app.jobs.get(ctx.otherUserId, jobId, true)).result).toMatchObject({ preview: { canApply: false, counts: { items: 1 } } });
      const last = await put(split, full.rawPayload.length - 1);
      expect(last.statusCode, last.payload).toBe(200);
      expect(last.json().done).toBe(true);
      const job = await app.jobs.applyImport(ctx.otherUserId, jobId, true);
      await app.jobs.runOnce();
      expect(await app.jobs.get(ctx.otherUserId, job.id, true)).toMatchObject({ state: "done" });
      expect((await app.jobs.get(ctx.otherUserId, jobId, true)).result).toMatchObject({ archiveReleased: true });
    }
    const target = await ctx.db.item.findMany({ where: { ownerId: ctx.otherUserId } });
    expect(target).toHaveLength(1);
    expect(target[0].note).toBe("личная заметка");
    expect(await ctx.db.listeningAttempt.count({ where: { ownerId: ctx.otherUserId } })).toBe(1);
    const [original, transferred] = await Promise.all([ctx.userId, ctx.otherUserId].map(async ownerId => {
      const file = await ctx.db.mediaFile.findFirstOrThrow({ where: { ownerId } });
      return stat(join(ctx.root, file.path));
    }));
    expect(original.ino).toBe(transferred.ino);
  } finally {
    await app.close();
    await ctx.close();
  }
});
