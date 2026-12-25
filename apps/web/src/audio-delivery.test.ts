import { describe, expect, it, vi } from "vitest";
import { AudioDelivery, ownedAudioFile } from "./audio-delivery";

const bytes = Uint8Array.from({ length: 1_200_000 }, (_, i) => i % 251);
const file = (id: string) => ({
  url: "/files/" + id, size: bytes.length, mime: "audio/mpeg", prefix: 100_000,
});
function origin() {
  let allowed = true;
  const ranges: string[] = [];
  const fetcher = async (_: string, init: RequestInit) => {
    if (!allowed) return new Response(null, { status: 403 });
    if (init.method === "HEAD") return new Response(null, { headers: { "Content-Length": String(bytes.length) } });
    const range = new Headers(init.headers).get("Range")!;
    const [, a, last] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    const b = last || String(bytes.length - 1);
    ranges.push(range);
    return new Response(bytes.slice(+a, +b + 1), { status: 206, headers: {
      "Content-Range": `bytes ${a}-${b}/${bytes.length}`,
    } });
  };
  return { fetcher, ranges, revoke: () => { allowed = false; } };
}

describe("tab-local audio delivery", () => {
  it("keeps ten seconds of high-bitrate FLAC through the new relay limit", () => {
    const source = { id: "s", provider: "local" as const, status: "available" as const,
      streamUrl: "/files/id/audio", mime: "audio/flac", bytes: 200 * 1024 ** 2,
      playbackHints: {audioStart: 400} };
    expect(ownedAudioFile(source, 260)?.prefix).toBe(8_066_354);
    expect(ownedAudioFile({...source, bytes: 256 * 1024 ** 2 + 1}, 260)).toBeUndefined();
  });
  it("requests the end of an Ogg file together with its start", async () => {
    const size = 7_000_000;
    const ogg = ownedAudioFile({ id: "s", provider: "local", status: "available",
      streamUrl: "/files/id", mime: "audio/ogg", bytes: size, playbackHints: {audioStart: 0} }, 180)!;
    // Chromium reads the last Ogg page (up to 65307 bytes) for the duration before it plays.
    expect(ogg.tailStart).toBe(size - 65_307);
    // A shorter start leaves room on a slow link for the end, which playback also waits for.
    expect(ogg.prefix).toBe(Math.ceil(3 * size / 180));
    const requested: string[] = [];
    const never = new AudioDelivery((_url, init) => {
      requested.push(new Headers(init.headers).get("Range")!);
      return new Promise(() => {});
    });
    never.select(ogg, "ogg");
    void never.start().catch(() => {});
    const tail = Math.floor((size - 65_307) / 32_768) * 32_768;
    expect(requested.sort()).toEqual([`bytes=0-${ogg.prefix - 1}`, `bytes=${tail}-${size - 1}`].sort());
    never.clear();
  });
  it("starts the background fill only after the end the decoder waits for", async () => {
    const server = origin();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    // The end is requested from the start of the decoder's page.
    const tail = bytes.length - 65_307, aligned = Math.floor(tail / 32_768) * 32_768;
    const delivery = new AudioDelivery(async (url, init) => {
      if (new Headers(init.headers).get("Range") === `bytes=${aligned}-${bytes.length - 1}`) await held;
      return server.fetcher(url, init);
    });
    delivery.select({ ...file("song"), mime: "audio/ogg", duration: 60, audioStart: 0, tailStart: tail }, "song");
    const requested = () => server.ranges.map(range => Number(/\d+/.exec(range)![0]));
    void delivery.start().catch(() => {});
    const filled = delivery.fill();
    const reader = delivery.response("song", "bytes=0-")!.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requested()).toEqual([0]);
    // The decoder itself is never held back by the wait.
    for (let at = 65_536; at < 200_000;) at += (await reader.read()).value!.length;
    release();
    await filled;
    expect(delivery.snapshot()?.complete).toBe(true);
    await reader.cancel();
    delivery.clear();
  });
  it("lifts the speed limit of the end when a prepared track is selected", async () => {
    const rates: [string, string | null][] = [];
    const delivery = new AudioDelivery((_url, init) => {
      const headers = new Headers(init.headers);
      rates.push([headers.get("Range")!, headers.get("X-Hibiki-Audio-Rate")]);
      return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    });
    const next = { ...file("next"), mime: "audio/ogg", duration: 60, audioStart: 0, tailStart: 1_114_112 };
    void delivery.prepare(next);
    expect(rates.find(([range]) => range.startsWith("bytes=1114112"))![1]).not.toBeNull();
    rates.length = 0;
    delivery.select(next, "next");
    void delivery.start().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(rates.filter(([range]) => range.startsWith("bytes=1114112"))).toEqual([[`bytes=1114112-${bytes.length - 1}`, null]]);
    delivery.clear();
  });
  it("keeps one request for a short Ogg file", () => {
    const short = ownedAudioFile({ id: "s", provider: "local", status: "available",
      streamUrl: "/files/id", mime: "audio/ogg", bytes: 120_000, playbackHints: {audioStart: 0} }, 3)!;
    expect(short.tailStart).toBeUndefined();
  });
  it("reports a repeated request of the selected track", async () => {
    const server = origin();
    let failures = 1;
    const delivery = new AudioDelivery(async (url, init) => {
      if (failures-- > 0) throw new Error("reset");
      return server.fetcher(url, init);
    });
    const retried = vi.fn();
    delivery.onRetry = retried;
    delivery.select(file("song"), "song");
    await delivery.start();
    expect(retried).toHaveBeenCalledOnce();
    delivery.clear();
  });
  it("prepares more than the startup prefix when the queue can use spare bandwidth", async () => {
    const server = origin();
    const delivery = new AudioDelivery(server.fetcher);
    const next = { ...file("next"), duration: 120, audioStart: 0 };
    delivery.select(file("current"), "current");
    await delivery.start();
    await delivery.prepare(next, true);
    expect(server.ranges).toEqual(["bytes=0-99999", "bytes=0-249999"]);
    delivery.select(next, "next");
    await delivery.start();
    expect(server.ranges).toEqual(["bytes=0-99999", "bytes=0-249999"]);
    delivery.clear();
  });
  it("does not pace a known-duration fill before it has enough audio ahead", async () => {
    const server = origin();
    const transport = vi.fn(server.fetcher);
    const delivery = new AudioDelivery(transport);
    delivery.select({...file("song"), duration: 120}, "song");
    await delivery.start();
    await delivery.fill();
    expect(new Headers(transport.mock.calls[1]![1].headers).has("X-Hibiki-Audio-Rate")).toBe(false);
    delivery.clear();
  });

  it("switches a staged file to paced fill at 60 seconds and lifts pacing below 30", async () => {
    const reads: {range: string; rate: string | null}[] = [];
    const source = {...file("next"), duration: 120, audioStart: 0};
    const delivery = new AudioDelivery(async (_url, init) => {
      const headers = new Headers(init.headers);
      const range = headers.get("Range")!;
      reads.push({ range, rate: headers.get("X-Hibiki-Audio-Rate") });
      const [, first, last] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
      const at = Number(first), end = last ? Number(last) + 1 : source.size;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (reads.length === 2) controller.enqueue(bytes.slice(at, 700_000));
          else if (reads.length !== 3) { controller.enqueue(bytes.slice(at, end)); controller.close(); }
        },
      });
      return new Response(body, { status: 206, headers: { "Content-Range": `bytes ${at}-${end - 1}/${source.size}` } });
    });
    await delivery.prepare(source);
    delivery.select(source, "next");
    const filling = delivery.fill();
    await vi.waitFor(() => expect(reads).toHaveLength(3));
    expect(reads).toEqual([
      { range: "bytes=0-249999", rate: "131072" },
      { range: "bytes=250000-", rate: null },
      { range: "bytes=700000-", rate: "65536" },
    ]);
    delivery.follow(50);
    await filling;
    expect(reads.at(-1)).toEqual({ range: "bytes=700000-", rate: null });
    delivery.clear();
  });
  it("resumes an interrupted range after ten seconds of connection errors", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
    const server = origin();
    const failure = vi.fn();
    const delivery = new AudioDelivery((url, init) => {
      if (performance.now() < 10_000) return Promise.reject(new TypeError("Failed to fetch"));
      return server.fetcher(url, init);
    });
    try {
      delivery.select(file("interrupted"), "interrupted", failure);
      const startup = delivery.start().then(() => "ready", () => "failed");
      await vi.advanceTimersByTimeAsync(11_000);
      await expect(startup).resolves.toBe("ready");
      expect(failure).not.toHaveBeenCalled();
      expect(server.ranges).toEqual(["bytes=0-99999"]);
    } finally {
      delivery.clear();
      vi.useRealTimers();
    }
  });
  it("reuses a prepared prefix, fills holes through EOF once and serves an offline suffix", async () => {
    const server = origin();
    const delivery = new AudioDelivery(server.fetcher);
    await delivery.prepare(file("next"));
    expect(server.ranges).toEqual(["bytes=0-99999"]);
    delivery.select(file("next"), "play");
    const response = delivery.response("play", "bytes=99997-100002")!;
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 99997-100002/1200000");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.slice(99997, 100003));
    await delivery.fill();
    const downloaded = server.ranges.map(range => range.slice(6).split("-").map(n => n ? Number(n) : bytes.length - 1)).sort((a,b) => a[0]-b[0]);
    expect(server.ranges).toEqual(["bytes=0-99999", "bytes=100000-"]);
    expect(downloaded[0][0]).toBe(0);
    expect(downloaded.at(-1)![1]).toBe(bytes.length - 1);
    downloaded.slice(1).forEach(([start], i) => expect(start).toBe(downloaded[i][1] + 1));
    server.revoke();
    expect(new Uint8Array(await delivery.response("play", "bytes=-8")!.arrayBuffer())).toEqual(bytes.slice(-8));
    expect(delivery.response("play", "bytes=1200000-")!.status).toBe(416);
  });
  it("keeps a completed prefix while the current track is seeking", async () => {
    const server = origin();
    const delivery = new AudioDelivery(server.fetcher);
    await delivery.prepare(file("next"));
    delivery.suspendPreparation();
    await delivery.prepare(file("next"));
    delivery.select(file("next"), "next");
    expect(new Uint8Array(await delivery.response("next", "bytes=0-1")!.arrayBuffer())).toEqual(bytes.slice(0, 2));
    expect(server.ranges.filter(range => range.startsWith("bytes=0-"))).toHaveLength(1);
  });
  it("uses the browser fetch receiver for its default transport", async () => {
    const server = origin();
    vi.stubGlobal("fetch", function(this: unknown, url: string, init: RequestInit) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return server.fetcher(url, init);
    });
    try {
      const delivery = new AudioDelivery();
      delivery.select(file("current"), "token");
      expect(new Uint8Array(await delivery.response("token", "bytes=0-1")!.arrayBuffer())).toEqual(bytes.slice(0, 2));
      delivery.clear();
    } finally { vi.unstubAllGlobals(); }
  });
  it("starts the first origin read on a play intent and shares it with the later decoder request", async () => {
    const server = origin();
    const transport = vi.fn(server.fetcher);
    const delivery = new AudioDelivery(transport);
    delivery.select(file("a"), "a");
    expect(server.ranges).toEqual([]);
    await delivery.start();
    expect(server.ranges).toEqual(["bytes=0-99999"]);
    expect(transport.mock.calls[0][1].priority).toBe("high");
    expect(new Uint8Array(await delivery.response("a", "bytes=0-2")!.arrayBuffer())).toEqual(bytes.slice(0, 3));
    expect(server.ranges.filter(range => range === "bytes=0-99999")).toHaveLength(1);
    await delivery.fill();
    expect(transport.mock.calls[1][1].priority).toBe("low");
  });
  it("promotes an owned prefix without HEAD and discards all bytes on denied refill", async () => {
    const server = origin();
    const transport = vi.fn(server.fetcher);
    const delivery = new AudioDelivery(transport);
    await delivery.prepare(file("a"));
    server.revoke();
    const failure = vi.fn();
    delivery.select(file("a"), "a", failure);
    await delivery.start();
    await expect(delivery.fill()).rejects.toThrow();
    expect(transport.mock.calls.some(([,init]) => init.method === "HEAD")).toBe(false);
    expect(failure).toHaveBeenCalledWith("denied");
    expect(delivery.response("a", null)).toBeUndefined();
  });
  it("only promotes owned audio without checking the queue position again", async () => {
    const delivery = new AudioDelivery(origin().fetcher);
    const owned = file("owned");
    const borrowed = { ...file("borrowed"), url: "/api/shared/link/items/b/sources/audio", shared: true };
    await delivery.prepare(owned);
    expect(delivery.isPreparedOwnFile(owned)).toBe(true);
    await delivery.prepare(borrowed);
    expect(delivery.isPreparedOwnFile(borrowed)).toBe(false);
    expect(delivery.isPreparedOwnFile(owned)).toBe(false);
    delivery.clear();
  });
  it("serves a shared prefix while rechecking access, then drops it on revocation", async () => {
    const server = origin();
    let rejectAccess!: () => void;
    const delivery = new AudioDelivery((url, init) => init.method === "HEAD"
      ? new Promise(resolve => { rejectAccess = () => resolve(new Response(null, { status: 403 })); })
      : server.fetcher(url, init));
    const shared = { ...file("a"), shared: true };
    await delivery.prepare(shared);
    const failure = vi.fn();
    delivery.select(shared, "a", failure);
    await delivery.start();
    expect(new Uint8Array(await delivery.response("a", "bytes=0-3")!.arrayBuffer())).toEqual(bytes.slice(0,4));
    rejectAccess();
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith("denied"));
    expect(delivery.response("a", null)).toBeUndefined();
  });
  it("prepares a successor only when the active file is complete", async () => {
    const server = origin();
    const transport = vi.fn(server.fetcher);
    const delivery = new AudioDelivery(transport);
    delivery.select(file("a"), "a");
    await delivery.start();
    await delivery.prepare(file("b"));
    expect(transport.mock.calls.map(([url]) => url)).toEqual(["/files/a"]);
    await delivery.fill();
    await delivery.prepare(file("b"));
    expect(transport.mock.calls.map(([url]) => url)).toEqual(["/files/a", "/files/a", "/files/b"]);
  });
  it("streams the first bytes before the origin finishes its first range", async () => {
    let finish!: () => void;
    const delivery = new AudioDelivery(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([42]));
        finish = () => { controller.enqueue(new Uint8Array(9)); controller.close(); };
      },
    }), { status: 206, headers: { "Content-Range": "bytes 0-9/10" } }));
    delivery.select({ ...file("a"), size: 10, prefix: 10 }, "token");
    const reader = delivery.response("token", null)!.body!.getReader();
    try { expect((await reader.read()).value).toEqual(new Uint8Array([42])); }
    finally { finish(); }
    expect((await reader.read()).value).toHaveLength(9);
  });
  it("aborts the superseded preparation and drops former playback tokens", async () => {
    const request = vi.fn(async (_: string, init: RequestInit) => new Promise<Response>((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })));
    const delivery = new AudioDelivery(request);
    const first = delivery.prepare(file("a"));
    const second = delivery.prepare(file("b"));
    expect(request.mock.calls[0][1].signal!.aborted).toBe(true);
    delivery.select(file("c"), "c");
    expect(request.mock.calls[1][1].signal!.aborted).toBe(true);
    delivery.clear();
    expect(delivery.response("c", null)).toBeUndefined();
    await Promise.all([first, second]);
  });
  it("does not start a discarded range until a consumer reads its stream", async () => {
    const server = origin();
    const delivery = new AudioDelivery(server.fetcher);
    delivery.select(file("a"), "a");
    const response = delivery.response("a", "bytes=10-20")!;
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(server.ranges).toEqual([]);
    await response.body!.cancel();
  });
  it("cancels abandoned seeks while retaining received bytes and one background transfer", async () => {
    const pending = new Set<string>();
    const starts: number[] = [];
    const size = 15 * 1024 * 1024;
    const fetcher = async (_: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!;
      const [from,to] = range.slice(6).split("-").map(n => n ? Number(n) : size - 1);
      starts.push(from);
      pending.add(range);
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(100));
          init.signal!.addEventListener("abort", () => { pending.delete(range); c.error(init.signal!.reason); });
        },
      });
      return new Response(body, { status: 206, headers: { "Content-Range": `bytes ${from}-${to}/${size}` } });
    };
    const delivery = new AudioDelivery(fetcher);
    delivery.select({ ...file("big"), size, prefix: 1000 }, "big");
    for (let index = 1; index <= 8; index++) {
      const at = 1000 + index * 1024 * 1024;
      const reader = delivery.response("big", `bytes=${at}-`)!.body!.getReader();
      expect((await reader.read()).value).toHaveLength(100);
      expect(pending.size).toBe(1);
      await reader.cancel();
      expect(pending.size).toBeLessThanOrEqual(1);
    }
    const reader = delivery.response("big", "bytes=1049676-")!.body!.getReader();
    expect((await reader.read()).value).toHaveLength(100);
    expect(starts).toContain(1049676);
    delivery.clear();
    expect(pending.size).toBe(0);
  });
  it("prepares tail metadata for M4A within the same prefix budget and reuses it at playback", async () => {
    const media = new Uint8Array(bytes.length);
    const view = new DataView(media.buffer);
    view.setUint32(0, 24); media.set(new TextEncoder().encode("ftyp"),4);
    view.setUint32(24, 1_099_976); media.set(new TextEncoder().encode("mdat"),28);
    view.setUint32(1_100_000, 100_000); media.set(new TextEncoder().encode("moov"),1_100_004);
    const reads: string[] = [];
    const transport = async (_: string, init: RequestInit) => {
      if (init.method === "HEAD") return new Response(null,{headers:{"Content-Length":String(media.length)}});
      const range=new Headers(init.headers).get("Range")!; reads.push(range);
      const [from,to]=range.slice(6).split("-").map(n => n ? Number(n) : media.length - 1);
      return new Response(media.slice(from,to+1),{status:206,headers:{"Content-Range":`bytes ${from}-${to}/${media.length}`}});
    };
    const delivery=new AudioDelivery(transport);
    await delivery.prepare({ ...file("next"), mime: "audio/mp4" });
    expect(reads).toEqual(["bytes=0-99999","bytes=1081344-1199999"]);
    delivery.select({ ...file("next"), mime: "audio/mp4" }, "next");
    expect(await delivery.response("next", "bytes=1100004-1100007")!.text()).toBe("moov");
    await delivery.fill();
    expect(reads.filter(r=>r==="bytes=1081344-1199999")).toHaveLength(1);
  });
  it("serves the Chrome decoder's 32 KiB-aligned suffix entirely from the prepared next track", async () => {
    const server = origin();
    const media = {...file("next"), audioStart:32, tailStart:1_100_000, mime:"audio/mp4"};
    const delivery = new AudioDelivery(server.fetcher);
    await delivery.prepare(media);
    delivery.select(media, "next");
    const reads = server.ranges.length;
    // Chromium starts its native range one 16 KiB page before the page containing moov.
    const reader = delivery.decoderResponse("next", "bytes=1081344-")!.body!.getReader();
    const {value} = await reader.read();
    expect(value).toEqual(bytes.slice(1_081_344, 1_081_344 + value!.length));
    expect(server.ranges.slice(reads).some(range => range.startsWith("bytes=1081344-"))).toBe(false);
    await reader.cancel();
    delivery.clear();
  });
  it.each([
    { size:3_932_160, expectedTail:2_097_152 },  // both the 32 KiB page and the index fit
    { size:3_948_544, expectedTail:2_113_536 },  // only the 16 KiB page and the index fit
    { size:3_949_000, expectedTail:2_114_036 },  // only the index itself fits
    { size:3_949_045, expectedTail:null },       // the header has left too little room for the index
  ])("respects the already-read prefix when discovering a legacy M4A index ($size bytes)", async ({size, expectedTail}) => {
    const tailStart = 2_114_036;
    const data = new Uint8Array(size);
    const header = new DataView(data.buffer);
    header.setUint32(0, 16);
    data.set(new TextEncoder().encode("ftyp"),4);
    header.setUint32(16, tailStart - 16);
    data.set(new TextEncoder().encode("mdat"),20);
    header.setUint32(tailStart, size - tailStart);
    data.set(new TextEncoder().encode("moov"),tailStart + 4);
    const ranges: string[] = [];
    const delivery = new AudioDelivery(async (_url, init) => {
      const range = new Headers(init.headers).get("Range")!;
      ranges.push(range);
      const [from,to] = range.slice(6).split("-").map(Number);
      return new Response(data.slice(from,to! + 1), {status:206, headers:{"Content-Range":`bytes ${from}-${to}/${size}`}});
    });
    const file = ownedAudioFile({id:"legacy",provider:"local",status:"available",streamUrl:"/files/legacy",mime:"audio/mp4",bytes:size})!;
    await delivery.prepare(file);
    const expected = ["bytes=0-262143"];
    if (expectedTail !== null) expected.push(`bytes=${expectedTail}-${size-1}`);
    expect(ranges).toEqual(expected);
    delivery.clear();
  });
  it("reserves the beginning and a fitting index when decoder alignment alone would exceed 2 MiB", async () => {
    const limit = 2 * 1024 ** 2;
    const size = 2 * limit + 16_380, tailStart = size - limit + 8192;
    const reads: [number, number][] = [];
    const delivery = new AudioDelivery(async (_url, init) => {
      const [start,end] = new Headers(init.headers).get("Range")!.slice(6).split("-").map(Number);
      reads.push([start!,end!]);
      return new Response(new Uint8Array(end! - start! + 1), { status:206,
        headers:{"Content-Range":`bytes ${start}-${end}/${size}`},
      });
    });
    await delivery.prepare({...file("index"), size, mime:"audio/mp4", audioStart:32, tailStart});
    expect(reads.some(([start,end]) => start <= tailStart && end === size - 1)).toBe(true);
    expect(reads.some(([start]) => start === 0)).toBe(true);
    expect(reads.reduce((total, [a,b]) => total + b - a + 1, 0)).toBeLessThanOrEqual(limit);
    delivery.clear();
  });
  it("budgets header plus ten seconds within 2 MiB for audio with a container index", () => {
    const own = { id: "s", provider: "local" as const, status: "available" as const,
      streamUrl: "/files/id", mime: "audio/mpeg", bytes: 1_000_000 };
    expect(ownedAudioFile({ ...own, playbackHints: {audioStart: 200_000} }, 40)?.prefix).toBe(400_000);
    expect(ownedAudioFile({ ...own, bytes: 128 * 1024 ** 2 }, 1)?.prefix).toBe(2 * 1024 ** 2);
    expect(ownedAudioFile({ ...own, shared: true }, 10)).toBeUndefined();
    expect(ownedAudioFile({ ...own, streamUrl: "/api/shares/x" }, 10)).toBeUndefined();
    expect(ownedAudioFile({ ...own, bytes: 1024 ** 3 }, 10)).toBeUndefined();
  });
});

