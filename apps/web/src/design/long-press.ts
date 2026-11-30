import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { cancelsLongPress, LONG_PRESS_MS } from "./gestures";

/**
 * Touch long press (task 29, P07/T06): fires after LONG_PRESS_MS without moving,
 * swallows the click that follows and the system context menu. Mouse is ignored,
 * so the desktop keeps its behaviour.
 */
/** True for events from a sheet or popover rendered inside the element (e.g. a row's menu sheet). */
export function fromNestedLayer(event: { target: EventTarget | null; currentTarget: EventTarget | null }) {
  const layer = event.target instanceof Element ? event.target.closest("dialog, [popover]") : null;
  return !!layer && event.currentTarget instanceof Element && event.currentTarget !== layer && event.currentTarget.contains(layer);
}

export function useLongPress(onLongPress: () => void, enabled: boolean) {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const fired = useRef(false);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  const clear = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    start.current = undefined;
  };
  useEffect(() => clear, []);
  if (!enabled) return {};
  return {
    onPointerDown(event: PointerEvent) {
      if (event.pointerType === "mouse" || event.button !== 0 || fromNestedLayer(event)) return;
      fired.current = false;
      start.current = { x: event.clientX, y: event.clientY };
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        fired.current = true;
        start.current = undefined;
        navigator.vibrate?.(8);
        callback.current();
      }, LONG_PRESS_MS);
    },
    onPointerMove(event: PointerEvent) {
      if (start.current && cancelsLongPress(event.clientX - start.current.x, event.clientY - start.current.y)) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onClickCapture(event: MouseEvent) {
      if (!fired.current) return;
      fired.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu(event: MouseEvent) {
      if (start.current || fired.current) event.preventDefault();
    },
  };
}
