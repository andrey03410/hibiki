import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Removes MediaFile rows of the owner that no source, visual track or visual sound uses.
 * The caller holds the storage lock (lockStorage). Each file becomes an abandoned
 * reservation, so recoverWriters deletes it from disk after the transaction and the
 * quota never forgets bytes that still exist.
 */
export async function retireUnusedFiles(tx: Tx, ownerId: string, fileIds: Iterable<string | null | undefined>) {
  const ids = [...new Set([...fileIds].filter((id): id is string => !!id))];
  const retired = { bytes: 0, hashes: [] as string[], count: 0 };
  for (let i = 0; i < ids.length; i += 250) {
    const files = await tx.mediaFile.findMany({
      where: {
        id: { in: ids.slice(i, i + 250) },
        ownerId,
        sources: { none: {} },
        visualTracks: { none: {} },
        visualSounds: { none: {} },
      },
    });
    for (const file of files) {
      await tx.mediaFile.delete({ where: { id: file.id } });
      const missing = file.path.startsWith("missing/");
      if (!missing)
        await tx.kanameStorage.create({
          data: {
            id: randomUUID(),
            ownerId,
            bytes: file.bytes,
            expiresAt: new Date(),
            writer: "abandoned",
            workPaths: JSON.stringify([file.path]),
          },
        });
      retired.count++;
      if (!missing) retired.bytes += Number(file.bytes);
      retired.hashes.push(file.hash);
    }
  }
  return retired;
}
