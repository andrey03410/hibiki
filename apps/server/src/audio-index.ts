import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { Db } from "./db";
import { buildFlacView, flacViewVersion } from "./flac-view";
import { storagePath } from "./media";
import { readOnlyMediaFlags } from "./media-playback";
import type { AudioView } from "./mp4-audio";

/** Prepared indexes of one account never take more than this in the database. */
export const audioIndexLimit = 100 * 1024 ** 2;

/**
 * Finding FLAC seek points scans the whole track and blocks the process for up to
 * several hundred milliseconds. The worker stores the result; requests only read it
 * and fall back to a scan while a new file waits for the worker.
 */
export async function flacView(db: Db, fileId: string, handle: FileHandle, size: number): Promise<AudioView | null> {
  const row = await db.audioIndex.findUnique({ where: { fileId } });
  if (row?.version === flacViewVersion && Number(row.fileBytes) === size) {
    const header = Buffer.from(row.header);
    const source = Number(row.audioStart), length = size - source;
    return { header, slices: [{ source, virtual: header.length, length }], bytes: header.length + length };
  }
  return buildFlacView(handle, size);
}

export async function backfillAudioIndexes(db: Db, storageRoot: string,
  { signal, limit = audioIndexLimit, restMs = 0 }: { signal?: AbortSignal; limit?: number; restMs?: number } = {}) {
  const result = { stored: 0, skipped: 0, overLimit: 0 };
  const used = new Map((await db.$queryRaw<{ ownerId: string; bytes: bigint | number }[]>`
    SELECT ownerId, SUM(LENGTH(header)) AS bytes FROM AudioIndex GROUP BY ownerId`)
    .map(row => [row.ownerId, Number(row.bytes)]));
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const files = await db.mediaFile.findMany({
      where: { id: after ? { gt: after } : undefined, mime: "audio/flac", audioViewVersion: flacViewVersion,
        audioViewBytes: { not: null }, NOT: { path: { startsWith: "missing/" } },
        OR: [{ audioIndex: null }, { audioIndex: { version: { not: flacViewVersion } } }] },
      select: { id: true, ownerId: true, path: true, bytes: true, audioViewStart: true,
        audioIndex: { select: { header: true } } },
      orderBy: { id: "asc" }, take: 64,
    });
    for (const file of files) {
      signal?.throwIfAborted();
      const total = (used.get(file.ownerId) ?? 0) - (file.audioIndex?.header.length ?? 0) + Number(file.audioViewStart ?? 0);
      if (total > limit) { result.overLimit++; continue; }
      try {
        const handle = await open(storagePath(storageRoot, file.path), readOnlyMediaFlags);
        let view: AudioView | null;
        try {
          const { size } = await handle.stat();
          view = BigInt(size) === file.bytes ? await buildFlacView(handle, size) : null;
        } finally { await handle.close(); }
        if (!view) { result.skipped++; continue; }
        const data = { ownerId: file.ownerId, version: flacViewVersion, fileBytes: file.bytes,
          audioStart: BigInt(view.slices[0]!.source), header: Uint8Array.from(view.header) };
        await db.audioIndex.upsert({ where: { fileId: file.id }, create: { fileId: file.id, ...data }, update: data });
        used.set(file.ownerId, total);
        result.stored++;
      } catch {
        // The file can be removed or replaced while it is being read.
        signal?.throwIfAborted();
        result.skipped++;
      }
      if (restMs) await pause(restMs, undefined, { signal });
    }
    if (files.length < 64) return result;
    after = files.at(-1)!.id;
  }
}