it("requests the indexed M4A tail immediately and fills the remaining gap once", async () => {
  const server = origin();
  const transport = vi.fn(server.fetcher);
  const delivery = new AudioDelivery(transport);
  delivery.select({...file("m4a"), tailStart: 1_100_000, audioStart: 32, mime: "audio/mp4"}, "a");
  const ready = delivery.start();
  expect(server.ranges).toEqual(expect.arrayContaining(["bytes=0-99999","bytes=1081344-1199999"]));
  await ready;
  await delivery.fill();
  expect(server.ranges.at(-1)).toBe("bytes=100000-1081343");
});

it("retries a stalled body after 10 seconds, preserving the bytes already received", async () => {
  vi.useFakeTimers();
  try {
    const server = origin();
    let stalled = true;
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      if (!stalled) return server.fetcher(url, init);
      stalled = false;
      return new Response(new ReadableStream({start(controller) {controller.enqueue(bytes.slice(0, 10));}}), {
        status: 206, headers: {"Content-Range": "bytes 0-99999/1200000"},
      });
    });
    const delivery = new AudioDelivery(transport);
    delivery.select(file("a"), "a");
    const start = delivery.start();
    await vi.advanceTimersByTimeAsync(9999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(201);
    await start;
    expect(server.ranges).toEqual(["bytes=10-99999"]);
    delivery.clear();
  } finally { vi.useRealTimers(); }
});

