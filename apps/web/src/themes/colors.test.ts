import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { themes } from "../design/theme";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = (folder: string): string[] => readdirSync(folder).flatMap(name => {
  const path = join(folder, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});
const css = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = (text: string) => new Set([...text.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]!));

it("keeps raw colours only in theme files", () => {
  const raw = files(root).filter(path => path.endsWith(".css") && !path.includes("/themes/")).flatMap(path =>
    // #000 is the opaque part of a mask, not a colour.
    [...css(path).replace(/#000\b/g, "").matchAll(/#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^)]*\)|(?<=[:\s,(])(?:white|black)(?=[;\s,)])/gi)].map(match => `${path.slice(root.length)}: ${match[0]}`));
  expect(raw).toEqual([]);
});

it("resolves every token used by the site in every theme", () => {
  const styles = files(root).filter(path => path.endsWith(".css") && !path.includes("/themes/")).map(css).join("\n");
  const code = files(root).filter(path => /\.tsx?$/.test(path) && !path.includes(".test.")).map(path => readFileSync(path, "utf8")).join("\n");
  // var(--name) without a fallback; values set from components are declared in the code.
  const used = new Set([...`${styles}\n${code}`.matchAll(/var\((--[\w-]+)\)/g)].map(match => match[1]!));
  const shared = new Set([...tokens(styles), ...[...code.matchAll(/"(--[\w-]+)"/g)].map(match => match[1]!)]);
  for (const id of Object.keys(themes)) {
    const own = tokens(css(join(root, "themes", `${id}.css`)));
    expect([...used].filter(name => !own.has(name) && !shared.has(name) && !name.endsWith("-"))).toEqual([]);
  }
});
