import { expect, it } from "vitest";
import { deviceLoginNext } from "./device-login";
import { kanameLoginHref } from "./sharing-model";

const id = "A".repeat(42) + "_";
it("follows only a pending app sign-in", () => {
  expect(deviceLoginNext(`?next=${encodeURIComponent(`/api/auth/device/${id}`)}`)).toBe(`/api/auth/device/${id}`);
  for (const next of ["/settings", "https://evil.example", `//evil.example/api/auth/device/${id}`,
    `/api/auth/device/${id}/x`, `/api/auth/device/${id.slice(1)}`, `/api/auth/device/${id}?a=1`])
    expect(deviceLoginNext("?next=" + encodeURIComponent(next))).toBeNull();
  expect(deviceLoginNext("")).toBeNull();
});
it("passes the app sign-in through Kaname", () => {
  expect(kanameLoginHref(`/api/auth/device/${id}`)).toBe(`/api/auth/kaname/login?next=${encodeURIComponent(`/api/auth/device/${id}`)}`);
  expect(kanameLoginHref("/library")).toBe("/api/auth/kaname/login");
});
