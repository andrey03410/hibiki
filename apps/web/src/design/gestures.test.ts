import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { cancelsLongPress, SheetStack, sheetOffset, sheetReleaseCloses, startsSheetDrag, SHEET_GRAB_ZONE, TAP_SLOP } from "./gestures";
import { MOBILE_QUERY } from "./viewport";

describe("phone media query", () => {
  it("is the same in CSS and JS", () => {
    const css = readFileSync(new URL("../design-mobile.css", import.meta.url), "utf8");
    const queries = [...css.matchAll(/@media ([^{]+)\{/g)].map(match => match[1]!.trim()).filter(query => !query.startsWith("(hover"));
    expect(queries.length).toBeGreaterThan(0);
    expect(new Set(queries)).toEqual(new Set([MOBILE_QUERY]));
  });

  it("keeps every page rule of design-mobile.css inside the phone query", () => {
    const css = readFileSync(new URL("../design-mobile.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const outside = css.slice(0, css.indexOf("@media")).trim();
    expect(outside).toBe(".m-tabbar, .m-grab, .m-player-close { display: none; }");
  });
});

describe("sheet drag", () => {
  it("starts only from the top zone and mostly downward", () => {
    expect(startsSheetDrag(100 + SHEET_GRAB_ZONE - 1, 100, 0, TAP_SLOP + 1)).toBe(true);
    expect(startsSheetDrag(100 + SHEET_GRAB_ZONE + 1, 100, 0, 40)).toBe(false);
    expect(startsSheetDrag(110, 100, 30, 20)).toBe(false);
    expect(startsSheetDrag(110, 100, 0, -20)).toBe(false);
    expect(startsSheetDrag(110, 100, 0, TAP_SLOP)).toBe(false);
  });

  it("follows the finger down and resists upward", () => {
    expect(sheetOffset(50)).toBe(50);
    expect(sheetOffset(-100)).toBeCloseTo(-20);
    expect(sheetOffset(-100)).toBeGreaterThan(-100);
  });

  it("closes after a long or fast drag and springs back otherwise", () => {
    expect(sheetReleaseCloses(200, 600, [])).toBe(true);
    expect(sheetReleaseCloses(60, 600, [{ y: 0, t: 0 }, { y: 60, t: 300 }])).toBe(false);
    expect(sheetReleaseCloses(60, 600, [{ y: 0, t: 0 }, { y: 60, t: 80 }])).toBe(true);
    expect(sheetReleaseCloses(20, 600, [{ y: 0, t: 0 }, { y: 20, t: 10 }])).toBe(false);
    expect(sheetReleaseCloses(-30, 600, [])).toBe(false);
  });
});

describe("long press", () => {
  it("cancels a long press only after the tap slop", () => {
    expect(cancelsLongPress(3, 4)).toBe(false);
    expect(cancelsLongPress(TAP_SLOP, 1)).toBe(true);
  });
});

describe("sheet history stack", () => {
  it("closes the sheets above the depth history went back to", () => {
    const stack = new SheetStack<string>();
    expect(stack.push("menu")).toBe(1);
    expect(stack.push("card")).toBe(2);
    expect(stack.push("card")).toBe(2);
    expect(stack.popTo(1)).toEqual(["card"]);
    expect(stack.popTo(0)).toEqual(["menu"]);
    expect(stack.depth).toBe(0);
  });

  it("reports whether a closed sheet owned the current entry", () => {
    const stack = new SheetStack<string>();
    stack.push("a"); stack.push("b");
    expect(stack.remove("a")).toBe(false);
    expect(stack.remove("b")).toBe(true);
    expect(stack.remove("b")).toBe(false);
  });
});