it("downloads a 50 MiB file in one prefix and one continuation and preserves its digest offline", async () => {
  const {createHash} = await import("node:crypto");
  const data = new Uint8Array(50 * 1024 ** 2);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const ranges: string[] = [];
  const delivery = new AudioDelivery(async (_, init) => {
    const range = new Headers(init.headers).get("Range")!;
    ranges.push(range);
    const [start, last] = range.slice(6).split("-");
    const end = last ? Number(last) : data.length - 1;
    return new Response(data.slice(+start, end + 1), {status:206,
      headers: {"Content-Range": `bytes ${start}-${end}/${data.length}`}});
  });
  const hash = (view: Uint8Array) => createHash("sha256").update(view).digest("hex");
  const file = ownedAudioFile({id:"a", provider:"local", status:"available", mime:"audio/mpeg",
    bytes:data.length, streamUrl:"/files/a", playbackHints:{audioStart:300000}}, 480)!;
  delivery.select(file, "large");
  await delivery.fill();
  const cached = new Uint8Array(await delivery.response("large", null)!.arrayBuffer());
  expect(hash(cached)).toBe(hash(data));
  const firstEnd = 300000 + Math.ceil(10*(file.size-300000)/480);
  expect(ranges).toEqual([`bytes=300000-${firstEnd-1}`, `bytes=${firstEnd}-`, "bytes=0-299999"]);
});

