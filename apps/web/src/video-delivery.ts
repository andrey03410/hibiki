import type { SourceDto } from "@hibiki/contracts";
import { parseVideoIndex, playableTimes, windowBytes, type TimeRanges2, type VideoIndex } from "./video-index";
import { mediaWatchdog, retryMediaTransfer } from "./media-watchdog";
import { playbackMark } from "./playback-debug";

const MiB = 1024 * 1024;
const PAGE = 64 * 1024;
const INDEX_LIMIT = 8 * MiB;
// The largest library video is 205 MB. Bigger files keep the part around the playhead.
export const VIDEO_BUDGET = 256 * MiB;
const AROUND = 10; // Seconds kept ready on both sides of the playhead.
const PROBE = 256 * 1024; // Media bytes read past a far decoder request.

type ReadFile = (url: string, init: RequestInit) => Promise<Response>;
export type VideoFile = { url: string; size: number; duration: number; indexEnd: number; tailStart?: number; shared?: boolean };
export type VideoMode = "index" | "window" | "watch";
export type VideoCoverage = { playable: TimeRanges2; complete: boolean; indexed: boolean };
type Interval = [number, number];
type Job = { start: number; end: number; kind: "index" | "demand" | "window" | "fill"; priority: RequestPriority; paced: boolean };
type Transfer = Job & { cursor: number; controller: AbortController; checkTimeout?: () => void };
class AccessDenied extends Error {}

