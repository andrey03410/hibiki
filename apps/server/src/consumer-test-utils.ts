import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import { vi } from "vitest";
import { createApp } from "./app";
import { signFilePath } from "./consumers";
import { testContext, wav } from "./test-utils";

export const CONSUMER_KEY = "douga-test-key-0123456789abcdefghijklmnop";
const run = (args: string[]) =>
  promisify(execFile)(String(ffmpeg), ["-hide_banner", "-loglevel", "error", "-y", ...args], { timeout: 30_000 });

/**
 * A small library of alice (local mode, login = subject) with a source tree
 * Аниме → A-1 Pictures → ALDNOAH.ZERO, a video, a playlist and one record of bob.
 */
export async function consumerFixture() {
  vi.stubEnv("CONSUMER_DOUGA_TOKEN", CONSUMER_KEY);
  const ctx = await testContext();
  const app = await createApp({ db: ctx.db, storageRoot: ctx.root });
  const { library, userId } = ctx;
  const tag = (name: string, group: "source" | "artist" | "extra", parentIds: string[] = []) =>
    library.createTag(userId, { name, group, parentIds });
  const anime = await tag("Аниме", "source");
  const a1 = await tag("A-1 Pictures", "source", [anime.id]);
  const aldnoah = await tag("ALDNOAH.ZERO", "source", [a1.id]);
  const sawano = await tag("Sawano Hiroyuki", "artist");
  const opening = await tag("Опенинг", "extra");
  const file = async (name: string, seconds: number) => {
    const path = join(ctx.root, name);
    await writeFile(path, wav(seconds));
    return path;
  };
  const song = (await library.importLocal(userId, await file("aliez.wav", 2), { title: "aLIEz" })).item;
  await library.updateItem(userId, song.id, {
    tagIds: [aldnoah.id, sawano.id, opening.id], performance: "vocal", voices: ["female"],
  });
  const plain = (await library.importLocal(userId, await file("plain.wav", 1), { title: "Plain" })).item;
  const clipPath = join(ctx.root, "clip.mp4");
  await run(["-f", "lavfi", "-i", "testsrc2=size=64x48:rate=25:d=1", "-f", "lavfi", "-i", "sine=frequency=500:duration=1",
    "-c:v", "libx264", "-c:a", "aac", clipPath]);
  const clip = (await library.importLocal(userId, clipPath, { title: "Clip" })).item;
  const foreign = (await library.importLocal(ctx.otherUserId, await file("bob.wav", 1), { title: "Bob" })).item;
  const playlist = await library.savePlaylist(userId, {
    title: "Mix", definition: { version: 1, sort: "source", rule: { type: "items", ids: [song.id, plain.id, clip.id] } },
  });
  async function call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, payload?: unknown,
    headers: Record<string, string | undefined> = {}) {
    const all = { authorization: "Bearer " + CONSUMER_KEY, "x-kaname-subject": "alice", ...headers };
    return app.inject({
      method, url: "/internal/consumer/v1/" + path,
      headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as Record<string, string>,
      ...(payload !== undefined && { payload: payload as object }),
    });
  }
  function signedUrl(path: string, options: { subject?: string; expires?: number; key?: string; consumer?: string } = {}) {
    const full = "/internal/consumer/v1/" + path;
    const subject = options.subject ?? "alice";
    const consumer = options.consumer ?? "douga";
    const expires = options.expires ?? Math.floor(Date.now() / 1000) + 600;
    const g = signFilePath(options.key ?? CONSUMER_KEY, consumer, subject, full, expires);
    return `${full}?c=${consumer}&s=${encodeURIComponent(subject)}&e=${expires}&g=${g}`;
  }
  return {
    ...ctx, app, call, signedUrl, run,
    tags: { anime, a1, aldnoah, sawano, opening }, song, plain, clip, foreign, playlist,
    async close() {
      await app.close();
      await ctx.close();
      vi.unstubAllEnvs();
    },
  };
}
export type ConsumerFixture = Awaited<ReturnType<typeof consumerFixture>>;
