import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import type { ItemAudioQualityDto, TagDto } from "@hibiki/contracts";
import { generativeCover, tagColor, type ColorGroup } from "./tag-colors";

export type ChipState = "plain" | "off" | "on" | "part";

/** Tag chip: the only way tags are drawn. See .ai/design/README.md → «Чип». */
export function TagChip({ tag, state = "plain", count, onClick, onRemove, size, title, className = "", enter, color }: {
  tag: Pick<TagDto, "name" | "color" | "group">;
  state?: ChipState;
  count?: number;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onRemove?: () => void;
  size?: "lg";
  title?: string;
  className?: string;
  enter?: boolean;
  /** Overrides the tag colour, e.g. `var(--g-performance)`. */
  color?: string;
}) {
  const style = { "--c": color ?? tagColor(tag) } as CSSProperties;
  const classes = `ds-chip ${state === "plain" ? "" : state} ${size ?? ""} ${enter ? "enter" : ""} ${className}`;
  const body = <>
    <span className="label">{tag.name}</span>
    {count !== undefined && <span className="n">{count}</span>}
  </>;
  if (onRemove) return <span className={classes} style={style} title={title}>
    {body}
    <button type="button" className="x" aria-label={`Убрать «${tag.name}»`} onClick={onRemove}><X size={11} /></button>
  </span>;
  if (onClick) return <button type="button" className={classes} style={style} title={title} aria-pressed={state === "on" ? true : state === "part" ? "mixed" : state === "off" ? false : undefined} onClick={onClick}>{body}</button>;
  return <span className={classes} style={style} title={title}>{body}</span>;
}

/** Small coloured square with a group icon. */
export function GroupIcon({ group, children }: { group: ColorGroup; children: ReactNode }) {
  return <span className={`ds-gi g-${group}`}>{children}</span>;
}

/** Gradient cover with a monogram for sections and playlists without artwork. */
export function GenerativeCover({ seed, className = "", style }: { seed: string; className?: string; style?: CSSProperties }) {
  const cover = generativeCover(seed);
  return <div className={`ds-gencover ${className}`} style={{ background: cover.background, ...style }} aria-hidden><span>{cover.monogram}</span></div>;
}

/** Tube with liquefied gas: the only way shares and progress are drawn. `value` is a percentage. */
export function Gas({ value, className = "", color }: { value: number; className?: string; color?: string }) {
  return <span className={`gas ${className}`} style={{ "--progress": `${Math.max(0, Math.min(100, value))}%`, ...(color ? { "--g": color } : {}) } as CSSProperties} aria-hidden="true"><b /></span>;
}

/** Several gases in one tube; a part without a colour stays empty. */
export function GasMix({ parts, className = "" }: { parts: { share: number; color?: string }[]; className?: string }) {
  return <span className={`gas mix ${className}`} aria-hidden="true">
    {parts.filter(part => part.share > 0).map((part, index) => <b key={index} className={part.color ? "" : "void"} style={{ "--w": part.share, "--g": part.color } as CSSProperties} />)}
  </span>;
}

/**
 * Highlight that glides to the selected child. Put the returned ref on a
 * positioned container and render `<span className="ds-glide" />` in it.
 */
export function useGlide<T extends HTMLElement>(selector: string) {
  const ref = useRef<T>(null);
  const watch = useRef<{ observer?: ResizeObserver; seen: WeakSet<Element>; placed: string; place: () => void }>(undefined);
  // Every render may move the selection; an unchanged place writes nothing.
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    const place = () => {
      const target = host.querySelector<HTMLElement>(selector);
      const box = target && [target.offsetLeft, target.offsetTop, target.offsetWidth, target.offsetHeight];
      const placed = box ? box.join() : "";
      if (watch.current!.placed === placed) return;
      watch.current!.placed = placed;
      if (!box) { delete host.dataset.glide; return; }
      ["--gx", "--gy", "--gw", "--gh"].forEach((name, index) => host.style.setProperty(name, `${box[index]}px`));
      host.dataset.glide = "on";
    };
    if (!watch.current) {
      watch.current = { seen: new WeakSet(), placed: "", place };
      watch.current.observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => watch.current?.place());
    }
    const { observer, seen } = watch.current;
    watch.current.place = place;
    for (const element of [host, ...host.children]) if (!seen.has(element) && !element.classList.contains("ds-glide")) { seen.add(element); observer?.observe(element); }
    place();
  });
  useLayoutEffect(() => {
    // The first placement must not slide in from the corner.
    const frame = requestAnimationFrame(() => { if (ref.current) ref.current.dataset.glideReady = ""; });
    return () => { cancelAnimationFrame(frame); watch.current?.observer?.disconnect(); watch.current = undefined; };
  }, []);
  return ref;
}

