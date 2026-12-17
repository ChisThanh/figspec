import type {
  ExtractedEffect,
  ExtractedNode,
  ExtractedPaint,
  ExtractedStyle,
  ExtractedVariable,
} from "@figspec/core";

export const COMPACT_FORMAT =
  "Absent fields hold the Figma default or are not set. x/y are relative to the parent, " +
  "padding is [top,right,bottom,left], lineHeight is px unless suffixed, `tokens` maps a field to its variable, " +
  "`icon` lists the colors of a collapsed vector subtree (use export_node_svg), `childCount` marks children not returned. " +
  "Use detail=detailed for every raw field.";

export interface CompactRefs {
  variables: Map<string, ExtractedVariable>;
  styles: Map<string, ExtractedStyle>;
}

export interface CompactSource {
  node: ExtractedNode;
  children?: CompactSource[];
  assetPaths?: string[];
}

type Fields = Record<string, unknown>;

const ICON_MAX_SIZE = 64;
const VECTOR_TYPES = new Set([
  "VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "STAR", "POLYGON", "RECTANGLE",
]);

const round = (value: number) => Math.round(value * 100) / 100;

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && Object.keys(value as object).length === 0;
}

function prune(fields: Fields, defaults: Fields = {}): Fields {
  return Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => !isEmpty(value) && value !== defaults[key]),
  );
}

function isPainted(paint: ExtractedPaint): boolean {
  if (paint.visible === false || paint.opacity === 0) return false;
  return paint.rawColor?.a !== 0;
}

function paints(list: ExtractedPaint[] | undefined, refs: CompactRefs): Fields[] {
  return (list ?? []).filter(isPainted).map((paint) => {
    const id = paint.boundVariables?.color;
    const token = id ? refs.variables.get(id)?.name ?? id : undefined;
    // A solid color string already carries the paint opacity.
    if (paint.type === "SOLID") return prune({ color: paint.color, token });
    return prune(
      {
        type: paint.type,
        opacity: paint.opacity,
        gradientStops: paint.gradientStops?.map(({ position, color }) => ({ position, color })),
        gradientTransform: paint.gradientTransform,
        imageHash: paint.imageHash,
        scaleMode: paint.scaleMode,
        token,
      },
      { opacity: 1 },
    );
  });
}

function effects(list: ExtractedEffect[] | undefined): Fields[] {
  return (list ?? [])
    .filter((effect) => effect.visible !== false)
    .map(({ type, color, offset, radius, spread }) =>
      prune({ type, color, offset, radius, spread }, { spread: 0 }),
    );
}

function measure(value: { value?: number; unit: string } | string | undefined): unknown {
  if (!value || typeof value === "string") return value;
  if (value.unit === "AUTO" || value.value === undefined) return undefined;
  return value.unit === "PERCENT" ? `${round(value.value)}%` : round(value.value);
}

function layout(node: ExtractedNode): Fields {
  const source = node.layout;
  if (!source) return {};
  const padding = [source.paddingTop, source.paddingRight, source.paddingBottom, source.paddingLeft]
    .map((value) => value ?? 0);
  const auto = source.mode !== "NONE";
  return prune(
    {
      mode: source.mode,
      ...(auto
        ? {
            wrap: source.wrap,
            primaryAxisAlignItems: source.primaryAxisAlignItems,
            counterAxisAlignItems: source.counterAxisAlignItems,
            primaryAxisSizingMode: source.primaryAxisSizingMode,
            counterAxisSizingMode: source.counterAxisSizingMode,
            itemSpacing: source.itemSpacing,
            counterAxisSpacing: source.counterAxisSpacing,
            padding: padding.some((value) => value !== 0) ? padding : undefined,
          }
        : {}),
      layoutAlign: source.layoutAlign,
      layoutGrow: source.layoutGrow,
      layoutPositioning: source.layoutPositioning,
      minWidth: source.minWidth,
      maxWidth: source.maxWidth,
      minHeight: source.minHeight,
      maxHeight: source.maxHeight,
    },
    {
      mode: "NONE",
      wrap: "NO_WRAP",
      primaryAxisAlignItems: "MIN",
      counterAxisAlignItems: "MIN",
      primaryAxisSizingMode: "FIXED",
      counterAxisSizingMode: "FIXED",
      itemSpacing: 0,
      counterAxisSpacing: 0,
      layoutAlign: "INHERIT",
      layoutGrow: 0,
      layoutPositioning: "AUTO",
    },
  );
}

function typography(node: ExtractedNode): Fields {
  const text = node.text;
  if (!text) return {};
  const letterSpacing = measure(text.letterSpacing);
  return prune(
    {
      characters: text.characters,
      fontFamily: text.fontFamily,
      fontStyle: text.fontStyle,
      fontWeight: text.fontWeight,
      fontSize: text.fontSize,
      lineHeight: measure(text.lineHeight),
      letterSpacing: letterSpacing === "0%" ? undefined : letterSpacing,
      textAlignHorizontal: text.textAlignHorizontal,
      textAlignVertical: text.textAlignVertical,
      textDecoration: text.textDecoration,
      textCase: text.textCase,
      textAutoResize: text.textAutoResize,
      // Mixed text has no single style, so its segments are the only source.
      styledSegments: (text.styledSegments?.length ?? 0) > 1 ? text.styledSegments : undefined,
    },
    {
      letterSpacing: 0,
      textAlignHorizontal: "LEFT",
      textAlignVertical: "TOP",
      textDecoration: "NONE",
      textCase: "ORIGINAL",
      textAutoResize: "WIDTH_AND_HEIGHT",
    },
  );
}