it("prioritizes a decoder seek into a gap and fills the skipped interval without changing any bytes", async () => {
  const server = origin();
  const transport = vi.fn(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("Range") !== "bytes=100000-") return server.fetcher(url,init);
    return new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(100000, 120000));}}), {
      status:206, headers:{"Content-Range":"bytes 100000-1199999/1200000"},
    });
  });
  const delivery = new AudioDelivery(transport);
  delivery.select(file("a"), "seek");
  await delivery.start();
  const fill = delivery.fill();
  await vi.waitFor(() => expect(delivery.snapshot()?.ranges).toEqual([[0,120000]]));
  expect(new Uint8Array(await delivery.response("seek", "bytes=900000-900003")!.arrayBuffer())).toEqual(bytes.slice(900000,900004));
  await fill;
  const ranges = transport.mock.calls.map(([,init]) => new Headers(init.headers).get("Range"));
  expect(ranges).toEqual(["bytes=0-99999","bytes=100000-","bytes=900000-","bytes=120000-899999"]);
  const {createHash} = await import("node:crypto");
  const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
  expect(sha(new Uint8Array(await delivery.response("seek",null)!.arrayBuffer()))).toBe(sha(bytes));
});

it("detects large ID3v2 headers without indexed metadata for older files", async () => {
  const source = bytes.slice();
  const headerSize = 300_000;
  source.set([73,68,51,4,0,0,headerSize >> 21, (headerSize >> 14) & 127,(headerSize >> 7) & 127,headerSize & 127]);
  const ranges: string[]=[];
  const delivery = new AudioDelivery(async (_,init)=>{
    const range = new Headers(init.headers).get("Range")!;
    ranges.push(range);
    const [from,to] = range.slice(6).split("-").map(Number);
    return new Response(source.slice(from,to+1), {status:206, headers:{"Content-Range":`bytes ${from}-${to}/${source.length}`}});
  });
  const file = ownedAudioFile({id:"a",provider:"local",status:"available",streamUrl:"/files/a",mime:"audio/mpeg",bytes:source.length},120)!;
  await delivery.prepare(file);
  const expected = 300010 + Math.ceil(10*(source.length-300010)/120);
  expect(ranges).toEqual([`bytes=0-${file.prefix-1}`, `bytes=${file.prefix}-${expected-1}`]);
});

