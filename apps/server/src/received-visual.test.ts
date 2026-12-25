import { execFile } from "node:child_process";
import { lstat, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ItemDto, JobDto, ShareLinkDto } from "@hibiki/contracts";
import { createApp } from "./app";
import { storagePath } from "./media";
import { deleteSources } from "./source-removal";
import { testContext, wav } from "./test-utils";

const run = (args: string[]) => promisify(execFile)(String(ffmpeg), ["-v", "error", ...args]);
const listener = "listener";

describe("own clip over the sound of a received recording", () => {
  let ctx: Awaited<ReturnType<typeof testContext>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let cookies: Record<string, { hibiki_session: string }>;

  beforeEach(async () => {
    ctx = await testContext();
    app = await createApp({ db: ctx.db, storageRoot: ctx.root });
    await ctx.db.user.create({ data: { id: listener, login: listener, passwordHash: "test" } });
    cookies = {};
    for (const id of [ctx.userId, ctx.otherUserId, listener])
      cookies[id] = { hibiki_session: await app.auth.createSession(id) };
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    await ctx.close();
  });

  const token = (link: ShareLinkDto) => new URL(link.url!).pathname.split("/").at(-1)!;
  const get = (user: string, url: string) => app.inject({ url, cookies: cookies[user] });
  const item = async (user: string, id: string) => (await get(user, "/api/items/" + id)).json<ItemDto>();
  const playlist = (owner: string, ids: string[]) => ctx.library.savePlaylist(owner, {
    title: "Playlist", definition: { version: 1, sort: "source", rule: { type: "items", ids }, manualOrder: ids },
  });
  async function clip(name: string, color: string, sound = false) {
    const path = join(ctx.root, name);
    await run(["-f", "lavfi", "-i", `color=${color}:s=32x32:d=0.5`,
      ...(sound ? ["-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac"] : []), "-c:v", "libx264", "-pix_fmt", "yuv420p", path]);
    return path;
  }
  /** The site and agents both attach an uploaded clip through this job. */
  async function attach(user: string, id: string, path: string) {
    const donor = (await ctx.library.importLocal(user, path)).item;
    const { visualRevision } = await ctx.db.item.findUniqueOrThrow({ where: { id } });
    const response = await app.inject({ method: "POST", url: `/api/items/${id}/visual/prepare`, cookies: cookies[user],
      payload: { expectedRevision: visualRevision, visualSourceId: donor.sources[0].id } });
    expect(response.statusCode).toBe(200);
    await app.jobs.runOnce();
    return app.jobs.get(user, response.json<JobDto>().id);
  }
  async function received({ reshare = true, video = false } = {}) {
    const { userId: author, otherUserId: curator } = ctx;
    const path = video ? await clip("original.mp4", "white", true) : join(ctx.root, "song.wav");
    if (!video) await writeFile(path, wav(3));
    const original = (await ctx.library.importLocal(author, path, { title: "Song" })).item;
    const upstream = await playlist(author, [original.id]);
    const grant = await app.sharing.create(author, "playlist", upstream.id, null, reshare);
    const saved = await app.sharing.save(curator, token(grant), original.id);
    return { author, curator, original, upstream, grant, id: saved.id };
  }
  const audioOf = (ownerId: string) => ctx.db.mediaFile.count({ where: { ownerId, kind: "audio" } });

  it("keeps the author's file as the only sound and leaves the author's record alone", async () => {
    const { author, curator, original, grant, id } = await received();
    expect(await attach(curator, id, await clip("own.mp4", "red"))).toMatchObject({ state: "done" });
    expect(await audioOf(curator)).toBe(0);
    const card = await item(curator, id);
    expect(card).toMatchObject({ visualRevision: 1, duration: 3, shared: { available: true, sharedBy: "alice" },
      visual: { revision: 1, soundSourceId: card.sources[0].id }, audioQuality: { sourceId: card.sources[0].id } });
    expect(card.visual!.shared).toBeUndefined();
    const sound = await get(curator, card.sources.find(source => source.id === card.visual!.soundSourceId)!.streamUrl!);
    expect(sound.rawPayload).toEqual(wav(3));
    const picture = await get(curator, card.visual!.streamUrl);
    expect(picture.statusCode).toBe(200);
    expect(picture.headers["content-type"]).toContain("video/mp4");
    expect((await item(author, original.id)).visual).toBeUndefined();

    await app.sharing.revoke(author, grant.id);
    const closed = await item(curator, id);
    expect(closed).toMatchObject({ sources: [], shared: { available: false } });
    expect(closed.visual).toBeUndefined();
    expect((await get(curator, card.sources[0].streamUrl!)).statusCode).toBe(404);
  });

  it("replaces the author's clip for the recipient only and returns to it on clear", async () => {
    const { author, curator, original, id } = await received();
    await attach(author, original.id, await clip("author.mp4", "blue"));
    const before = await item(curator, id);
    // The revision belongs to the recipient's own record, whoever made the clip.
    expect(before).toMatchObject({ visualRevision: 0, visual: { shared: true, revision: 1 } });
    expect(await attach(curator, id, await clip("own.mp4", "red"))).toMatchObject({ state: "done" });
    const card = await item(curator, id);
    const own = (await get(curator, card.visual!.streamUrl)).rawPayload;
    expect(own.equals((await get(curator, before.visual!.streamUrl)).rawPayload)).toBe(false);
    const sound = card.sources.find(source => source.id === card.visual!.soundSourceId)!;
    expect((await get(curator, sound.streamUrl!)).rawPayload).toEqual(wav(3));
    expect((await item(author, original.id)).visual).toMatchObject({ revision: 1 });

    const cleared = await app.inject({ method: "DELETE", url: `/api/items/${id}/visual`, cookies: cookies[curator], payload: { expectedRevision: 1 } });
    expect(cleared.statusCode).toBe(200);
    expect(await item(curator, id)).toMatchObject({ visualRevision: 2, visual: { shared: true } });
  });

  it("uses the audio track of a received video", async () => {
    const { curator, id } = await received({ video: true });
    expect(await attach(curator, id, await clip("own.mp4", "red"))).toMatchObject({ state: "done" });
    const card = await item(curator, id);
    const source = card.sources.find(row => row.id === card.visual!.soundSourceId)!;
    expect(source.audioStreamUrl).toBeTruthy();
    expect((await get(curator, source.audioStreamUrl!)).statusCode).toBe(200);
    expect((await get(curator, card.visual!.streamUrl)).statusCode).toBe(200);
  });

  it("explains why a record without any sound cannot take a clip", async () => {
    const { author, curator, grant, id } = await received();
    const path = await clip("own.mp4", "red");
    await app.sharing.revoke(author, grant.id);
    const failed = await attach(curator, id, path);
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed.error).toContain("закрыт");
  });

  it("passes the same composition on through a playlist and a single link while the author allows it", async () => {
    const { author, curator, grant, id } = await received();
    await attach(curator, id, await clip("own.mp4", "red"));
    const own = await item(curator, id);
    const picture = (await get(curator, own.visual!.streamUrl)).rawPayload;
    const mix = await playlist(curator, [id]);
    for (const link of [await app.sharing.create(curator, "playlist", mix.id), await app.sharing.create(curator, "item", id)]) {
      expect(link).toMatchObject({ trackCount: 1, totalCount: 1, missingPermissionCount: 0, status: "active" });
      const view = (await get(listener, "/api/shared/" + token(link))).json<{ items: ItemDto[] }>();
      const [entry] = view.items;
      expect(entry).toMatchObject({ id, title: "Song", duration: 3, shared: { delegated: true, sharedBy: "alice" } });
      expect(entry.sources).toHaveLength(1);
      expect(entry.visual!.soundSourceId).toBe(entry.sources[0].id);
      expect((await get(listener, entry.sources[0].streamUrl!)).rawPayload).toEqual(wav(3));
      expect((await get(listener, entry.visual!.streamUrl)).rawPayload).toEqual(picture);
      expect((await app.sharing.artworkOrigin(listener, { kind: "link", token: token(link), itemId: id })).ownerId).toBe(author);
      const refused = await app.inject({ method: "POST", url: `/api/shared/${token(link)}/save`, cookies: cookies[listener], payload: { itemId: id } });
      expect(refused.statusCode).toBe(404);

      await app.sharing.updateLink(author, grant.id, { allowReshare: false });
      expect(await app.sharing.get(curator, link.id)).toMatchObject({ trackCount: 0, totalCount: 1, missingPermissionCount: 1 });
      for (const url of [entry.sources[0].streamUrl!, entry.visual!.streamUrl]) expect((await get(listener, url)).statusCode).toBe(404);
      const closed = await get(listener, "/api/shared/" + token(link));
      if (link.kind === "item") expect(closed.statusCode).toBe(404);
      else expect(closed.json()).toMatchObject({ positions: [null], items: [] });
      await app.sharing.updateLink(author, grant.id, { allowReshare: true });
      expect((await get(listener, entry.visual!.streamUrl)).statusCode).toBe(200);
    }
    const link = await app.sharing.create(curator, "item", id);
    await app.sharing.revoke(curator, link.id);
    expect((await get(listener, "/api/shared/" + token(link))).statusCode).toBe(404);
  });

  it("refuses a single link and a copy without the author's permission", async () => {
    const { author, curator, grant, id } = await received({ reshare: false });
    expect((await item(curator, id)).shared).toEqual({ available: true, sharedBy: "alice" });
    await expect(app.sharing.create(curator, "item", id)).rejects.toMatchObject({ status: 403, code: "share_reshare_forbidden" });
    await expect(app.jobs.create(curator, "shared-copy", { itemId: id })).rejects.toMatchObject({ status: 403, code: "share_copy_forbidden" });
    await app.sharing.updateLink(author, grant.id, { allowReshare: true });
    expect((await item(curator, id)).shared).toMatchObject({ reshare: true, copyBytes: wav(3).length });
    const job = await app.jobs.create(curator, "shared-copy", { itemId: id });
    await app.sharing.updateLink(author, grant.id, { allowReshare: false });
    await app.jobs.runOnce();
    expect(await app.jobs.get(curator, job.id)).toMatchObject({ state: "failed" });
    expect(await audioOf(curator)).toBe(0);
  });

  it.each([false, true])("copies only the sound under the recipient's own clip (author has a clip: %s)", async authorClip => {
    const { author, curator, original, grant, id } = await received();
    if (authorClip) await attach(author, original.id, await clip("author.mp4", "blue"));
    await attach(curator, id, await clip("own.mp4", "red"));
    const picture = (await get(curator, (await item(curator, id)).visual!.streamUrl)).rawPayload;
    const videos = await ctx.db.mediaFile.count({ where: { ownerId: curator, kind: "video" } });
    expect((await item(curator, id)).shared!.copyBytes).toBe(wav(3).length);
    const job = await app.jobs.create(curator, "shared-copy", { itemId: id });
    await app.jobs.runOnce();
    expect(await app.jobs.get(curator, job.id)).toMatchObject({ state: "done" });
    expect(await audioOf(curator)).toBe(1);
    expect(await ctx.db.mediaFile.count({ where: { ownerId: curator, kind: "video" } })).toBe(videos);
    await app.sharing.revoke(author, grant.id);
    const card = await item(curator, id);
    const source = card.sources.find(row => row.id === card.visual!.soundSourceId)!;
    expect(source.shared).toBeUndefined();
    expect((await get(curator, source.streamUrl!)).rawPayload).toEqual(wav(3));
    expect((await get(curator, card.visual!.streamUrl)).rawPayload).toEqual(picture);
  });

  /** The state the first version forced on recipients: a copied sound under an own clip. */
  async function copied() {
    const base = await received();
    const { curator, id } = base;
    await app.jobs.create(curator, "shared-copy", { itemId: id });
    await app.jobs.runOnce();
    await attach(curator, id, await clip("own.mp4", "red"));
    const card = await item(curator, id);
    const copy = card.sources.find(source => !source.shared)!;
    expect(card.visual!.soundSourceId).toBe(copy.id);
    return { ...base, copy, card };
  }
  const remove = (user: string, itemId: string, sourceId: string) => app.inject({
    method: "DELETE", url: `/api/items/${itemId}/sources/${sourceId}`, cookies: cookies[user],
  });

  it("deletes a finished copy and moves its clip to the author's sound", async () => {
    const { curator, id, copy, card } = await copied();
    const tag = await ctx.library.createTag(curator, { name: "Mine", color: "#ffffff" });
    await ctx.library.updateItem(curator, id, { tagIds: [tag.id], title: "My title" });
    const mix = await playlist(curator, [id]);
    const link = await app.sharing.create(curator, "playlist", mix.id);
    const picture = (await get(curator, card.visual!.streamUrl)).rawPayload;
    const file = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: copy.fileId! } });

    const response = await remove(curator, id, copy.id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ deleted: 1, freedBytes: wav(3).length });
    expect(await audioOf(curator)).toBe(0);
    await expect(lstat(storagePath(ctx.root, file.path))).rejects.toMatchObject({ code: "ENOENT" });

    const after = await item(curator, id);
    expect(after).toMatchObject({ title: "My title", duration: 3, visualRevision: 2, tags: [{ id: tag.id }] });
    expect(after.sources).toMatchObject([{ shared: true, id: after.visual!.soundSourceId }]);
    expect((await get(curator, after.sources[0].streamUrl!)).rawPayload).toEqual(wav(3));
    expect((await get(curator, after.visual!.streamUrl)).rawPayload).toEqual(picture);
    const view = (await get(listener, "/api/shared/" + token(link))).json<{ positions: string[]; items: ItemDto[] }>();
    expect(view.positions).toEqual([id]);
    expect((await get(listener, view.items[0].sources[0].streamUrl!)).rawPayload).toEqual(wav(3));
    expect((await get(listener, view.items[0].visual!.streamUrl)).rawPayload).toEqual(picture);
  });

  it("keeps the copy when the author's sound is closed or the sources are ambiguous", async () => {
    const { author, curator, grant, id, copy } = await copied();
    await app.sharing.revoke(author, grant.id);
    const response = await remove(curator, id, copy.id);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "last_source" } });
    expect(await item(curator, id)).toMatchObject({ visualRevision: 1, visual: { soundSourceId: copy.id } });
  });

  const removeAll = (owner: string, sources: Array<{ itemId: string; sourceId: string }>) =>
    deleteSources(ctx.db, ctx.root, owner, sources, { sharing: app.sharing });

  it("shows a clip left without sound, lets the owner clear it or continue it over an own file", async () => {
    const { author, curator, grant, id } = await received();
    await attach(curator, id, await clip("own.mp4", "red"));
    expect((await item(curator, id)).clipWithoutSound).toBeUndefined();
    await app.sharing.revoke(author, grant.id);
    expect((await item(curator, id)).clipWithoutSound).toBe(true);
    const path = join(ctx.root, "mine.wav");
    await writeFile(path, wav(2));
    await app.library.importLocal(curator, path, { itemId: id });
    const card = await item(curator, id);
    expect(card.clipWithoutSound).toBeUndefined();
    expect(card).toMatchObject({ visualRevision: 2, visual: { soundSourceId: card.sources[0].id }, sources: [{ provider: "local" }] });
    const link = await app.sharing.create(curator, "item", id);
    expect((await app.sharing.open(listener, token(link))).items[0].visual).toBeDefined();
  });

  it("applies an uploaded replacement to a clip over the author's sound without dropping the clip", async () => {
    const { curator, id } = await received();
    await attach(curator, id, await clip("own.mp4", "red"));
    const path = join(ctx.root, "better.wav");
    await writeFile(path, wav(4));
    const { attachUploadToItem } = await import("./upload-targets");
    const result = await attachUploadToItem(ctx.db, ctx.library, ctx.root, curator, path, "none", { itemId: id, makePreferred: true, retirePrevious: false } as never);
    expect(await item(curator, id)).toMatchObject({ visualRevision: 2, duration: 4, visual: { soundSourceId: result.sourceId } });
  });

  it("copies the very sound the clip plays over", async () => {
    const { author, curator, original, id } = await received();
    const webm = join(ctx.root, "preferred.webm");
    await run(["-f", "lavfi", "-i", "color=green:s=32x32:d=1", "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "libvpx", "-c:a", "libopus", webm]);
    await ctx.library.importLocal(author, webm, { itemId: original.id });
    const preferred = await ctx.db.source.findFirstOrThrow({ where: { itemId: original.id, file: { mime: "video/webm" } } });
    await ctx.db.item.update({ where: { id: original.id }, data: { preferredSourceId: preferred.id } });
    await attach(curator, id, await clip("own.mp4", "red"));
    expect((await item(curator, id)).shared!.copyBytes).toBe(wav(3).length);
    await app.jobs.create(curator, "shared-copy", { itemId: id });
    await app.jobs.runOnce();
    const card = await item(curator, id);
    const own = card.sources.find(source => !source.shared)!;
    expect(card.visual!.soundSourceId).toBe(own.id);
    expect((await get(curator, own.streamUrl!)).rawPayload).toEqual(wav(3));
  });

  it("keeps the last copy when others saved it, when the owner's link depends on it, or when the author's file is gone", async () => {
    const { author, curator, original, grant, id, copy } = await copied();
    const pair = [{ itemId: id, sourceId: copy.id }];
    const link = await app.sharing.create(curator, "item", id);
    const saved = await app.sharing.save(listener, token(link));
    await expect(removeAll(curator, pair)).rejects.toMatchObject({ code: "copy_in_use" });
    expect((await item(listener, saved.id)).shared!.available).toBe(true);
    await app.sharing.revoke(curator, link.id);
    const mix = await playlist(curator, [id]);
    const published = await app.sharing.create(curator, "playlist", mix.id);
    await app.sharing.updateLink(author, grant.id, { allowReshare: false });
    await expect(removeAll(curator, pair)).rejects.toMatchObject({ code: "copy_in_use" });
    expect((await app.sharing.open(listener, token(published))).positions).toEqual([id]);
    await app.sharing.updateLink(author, grant.id, { allowReshare: true });
    const file = await ctx.db.mediaFile.findUniqueOrThrow({ where: { id: original.sources[0].fileId! } });
    const path = storagePath(ctx.root, file.path);
    await rename(path, path + ".away");
    await expect(removeAll(curator, pair)).rejects.toMatchObject({ code: "last_source" });
    await rename(path + ".away", path);
    await ctx.db.source.updateMany({ where: { itemId: original.id }, data: { status: "unavailable" } });
    await ctx.db.source.create({ data: { id: "yt", ownerId: author, itemId: original.id, provider: "youtube", key: "youtube:abcdefghijk", externalId: "abcdefghijk" } });
    await expect(removeAll(curator, pair)).rejects.toMatchObject({ code: "last_source" });
    await ctx.db.source.updateMany({ where: { itemId: original.id }, data: { status: "available" } });
    expect(await removeAll(curator, pair)).toMatchObject({ deleted: 1 });
  });

  it.each([false, true])("deletes several copies of one record in any order (reversed: %s)", async reversed => {
    const { curator, id, copy } = await copied();
    const path = join(ctx.root, "extra.wav");
    await writeFile(path, wav(1));
    await ctx.library.importLocal(curator, path, { itemId: id });
    const extra = (await item(curator, id)).sources.find(source => !source.shared && source.id !== copy.id)!;
    const refs = [copy.id, extra.id].map(sourceId => ({ itemId: id, sourceId }));
    expect(await removeAll(curator, reversed ? refs.reverse() : refs)).toMatchObject({ deleted: 2, items: [{ itemId: id, preferredSourceId: null, sharedSound: true }] });
    expect(await item(curator, id)).toMatchObject({ duration: 3, visual: { revision: 2 }, sources: [{ shared: true }] });
  });

  it.each(["the author's own clip", "a chosen main source"])("deletes the last copy that is the main source because of %s", async reason => {
    const { author, curator, original, id } = await received();
    if (reason.includes("author")) await attach(author, original.id, await clip("author.mp4", "blue"));
    else await attach(curator, id, await clip("own.mp4", "red"));
    await app.jobs.create(curator, "shared-copy", { itemId: id });
    await app.jobs.runOnce();
    const copy = (await item(curator, id)).sources.find(source => !source.shared)!;
    if (!reason.includes("author")) await ctx.db.item.update({ where: { id }, data: { preferredSourceId: copy.id } });
    expect((await ctx.db.item.findUniqueOrThrow({ where: { id } })).preferredSourceId).toBe(copy.id);
    expect(await removeAll(curator, [{ itemId: id, sourceId: copy.id }]))
      .toMatchObject({ deleted: 1, items: [{ itemId: id, preferredSourceId: null }] });
    const card = await item(curator, id);
    expect(card.sources.every(source => source.shared)).toBe(true);
    expect(card.visual).toBeDefined();
  });

  it("refuses a new main source that cannot carry the clip, unless the clip is cleared", async () => {
    const { curator, id } = await received();
    const video = join(ctx.root, "mine.webm");
    await run(["-f", "lavfi", "-i", "color=green:s=32x32:d=1", "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "libvpx", "-c:a", "libopus", video]);
    const donor = await ctx.library.importLocal(curator, video);
    await attach(curator, id, await clip("own.mp4", "red"));
    const { replaceSource } = await import("./source-selection");
    const before = await item(curator, id);
    const target = { sourceId: donor.item.sources[0].id };
    await expect(replaceSource(ctx.db, ctx.root, curator, id, target)).rejects.toMatchObject({ code: "visual_attached" });
    expect(await item(curator, id)).toMatchObject({ duration: before.duration, visual: before.visual });
    await replaceSource(ctx.db, ctx.root, curator, id, { ...target, clearVisualRevision: before.visualRevision });
    expect((await item(curator, id)).visual?.shared).toBeUndefined();
  });

  it("does not ask Kaname about the author while another own file stays", async () => {
    const { curator, id, copy } = await copied();
    const path = join(ctx.root, "extra.wav");
    await writeFile(path, wav(1));
    await ctx.library.importLocal(curator, path, { itemId: id });
    const extra = (await item(curator, id)).sources.find(source => !source.shared && source.id !== copy.id)!;
    const asked = vi.spyOn(app.sharing, "receivedSounds");
    expect(await removeAll(curator, [{ itemId: id, sourceId: extra.id }])).toMatchObject({ deleted: 1 });
    expect(asked).toHaveBeenCalledWith(curator, []);
  });

  it("never serves two clips under one address", async () => {
    const { author, curator, original, id } = await received();
    await attach(author, original.id, await clip("author.mp4", "blue"));
    const link = await app.sharing.create(curator, "item", id);
    const visual = async () => (await app.sharing.open(listener, token(link))).items[0].visual!;
    const before = await visual();
    await attach(curator, id, await clip("own.mp4", "red"));
    const after = await visual();
    expect([before.revision, after.revision]).toEqual([1, 1]);
    expect(after.streamUrl).not.toBe(before.streamUrl);
    expect((await get(listener, after.streamUrl)).statusCode).toBe(200);
    expect((await get(listener, before.streamUrl)).statusCode).toBe(404);
  });

  it("treats a shared-sound record with an own YouTube link as borrowed", async () => {
    const { author, curator, grant, id } = await received();
    await ctx.db.source.create({ data: { id: "yt", ownerId: curator, itemId: id, provider: "youtube", key: "youtube:abcdefghijk",
      externalId: "abcdefghijk", status: "available" } });
    await attach(curator, id, await clip("own.mp4", "red"));
    const mix = await playlist(curator, [id]);
    const link = await app.sharing.create(curator, "playlist", mix.id);
    const open = () => app.sharing.open(listener, token(link));
    expect((await open()).items[0]).toMatchObject({ visual: { revision: 1 }, shared: { delegated: true } });
    await app.sharing.updateLink(author, grant.id, { allowReshare: false });
    expect((await open()).positions).toEqual([null]);
    expect(await app.sharing.get(curator, link.id)).toMatchObject({ trackCount: 0, missingPermissionCount: 1 });
  });

  it("checks the author's Kaname access for a single link to a received record", async () => {
    const { author, curator, id } = await received();
    const link = await app.sharing.create(curator, "item", id);
    const issuer = "https://issuer.example.test";
    vi.stubEnv("KANAME_ENABLED", "1");
    vi.stubEnv("KANAME_OIDC_ISSUER", issuer);
    vi.stubEnv("KANAME_URL", "https://kaname.example.test");
    vi.stubEnv("KANAME_SERVICE_TOKEN", "test");
    for (const user of [author, curator, listener])
      await ctx.db.user.update({ where: { id: user }, data: { kanameSubject: user, kanameIssuer: issuer } });
    let status = 200;
    vi.stubGlobal("fetch", async (url: URL) => {
      const subject = url.pathname.split("/").at(-1)!;
      if (subject === author && status !== 200) return new Response(null, { status });
      return Response.json({ subject, service: "hibiki", login: subject, role: "user",
        limits: { items: null, storageBytes: null }, permissions: { heavy: false } });
    });
    expect((await app.sharing.open(listener, token(link))).items).toHaveLength(1);
    status = 403;
    await expect(app.sharing.open(listener, token(link))).rejects.toMatchObject({ status: 404 });
  });
});
