import {
  computeContentHash,
  figmaColorToCss,
  type ExtractedAutoLayout,
  type ExtractedComponent,
  type ExtractedComponentPropertyDefinition,
  type ExtractedComponentPropertyValue,
  type ExtractedComponentSet,
  type ExtractedConstraints,
  type ExtractedEffect,
  type ExtractedExportSetting,
  type ExtractedNode,
  type ExtractedNodeStyles,
  type ExtractedPaint,
  type ExtractedStroke,
  type ExtractedStyledSegment,
  type ExtractedStyle,
  type ExtractedTextProperties,
  type ExtractedVariable,
  type ExtractedVariableCollection,
  type FigmaColor,
  type FigmaRect,
} from "@figspec/core";

const round = (n: number, d = 2): number => {
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

function safeRead<T>(fn: () => T, fallback: T, limitations?: string[], label?: string): T {
  try {
    return fn();
  } catch (err) {
    if (limitations && label) {
      limitations.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return fallback;
  }
}

function isMixedValue(val: unknown, mixedSymbol: unknown): boolean {
  return val !== undefined && mixedSymbol !== undefined && val === mixedSymbol;
}

function toFigmaColor(c: { r: number; g: number; b: number; a?: number }): FigmaColor {
  return {
    r: round(c.r, 4),
    g: round(c.g, 4),
    b: round(c.b, 4),
    a: round(c.a ?? 1, 4),
  };
}

export function inferFontWeight(styleName?: string): number | undefined {
  if (!styleName) return undefined;
  const s = styleName.toLowerCase();
  if (s.includes("thin") || s.includes("hairline")) return 100;
  if (s.includes("extra light") || s.includes("extralight") || s.includes("ultralight")) return 200;
  if (s.includes("light")) return 300;
  if (s.includes("medium")) return 500;
  if (s.includes("semi bold") || s.includes("semibold") || s.includes("demibold")) return 600;
  if (s.includes("extra bold") || s.includes("extrabold") || s.includes("ultrabold")) return 800;
  if (s.includes("bold")) return 700;
  if (s.includes("black") || s.includes("heavy")) return 900;
  if (s.includes("regular") || s.includes("normal") || s.includes("book")) return 400;
  return undefined;
}

export function extractPaints(
  rawPaints: unknown,
  mixedSymbol: unknown,
  imageRefsOut?: Set<string>,
): ExtractedPaint[] | undefined {
  if (!rawPaints || isMixedValue(rawPaints, mixedSymbol) || !Array.isArray(rawPaints)) {
    return undefined;
  }
  const out: ExtractedPaint[] = [];
  for (const p of rawPaints as Array<Record<string, unknown>>) {
    const type = String(p.type ?? "SOLID");
    const paint: ExtractedPaint = {
      type,
      visible: p.visible !== false,
    };
    if (typeof p.opacity === "number") paint.opacity = round(p.opacity, 3);
    if (typeof p.blendMode === "string") paint.blendMode = p.blendMode;

    if (type === "SOLID" && p.color && typeof p.color === "object") {
      const c = p.color as { r: number; g: number; b: number; a?: number };
      const rawColor = toFigmaColor(c);
      paint.rawColor = rawColor;
      paint.color = figmaColorToCss(rawColor, typeof p.opacity === "number" ? p.opacity : 1);
    } else if (type.startsWith("GRADIENT_") && Array.isArray(p.gradientStops)) {
      paint.gradientStops = (p.gradientStops as Array<Record<string, unknown>>).map((gs) => {
        const gc = (gs.color ?? { r: 0, g: 0, b: 0, a: 1 }) as {
          r: number;
          g: number;
          b: number;
          a?: number;
        };
        const rawColor = toFigmaColor(gc);
        return {
          position: round(Number(gs.position ?? 0), 4),
          color: figmaColorToCss(rawColor),
          rawColor,
        };
      });
      if (Array.isArray(p.gradientTransform)) {
        paint.gradientTransform = p.gradientTransform as [[number, number, number], [number, number, number]];
      }
    } else if (type === "IMAGE") {
      const hash = typeof p.imageHash === "string" ? p.imageHash : null;
      paint.imageHash = hash;
      if (hash && imageRefsOut) imageRefsOut.add(hash);
      if (typeof p.scaleMode === "string") paint.scaleMode = p.scaleMode;
    }

    if (p.boundVariables && typeof p.boundVariables === "object") {
      paint.boundVariables = serializeBoundVariables(p.boundVariables as Record<string, unknown>) as
        | Record<string, string>
        | undefined;
    }

    out.push(paint);
  }
  return out.length ? out : undefined;
}

function serializeBoundVariables(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v) continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" && "id" in item ? (item as { id: string }).id : item,
      );
    } else if (typeof v === "object" && "id" in v) {
      out[k] = (v as { id: string }).id;
    } else {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function extractEffects(rawEffects: unknown): ExtractedEffect[] | undefined {
  if (!Array.isArray(rawEffects) || rawEffects.length === 0) return undefined;
  const out: ExtractedEffect[] = [];
  for (const e of rawEffects as Array<Record<string, unknown>>) {
    const eff: ExtractedEffect = {
      type: String(e.type ?? "DROP_SHADOW"),
      visible: e.visible !== false,
    };
    if (e.color && typeof e.color === "object") {
      const raw = toFigmaColor(e.color as { r: number; g: number; b: number; a?: number });
      eff.rawColor = raw;
      eff.color = figmaColorToCss(raw);
    }
    if (e.offset && typeof e.offset === "object") {
      const off = e.offset as { x: number; y: number };
      eff.offset = { x: round(off.x), y: round(off.y) };
    }
    if (typeof e.radius === "number") eff.radius = round(e.radius);
    if (typeof e.spread === "number") eff.spread = round(e.spread);
    if (typeof e.blendMode === "string") eff.blendMode = e.blendMode;
    out.push(eff);
  }
  return out.length ? out : undefined;
}

function extractStrokes(
  node: Record<string, unknown>,
  mixedSymbol: unknown,
): ExtractedStroke | undefined {
  const paints = extractPaints(node.strokes, mixedSymbol);
  if (!paints || paints.length === 0) return undefined;
  const stroke: ExtractedStroke = { paints };

  const sw = node.strokeWeight;
  if (isMixedValue(sw, mixedSymbol)) {
    stroke.weight = "MIXED";
    const iw: NonNullable<ExtractedStroke["individualWeights"]> = {};
    if (typeof node.strokeTopWeight === "number") iw.top = round(node.strokeTopWeight);
    if (typeof node.strokeRightWeight === "number") iw.right = round(node.strokeRightWeight);
    if (typeof node.strokeBottomWeight === "number") iw.bottom = round(node.strokeBottomWeight);
    if (typeof node.strokeLeftWeight === "number") iw.left = round(node.strokeLeftWeight);
    if (Object.keys(iw).length) stroke.individualWeights = iw;
  } else if (typeof sw === "number") {
    stroke.weight = round(sw);
  }

  if (typeof node.strokeAlign === "string") stroke.align = node.strokeAlign;
  if (typeof node.strokeCap === "string") stroke.cap = node.strokeCap;
  if (typeof node.strokeJoin === "string") stroke.join = node.strokeJoin;
  if (Array.isArray(node.dashPattern) && node.dashPattern.length) {
    stroke.dashPattern = (node.dashPattern as number[]).map((d) => round(d));
  }
  return stroke;
}

function extractAutoLayout(node: Record<string, unknown>): ExtractedAutoLayout | undefined {
  const mode = node.layoutMode;
  const hasChildLayout =
    typeof node.layoutAlign === "string" ||
    typeof node.layoutGrow === "number" ||
    typeof node.layoutPositioning === "string";

  if ((mode !== "HORIZONTAL" && mode !== "VERTICAL") && !hasChildLayout) {
    return undefined;
  }

  const layout: ExtractedAutoLayout = {
    mode: mode === "HORIZONTAL" || mode === "VERTICAL" ? mode : "NONE",
  };
  if (typeof node.layoutWrap === "string") layout.wrap = node.layoutWrap;
  if (typeof node.primaryAxisAlignItems === "string") {
    layout.primaryAxisAlignItems = node.primaryAxisAlignItems;
  }
  if (typeof node.counterAxisAlignItems === "string") {
    layout.counterAxisAlignItems = node.counterAxisAlignItems;
  }
  if (typeof node.primaryAxisSizingMode === "string") {
    layout.primaryAxisSizingMode = node.primaryAxisSizingMode;
  }
  if (typeof node.counterAxisSizingMode === "string") {
    layout.counterAxisSizingMode = node.counterAxisSizingMode;
  }
  if (typeof node.itemSpacing === "number") layout.itemSpacing = round(node.itemSpacing);
  if (typeof node.counterAxisSpacing === "number") {
    layout.counterAxisSpacing = round(node.counterAxisSpacing);
  }
  if (typeof node.paddingTop === "number") layout.paddingTop = round(node.paddingTop);
  if (typeof node.paddingRight === "number") layout.paddingRight = round(node.paddingRight);
  if (typeof node.paddingBottom === "number") layout.paddingBottom = round(node.paddingBottom);
  if (typeof node.paddingLeft === "number") layout.paddingLeft = round(node.paddingLeft);
  if (typeof node.layoutAlign === "string") layout.layoutAlign = node.layoutAlign;
  if (typeof node.layoutGrow === "number") layout.layoutGrow = round(node.layoutGrow, 3);
  if (typeof node.layoutPositioning === "string") layout.layoutPositioning = node.layoutPositioning;
  if (typeof node.minWidth === "number" || node.minWidth === null) layout.minWidth = node.minWidth as number | null;
  if (typeof node.maxWidth === "number" || node.maxWidth === null) layout.maxWidth = node.maxWidth as number | null;
  if (typeof node.minHeight === "number" || node.minHeight === null) layout.minHeight = node.minHeight as number | null;
  if (typeof node.maxHeight === "number" || node.maxHeight === null) layout.maxHeight = node.maxHeight as number | null;
  return layout;
}

function extractTextProperties(
  node: Record<string, unknown>,
  mixedSymbol: unknown,
  limitations: string[],
): ExtractedTextProperties | undefined {
  if (node.type !== "TEXT") return undefined;
  const text: ExtractedTextProperties = {
    characters: typeof node.characters === "string" ? node.characters : "",
  };

  const fn = node.fontName;
  if (isMixedValue(fn, mixedSymbol)) {
    text.fontFamily = "MIXED";
    text.fontStyle = "MIXED";
  } else if (fn && typeof fn === "object") {
    const fObj = fn as { family?: string; style?: string };
    if (fObj.family) text.fontFamily = fObj.family;
    if (fObj.style) {
      text.fontStyle = fObj.style;
      text.fontWeight =
        typeof node.fontWeight === "number" ? node.fontWeight : inferFontWeight(fObj.style);
    }
  }
  if (typeof node.fontWeight === "number" && !text.fontWeight) {
    text.fontWeight = node.fontWeight;
  }

  const fs = node.fontSize;
  if (isMixedValue(fs, mixedSymbol)) text.fontSize = "MIXED";
  else if (typeof fs === "number") text.fontSize = round(fs);

  const lh = node.lineHeight;
  if (isMixedValue(lh, mixedSymbol)) text.lineHeight = "MIXED";
  else if (lh && typeof lh === "object") {
    const lObj = lh as { value?: number; unit?: string };
    text.lineHeight = {
      ...(typeof lObj.value === "number" ? { value: round(lObj.value) } : {}),
      unit: String(lObj.unit ?? "AUTO"),
    };
  }

  const ls = node.letterSpacing;
  if (isMixedValue(ls, mixedSymbol)) text.letterSpacing = "MIXED";
  else if (ls && typeof ls === "object") {
    const sObj = ls as { value?: number; unit?: string };
    if (typeof sObj.value === "number") {
      text.letterSpacing = { value: round(sObj.value, 3), unit: String(sObj.unit ?? "PIXELS") };
    }
  }

  if (typeof node.textAlignHorizontal === "string") text.textAlignHorizontal = node.textAlignHorizontal;
  if (typeof node.textAlignVertical === "string") text.textAlignVertical = node.textAlignVertical;

  const td = node.textDecoration;
  if (isMixedValue(td, mixedSymbol)) text.textDecoration = "MIXED";
  else if (typeof td === "string") text.textDecoration = td;

  const tc = node.textCase;
  if (isMixedValue(tc, mixedSymbol)) text.textCase = "MIXED";
  else if (typeof tc === "string") text.textCase = tc;

  if (typeof node.textAutoResize === "string") text.textAutoResize = node.textAutoResize;

  const tsId = node.textStyleId;
  if (isMixedValue(tsId, mixedSymbol)) text.textStyleId = "MIXED";
  else if (typeof tsId === "string" && tsId.length > 0) text.textStyleId = tsId;

  // When mixed styles exist, inspect segments safely if getStyledTextSegments is available
  if (
    typeof node.getStyledTextSegments === "function" &&
    (
      text.fontFamily === "MIXED" ||
      text.fontSize === "MIXED" ||
      text.lineHeight === "MIXED" ||
      text.letterSpacing === "MIXED" ||
      text.textDecoration === "MIXED" ||
      text.textCase === "MIXED"
    )
  ) {
    const segments = safeRead(
      () =>
        (node.getStyledTextSegments as (fields: string[]) => Array<Record<string, unknown>>)([
          "fontName",
          "fontSize",
          "fontWeight",
          "lineHeight",
          "letterSpacing",
          "textDecoration",
          "textCase",
          "fills",
        ]),
      [],
      limitations,
      "getStyledTextSegments",
    );
    if (segments.length > 0) {
      text.styledSegments = segments.slice(0, 100).map((seg) => {
        const sFont = seg.fontName as { family?: string; style?: string } | undefined;
        const sPaints = extractPaints(seg.fills, mixedSymbol);
        const sColor = sPaints?.find((p) => p.type === "SOLID" && p.color)?.color;
        const lineHeight = seg.lineHeight as { value?: number; unit?: string } | undefined;
        const letterSpacing = seg.letterSpacing as { value?: number; unit?: string } | undefined;
        const mapped: ExtractedStyledSegment = {
          start: Number(seg.start ?? 0),
          end: Number(seg.end ?? 0),
          ...(sFont?.family ? { fontFamily: sFont.family } : {}),
          ...(sFont?.style ? { fontStyle: sFont.style } : {}),
          ...(typeof seg.fontWeight === "number"
            ? { fontWeight: seg.fontWeight }
            : inferFontWeight(sFont?.style)
              ? { fontWeight: inferFontWeight(sFont?.style) }
              : {}),
          ...(typeof seg.fontSize === "number" ? { fontSize: round(seg.fontSize) } : {}),
          ...(lineHeight
            ? {
                lineHeight: {
                  ...(typeof lineHeight.value === "number"
                    ? { value: round(lineHeight.value) }
                    : {}),
                  unit: String(lineHeight.unit ?? "AUTO"),
                },
              }
            : {}),
          ...(letterSpacing && typeof letterSpacing.value === "number"
            ? {
                letterSpacing: {
                  value: round(letterSpacing.value, 3),
                  unit: String(letterSpacing.unit ?? "PIXELS"),
                },
              }
            : {}),
          ...(typeof seg.textDecoration === "string" ? { textDecoration: seg.textDecoration } : {}),
          ...(typeof seg.textCase === "string" ? { textCase: seg.textCase } : {}),
          ...(sColor ? { color: sColor } : {}),
        };
        return mapped;
      });
    }
  }

  return text;
}

function bboxFromNode(node: Record<string, unknown>): FigmaRect {
  const abb = node.absoluteBoundingBox as FigmaRect | null | undefined;
  if (abb && typeof abb.width === "number" && typeof abb.height === "number") {
    return {
      x: round(abb.x),
      y: round(abb.y),
      width: round(abb.width),
      height: round(abb.height),
    };
  }
  const abs = node.absoluteTransform as [[number, number, number], [number, number, number]] | undefined;
  const x = abs ? round(abs[0][2]) : typeof node.x === "number" ? round(node.x) : 0;
  const y = abs ? round(abs[1][2]) : typeof node.y === "number" ? round(node.y) : 0;
  const width = typeof node.width === "number" ? round(node.width) : 0;
  const height = typeof node.height === "number" ? round(node.height) : 0;
  return { x, y, width, height };
}

function directNodeHashSummary(node: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  const keys = [
    "id",
    "name",
    "type",
    "visible",
    "characters",
    "fontName",
    "fontSize",
    "lineHeight",
    "letterSpacing",
    "textDecoration",
    "textCase",
    "fills",
    "strokes",
    "effects",
    "layoutMode",
    "itemSpacing",
    "counterAxisSpacing",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "cornerRadius",
    "topLeftRadius",
    "topRightRadius",
    "bottomRightRadius",
    "bottomLeftRadius",
    "opacity",
    "blendMode",
    "componentId",
    "componentProperties",
    "variantProperties",
    "width",
    "height",
  ];
  for (const key of keys) {
    const value = safeRead(() => node[key], undefined);
    if (value !== undefined) summary[key] = value;
  }
  return summary;
}

function nodeHashSummary(node: Record<string, unknown>): Record<string, unknown> {
  const summary = directNodeHashSummary(node);
  if (Array.isArray(node.children)) {
    summary.children = node.children.map((child) => {
      const raw = child as Record<string, unknown>;
      const childSummary = directNodeHashSummary(raw);
      if (Array.isArray(raw.children)) childSummary.childCount = raw.children.length;
      return childSummary;
    });
  }
  return summary;
}

export async function extractNodeFromPlugin(input: {
  node: Record<string, unknown>;
  docId: string;
  pageId: string;
  parentId: string | null;
  depth: number;
  orderIndex: number;
  mixedSymbol: unknown;
}): Promise<{
  extracted: ExtractedNode;
  component?: ExtractedComponent;
  componentSet?: ExtractedComponentSet;
}> {
  const { node, docId, pageId, parentId, depth, orderIndex, mixedSymbol } = input;
  const limitations: string[] = [];
  const imageRefs = new Set<string>();

  const id = String(node.id);
  const name = String(node.name ?? "");
  const type = String(node.type ?? "UNKNOWN");
  const visible = node.visible !== false;
  const locked = typeof node.locked === "boolean" ? node.locked : undefined;
  const bbox = bboxFromNode(node);

  const absRender = safeRead(
    () => node.absoluteRenderBounds as FigmaRect | null | undefined,
    undefined,
  );
  const fills = safeRead(
    () => extractPaints(node.fills, mixedSymbol, imageRefs),
    undefined,
    limitations,
    "fills",
  );
  const strokes = safeRead(
    () => extractStrokes(node, mixedSymbol),
    undefined,
    limitations,
    "strokes",
  );
  const effects = safeRead(
    () => extractEffects(node.effects),
    undefined,
    limitations,
    "effects",
  );
  const layout = safeRead(() => extractAutoLayout(node), undefined);
  const text = safeRead(
    () => extractTextProperties(node, mixedSymbol, limitations),
    undefined,
    limitations,
    "text",
  );

  const constraints = safeRead(() => {
    const c = node.constraints as ExtractedConstraints | undefined;
    return c && typeof c.horizontal === "string" ? c : undefined;
  }, undefined);

  let cornerRadius: number | "MIXED" | undefined;
  let rectangleCornerRadii: [number, number, number, number] | undefined;
  safeRead(() => {
    const cr = node.cornerRadius;
    if (isMixedValue(cr, mixedSymbol)) {
      cornerRadius = "MIXED";
      if (
        typeof node.topLeftRadius === "number" &&
        typeof node.topRightRadius === "number" &&
        typeof node.bottomRightRadius === "number" &&
        typeof node.bottomLeftRadius === "number"
      ) {
        rectangleCornerRadii = [
          round(node.topLeftRadius),
          round(node.topRightRadius),
          round(node.bottomRightRadius),
          round(node.bottomLeftRadius),
        ];
      }
    } else if (typeof cr === "number" && cr !== 0) {
      cornerRadius = round(cr);
    }
  }, undefined);

  const styles: ExtractedNodeStyles = {};
  safeRead(() => {
    if (typeof node.fillStyleId === "string" && node.fillStyleId) styles.fillStyleId = node.fillStyleId;
    if (typeof node.strokeStyleId === "string" && node.strokeStyleId) styles.strokeStyleId = node.strokeStyleId;
    if (typeof node.textStyleId === "string" && node.textStyleId) styles.textStyleId = node.textStyleId;
    if (typeof node.effectStyleId === "string" && node.effectStyleId) styles.effectStyleId = node.effectStyleId;
    if (typeof node.gridStyleId === "string" && node.gridStyleId) styles.gridStyleId = node.gridStyleId;
  }, undefined);

  const boundVariables = safeRead(
    () => serializeBoundVariables(node.boundVariables),
    undefined,
  );

  const exportSettings = safeRead(() => {
    const raw = node.exportSettings;
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    return (raw as Array<Record<string, unknown>>).map((es) => ({
      format: String(es.format ?? "PNG"),
      ...(typeof es.suffix === "string" ? { suffix: es.suffix } : {}),
      ...(es.constraint && typeof es.constraint === "object"
        ? { constraint: es.constraint as ExtractedExportSetting["constraint"] }
        : {}),
    }));
  }, undefined);

  // Component / Instance / ComponentSet metadata
  let componentId: string | undefined;
  let componentKey: string | undefined;
  let componentSetId: string | undefined;
  let componentProperties: Record<string, ExtractedComponentPropertyValue> | undefined;
  let componentPropertyDefinitions: Record<string, ExtractedComponentPropertyDefinition> | undefined;
  let overrides: ExtractedNode["overrides"];
  let variantProperties: Record<string, string> | null | undefined;
  let componentRecord: ExtractedComponent | undefined;
  let componentSetRecord: ExtractedComponentSet | undefined;

  if (type === "INSTANCE") {
    try {
      let main: Record<string, unknown> | null = null;
      if (typeof node.getMainComponentAsync === "function") {
        main = (await (node.getMainComponentAsync as () => Promise<Record<string, unknown> | null>)()) ?? null;
      } else if (node.mainComponent && typeof node.mainComponent === "object") {
        main = node.mainComponent as Record<string, unknown>;
      }
      if (main) {
        componentId = String(main.id);
        if (typeof main.key === "string") componentKey = main.key;
        const mainParent = main.parent as Record<string, unknown> | null | undefined;
        if (mainParent && mainParent.type === "COMPONENT_SET") {
          componentSetId = String(mainParent.id);
        }
      }
    } catch (err) {
      limitations.push(
        `getMainComponentAsync: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    safeRead(() => {
      if (node.componentProperties && typeof node.componentProperties === "object") {
        componentProperties = node.componentProperties as Record<
          string,
          ExtractedComponentPropertyValue
        >;
      }
      if (Array.isArray(node.overrides)) {
        overrides = node.overrides as ExtractedNode["overrides"];
      }
    }, undefined);
  }

  if (type === "COMPONENT") {
    const parentObj = node.parent as Record<string, unknown> | null | undefined;
    const parentSetId = parentObj && parentObj.type === "COMPONENT_SET" ? String(parentObj.id) : null;
    if (parentSetId) componentSetId = parentSetId;
    variantProperties = safeRead(
      () => {
        const properties = node.variantProperties;
        return properties && typeof properties === "object"
          ? (properties as Record<string, string>)
          : undefined;
      },
      undefined,
      limitations,
      "variantProperties",
    );
    componentPropertyDefinitions = safeRead(
      () => {
        const definitions = node.componentPropertyDefinitions;
        return !parentSetId && definitions && typeof definitions === "object"
          ? (definitions as Record<string, ExtractedComponentPropertyDefinition>)
          : undefined;
      },
      undefined,
      limitations,
      "componentPropertyDefinitions",
    );

    componentRecord = {
      docId,
      id,
      ...(typeof node.key === "string" ? { key: node.key } : {}),
      name,
      ...(typeof node.description === "string" && node.description
        ? { description: node.description }
        : {}),
      pageId,
      componentSetId: parentSetId,
      remote: Boolean(node.remote),
      ...(Array.isArray(node.documentationLinks) && node.documentationLinks.length
        ? {
            documentationLinks: (node.documentationLinks as Array<{ uri?: string }>)
              .map((d) => d.uri)
              .filter((u): u is string => Boolean(u)),
          }
        : {}),
      ...(variantProperties ? { variantProperties } : {}),
      ...(componentPropertyDefinitions ? { componentPropertyDefinitions } : {}),
      bbox,
    };
  }

  if (type === "COMPONENT_SET") {
    let variantGroupProperties: Record<string, { values: string[] }> | undefined;
    safeRead(() => {
      if (node.variantGroupProperties && typeof node.variantGroupProperties === "object") {
        variantGroupProperties = node.variantGroupProperties as Record<
          string,
          { values: string[] }
        >;
      }
      if (node.componentPropertyDefinitions && typeof node.componentPropertyDefinitions === "object") {
        componentPropertyDefinitions = node.componentPropertyDefinitions as Record<
          string,
          ExtractedComponentPropertyDefinition
        >;
      }
    }, undefined);

    componentSetRecord = {
      docId,
      id,
      ...(typeof node.key === "string" ? { key: node.key } : {}),
      name,
      ...(typeof node.description === "string" && node.description
        ? { description: node.description }
        : {}),
      pageId,
      remote: Boolean(node.remote),
      ...(variantGroupProperties ? { variantGroupProperties } : {}),
      ...(componentPropertyDefinitions ? { componentPropertyDefinitions } : {}),
      bbox,
    };
  }

  const children = Array.isArray(node.children) ? node.children : [];

  const contentHash = computeContentHash({
    type,
    name,
    width: Math.round(bbox.width),
    height: Math.round(bbox.height),
    fills,
    strokes,
    effects,
    layout,
    text: text ? { characters: text.characters, fontSize: text.fontSize, fontFamily: text.fontFamily } : undefined,
    cornerRadius,
    childCount: children.length,
    children: children.map((child) =>
      nodeHashSummary(child as Record<string, unknown>),
    ),
  });

  const extracted: ExtractedNode = {
    docId,
    id,
    pageId,
    parentId,
    depth,
    orderIndex,
    name,
    type,
    visible,
    ...(locked !== undefined ? { locked } : {}),
    bbox,
    ...(absRender ? { absoluteRenderBounds: absRender } : {}),
    ...(Array.isArray(node.relativeTransform)
      ? {
          relativeTransform: node.relativeTransform as [
            [number, number, number],
            [number, number, number],
          ],
        }
      : {}),
    ...(typeof node.rotation === "number" && node.rotation !== 0
      ? { rotation: round(node.rotation) }
      : {}),
    ...(constraints ? { constraints } : {}),
    ...(layout ? { layout } : {}),
    ...(typeof node.opacity === "number" && node.opacity !== 1
      ? { opacity: round(node.opacity, 3) }
      : {}),
    ...(typeof node.blendMode === "string" && node.blendMode !== "PASS_THROUGH"
      ? { blendMode: node.blendMode }
      : {}),
    ...(typeof node.clipsContent === "boolean" ? { clipsContent: node.clipsContent } : {}),
    ...(cornerRadius !== undefined ? { cornerRadius } : {}),
    ...(rectangleCornerRadii ? { rectangleCornerRadii } : {}),
    ...(fills ? { fills } : {}),
    ...(strokes ? { strokes } : {}),
    ...(effects ? { effects } : {}),
    ...(text ? { text } : {}),
    ...(componentId ? { componentId } : {}),
    ...(componentKey ? { componentKey } : {}),
    ...(componentSetId ? { componentSetId } : {}),
    ...(componentProperties ? { componentProperties } : {}),
    ...(componentPropertyDefinitions ? { componentPropertyDefinitions } : {}),
    ...(overrides?.length ? { overrides } : {}),
    ...(variantProperties ? { variantProperties } : {}),
    ...(Object.keys(styles).length ? { styles } : {}),
    ...(boundVariables ? { boundVariables } : {}),
    ...(exportSettings ? { exportSettings } : {}),
    ...(imageRefs.size ? { imageRefs: [...imageRefs] } : {}),
    ...(typeof node.isMask === "boolean" && node.isMask ? { isMask: true } : {}),
    hasChildren: children.length > 0,
    childCount: children.length,
    contentHash,
    ...(limitations.length ? { limitations } : {}),
  };

  return {
    extracted,
    component: componentRecord,
    componentSet: componentSetRecord,
  };
}

export async function extractDesignSystemFromPlugin(
  api: {
    getLocalPaintStylesAsync?: () => Promise<unknown[]>;
    getLocalTextStylesAsync?: () => Promise<unknown[]>;
    getLocalEffectStylesAsync?: () => Promise<unknown[]>;
    getLocalGridStylesAsync?: () => Promise<unknown[]>;
    variables?: {
      getLocalVariableCollectionsAsync?: () => Promise<unknown[]>;
      getLocalVariablesAsync?: () => Promise<unknown[]>;
    };
  },
  docId: string,
  mixedSymbol: unknown,
): Promise<{
  variableCollections: ExtractedVariableCollection[];
  variables: ExtractedVariable[];
  styles: ExtractedStyle[];
}> {
  const variableCollections: ExtractedVariableCollection[] = [];
  const variables: ExtractedVariable[] = [];
  const styles: ExtractedStyle[] = [];

  if (api.variables?.getLocalVariableCollectionsAsync) {
    try {
      const cols = (await api.variables.getLocalVariableCollectionsAsync()) as Array<
        Record<string, unknown>
      >;
      for (const c of cols) {
        variableCollections.push({
          docId,
          id: String(c.id),
          name: String(c.name ?? ""),
          ...(typeof c.key === "string" ? { key: c.key } : {}),
          defaultModeId: String(c.defaultModeId ?? ""),
          modes: Array.isArray(c.modes)
            ? (c.modes as Array<{ modeId: string; name: string }>)
            : [],
          remote: Boolean(c.remote),
          ...(typeof c.hiddenFromPublishing === "boolean"
            ? { hiddenFromPublishing: c.hiddenFromPublishing }
            : {}),
        });
      }
    } catch {
      // ignore unsupported
    }
  }

  if (api.variables?.getLocalVariablesAsync) {
    try {
      const vars = (await api.variables.getLocalVariablesAsync()) as Array<
        Record<string, unknown>
      >;
      for (const v of vars) {
        variables.push({
          docId,
          id: String(v.id),
          collectionId: String(v.variableCollectionId ?? ""),
          name: String(v.name ?? ""),
          ...(typeof v.key === "string" ? { key: v.key } : {}),
          resolvedType: String(v.resolvedType ?? "STRING"),
          valuesByMode:
            v.valuesByMode && typeof v.valuesByMode === "object"
              ? (v.valuesByMode as Record<string, unknown>)
              : {},
          ...(typeof v.description === "string" && v.description
            ? { description: v.description }
            : {}),
          ...(Array.isArray(v.scopes) ? { scopes: v.scopes as string[] } : {}),
          ...(typeof v.hiddenFromPublishing === "boolean"
            ? { hiddenFromPublishing: v.hiddenFromPublishing }
            : {}),
          remote: Boolean(v.remote),
        });
      }
    } catch {
      // ignore unsupported
    }
  }

  const collectStyles = async (
    loader: (() => Promise<unknown[]>) | undefined,
    styleType: ExtractedStyle["styleType"],
    valueExtractor: (s: Record<string, unknown>) => unknown,
  ) => {
    if (!loader) return;
    try {
      const list = (await loader()) as Array<Record<string, unknown>>;
      for (const s of list) {
        styles.push({
          docId,
          id: String(s.id),
          ...(typeof s.key === "string" ? { key: s.key } : {}),
          name: String(s.name ?? ""),
          styleType,
          ...(typeof s.description === "string" && s.description
            ? { description: s.description }
            : {}),
          remote: Boolean(s.remote),
          value: valueExtractor(s),
        });
      }
    } catch {
      // ignore unsupported
    }
  };

  await collectStyles(api.getLocalPaintStylesAsync, "PAINT", (s) =>
    extractPaints(s.paints, mixedSymbol),
  );
  await collectStyles(api.getLocalTextStylesAsync, "TEXT", (s) => ({
    fontName: s.fontName,
    fontSize: s.fontSize,
    lineHeight: s.lineHeight,
    letterSpacing: s.letterSpacing,
    textDecoration: s.textDecoration,
    textCase: s.textCase,
  }));
  await collectStyles(api.getLocalEffectStylesAsync, "EFFECT", (s) =>
    extractEffects(s.effects),
  );
  await collectStyles(api.getLocalGridStylesAsync, "GRID", (s) => s.layoutGrids ?? []);

  return { variableCollections, variables, styles };
}
