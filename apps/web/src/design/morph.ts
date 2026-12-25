type Transition = { finished: Promise<void>; ready: Promise<void> };
type Start = (update: () => Promise<void>) => Transition;

/**
 * Runs a page change inside a View Transition: elements that carry a name under
 * `html.morph` (the cover of the current recording) fly to their new place.
 * `ready` tells when the next page is in the document.
 */
export function morph(change: () => void, ready: () => boolean) {
  const start = (document as Document & { startViewTransition?: Start }).startViewTransition;
  if (!start || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return change();
  const root = document.documentElement;
  root.classList.add("morph");
  const transition = start.call(document, () => new Promise<void>(resolve => {
    // Rendering is paused here, so timers are used instead of animation frames.
    let left = 25;
    const check = () => { if (ready() || --left <= 0) resolve(); else setTimeout(check, 10); };
    change();
    check();
  }));
  const done = () => root.classList.remove("morph");
  transition.ready.catch(() => {});
  transition.finished.then(done, done);
}
