import { useSyncExternalStore } from "react";

/**
 * Registry of themes. A theme is a CSS file in src/themes with every token of
 * yuki.css; components never name a theme. See .ai/design/README.md → «Темы».
 */
export const themes = {
  yuki: { title: "Юки", chrome: "#0a5672", refraction: new URL("../themes/yuki/ice.webp", import.meta.url).href },
} as const;
export type ThemeId = keyof typeof themes;
export const DEFAULT_THEME: ThemeId = "yuki";

const themeKey = "hibiki:theme", motionKey = "hibiki:living-background";
const listeners = new Set<() => void>();

// Storage only remembers the choice: blocked or full, it must not undo it in this tab.
const chosen = new Map<string, string>();
function read(key: string) {
  if (chosen.has(key)) return chosen.get(key)!;
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string) {
  chosen.set(key, value);
  try { localStorage.setItem(key, value); } catch { /* See above. */ }
  applyTheme();
  listeners.forEach(listener => listener());
}

export function currentTheme(): ThemeId {
  const stored = read(themeKey);
  return stored && Object.hasOwn(themes, stored) ? stored as ThemeId : DEFAULT_THEME;
}
export const setTheme = (id: ThemeId) => write(themeKey, id);
/** Falling snow and drifting gas; off keeps the same picture standing still. */
export const livingBackground = () => read(motionKey) !== "off";
export const setLivingBackground = (on: boolean) => write(motionKey, on ? "on" : "off");

export function applyTheme() {
  const root = document.documentElement, theme = themes[currentTheme()];
  root.dataset.theme = currentTheme();
  root.classList.toggle("calm", !livingBackground());
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme.chrome);
}

function subscribe(change: () => void) {
  listeners.add(change);
  return () => { listeners.delete(change); };
}
export const useLivingBackground = () => useSyncExternalStore(subscribe, livingBackground, () => true);
export const useTheme = () => useSyncExternalStore(subscribe, currentTheme, () => DEFAULT_THEME);