it.each([["audio_view_missing", "unsupported"], ["file_not_found", "denied"]])(
  "distinguishes unavailable virtual audio from revoked file access (%s)", async (code, reason) => {
    const delivery = new AudioDelivery(async () => Response.json({error: {code}}, {status:404}));
    const failure = vi.fn();
    delivery.select({...file("movie"),url:"/files/movie/audio"}, "token", failure);
    await expect(delivery.start()).rejects.toThrow();
    expect(failure).toHaveBeenCalledWith(reason);
    expect(delivery.response("token",null)).toBeUndefined();
  });

it.each([33_764, 2_680_000])("starts an MP3 with a %i-byte tag at its first MPEG frame and retains the byte-identical original", async (audioStart) => {
  const raw = new Uint8Array(4 * 1024 * 1024);
  for (let i=0; i<raw.length; i++) raw[i]=i%251;
  const ranges: string[]=[];
  const delivery = new AudioDelivery(async (_, init) => {
    const range=new Headers(init.headers).get("Range")!;
    const [lower,last]=range.slice(6).split("-");
    const end=last?Number(last):raw.length-1;
    ranges.push(range);
    return new Response(raw.slice(+lower,end+1), {status:206, headers:{"Content-Range":`bytes ${lower}-${end}/${raw.length}`}});
  });
  const file=ownedAudioFile({id:"id3",provider:"local",status:"available",streamUrl:"/files/id3",bytes:raw.length,mime:"audio/mpeg", playbackHints:{audioStart}},90)!;
  delivery.select(file,"token");
  const reader=delivery.decoderResponse("token","bytes=0-3")!;
  expect(reader.headers.get("Content-Range")).toBe(`bytes 0-3/${raw.length-audioStart}`);
  expect(new Uint8Array(await reader.arrayBuffer())).toEqual(raw.slice(audioStart,audioStart+4));
  const prefixEnd=audioStart+Math.ceil(10*(raw.length-audioStart)/90);
  await delivery.fill();
  expect(ranges).toEqual([`bytes=${audioStart}-${prefixEnd-1}`, `bytes=${prefixEnd}-`,`bytes=0-${audioStart-1}`]);
  const {createHash}=await import("node:crypto");
  const hash=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
  expect(hash(new Uint8Array(await delivery.response("token",null)!.arrayBuffer()))).toBe(hash(raw));
});

