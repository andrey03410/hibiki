import { useSyncExternalStore } from "react";

/**
 * The only definition of the phone layout (task 29, P01/T01): narrow windows and
 * touch screens in landscape. design-mobile.css repeats this query literally;
 * viewport.test.ts keeps the copies equal.
 */
export const MOBILE_QUERY = "(max-width: 719.98px), (pointer: coarse) and (max-height: 500px)";

function mobileMedia(): MediaQueryList | undefined {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_QUERY) : undefined;
}

export function isMobileLayout(): boolean {
  return mobileMedia()?.matches ?? false;
}

function subscribe(change: () => void) {
  const media = mobileMedia();
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
}

/** Synchronous on the first render, so the phone layout never flashes the desktop one. */
export function useMobileLayout(): boolean {
  return useSyncExternalStore(subscribe, isMobileLayout, () => false);
}
