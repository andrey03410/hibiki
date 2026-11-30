/**
 * Bottom sheets on the phone layout (task 29, T04/T05). Popovers and modal dialogs
 * already live in the top layer; design-mobile.css turns them into sheets, and this
 * module adds what CSS cannot: a downward drag from the sheet top closes it, and the
 * system Back button closes the topmost sheet instead of leaving the page.
 * Nothing here runs on the desktop layout.
 */
import { isMobileLayout } from "./viewport";
import { SheetStack, sheetOffset, sheetReleaseCloses, startsSheetDrag, type DragSample } from "./gestures";

const SHEETS = ".ds-pop, .directory-menu, dialog.ds-drawer, dialog.modal, dialog.queue-playlist-dialog";
const OPEN_SHEETS = ".ds-pop:popover-open, .directory-menu:popover-open, dialog.ds-drawer[open], dialog.modal[open], dialog.queue-playlist-dialog[open]";
const NO_DRAG = "input, textarea, select, [contenteditable], input[type=range]";

interface Entry { path: string }
const stack = new SheetStack<HTMLElement>();
const entries = new WeakMap<HTMLElement, Entry>();
let ignoredPops = 0;
let afterBack: (() => void) | undefined;

const here = () => location.pathname + location.search;

/** Closes a sheet the way its own UI would: popovers hide, dialogs get a cancellable `cancel`. */
export function closeSheet(sheet: HTMLElement) {
  if (sheet.hasAttribute("popover")) {
    try { sheet.hidePopover(); } catch { /* already hidden */ }
    return;
  }
  if (sheet instanceof HTMLDialogElement && sheet.open) {
    // React components handle `cancel` (Esc) and close through their own state.
    if (sheet.dispatchEvent(new Event("cancel", { cancelable: true }))) sheet.close();
  }
}

function opened(sheet: HTMLElement, replace = false) {
  if (!isMobileLayout() || stack.has(sheet)) return;
  const depth = stack.push(sheet);
  entries.set(sheet, { path: here() });
  const state = { ...(history.state ?? {}), hibikiSheet: depth };
  if (replace) history.replaceState(state, ""); else history.pushState(state, "");
  // An autofocused field would raise the keyboard over half of the new sheet, and an
  // autofocused button looks selected under a finger. Focus moves to the sheet itself,
  // so screen readers stay inside it.
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === sheet || !sheet.contains(active)) return;
    if (!sheet.hasAttribute("tabindex")) sheet.setAttribute("tabindex", "-1");
    sheet.focus({ preventScroll: true });
  });
}

/**
 * Forgets a closed sheet; returns true when its history entry belongs to the current
 * page. A sheet closed by its own controls or unmounted gives its entry back; after a
 * navigation the page changed and going back would undo the navigation.
 */
function closed(sheet: HTMLElement): boolean {
  if (!stack.has(sheet)) return false;
  const entry = entries.get(sheet);
  stack.remove(sheet);
  return entry?.path === here();
}

/** History entries of sheets above the ones still open on this page. */
function staleEntries() {
  const depth = typeof history.state?.hibikiSheet === "number" ? history.state.hibikiSheet : 0;
  return Math.max(0, depth - stack.depth);
}

function goBack(count: number) {
  if (count <= 0) return;
  ignoredPops++;
  history.go(-count);
}

/**
 * Applies the sheets that closed and opened together. A sheet that replaces another
 * one (row menu → item card) takes over its history entry: `back` followed by
 * `pushState` in one task would lose the new entry.
 */
function settle(closes: HTMLElement[], opens: HTMLElement[]) {
  let here = false;
  for (const sheet of closes) if (closed(sheet)) here = true;
  // Counted from the history state, not per sheet: two sheets closing together in any
  // order give back both entries.
  let back = here ? staleEntries() : 0;
  for (const sheet of opens) {
    if (back > 0) { back--; opened(sheet, true); } else opened(sheet);
  }
  goBack(back);
}

/** Closes every open sheet and its history entries, then runs `then` (e.g. a navigation). */
export function leaveSheets(then: () => void) {
  const sheets = stack.popTo(0);
  sheets.forEach(closeSheet);
  const depth = typeof history.state?.hibikiSheet === "number" ? history.state.hibikiSheet : 0;
  if (!depth) { then(); return; }
  afterBack = then;
  goBack(depth);
}

