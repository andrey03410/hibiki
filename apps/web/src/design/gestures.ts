/**
 * Pure decisions behind touch gestures on the phone layout (task 29, T04/T06).
 * The DOM wiring lives in sheet.ts and the components; these functions are unit-tested.
 */

/** Movement in px after which a press is a drag or scroll, not a tap or long press. */
export const TAP_SLOP = 8;
/** Long press that starts selection in the library. */
export const LONG_PRESS_MS = 450;
/** Height of the sheet top area (grabber and header) that drags the whole sheet. */
export const SHEET_GRAB_ZONE = 56;

export interface DragSample { y: number; t: number }

/** Whether a sheet released after a downward drag closes or springs back. */
export function sheetReleaseCloses(offset: number, height: number, samples: DragSample[]): boolean {
  if (offset <= 0) return false;
  if (offset > Math.max(80, height * 0.3)) return true;
  const last = samples.at(-1), first = samples.find(sample => last && last.t - sample.t <= 120);
  if (!last || !first || last.t === first.t) return false;
  const velocity = (last.y - first.y) / (last.t - first.t);
  return velocity > 0.5 && offset > 24;
}

/** Downward drag follows the finger; upward drag is damped, so a sheet never leaves its top. */
export function sheetOffset(delta: number): number {
  return delta >= 0 ? delta : -Math.sqrt(-delta) * 2;
}

/** A drag of the sheet starts only from its top zone and only when it moves mostly downward. */
export function startsSheetDrag(pointerY: number, sheetTop: number, dx: number, dy: number): boolean {
  if (pointerY - sheetTop > SHEET_GRAB_ZONE) return false;
  return dy > TAP_SLOP && Math.abs(dy) > Math.abs(dx) * 1.2;
}

/** A long press is cancelled by movement beyond the tap slop. */
export function cancelsLongPress(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) > TAP_SLOP;
}

/** New index of a dragged queue row from the finger offset and fixed row height. */
export function reorderTarget(from: number, offset: number, rowHeight: number, count: number): number {
  if (rowHeight <= 0 || count <= 0) return from;
  return Math.max(0, Math.min(count - 1, from + Math.round(offset / rowHeight)));
}

/**
 * History entries pushed for open sheets: `back` closes the topmost one.
 * Each open sheet owns one entry; closing it any other way goes back once.
 */
export class SheetStack<T> {
  private items: T[] = [];
  get depth() { return this.items.length; }
  top() { return this.items.at(-1); }
  has(item: T) { return this.items.includes(item); }
  push(item: T) { if (!this.has(item)) this.items.push(item); return this.items.length; }
  /** Removes an item; returns true when it was the topmost one (its history entry is current). */
  remove(item: T) {
    const index = this.items.indexOf(item);
    if (index < 0) return false;
    this.items.splice(index, 1);
    return index === this.items.length;
  }
  /** History moved back to `depth` sheets: returns the sheets above it, topmost first. */
  popTo(depth: number) {
    const closed: T[] = [];
    while (this.items.length > Math.max(0, depth)) closed.push(this.items.pop()!);
    return closed;
  }
}