function tokens(node: ExtractedNode, refs: CompactRefs): Fields {
  const result: Fields = {};
  const nameOf = (value: unknown) =>
    typeof value === "string" ? refs.variables.get(value)?.name ?? value : value;
  for (const [key, value] of Object.entries(node.boundVariables ?? {})) {
    // Paints carry their own token.
    if (key === "fills" || key === "strokes") continue;
    const names = Array.isArray(value) ? [...new Set(value.map(nameOf))] : [nameOf(value)];
    result[key] = names.length === 1 ? names[0] : names;
  }
  const corners = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];
  if (result.topLeftRadius && corners.every((key) => result[key] === result.topLeftRadius)) {
    result.radius = result.topLeftRadius;
    corners.forEach((key) => delete result[key]);
  }
  return result;
}

function styleNames(node: ExtractedNode, refs: CompactRefs): Fields {
  return prune(
    Object.fromEntries(
      Object.entries(node.styles ?? {}).map(([key, id]) => [
        key.replace(/StyleId$/, ""),
        id ? refs.styles.get(id)?.name ?? id : undefined,
      ]),
    ),
  );
}

/** Colors of a small, fully loaded, vector-only subtree; null when it is anything else. */
function iconColors(source: CompactSource, refs: CompactRefs): string[] | null {
  const { width, height } = source.node.bbox;
  if (Math.max(width, height) > ICON_MAX_SIZE || !source.children?.length) return null;
  const colors = new Set<string>();
  let hasVector = false;
  const visit = (child: CompactSource): boolean => {
    const { node } = child;
    if (!node.visible) return true;
    const isShape = VECTOR_TYPES.has(node.type);
    const own = [...paints(node.fills, refs), ...paints(node.strokes?.paints, refs)];
    if (isShape) {
      if (node.type === "VECTOR" || node.type === "BOOLEAN_OPERATION") hasVector = true;
      if (own.some((paint) => paint.type)) return false;
      own.forEach((paint) => colors.add([paint.color, paint.token].filter(Boolean).join(" ")));
      return true;
    }
    if (node.type === "TEXT" || own.length || effects(node.effects).length) return false;
    if (node.childCount > (child.children?.length ?? 0)) return false;
    return (child.children ?? []).every(visit);
  };
  return source.children.every(visit) && hasVector ? [...colors] : null;
}

export function compactTree(
  source: CompactSource,
  refs: CompactRefs,
  parent?: ExtractedNode,
  maxDepth = Infinity,
): Fields {
  const { node } = source;
  const loaded = maxDepth > 0 ? source.children ?? [] : [];
  const visible = loaded.filter((child) => child.node.visible);
  const icon = parent ? iconColors(source, refs) : null;
  const strokePaints = paints(node.strokes?.paints, refs);
  const constraints = node.constraints;
  const properties = Object.fromEntries(
    Object.entries(node.componentProperties ?? {}).map(([key, property]) => [key, property.value]),
  );

  return prune(
    {
      id: node.id,
      name: node.name,
      type: node.type,
      ...(parent ? {} : { pageId: node.pageId, parentId: node.parentId }),
      geometry: prune(
        {
          x: parent ? round(node.bbox.x - parent.bbox.x) : undefined,
          y: parent ? round(node.bbox.y - parent.bbox.y) : undefined,
          width: round(node.bbox.width),
          height: round(node.bbox.height),
          rotation: node.rotation === undefined ? undefined : round(node.rotation),
          constraints:
            constraints && (constraints.horizontal !== "MIN" || constraints.vertical !== "MIN")
              ? constraints
              : undefined,
        },
        { rotation: 0 },
      ),
      hidden: node.visible ? undefined : true,
      opacity: node.opacity === undefined ? undefined : round(node.opacity),
      blendMode: node.blendMode,
      clipsContent: node.clipsContent || undefined,
      isMask: node.isMask || undefined,
      layout: layout(node),
      typography: typography(node),
      fills: paints(node.fills, refs),
      strokes: strokePaints.length
        ? prune({
            paints: strokePaints,
            weight: node.strokes?.weight,
            individualWeights: node.strokes?.individualWeights,
            align: node.strokes?.align,
            dashPattern: node.strokes?.dashPattern,
          })
        : undefined,
      radius: node.cornerRadius === "MIXED" ? node.rectangleCornerRadii ?? "MIXED" : node.cornerRadius,
      effects: effects(node.effects),
      component: prune({
        componentId: node.componentId,
        componentSetId: node.componentSetId,
        properties,
        definitions: node.componentPropertyDefinitions,
        variantProperties: isEmpty(properties) ? node.variantProperties : undefined,
      }),
      styles: styleNames(node, refs),
      tokens: tokens(node, refs),
      imageRefs: node.imageRefs,
      exportSettings: node.exportSettings,
      localPaths: source.assetPaths,
      limitations: node.limitations,
      ...(icon
        ? { icon: icon.length ? icon : ["unknown"] }
        : {
            childCount: node.childCount > loaded.length ? node.childCount : undefined,
            hiddenChildren: loaded.length - visible.length,
            children: visible.map((child) => compactTree(child, refs, node, maxDepth - 1)),
          }),
    },
    { opacity: 1, blendMode: "PASS_THROUGH", radius: 0, hiddenChildren: 0 },
  );
}