it("uses the observed prefix speed to pace only the continuous background audio request", async () => {
  let clock = 0;
  const timer = vi.spyOn(performance, "now").mockImplementation(() => clock);
  async function rateFor(sampleMs: number) {
    const server = origin();
    const hints: (string | null)[] = [];
    const delivery = new AudioDelivery(async (url, init) => {
      hints.push(new Headers(init.headers).get("X-Hibiki-Audio-Rate"));
      clock += sampleMs;
      return server.fetcher(url, init);
    });
    await delivery.prepare(file("song"));
    delivery.select(file("song"), "play");
    await delivery.fill();
    expect(server.ranges).toEqual(["bytes=0-99999","bytes=100000-"]);
    expect(hints[0]).toBeNull();
    const hint = Number(hints[1]);
    expect(hint).toBeGreaterThanOrEqual(65_536);
    return hint;
  }
  try {
    expect(await rateFor(20)).toBeGreaterThan(5 * await rateFor(200));
  } finally { timer.mockRestore(); }
});

it("preserves the next track when a different cover receives speculative intent", async () => {
  const server = origin();
  const delivery = new AudioDelivery(server.fetcher);
  await delivery.prepare(file("next"));
  await delivery.prepareIntent(file("hover"));
  expect(delivery.isPreparedOwnFile(file("next"))).toBe(true);
});

