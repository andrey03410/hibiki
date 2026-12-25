import type { Db } from "./db";

/** A call slower than this also leaves one log line for the operator. */
const SLOW_CALL_MS = 2000;

interface Totals { calls: number; errors: number; totalMs: number; maxMs: number; items: number; maxItems: number }

/**
 * Daily aggregates of MCP tool calls per owner: count, errors, time and batch size.
 * Arguments, titles and links are never stored. Counters live in memory and reach
 * AgentCallDay every few seconds, so a busy agent costs one upsert per tool, not per call.
 */
export class AgentCallJournal {
  private pending = new Map<string, Totals & { ownerId: string; day: string; tool: string }>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  constructor(private db: Db, private intervalMs = 5000) {}

  start() {
    this.timer ??= setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }
  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  record(ownerId: string, tool: string, ms: number, ok: boolean, items: number) {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${ownerId}\n${day}\n${tool}`;
    const row = this.pending.get(key) ?? { ownerId, day, tool, calls: 0, errors: 0, totalMs: 0, maxMs: 0, items: 0, maxItems: 0 };
    const duration = Math.max(0, Math.round(ms));
    row.calls++;
    if (!ok) row.errors++;
    row.totalMs += duration;
    row.maxMs = Math.max(row.maxMs, duration);
    row.items += items;
    row.maxItems = Math.max(row.maxItems, items);
    this.pending.set(key, row);
    if (duration >= SLOW_CALL_MS)
      console.info(JSON.stringify({ event: "mcp_slow_call", tool, ms: duration, items, ok }));
  }

  flush(): Promise<void> {
    return this.flushing ??= this.write().finally(() => { this.flushing = undefined; });
  }
  private async write() {
    const rows = [...this.pending.values()];
    this.pending.clear();
    for (const row of rows) {
      try {
        await this.db.$executeRaw`
          INSERT INTO AgentCallDay (ownerId, day, tool, calls, errors, totalMs, maxMs, items, maxItems)
          VALUES (${row.ownerId}, ${row.day}, ${row.tool}, ${row.calls}, ${row.errors}, ${row.totalMs}, ${row.maxMs}, ${row.items}, ${row.maxItems})
          ON CONFLICT (ownerId, day, tool) DO UPDATE SET
            calls = calls + excluded.calls,
            errors = errors + excluded.errors,
            totalMs = totalMs + excluded.totalMs,
            maxMs = max(maxMs, excluded.maxMs),
            items = items + excluded.items,
            maxItems = max(maxItems, excluded.maxItems)`;
      } catch {
        // A deleted owner or a closed database must not break the agent call that follows.
      }
    }
  }

  async usage(ownerId: string, days = 30) {
    await this.flush();
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    return this.db.agentCallDay.findMany({
      where: { ownerId, day: { gte: since } },
      orderBy: [{ day: "desc" }, { calls: "desc" }],
    });
  }
}

/** Size of the list an MCP call carries: the batch dimension of the call. */
export function batchSize(args: unknown) {
  if (!args || typeof args !== "object") return 1;
  let size = 0;
  for (const key of ["changes", "itemIds", "items", "files", "covers", "playlistIds", "sources", "jobIds", "paths", "add", "remove", "exclude"]) {
    const value = (args as Record<string, unknown>)[key];
    if (Array.isArray(value)) size = Math.max(size, value.length);
  }
  return size || 1;
}
