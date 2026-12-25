import { describe, expect, it } from "vitest";
import type { SourceDto } from "@hibiki/contracts";
import { deleteSourceBlock, soundAfterDeletion } from "./source-delete";

const local = (id: string, extra: Partial<SourceDto> = {}): SourceDto =>
  ({ id, provider: "local", status: "available", ...extra });

describe("deleteSourceBlock", () => {
  it("offers deletion of an extra local file", () => {
    const sources = [local("flac"), local("mp3")];
    expect(deleteSourceBlock({ sources }, sources[1]!)).toBeNull();
  });
  it("hides the action for the only playable file, YouTube links and borrowed sources", () => {
    const youtube: SourceDto = { id: "yt", provider: "youtube", status: "available" };
    const lone = local("mp3");
    expect(deleteSourceBlock({ sources: [lone, { ...youtube, status: "unavailable" }] }, lone)).toBe("hidden");
    expect(deleteSourceBlock({ sources: [lone, youtube] }, youtube)).toBe("hidden");
    const borrowed = local("b", { shared: true });
    expect(deleteSourceBlock({ sources: [lone, borrowed] }, borrowed)).toBe("hidden");
  });
  it("offers deletion of a copy while the author's sound is open, with or without an own clip", () => {
    const copy = local("mp3");
    const visual = { soundSourceId: "mp3", streamUrl: "", duration: 1, revision: 1 };
    const sources = [copy, local("b", { shared: true })];
    expect(deleteSourceBlock({ sources }, copy)).toBeNull();
    expect(deleteSourceBlock({ sources, visual }, copy)).toBeNull();
    expect(soundAfterDeletion({ sources, visual }, copy)).toMatch(/Клип останется/);
    expect(soundAfterDeletion({ sources: [copy, local("flac")] }, copy)).toBe("");
    expect(deleteSourceBlock({ sources: [copy, local("b", { shared: true, status: "unavailable" })], visual }, copy)).toBe("hidden");
  });
  it("explains protected originals and the sound of a visual", () => {
    const original = local("wav", { status: "unavailable", reason: "unsupported_codec" });
    const copy = local("copy", { quality: { container: "FLAC", origin: { container: "WAV" } } });
    expect(deleteSourceBlock({ sources: [original, copy, local("mp3")] }, original)).toMatch(/Оригинал/);
    const sources = [local("flac"), local("mp3")];
    expect(deleteSourceBlock({ sources, visual: { soundSourceId: "mp3", streamUrl: "", duration: 1, revision: 1 } }, sources[1]!))
      .toMatch(/видеоряд/);
  });
});