it("cancels an unused intent prefix and promotes the clicked cover exactly once", async () => {
  const transport = vi.fn(origin().fetcher);
  const delivery = new AudioDelivery(transport);
  await delivery.prepareIntent(file("hover"));
  expect(delivery.isPreparedOwnFile(file("hover"))).toBe(true);
  delivery.cancelIntent();
  expect(delivery.isPreparedOwnFile(file("hover"))).toBe(false);
  await delivery.prepareIntent(file("clicked"));
  delivery.select(file("clicked"), "play");
  await delivery.start();
  expect(transport.mock.calls.filter(([url]) => url === file("clicked").url)).toHaveLength(1);
});

it("accepts revision-bound composition sound in the appropriate access context", () => {
  const local = {id:"a", provider:"local", status:"available", bytes:2000, mime:"audio/mp4"} as const;
  for (const streamUrl of ["/api/shared/link/items/one/sound/4", "/api/shared-playlists/list/items/one/sound/4", "/api/shared-items/saved/sound/4"])
    expect(ownedAudioFile({...local, shared:true, streamUrl})?.url).toBe(streamUrl);
  expect(ownedAudioFile({...local, streamUrl:"/api/items/one/sound/4"})?.shared).toBeUndefined();
  expect(ownedAudioFile({...local, streamUrl:"/api/items/one/sound/4"})?.url).toBe("/api/items/one/sound/4");
  expect(ownedAudioFile({...local, streamUrl:"/api/items/one/visual/4"})).toBeUndefined();
});