/**
 * Anchored popover on top of the native Popover API: light dismiss, Esc and
 * top layer come from the browser; we only place it next to the anchor.
 */
export function usePopover(placement: "start" | "end" = "start") {
  const anchorRef = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const dismissed = useRef(false);

  const place = useCallback(() => {
    const anchor = anchorRef.current, pop = popRef.current;
    if (!anchor || !pop) return;
    const rect = anchor.getBoundingClientRect();
    const width = pop.offsetWidth, height = pop.offsetHeight;
    const margin = 12;
    let left = placement === "end" ? rect.right - width : rect.left;
    left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
    let top = rect.bottom + 6;
    let origin = "top";
    if (top + height > window.innerHeight - margin && rect.top - height - 6 > margin) {
      top = rect.top - height - 6;
      origin = "bottom";
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.setProperty("--origin", `${origin} ${placement === "end" ? "right" : "left"}`);
  }, [placement]);

  const show = useCallback(() => {
    const pop = popRef.current;
    if (!pop || pop.matches(":popover-open")) return;
    pop.showPopover();
    place();
  }, [place]);
  const hide = useCallback(() => {
    const pop = popRef.current;
    if (pop?.matches(":popover-open")) pop.hidePopover();
  }, []);
  const toggle = useCallback(() => {
    // The browser closes the popover on pointerdown, before this click: the same press must not reopen it.
    if (dismissed.current) { dismissed.current = false; return; }
    if (popRef.current?.matches(":popover-open")) hide(); else show();
  }, [hide, show]);

  useEffect(() => {
    // Runs before the light dismiss: remembers a press on the anchor of an open popover, however long it lasts.
    const press = (event: PointerEvent) => {
      dismissed.current = !!popRef.current?.matches(":popover-open") && event.target instanceof Node && !!anchorRef.current?.contains(event.target);
    };
    // A keyboard click has no press before it.
    const key = () => { dismissed.current = false; };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", press, true); document.removeEventListener("keydown", key, true); };
  }, []);
  useEffect(() => {
    if (!open) return;
    const update = () => place();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    if (popRef.current) observer?.observe(popRef.current);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [open, place]);

  const popoverProps = {
    ref: popRef,
    popover: "auto" as const,
    onToggle: (event: React.ToggleEvent<HTMLDivElement>) => {
      setOpen(event.newState === "open");
    },
  };
  return { anchorRef, popRef, popoverProps, open, show, hide, toggle, place };
}

export function Popover({ control, className = "", children, label }: {
  control: ReturnType<typeof usePopover>;
  className?: string;
  children: ReactNode;
  label?: string;
}) {
  return <div {...control.popoverProps} className={`ds-pop ${className}`} role="dialog" aria-label={label}>
    {control.open ? children : null}
  </div>;
}

/** Side drawer on a modal <dialog>; mounts when `open` becomes true and animates both ways. */
export function Drawer({ open, onClose, children, label, className = "" }: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label: string;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mounted, setMounted] = useState(open);
  useLayoutEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      dialog.close();
      const timer = window.setTimeout(() => setMounted(false), 320);
      return () => window.clearTimeout(timer);
    }
  }, [open, mounted]);
  if (!mounted) return null;
  return <dialog ref={ref} className={`ds-drawer ${className}`} aria-label={label}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    {children}
  </dialog>;
}

export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T;
  options: readonly { value: T; label: ReactNode; title?: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  const ref = useGlide<HTMLDivElement>('[aria-pressed="true"]');
  return <div ref={ref} className="ds-seg" role="group" aria-label={label}>
    <span className="ds-glide" aria-hidden="true" />
    {options.map(option => <button key={option.value} type="button" title={option.title} aria-pressed={option.value === value} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

/** Progress ring for classification completeness, e.g. 5/6. */
export function ProgressRing({ done, total, size = 34 }: { done: number; total: number; size?: number }) {
  const r = size / 2 - 3, length = 2 * Math.PI * r, part = total ? done / total : 0;
  const complete = done >= total;
  return <span className="ds-ring" style={{ width: size, height: size }} title={`Разметка: ${done} из ${total}`}>
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth="3" />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={complete ? "var(--ok)" : "var(--accent)"} strokeWidth="3" strokeLinecap="round"
        strokeDasharray={length} strokeDashoffset={length * (1 - part)} transform={`rotate(-90 ${size / 2} ${size / 2})`} style={{ transition: "stroke-dashoffset var(--t-slow) var(--ease-out), stroke var(--t)" }} />
    </svg>
    <span className="num">{done}/{total}</span>
  </span>;
}

/** Audio quality of a recording: codec and its main number, colored by class. */
export function QualityBadge({ quality, title }: { quality: Pick<ItemAudioQualityDto, "class" | "label">; title?: string }) {
  return <span className={`ds-quality ${quality.class}`} title={title}>{quality.label}</span>;
}