export function relayVideoFile(source?: SourceDto, duration?: number | null): VideoFile | undefined {
  if (source?.provider !== "local" || source.mime !== "video/mp4" || !source.streamUrl) return;
  const url = source.streamUrl, size = source.bytes, hint = source.playbackHints;
  const route = source.shared
    ? /^\/api\/(?:shared-items\/[^/?#]+|(?:shared|shared-playlists)\/[^/?#]+\/items\/[^/?#]+)\/sources\/[\w-]+$/
    : /^\/files\/[\w-]+$/;
  if (!route.test(url) || !size || !Number.isSafeInteger(size) || !hint || !duration || !Number.isFinite(duration) || duration <= 0) return;
  const indexEnd = hint.audioStart, tail = hint.tailStart;
  if (!Number.isSafeInteger(indexEnd) || indexEnd <= 0 || indexEnd >= size) return;
  if (tail !== undefined && (!Number.isSafeInteger(tail) || tail <= indexEnd || tail >= size)) return;
  if (indexEnd + (tail === undefined ? 0 : size - tail) > INDEX_LIMIT) return;
  return { url, size, duration, indexEnd, tailStart: tail, shared: source.shared };
}

function rangeHeader(value: string | null, size: number) {
  if (value === null) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start < size && start <= end) return { start, end };
}

// Original MP4 bytes of one video, kept in the tab. The decoder reads them through
// the service worker relay; the tab decides what crosses the network and when.
export class VideoBytes {
  private pages = new Map<number, Uint8Array>();
  private ranges: Interval[] = [];
  private stored = 0;
  private waiters = new Set<() => void>();
  private demands = new Map<symbol, { at: number }>();
  private transfer?: Transfer;
  private lifetime = new AbortController();
  private error?: Error;
  private parsing = false;
  private bulkRate?: number;
  private paced = false;
  private unpaced = false;
  private checkedAt = 0;
  private checking = false;
  index?: VideoIndex;
  mode: VideoMode = "index";
  position = 0;
  fillAllowed = false;
  background = false;
  private targetPosition = -Infinity;
  onChange?: () => void;
  onFailure?: (denied: boolean) => void;
  constructor(readonly file: VideoFile, private read: ReadFile, private budget = VIDEO_BUDGET) {}

  get complete() { return this.ranges[0]?.[0] === 0 && this.ranges[0][1] === this.file.size; }
  get failed() { return !!this.error; }
  byteRanges(): readonly Interval[] { return this.ranges; }
  coverage(): VideoCoverage {
    return { indexed: !!this.index, complete: this.complete,
      playable: this.index ? playableTimes(this.index, this.ranges) : [] };
  }
  configure(mode: VideoMode, position = this.position, fillAllowed = this.fillAllowed) {
    // Compare with the playhead of the last decision, so the window also moves during playback.
    const changed = mode !== this.mode || fillAllowed !== this.fillAllowed || Math.abs(position - this.targetPosition) > 1;
    this.mode = mode;
    this.position = Math.max(0, position);
    this.fillAllowed = fillAllowed;
    this.updatePacing();
    if (changed) {
      this.targetPosition = this.position;
      this.retarget();
    }
    this.checkAccess();
  }
  // A prepared next recording becomes the current one: its background request yields.
  promote() {
    this.background = false;
    this.transfer?.controller.abort();
    this.schedule();
  }

  private wake() {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
  private async until(done: () => boolean) {
    for (;;) {
      if (this.error || this.lifetime.signal.aborted) throw this.error ?? new Error("Video changed");
      if (done()) return;
      await new Promise<void>(resolve => this.waiters.add(resolve));
    }
  }
  private rangeAt(at: number) { return this.ranges.find(([start, end]) => start <= at && at < end); }
  private gap(start: number, limit: number): Interval | undefined {
    let at = Math.max(0, start);
    for (;;) {
      const covered = this.rangeAt(at);
      if (!covered) break;
      at = covered[1];
    }
    if (at >= limit) return;
    return [at, Math.min(limit, this.ranges.find(([lower]) => lower > at)?.[0] ?? limit)];
  }
  private add(start: number, end: number) {
    const before = this.ranges.findIndex(([, hi]) => hi >= start);
    const index = before === -1 ? this.ranges.length : before;
    let last = index;
    while (last < this.ranges.length && this.ranges[last]![0] <= end) {
      start = Math.min(start, this.ranges[last]![0]);
      end = Math.max(end, this.ranges[last]![1]);
      last++;
    }
    this.ranges.splice(index, last - index, [start, end]);
  }
  private subtract(start: number, end: number) {
    this.ranges = this.ranges.flatMap(([a, b]): Interval[] => {
      if (b <= start || a >= end) return [[a, b]];
      return [...(a < start ? [[a, start] as Interval] : []), ...(b > end ? [[end, b] as Interval] : [])];
    });
  }
  private write(at: number, data: Uint8Array) {
    for (let i = 0; i < data.length;) {
      const page = Math.floor((at + i) / PAGE);
      const local = (at + i) % PAGE;
      let buffer = this.pages.get(page);
      if (!buffer) {
        buffer = new Uint8Array(Math.min(this.file.size - page * PAGE, PAGE));
        this.pages.set(page, buffer);
        this.stored += buffer.length;
      }
      const count = Math.min(buffer.length - local, data.length - i);
      buffer.set(data.subarray(i, i + count), local);
      i += count;
    }
    this.add(at, at + data.length);
    this.updatePacing();
    if (this.stored > this.budget) this.evict();
    this.wake();
    this.onChange?.();
  }
  // Drop pages away from the playhead, behind it first. Never the index or the playing window.
  private evict(target = this.budget * .9, behindOnly = false) {
    const keep = this.keepRanges();
    const anchor = this.index && windowBytes(this.index, this.position, this.position)?.[0] || 0;
    const candidates = [...this.pages.keys()].filter(page => {
      const start = page * PAGE, end = start + PAGE;
      return (!behindOnly || end <= anchor) && !keep.some(([a, b]) => start < b && end > a) &&
        !(this.transfer && this.transfer.cursor >= start && this.transfer.cursor < end);
    }).sort((a, b) => {
      const behind = (page: number) => page * PAGE < anchor ? 0 : 1;
      return behind(a) - behind(b) || Math.abs(b * PAGE - anchor) - Math.abs(a * PAGE - anchor);
    });
    for (const page of candidates) {
      if (this.stored <= target) break;
      const buffer = this.pages.get(page)!;
      this.pages.delete(page);
      this.stored -= buffer.length;
      this.subtract(page * PAGE, page * PAGE + buffer.length);
    }
  }
  private keepRanges(): Interval[] {
    const keep: Interval[] = [[0, Math.min(this.file.size, this.file.indexEnd + PROBE)]];
    if (this.file.tailStart !== undefined) keep.push([this.file.tailStart, this.file.size]);
    const window = this.index && windowBytes(this.index, this.position - AROUND, this.position + AROUND);
    if (window) keep.splice(1, 0, [window[0], window[1]]);
    for (const { at } of this.demands.values()) keep.push([at, at + 2 * MiB]);
    return keep;
  }
  private copy(at: number, end: number) {
    const bytes = new Uint8Array(end - at);
    for (let i = 0; i < bytes.length;) {
      const offset = (at + i) % PAGE;
      const buffer = this.pages.get(Math.floor((at + i) / PAGE))!;
      const count = Math.min(bytes.length - i, buffer.length - offset);
      bytes.set(buffer.subarray(offset, offset + count), i);
      i += count;
    }
    return bytes;
  }
  private fail(error: unknown) {
    if (this.lifetime.signal.aborted || this.error) return;
    this.error = error instanceof Error ? error : new Error("Video unavailable");
    this.transfer?.controller.abort();
    this.wake();
    this.onFailure?.(error instanceof AccessDenied);
  }
  private indexGaps(): Interval | undefined {
    return this.gap(0, this.file.indexEnd) ??
      (this.file.tailStart === undefined ? undefined : this.gap(this.file.tailStart, this.file.size));
  }
  private parseIndex() {
    if (this.index || this.parsing || this.indexGaps()) return;
    this.parsing = true;
    const parts = [{ offset: 0, bytes: this.copy(0, this.file.indexEnd) }];
    if (this.file.tailStart !== undefined) parts.push({ offset: this.file.tailStart, bytes: this.copy(this.file.tailStart, this.file.size) });
    void parseVideoIndex(parts).then(index => {
      if (this.lifetime.signal.aborted) return;
      if (!index) throw new Error("Unsupported video index");
      this.index = index;
      playbackMark("video-index", { url: this.file.url });
      this.onChange?.();
      this.retarget();
    }).catch(error => this.fail(error)).finally(() => { this.parsing = false; });
  }
  // Byte range that keeps the moment `at` and the following seconds playable.
  private around(from: number, to: number): Interval | undefined {
    if (!this.index) return;
    const window = windowBytes(this.index, from, to);
    return window && [window[0], window[1]];
  }
  private urgentWindow() {
    if (this.mode === "index" || !this.index) return;
    return this.around(this.position, this.position + AROUND);
  }
  private updatePacing() {
    if (this.unpaced || this.background || !this.index || !this.fillAllowed || this.mode !== "watch") return;
    const threshold = this.paced ? 30 : 60;
    const ahead = this.around(this.position, this.position + threshold);
    const paced = this.file.duration - this.position >= threshold && !!ahead && !this.gap(ahead[0], ahead[1]);
    if (paced === this.paced) return;
    this.paced = paced;
    const active = this.transfer;
    if (active?.kind === "fill" && active.cursor < active.end && active.paced !== paced) active.controller.abort();
  }
  private nextJob(): Job | undefined {
    const size = this.file.size;
    const active = this.mode !== "index";
    const head = this.urgentWindow();
    const window = active ? this.around(this.position - AROUND, this.position + AROUND) : undefined;
    // The decoder waits for these bytes now. Before its metadata event a native player
    // probes the first media samples, so the probe never waits. A read elsewhere is
    // usually one the seek has superseded: it waits until the seconds ahead are loaded.
    const headGap = head && this.gap(head[0], head[1]);
    const probeEnd = this.file.indexEnd + PROBE;
    const near = (at: number) => !!window && at >= window[0] && at < window[1];
    const demand = [...this.demands.values()].reverse().find(({ at }) =>
      !this.rangeAt(at) && (at < probeEnd || near(at) || (!this.background && !headGap)));
    if (demand) {
      // The paced fill, not a decoder read, continues past the window.
      const limit = near(demand.at) ? window![1] : Math.min(size, demand.at < probeEnd ? probeEnd : demand.at + PROBE);
      const gap = this.gap(demand.at, demand.at < this.file.indexEnd ? this.file.indexEnd : limit);
      if (gap) return { start: gap[0], end: gap[1], kind: "demand", priority: "high", paced: false };
    }
    if (!this.index) {
      const gap = this.indexGaps();
      return gap && { start: gap[0], end: gap[1], kind: "index", priority: active ? "high" : "low", paced: false };
    }
    if (head && window) {
      const ahead = headGap;
      if (ahead) {
        // Load ahead in steps of the whole window, not a request per second of playback.
        const reach = this.background ? head[1] : this.around(this.position, this.position + 2 * AROUND)?.[1] ?? head[1];
        return { start: ahead[0], end: this.gap(ahead[0], reach)![1], kind: "window", priority: "high", paced: false };
      }
      // The first media bytes a native decoder probes before it seeks, then the seconds behind.
      const probe = this.gap(this.file.indexEnd, Math.min(size, this.file.indexEnd + PROBE)) ?? this.gap(window[0], window[1]);
      if (probe) return { start: probe[0], end: probe[1], kind: "window", priority: "high", paced: false };
    }
    if (this.mode === "watch" && this.fillAllowed && head) {
      // A video larger than the budget keeps loading ahead and lets old pages go.
      if (this.stored >= this.budget * .85) this.evict(this.budget * .75, true);
      if (this.stored >= this.budget * .85) return;
      const gap = this.gap(head[0], size) ?? (size <= this.budget * .85 ? this.gap(0, size) : undefined);
      if (gap) return { start: gap[0], end: gap[1], kind: "fill", priority: "low", paced: this.paced && !this.unpaced };
    }
  }
  // A moved playhead or a stopped view can make the running request irrelevant.
  private retarget() {
    const active = this.transfer;
    if (active && active.kind !== "demand" && active.kind !== "index") {
      const wanted = this.nextJob();
      if (!wanted || wanted.kind !== active.kind || wanted.start !== active.cursor) active.controller.abort();
    }
    this.schedule();
  }
  schedule() {
    if (this.lifetime.signal.aborted || this.error) return;
    this.parseIndex();
    if (this.transfer) return;
    const job = this.nextJob();
    if (!job) return;
    if (this.background) job.priority = "low";
    const transfer: Transfer = { ...job, cursor: job.start, controller: new AbortController() };
    this.transfer = transfer;
    void this.download(transfer).catch(error => {
      if (!transfer.controller.signal.aborted) this.fail(error);
    }).finally(() => {
      if (this.transfer === transfer) this.transfer = undefined;
      this.schedule();
      this.wake();
    });
  }
  private async download(job: Transfer) {
    const stop = job.controller.signal;
    const openEnded = job.end === this.file.size;
    for (let attempt = 1; ; attempt++) {
      stop.throwIfAborted();
      const resumedAt = job.cursor;
      const timeout = new AbortController();
      const signal = AbortSignal.any([stop, timeout.signal]);
      const watchdog = mediaWatchdog(() => [...this.demands.values()].some(({at}) =>
        at >= job.cursor && at < job.end && !this.rangeAt(at)), () => {
        playbackMark("video-transfer-stall", { at: job.cursor, attempt });
        timeout.abort(new Error("Video transfer stalled"));
      });
      job.checkTimeout = watchdog.check;
      let retryError: unknown;
      try {
        const at = job.cursor, started = performance.now();
        const rate = job.paced ? this.bulkRate ?? Math.ceil(Math.max(64 * 1024, this.file.size / this.file.duration * 2))
          : this.background && job.kind === "window"
          ? Math.ceil(Math.max(128 * 1024, this.file.size / this.file.duration * 2)) : undefined;
        const response = await this.read(this.file.url, {
          headers: { Range: `bytes=${at}-${openEnded ? "" : job.end - 1}`, ...(rate && { "X-Hibiki-Video-Rate": String(rate) }) },
          signal, cache: "no-store", priority: job.priority,
        });
        if ([401, 403, 404].includes(response.status)) {
          await response.body?.cancel();
          throw new AccessDenied("Video access denied");
        }
        if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${at}-${job.end - 1}/${this.file.size}` || !response.body) {
          await response.body?.cancel();
          throw new Error("Unexpected video range");
        }
        this.checkedAt = Date.now();
        if (response.headers.get("X-Hibiki-Media-Unpaced") === "1") this.unpaced = true;
        const reader = response.body.getReader();
        const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          for (;;) {
            signal.throwIfAborted();
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done && job.cursor === job.end) break;
            if (done || value.length > job.end - job.cursor) throw new Error("Incomplete video range");
            if (!value.length) continue;
            watchdog.received();
            const from = job.cursor;
            job.cursor += value.length;
            this.write(from, value);
            // Another region became more urgent, or the next bytes are already here.
            if (job.cursor < job.end && this.rangeAt(job.cursor)) break;
            if (job.kind === "fill" && this.stored >= this.budget * .85) break;
          }
        } catch (error) {
          void reader.cancel().catch(() => {});
          throw error;
        } finally {
          signal.removeEventListener("abort", cancel);
          if (job.cursor < job.end) void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const received = job.cursor - at;
        if (!rate && received >= 512 * 1024) {
          const average = this.file.size / this.file.duration;
          const measured = received * 800 / Math.max(1, performance.now() - started);
          this.bulkRate = Math.ceil(Math.max(64 * 1024, average * 2, measured));
        }
        return;
      } catch (error) {
        if (!stop.aborted && job.cursor === job.end) return;
        if (stop.aborted || error instanceof AccessDenied) throw error;
        // A long fill can stall now and then. Only repeated failures without progress stop it.
        if (job.cursor > resumedAt) attempt = 0;
        retryError = error;
      } finally { watchdog.close(); job.checkTimeout = undefined; }
      await retryMediaTransfer(retryError, Math.max(1, attempt), stop);
    }
  }
  async chunk(key: symbol, at: number, end: number) {
    this.checkAccess();
    if (!this.rangeAt(at)) {
      if (!this.demands.has(key)) playbackMark("video-read", { at, kb: Math.round((at - this.file.indexEnd) / 1024) });
      this.demands.delete(key);
      this.demands.set(key, { at });
      const active = this.transfer;
      const arriving = active && active.cursor <= at && at < Math.min(active.end, active.cursor + 256 * 1024);
      if (active && !arriving && active.kind !== "index" && this.nextJob()?.start !== active.cursor) active.controller.abort();
      active?.checkTimeout?.();
      this.schedule();
      await this.until(() => !this.demands.has(key) || !!this.rangeAt(at));
      if (!this.demands.has(key)) throw new Error("Range cancelled");
    }
    const range = this.rangeAt(at)!;
    return this.copy(at, Math.min(at + PAGE - (at % PAGE), end + 1, range[1]));
  }
  release(key: symbol) {
    if (!this.demands.delete(key)) return;
    this.transfer?.checkTimeout?.();
    this.wake();
    const active = this.transfer;
    if (active?.kind === "demand" && !this.demands.size) active.controller.abort();
  }
  // Retained bytes of a shared video still need the current grant.
  checkAccess() {
    if (!this.file.shared || this.checking || this.lifetime.signal.aborted || Date.now() - this.checkedAt < 10_000) return;
    this.checking = true;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]);
    void this.read(this.file.url, { method: "HEAD", signal, cache: "no-store" }).then(async response => {
      await response.body?.cancel();
      if ([401, 403, 404].includes(response.status)) throw new AccessDenied("Video access denied");
      // A slow or failing check is retried later; only a refused grant stops the video.
      if (response.ok) this.checkedAt = Date.now();
    }).catch(error => { if (error instanceof AccessDenied && !this.lifetime.signal.aborted) this.fail(error); })
      .finally(() => { this.checking = false; });
  }
  close() {
    this.lifetime.abort();
    this.transfer?.controller.abort();
    this.pages.clear();
    this.ranges = [];
    this.stored = 0;
    this.wake();
  }
}

export class VideoDelivery {
  private current?: { token: string; bytes: VideoBytes };
  private next?: { token?: string; bytes: VideoBytes };
  private state?: VideoCoverage;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private mode: VideoMode = "index";
  private position = 0;
  private fillAllowed = false;
  private nextFile?: { file: VideoFile; token?: string; early: boolean };
  constructor(private read: ReadFile = (url, init) => fetch(url, init)) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.state = this.current?.bytes.coverage();
    this.listeners.forEach(listener => listener());
  };
  token() { return this.current?.token; }
  select(file: VideoFile | undefined, token: string, onFailure?: (denied: boolean) => void) {
    if (this.current && file && this.current.bytes.file.url === file.url && this.current.bytes.file.size === file.size &&
        !this.current.bytes.failed) {
      this.current.token = token;
      this.current.bytes.onFailure = onFailure;
      return;
    }
    const staged = this.next?.bytes;
    const reuse = file && staged?.file.url === file.url && staged.file.size === file.size && !staged.failed ? staged : undefined;
    this.current?.bytes.close();
    if (!reuse) staged?.close();
    this.next = undefined;
    if (this.nextFile?.file.url === file?.url) this.nextFile = undefined;
    if (!file) { this.current = undefined; this.publish(); return; }
    const bytes = reuse ?? new VideoBytes(file, this.read);
    this.current = { token, bytes };
    bytes.onChange = () => {
      if (bytes.complete) { this.publish(); this.prepareNext(); }
      else this.timer ??= setTimeout(this.publish, 500);
    };
    bytes.onFailure = onFailure;
    bytes.configure(this.mode, this.position, this.fillAllowed);
    if (reuse) bytes.promote();
    else bytes.schedule();
    this.publish();
  }
  configure(mode: VideoMode, position: number, fillAllowed: boolean) {
    this.mode = mode;
    this.position = position;
    this.fillAllowed = fillAllowed;
    this.current?.bytes.configure(mode, position, fillAllowed);
    if (mode !== "watch" && this.next) { this.next.bytes.close(); this.next = undefined; }
    this.prepareNext();
  }
  follow(position: number) {
    this.position = position;
    this.current?.bytes.configure(this.mode, position, this.fillAllowed);
  }
  // Stage only the index and the first playable window.
  setNext(file: VideoFile | undefined, token?: string, early = false) {
    this.nextFile = file && { file, token, early };
    if (this.next && (!file || this.next.bytes.file.url !== file.url || this.next.bytes.file.size !== file.size ||
        this.next.token !== token)) {
      this.next.bytes.close();
      this.next = undefined;
    }
    this.prepareNext();
  }
  private prepareNext() {
    const candidate = this.nextFile;
    if (!candidate || this.next || this.mode !== "watch" ||
        (!candidate.early && !this.current?.bytes.complete) || candidate.file.url === this.current?.bytes.file.url) return;
    const bytes = new VideoBytes(candidate.file, this.read);
    this.next = { bytes, token: candidate.token };
    bytes.background = true;
    bytes.onFailure = () => { if (this.next?.bytes === bytes) { bytes.close(); this.next = undefined; } };
    bytes.configure("window", 0, false);
  }
  response(token: string, range: string | null) {
    const entry = [this.current, this.next].find(entry => entry?.token === token);
    if (!entry) return;
    const bytes = entry.bytes;
    const current = () => this.current?.bytes === bytes || this.next?.bytes === bytes;
    const size = bytes.file.size;
    const bounds = rangeHeader(range, size);
    if (!bounds) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    const headers = new Headers({
      "Content-Type": "video/mp4", "Content-Length": String(bounds.end - bounds.start + 1),
      "Accept-Ranges": "bytes", "Cache-Control": "private, no-store",
    });
    if (range) headers.set("Content-Range", `bytes ${bounds.start}-${bounds.end}/${size}`);
    let offset = bounds.start;
    const key = Symbol();
    let cancelled = false;
    bytes.checkAccess();
    const stream = new ReadableStream<Uint8Array>({
      pull: async controller => {
        if (cancelled || !current()) throw new Error("Video changed");
        const chunk = await bytes.chunk(key, offset, bounds.end);
        if (cancelled || !current()) throw new Error("Video changed");
        controller.enqueue(chunk);
        offset += chunk.length;
        if (offset > bounds.end) {
          controller.close();
          bytes.release(key);
        }
      },
      cancel() { cancelled = true; bytes.release(key); },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: range ? 206 : 200, headers });
  }
  clear() {
    this.current?.bytes.close();
    this.next?.bytes.close();
    this.current = this.next = undefined;
    this.nextFile = undefined;
    this.publish();
  }
}
