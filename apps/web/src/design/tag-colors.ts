import type { TagDto } from "@hibiki/contracts";

export type ColorGroup = NonNullable<TagDto["group"]> | "performance";

/** Group colours are theme tokens: a theme changes them without touching components. */
export const groupColors: Record<ColorGroup, string> = {
  source: "var(--g-source)",
  artist: "var(--g-artist)",
  genre: "var(--g-genre)",
  mood: "var(--g-mood)",
  extra: "var(--g-extra)",
  performance: "var(--g-performance)",
};

/** Colour every tag gets unless its owner picked another one. */
export const DEFAULT_TAG_COLOR = "#b8a5ff";

const moodColors: Record<string, string> = {
  "спокойная": "var(--mood-calm)",
  "эпичная": "var(--mood-epic)",
  "радостная": "var(--mood-joy)",
  "быстрая": "var(--mood-fast)",
  "мрачная": "var(--mood-dark)",
  "драматичная": "var(--mood-drama)",
  "лиричная": "var(--mood-lyric)",
  "загадочная": "var(--mood-mystery)",
  "меланхоличная": "var(--mood-melancholy)",
  "агрессивная": "var(--mood-rage)",
  "грустная": "var(--mood-melancholy)",
  "романтичная": "var(--mood-lyric)",
  "напряжённая": "var(--mood-drama)",
  "напряженная": "var(--mood-drama)",
};

const moodFallback = ["calm", "epic", "joy", "fast", "mystery", "lyric", "melancholy"].map(name => `var(--mood-${name})`);

function hash(value: string) {
  let h = 0;
  for (const ch of value) h = (h * 31 + ch.codePointAt(0)!) | 0;
  return Math.abs(h);
}

/**
 * Display colour of a tag: an explicit owner colour wins, moods get their own
 * hue by name, every other tag uses its group colour.
 */
export function tagColor(tag: Pick<TagDto, "name" | "color" | "group">): string {
  const own = tag.color?.toLowerCase();
  if (own && /^#[0-9a-f]{6}$/.test(own) && own !== DEFAULT_TAG_COLOR) return own;
  const group = tag.group ?? "extra";
  if (group !== "mood") return groupColors[group];
  const key = tag.name.trim().toLocaleLowerCase("ru");
  return moodColors[key] ?? moodFallback[hash(key) % moodFallback.length]!;
}

/** Deterministic theme gradient for covers without artwork. */
export function generativeCover(seed: string): { background: string; monogram: string } {
  const words = seed.replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  const monogram = (words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "♪").slice(0, 2)).toLocaleUpperCase("ru");
  return {
    background: `var(--art-${hash(seed) % 6})`,
    monogram,
  };
}
