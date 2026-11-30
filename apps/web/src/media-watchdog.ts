// Re-evaluate an in-flight timeout when the decoder starts waiting for this range.
export function mediaWatchdog(urgent: () => boolean, expire: () => void) {
  let lastData = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  function check() {
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, (urgent() ? 4000 : 10_000) - (performance.now() - lastData)));
  }
  check();
  return {
    check,
    received() { lastData = performance.now(); check(); },
    close() { clearTimeout(timer); },
  };
}
