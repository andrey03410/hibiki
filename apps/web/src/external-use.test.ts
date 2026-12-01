import { afterEach, expect, it, vi } from "vitest";
import type { ExternalUseDto } from "@hibiki/contracts";
import { ApiError, api } from "./api";
import { acknowledgedPath, externalUseBadge, externalUseItems, itemExternalUses, sortedUses, sourceExternalUses, useStateLabel } from "./external-use";

afterEach(() => vi.unstubAllGlobals());
const use = (over: Partial<ExternalUseDto> = {}): ExternalUseDto => ({
  consumer: "douga", consumerTitle: "Douga", projectId: "p1", projectTitle: "Пикер", url: "https://douga.example/p/1", state: "draft", ...over,
});

it("keeps the details of an API error", async () => {
  const details = { items: [{ itemId: "i1", title: "aLIEz", uses: [use()] }] };
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(
    { error: { code: "external_use", message: "Используется", details } }, { status: 409 })));
  const error = await api("/items/i1", "DELETE").catch(failure => failure);
  expect(error).toBeInstanceOf(ApiError);
  expect([error.code, error.status, error.details]).toEqual(["external_use", 409, details]);
  expect(externalUseItems(error)).toEqual(details.items);
});

it("recognizes only a well-formed external_use refusal", () => {
  expect(externalUseItems(new ApiError("external_use", "x", 409, { items: "nope" }))).toBeNull();
  expect(externalUseItems(new ApiError("external_use", "x", 409))).toBeNull();
  expect(externalUseItems(new ApiError("last_source", "x", 409, { items: [] }))).toBeNull();
  expect(externalUseItems(new Error("x"))).toBeNull();
  const broken = { items: [{ itemId: "i1", title: "T", uses: [use(), { consumer: 1 }] }] };
  expect(externalUseItems(new ApiError("external_use", "x", 409, broken))).toEqual([{ itemId: "i1", title: "T", uses: [use()] }]);
});

it("adds the acknowledgement to a path and lists published projects first", () => {
  expect(acknowledgedPath("/items/a", false)).toBe("/items/a");
  expect(acknowledgedPath("/items/a", true)).toBe("/items/a?acknowledgeExternalUse=1");
  expect(acknowledgedPath("/items/a/visual/upload?expectedRevision=0", true))
    .toBe("/items/a/visual/upload?expectedRevision=0&acknowledgeExternalUse=1");
  const draft = use({ projectId: "a", projectTitle: "Б" }), published = use({ projectId: "b", projectTitle: "А", state: "published" });
  expect(sortedUses([draft, published])).toEqual([published, draft]);
  expect([useStateLabel("published"), useStateLabel("draft")]).toEqual(["опубликовано", "черновик"]);
});

it("summarizes uses for the library row badge", () => {
  expect(externalUseBadge(undefined)).toBeNull();
  expect(externalUseBadge([])).toBeNull();
  expect(externalUseBadge([use(), use({ projectId: "p2" })])).toEqual({ label: "Douga · 2", title: "Используется в Douga: 2 проекта" });
  expect(externalUseBadge([use(), use({ consumer: "x", consumerTitle: "X" })])?.label).toBe("Douga, X · 2");
  expect(externalUseBadge([use({ state: "published" })])?.title).toBe("Используется в Douga: 1 проект, опубликован 1");
  expect(itemExternalUses({ id: "i", title: "T", externalUses: [use()] })).toEqual([{ itemId: "i", title: "T", uses: [use()] }]);
  expect(itemExternalUses({ id: "i", title: "T" })).toEqual([]);
});

it("warns before deleting a file only with the projects that use exactly that file", () => {
  const item = { id: "i", title: "T", externalUses: [
    use({ projectId: "a", fileIds: ["f1"] }), use({ projectId: "b" }), use({ projectId: "c", fileIds: ["f2", "f1"] }),
  ] };
  expect(sourceExternalUses(item, { fileId: "f1", externalUse: true })[0]!.uses.map(entry => entry.projectId)).toEqual(["a", "c"]);
  expect(sourceExternalUses(item, { fileId: "f3", externalUse: true })).toEqual([]);
  expect(sourceExternalUses(item, { fileId: "f1" })).toEqual([]);
  expect(sourceExternalUses(item, { externalUse: true })).toEqual([]);
});