function onPopState() {
  if (ignoredPops > 0) {
    ignoredPops--;
    const next = afterBack;
    afterBack = undefined;
    next?.();
    return;
  }
  const depth = typeof history.state?.hibikiSheet === "number" ? history.state.hibikiSheet : 0;
  stack.popTo(depth).forEach(closeSheet);
  // Back landed on entries of sheets that a navigation closed: skip them, or the
  // next Back press would seem to do nothing.
  if (isMobileLayout() && staleEntries() > 0) goBack(staleEntries());
}

function watchDrag() {
  let sheet: HTMLElement | undefined, pointer = -1, startX = 0, startY = 0, top = 0, dragging = false, offset = 0;
  let samples: DragSample[] = [];
  const reset = (target: HTMLElement, close: boolean) => {
    target.style.transition = `transform var(--t-slow) var(--ease-out)`;
    target.style.transform = close ? "translateY(100%)" : "";
    window.setTimeout(() => {
      if (close) closeSheet(target);
      target.style.transition = "";
      target.style.transform = "";
    }, close ? 200 : 300);
  };
  document.addEventListener("pointerdown", event => {
    if (!isMobileLayout() || event.button !== 0 || !(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>(OPEN_SHEETS);
    if (!target || event.target.closest(NO_DRAG)) return;
    sheet = target; pointer = event.pointerId; startX = event.clientX; startY = event.clientY;
    top = target.getBoundingClientRect().top; dragging = false; offset = 0; samples = [];
  }, true);
  document.addEventListener("pointermove", event => {
    if (!sheet || event.pointerId !== pointer) return;
    const dx = event.clientX - startX, dy = event.clientY - startY;
    if (!dragging) {
      if (!startsSheetDrag(startY, top, dx, dy)) {
        if (Math.hypot(dx, dy) > 12) sheet = undefined;
        return;
      }
      dragging = true;
      sheet.style.transition = "none";
      try { sheet.setPointerCapture(pointer); } catch { /* pointer already released */ }
    }
    offset = sheetOffset(dy);
    samples.push({ y: event.clientY, t: event.timeStamp });
    if (samples.length > 8) samples.shift();
    sheet.style.transform = `translateY(${offset}px)`;
    event.preventDefault();
  }, { capture: true, passive: false });
  const end = (event: PointerEvent) => {
    if (!sheet || event.pointerId !== pointer) return;
    const target = sheet;
    sheet = undefined;
    if (!dragging) return;
    // The finger lifted after a drag: the click it produces must not press a header button.
    const swallow = (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); };
    window.addEventListener("click", swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
    reset(target, event.type === "pointerup" && sheetReleaseCloses(offset, target.offsetHeight, samples));
  };
  document.addEventListener("pointerup", end, true);
  document.addEventListener("pointercancel", end, true);
}

let installed = false;
/** Installs sheet gestures and Back handling once; safe to call from every render. */
export function installSheets() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  document.addEventListener("toggle", event => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches(SHEETS)) return;
    if ((event as ToggleEvent).newState === "open") settle([], [target]); else settle([target], []);
  }, true);
  new MutationObserver(records => {
    // Closes first: a sheet that opens another one (row menu → item card) gives its
    // history entry back before the new sheet takes one.
    const opens: HTMLElement[] = [], closes: HTMLElement[] = [];
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof HTMLDialogElement && record.target.matches(SHEETS)) {
        if (record.target.open) opens.push(record.target); else closes.push(record.target);
      }
      if (record.type === "childList" && record.removedNodes.length) {
        for (const node of record.removedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          // The removed node and every sheet nested inside it (a popover inside a dialog).
          if (node.matches(SHEETS)) closes.push(node);
          closes.push(...node.querySelectorAll<HTMLElement>(SHEETS));
        }
      }
    }
    settle(closes, opens.filter(sheet => sheet.isConnected && (sheet as HTMLDialogElement).open));
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
  window.addEventListener("popstate", onPopState);
  watchDrag();
}
