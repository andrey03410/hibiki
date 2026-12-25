import { useLayoutEffect, type ReactNode } from "react";
import { themes, useTheme } from "./theme";

/** Fixed picture behind every page, falling snow and the ice refraction filter. */
export function Scene() {
  const theme = useTheme();
  useLayoutEffect(() => {
    const root = document.documentElement;
    // Width of a classic scrollbar: ice surfaces must match the full-window picture.
    const measure = () => root.style.setProperty("--sbw", `${window.innerWidth - root.clientWidth}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    window.addEventListener("resize", measure);
    // Only Chromium refracts the backdrop through an SVG filter; others keep frosted glass.
    root.classList.toggle("refracts", "userAgentData" in navigator);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  return <div className="scene" aria-hidden="true">
    <div className="snow far" /><div className="snow" />
    <svg width="0" height="0"><filter id="ice" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feImage href={themes[theme].refraction} x="0" y="0" width="256" height="256" result="n" /><feTile in="n" result="t" />
      <feDisplacementMap in="SourceGraphic" in2="t" scale="26" xChannelSelector="R" yChannelSelector="G" />
    </filter></svg>
  </div>;
}

/**
 * Ice slab with the content of a page. Its frost is a small blurred copy of the
 * scene that sticks to the window, so a slab of any height needs no backdrop filter.
 */
export function Slab({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`slab ${className}`}><Frost />{children}</div>;
}
export function Frost() {
  return <div className="frost" aria-hidden="true"><div><i /></div></div>;
}

/** A page: its title and tools stand on the open scene, the content on a slab of ice below. */
export function Page({ head, children, className = "" }: { head?: ReactNode; children?: ReactNode; className?: string }) {
  return <div className={`page ${className}`}>
    {head && <div className="over-scene">{head}</div>}
    {children && <Slab>{children}</Slab>}
  </div>;
}
