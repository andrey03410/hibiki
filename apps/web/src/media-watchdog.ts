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

const connectionRetryMs = [200, 600, 1600, 3000, 5000];

export function retryMediaTransfer(error: unknown, attempt: number, signal: AbortSignal) {
  signal.throwIfAborted();
  // A lost connection can fail fetch immediately. Leave enough time for it to
  // return, while a bad Range response still gets the shorter retry sequence.
  const delay = error instanceof TypeError ? connectionRetryMs[attempt - 1] : attempt < 3 ? attempt * 200 : undefined;
  if (delay === undefined) throw error;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
