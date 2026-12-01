import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db";
import { HttpError, invariant } from "./errors";
import { jobDto } from "./library";
import type { JobsService } from "./jobs";

/**
 * A job batch is one agent-facing task over many items: each item keeps its own job
 * (same worker path, lease and retry as a single call) and all of them share Job.batchId.
 * job_get, job_cancel and job_retry accept the batch ID.
 */
export const isBatchId = (id: string) => id.startsWith("batch-");
const active = new Set(["queued", "running"]);

export function batchIdFor(ownerId: string, kind: string, operationId?: string) {
  const seed = operationId ?? randomUUID();
  return "batch-" + createHash("sha256").update(JSON.stringify([ownerId, kind, seed])).digest("hex").slice(0, 40);
}

export interface BatchEntry {
  itemId: string;
  create: (batchId: string) => Promise<{ id: string } | Record<string, unknown>>;
}

/** Creates one job per entry under a shared batch ID; a repeated operationId returns the batch. */
export async function createJobBatch(db: Db, ownerId: string, kind: string, entries: BatchEntry[], operationId?: string) {
  const batchId = batchIdFor(ownerId, kind, operationId);
  if (operationId && await db.job.count({ where: { ownerId, batchId } }))
    return { ...await readJobBatch(db, ownerId, batchId), rejected: [], repeated: true };
  const rejected: Array<{ itemId: string; error: { code: string; message: string } }> = [];
  const immediate: Array<{ itemId: string; result: Record<string, unknown> }> = [];
  for (const entry of entries) {
    try {
      const result = await entry.create(batchId) as Record<string, unknown>;
      // A call answered without a new job of this batch (an already applied source, a reused
      // download) is reported with its own result.
      const isJob = typeof result.id === "string" && typeof result.kind === "string" && typeof result.state === "string";
      if (!isJob) immediate.push({ itemId: entry.itemId, result });
    } catch (error) {
      rejected.push({
        itemId: entry.itemId,
        error: {
          code: error instanceof HttpError ? error.code : "operation_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
  const jobs = await db.job.count({ where: { ownerId, batchId } });
  return {
    ...(jobs ? await readJobBatch(db, ownerId, batchId) : { id: null, total: 0, items: [] }),
    ...(immediate.length && { immediate }),
    rejected,
  };
}


export async function readJobBatch(db: Db, ownerId: string, batchId: string) {
  const rows = await db.job.findMany({
    where: { ownerId, batchId, browserOnly: false },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  invariant(rows.length, 404, "job_not_found", "Задание не найдено");
  const jobs = rows.map(row => ({ dto: jobDto(row), input: JSON.parse(row.inputJson) as Record<string, unknown> }));
  const count = (state: string) => jobs.filter(job => job.dto.state === state).length;
  const running = jobs.some(job => active.has(job.dto.state));
  const state = running
    ? (jobs.every(job => job.dto.state === "queued") ? "queued" : "running")
    : count("done") === jobs.length ? "done" : count("cancelled") === jobs.length ? "cancelled" : "failed";
  return {
    id: batchId,
    kind: "batch",
    jobKind: rows[0]!.kind,
    state,
    total: jobs.length,
    done: count("done"),
    failed: count("failed"),
    cancelled: count("cancelled"),
    pending: jobs.filter(job => active.has(job.dto.state)).length,
    progress: jobs.reduce((sum, job) => sum + (job.dto.state === "done" ? 1 : job.dto.progress), 0) / jobs.length,
    items: jobs.map(job => ({
      itemId: typeof job.input.itemId === "string" ? job.input.itemId : undefined,
      jobId: job.dto.id,
      state: job.dto.state,
      progress: job.dto.progress,
      ...(job.dto.error && { error: job.dto.error }),
      ...(job.dto.result !== undefined && job.dto.state === "done" && { result: job.dto.result }),
    })),
  };
}

export async function cancelJobBatch(db: Db, jobs: JobsService, ownerId: string, batchId: string) {
  const batch = await readJobBatch(db, ownerId, batchId);
  for (const item of batch.items) if (active.has(item.state)) await jobs.cancel(ownerId, item.jobId);
  return readJobBatch(db, ownerId, batchId);
}

/** Retries only the failed or cancelled items of the batch. */
export async function retryJobBatch(db: Db, jobs: JobsService, ownerId: string, batchId: string) {
  const batch = await readJobBatch(db, ownerId, batchId);
  const refused: Array<{ jobId: string; error: string }> = [];
  for (const item of batch.items) {
    if (item.state !== "failed" && item.state !== "cancelled") continue;
    await jobs.retry(ownerId, item.jobId).catch((error: Error) => refused.push({ jobId: item.jobId, error: error.message }));
  }
  return { ...await readJobBatch(db, ownerId, batchId), ...(refused.length && { refused }) };
}

/** Waits until every listed job or batch leaves queued/running, or until waitMs passes. */
export async function waitForJobs<T extends { state: string }>(read: () => Promise<T[]>, waitMs: number, stepMs = 1000) {
  const deadline = Date.now() + waitMs;
  let current = await read();
  while (current.some(entry => active.has(entry.state)) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(stepMs, Math.max(0, deadline - Date.now()))));
    current = await read();
  }
  return current;
}
