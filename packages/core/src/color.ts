import type { FigmaColor } from "./v2/types.js";

interface FigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: FigmaColor;
}

const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n * 255)));

/** Figma color (channels 0–1) → CSS. Returns #rrggbb when opaque, rgba() otherwise. */
export function figmaColorToCss(color: FigmaColor, extraOpacity = 1): string {
  const r = clamp(color.r);
  const g = clamp(color.g);
  const b = clamp(color.b);
  const a = round(color.a * extraOpacity, 3);
  if (a >= 1) {
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  }
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** First visible SOLID paint → CSS color, or undefined. */
export function solidPaintToCss(paints?: FigmaPaint[]): string | undefined {
  if (!paints) return undefined;
  for (const p of paints) {
    if (p.visible === false) continue;
    if (p.type === "SOLID" && p.color) {
      return figmaColorToCss(p.color, p.opacity ?? 1);
    }
  }
  return undefined;
}

/** All visible SOLID paints → CSS colors. */
export function solidPaintsToCss(paints?: FigmaPaint[]): string[] {
  if (!paints) return [];
  const out: string[] = [];
  for (const p of paints) {
    if (p.visible === false) continue;
    if (p.type === "SOLID" && p.color) {
      out.push(figmaColorToCss(p.color, p.opacity ?? 1));
    }
  }
  return out;
}

function hex(n: number): string {
  return n.toString(16).padStart(2, "0");
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
