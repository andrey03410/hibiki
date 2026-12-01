import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { testContext } from "./test-utils";
import {
  authenticateConsumer, consumerById, consumers, consumerUser, signFilePath, verifyFileSignature,
} from "./consumers";

const KEY = "douga-test-key-0123456789abcdefghijklmnop";
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("consumer keys", () => {
  it("reads every CONSUMER_<ID>_TOKEN of at least 32 characters", () => {
    vi.stubEnv("CONSUMER_DOUGA_TOKEN", KEY);
    vi.stubEnv("CONSUMER_SHORT_TOKEN", "too-short");
    vi.stubEnv("CONSUMER_MY_APP_TOKEN", KEY + "-other");
    vi.stubEnv("CONSUMER_MY_APP_TITLE", "Моё приложение");
    const list = consumers();
    expect(list.map(c => c.id).sort()).toEqual(["douga", "my-app"]);
    expect(consumerById("douga")?.title).toBe("Douga");
    expect(consumerById("my-app")?.title).toBe("Моё приложение");
    expect(consumerById("short")).toBeUndefined();
  });

  it("warns once about an ignored key without printing it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.stubEnv("CONSUMER_TINY_TOKEN", "short-secret-value");
      vi.stubEnv("CONSUMER_TWIN_TOKEN", KEY);
      vi.stubEnv("KANAME_REPORT_TOKEN", KEY);
      consumers();
      consumers();
      const lines = warn.mock.calls.map(call => call.join(" "));
      expect(lines.filter(line => line.includes("CONSUMER_TINY_TOKEN"))).toHaveLength(1);
      expect(lines.filter(line => line.includes("CONSUMER_TWIN_TOKEN"))).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("short-secret-value");
      expect(lines.join("\n")).not.toContain(KEY);
    } finally { warn.mockRestore(); }
  });

  it("accepts only a configured key and never a Kaname key", () => {
    vi.stubEnv("CONSUMER_DOUGA_TOKEN", KEY);
    expect(authenticateConsumer("Bearer " + KEY).id).toBe("douga");
    for (const header of [undefined, "", "Bearer ", "Bearer " + KEY + "x", KEY, "Bearer " + KEY.slice(1)])
      expect(() => authenticateConsumer(header)).toThrow(expect.objectContaining({ status: 401, code: "consumer_token" }));
    vi.stubEnv("KANAME_SERVICE_TOKEN", KEY);
    expect(consumers()).toEqual([]);
    expect(() => authenticateConsumer("Bearer " + KEY)).toThrow(expect.objectContaining({ code: "consumer_token" }));
  });
});

describe("participant identity", () => {
  it("uses the local login without Kaname", async () => {
    const ctx = await testContext();
    try {
      expect((await consumerUser(ctx.db, "alice")).user.id).toBe(ctx.userId);
      for (const subject of [undefined, "", "nobody"])
        await expect(consumerUser(ctx.db, subject)).rejects.toMatchObject({ status: 403, code: "consumer_subject" });
      await ctx.db.user.update({ where: { id: ctx.userId }, data: { suspended: true } });
      await expect(consumerUser(ctx.db, "alice")).rejects.toMatchObject({ code: "consumer_subject" });
    } finally { await ctx.close(); }
  });

  it("asks Kaname about the participant's Hibiki assignment and caches it", async () => {
    const ctx = await testContext();
    vi.stubEnv("KANAME_ENABLED", "1");
    vi.stubEnv("KANAME_OIDC_ISSUER", "https://issuer.example.test");
    vi.stubEnv("KANAME_URL", "https://kaname.example.test");
    vi.stubEnv("KANAME_OWNER_SUBJECT", "owner");
    vi.stubEnv("KANAME_SERVICE_TOKEN", randomUUID());
    const fetch = vi.fn(async (url: URL) => {
      const subject = url.pathname.split("/").at(-1)!;
      if (subject !== "sub-alice") return new Response(null, { status: 403 });
      return Response.json({ service: "hibiki", subject, login: "alice", role: "user",
        limits: { storageBytes: null, items: null }, permissions: { heavy: false } });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      await ctx.db.user.update({ where: { id: ctx.userId }, data: { kanameIssuer: "https://issuer.example.test", kanameSubject: "sub-alice" } });
      await ctx.db.user.update({ where: { id: ctx.otherUserId }, data: { kanameIssuer: "https://issuer.example.test", kanameSubject: "sub-bob" } });
      expect((await consumerUser(ctx.db, "sub-alice")).user.id).toBe(ctx.userId);
      expect((await consumerUser(ctx.db, "sub-alice")).access?.role).toBe("user");
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(consumerUser(ctx.db, "alice")).rejects.toMatchObject({ code: "consumer_subject" });
      await expect(consumerUser(ctx.db, "sub-bob")).rejects.toMatchObject({ status: 403, code: "kaname_denied" });
    } finally { await ctx.close(); }
  });
});

describe("signed file links", () => {
  const path = "/internal/consumer/v1/files/file-1";
  const now = () => Math.floor(Date.now() / 1000);
  const signed = (overrides: Partial<{ c: string; s: string; e: number; path: string; key: string }> = {}) => {
    const link = { c: "douga", s: "sub alice/1", e: now() + 600, path, key: KEY, ...overrides };
    return { c: link.c, s: link.s, e: String(link.e), g: signFilePath(link.key, link.c, link.s, link.path, link.e) };
  };

  it("checks the signature, the consumer, the path, the subject and the expiry", () => {
    vi.stubEnv("CONSUMER_DOUGA_TOKEN", KEY);
    vi.stubEnv("CONSUMER_OTHER_TOKEN", KEY + "-other");
    expect(verifyFileSignature(signed(), path)).toMatchObject({ consumer: { id: "douga" }, subject: "sub alice/1" });
    const bad = { status: 401, code: "consumer_token" };
    expect(() => verifyFileSignature(signed(), path + "/stream/0")).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature({ ...signed(), s: "someone" }, path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature({ ...signed(), c: "other" }, path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature({ ...signed(), c: "unknown" }, path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature(signed({ key: KEY + "-other" }), path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature({ ...signed(), g: "" }, path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature({ ...signed(), e: "soon" }, path)).toThrow(expect.objectContaining(bad));
    expect(() => verifyFileSignature(signed({ e: now() - 5 }), path))
      .toThrow(expect.objectContaining({ status: 410, code: "consumer_link_expired" }));
    expect(() => verifyFileSignature(signed({ e: now() + 2 * 86400 }), path)).toThrow(expect.objectContaining(bad));
    expect(verifyFileSignature(signed({ e: now() + 86400 }), path).consumer.id).toBe("douga");
  });

  it("matches the contract example of the signature", () => {
    // base64url(HMAC_SHA256(key, c + "\n" + s + "\n" + path + "\n" + e))
    const key = "k".repeat(32), p = "/internal/consumer/v1/files/abc/stream/0";
    const expected = createHmac("sha256", Buffer.from(key, "utf8"))
      .update(["douga", "sub", p, "1767225600"].join("\n")).digest("base64url");
    expect(signFilePath(key, "douga", "sub", p, 1767225600)).toBe(expected);
    expect(expected).not.toMatch(/[=+/]/);
  });
});
