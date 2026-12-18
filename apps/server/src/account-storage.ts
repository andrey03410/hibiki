import type { JobsService } from "./jobs";
import { storageBreakdown, type Access } from "./kaname";

/**
 * limitBytes is what Hibiki may hold in total: the shared pool minus the bytes on
 * the other sites (Kaname 06). sharedPoolBytes and otherSitesBytes explain it.
 */
export async function accountStorage(jobs: JobsService, ownerId: string, access: Access | null) {
  const [breakdown, cleanable] = await Promise.all([
    storageBreakdown(jobs.db, ownerId, jobs.storageRoot),
    jobs.archiveCleanupPreview(ownerId),
  ]);
  const limitBytes = access?.limits.storageBytes ?? null;
  const shared = access?.storage;
  return {
    ...breakdown, limitBytes,
    sharedPoolBytes: shared ? shared.poolBytes : limitBytes,
    otherSitesBytes: shared ? Math.max(0, shared.usedBytes - (shared.byService.hibiki ?? 0)) : 0,
    cleanable,
  };
}
