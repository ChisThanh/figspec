import { describe, it, expect } from "vitest";
import { figmaColorToCss, solidPaintToCss, solidPaintsToCss } from "../src/color.js";

describe("figmaColorToCss", () => {
  it("returns #hex when fully opaque", () => {
    expect(figmaColorToCss({ r: 0, g: 0, b: 0, a: 1 })).toBe("#000000");
    expect(figmaColorToCss({ r: 1, g: 1, b: 1, a: 1 })).toBe("#ffffff");
  });

  it("rounds channels to nearest 0–255", () => {
    // #111827
    expect(figmaColorToCss({ r: 0x11 / 255, g: 0x18 / 255, b: 0x27 / 255, a: 1 })).toBe("#111827");
  });

  it("returns rgba() when translucent", () => {
    expect(figmaColorToCss({ r: 0, g: 0, b: 0, a: 0.08 })).toBe("rgba(0, 0, 0, 0.08)");
  });

  it("folds paint opacity into alpha", () => {
    expect(figmaColorToCss({ r: 0, g: 0, b: 0, a: 1 }, 0.5)).toBe("rgba(0, 0, 0, 0.5)");
  });
});

describe("solidPaintToCss", () => {
  it("picks the first visible solid paint", () => {
    expect(
      solidPaintToCss([
        { type: "SOLID", visible: false, color: { r: 1, g: 0, b: 0, a: 1 } },
        { type: "SOLID", color: { r: 0, g: 1, b: 0, a: 1 } },
      ]),
    ).toBe("#00ff00");
  });

  it("skips non-solid paints and returns undefined when none", () => {
    expect(solidPaintToCss([{ type: "GRADIENT_LINEAR" }])).toBeUndefined();
    expect(solidPaintToCss(undefined)).toBeUndefined();
  });
});

describe("solidPaintsToCss", () => {
  it("collects all visible solid paints", () => {
    expect(
      solidPaintsToCss([
        { type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } },
        { type: "IMAGE" },
        { type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } },
      ]),
    ).toEqual(["#ffffff", "#000000"]);
  });
});
