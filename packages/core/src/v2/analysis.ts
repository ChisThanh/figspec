import type {
  ComponentUsageReport,
  DesignSystemAnalysis,
  DesignTokensV2,
  DuplicateComponentGroup,
  ExtractedComponent,
  ExtractedComponentSet,
  ExtractedNode,
  ExtractedPage,
  ExtractedStyle,
  ExtractedVariable,
  ExtractedVariableCollection,
  PageStructureAnalysis,
  TreeNodeSummary,
} from "./types.js";
import { computeContentHash } from "./hash.js";

export function buildTreeFromNodes(
  nodes: ExtractedNode[],
  rootParentId: string | null = null,
  maxDepth = 8,
): TreeNodeSummary[] {
  const byParent = new Map<string | null, ExtractedNode[]>();
  for (const n of nodes) {
    const key = n.parentId ?? null;
    const arr = byParent.get(key);
    if (arr) arr.push(n);
    else byParent.set(key, [n]);
  }
  for (const arr of byParent.values()) {
    arr.sort((a, b) => a.orderIndex - b.orderIndex);
  }

  const build = (parentId: string | null, depth: number): TreeNodeSummary[] => {
    const list = byParent.get(parentId) ?? [];
    return list.map((n) => {
      const summary: TreeNodeSummary = {
        id: n.id,
        name: n.name,
        type: n.type,
        pageId: n.pageId,
        parentId: n.parentId,
        depth: n.depth,
        bbox: n.bbox,
        visible: n.visible,
        childCount: n.childCount,
      };
      if (depth < maxDepth && n.hasChildren) {
        const kids = build(n.id, depth + 1);
        if (kids.length > 0) summary.children = kids;
      }
      return summary;
    });
  };

  return build(rootParentId, 0);
}

export function buildDesignTokensV2(input: {
  nodes: ExtractedNode[];
  styles: ExtractedStyle[];
  variables: ExtractedVariable[];
  variableCollections: ExtractedVariableCollection[];
}): DesignTokensV2 {
  const colorCounts = new Map<string, { count: number; styleId?: string; variableId?: string; source: "node" | "style" | "variable" }>();
  const typoMap = new Map<
    string,
    {
      family?: string;
      weight?: number;
      size?: number;
      lineHeight?: number;
      letterSpacing?: number;
      align?: string;
      count: number;
      styleId?: string;
    }
  >();
  const spacingCounts = new Map<number, number>();
  const radiusCounts = new Map<number, number>();
  const shadowMap = new Map<
    string,
    { type: string; color?: string; x: number; y: number; blur: number; spread: number; count: number; styleId?: string }
  >();

  const bumpColor = (
    color: string | undefined,
    source: "node" | "style" | "variable" = "node",
    styleId?: string,
    variableId?: string,
  ) => {
    if (!color) return;
    const existing = colorCounts.get(color);
    if (existing) {
      existing.count += 1;
      if (!existing.styleId && styleId) existing.styleId = styleId;
      if (!existing.variableId && variableId) existing.variableId = variableId;
    } else {
      colorCounts.set(color, { count: 1, source, styleId, variableId });
    }
  };

  for (const n of input.nodes) {
    if (n.fills) {
      for (const f of n.fills) {
        if (f.visible === false) continue;
        if (f.type === "SOLID" && f.color) {
          bumpColor(f.color, n.styles?.fillStyleId ? "style" : "node", n.styles?.fillStyleId);
        }
        if (f.gradientStops) {
          for (const g of f.gradientStops) bumpColor(g.color, "node");
        }
      }
    }
    if (n.strokes?.paints) {
      for (const p of n.strokes.paints) {
        if (p.visible === false) continue;
        if (p.type === "SOLID" && p.color) {
          bumpColor(p.color, n.styles?.strokeStyleId ? "style" : "node", n.styles?.strokeStyleId);
        }
      }
    }
    if (n.effects) {
      for (const e of n.effects) {
        if (e.visible === false) continue;
        if (e.color) bumpColor(e.color, "node");
        if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
          const x = e.offset?.x ?? 0;
          const y = e.offset?.y ?? 0;
          const blur = e.radius ?? 0;
          const spread = e.spread ?? 0;
          const sig = `${e.type}|${e.color ?? ""}|${x}|${y}|${blur}|${spread}`;
          const prev = shadowMap.get(sig);
          if (prev) prev.count += 1;
          else
            shadowMap.set(sig, {
              type: e.type,
              color: e.color,
              x,
              y,
              blur,
              spread,
              count: 1,
              styleId: n.styles?.effectStyleId,
            });
        }
      }
    }

    if (n.layout && n.layout.mode !== "NONE") {
      const spaces = [
        n.layout.itemSpacing,
        n.layout.counterAxisSpacing,
        n.layout.paddingTop,
        n.layout.paddingRight,
        n.layout.paddingBottom,
        n.layout.paddingLeft,
      ];
      for (const s of spaces) {
        if (typeof s === "number" && s > 0) {
          spacingCounts.set(s, (spacingCounts.get(s) ?? 0) + 1);
        }
      }
    }

    if (typeof n.cornerRadius === "number" && n.cornerRadius > 0) {
      radiusCounts.set(n.cornerRadius, (radiusCounts.get(n.cornerRadius) ?? 0) + 1);
    } else if (Array.isArray(n.rectangleCornerRadii)) {
      for (const r of n.rectangleCornerRadii) {
        if (r > 0) radiusCounts.set(r, (radiusCounts.get(r) ?? 0) + 1);
      }
    }

    if (n.text) {
      const family = typeof n.text.fontFamily === "string" ? n.text.fontFamily : undefined;
      const size = typeof n.text.fontSize === "number" ? n.text.fontSize : undefined;
      const weight = n.text.fontWeight;
      const lineHeight =
        typeof n.text.lineHeight === "object" && n.text.lineHeight?.value !== undefined
          ? n.text.lineHeight.value
          : undefined;
      const letterSpacing =
        typeof n.text.letterSpacing === "object" && n.text.letterSpacing?.value !== undefined
          ? n.text.letterSpacing.value
          : undefined;
      const align = n.text.textAlignHorizontal;

      if (family || size) {
        const sig = `${family ?? ""}|${weight ?? ""}|${size ?? ""}|${lineHeight ?? ""}|${letterSpacing ?? ""}|${align ?? ""}`;
        const prev = typoMap.get(sig);
        if (prev) prev.count += 1;
        else {
          typoMap.set(sig, {
            family,
            weight,
            size,
            lineHeight,
            letterSpacing,
            align,
            count: 1,
            styleId: typeof n.text.textStyleId === "string" ? n.text.textStyleId : n.styles?.textStyleId,
          });
        }
      }
    }
  }

  const colors = [...colorCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([value, meta], i) => ({
      name: `color-${i + 1}`,
      value,
      count: meta.count,
      source: meta.source,
      ...(meta.styleId ? { styleId: meta.styleId } : {}),
      ...(meta.variableId ? { variableId: meta.variableId } : {}),
    }));

  const typography = [...typoMap.values()]
    .sort(
      (a, b) =>
        (b.size ?? 0) - (a.size ?? 0) ||
        (b.weight ?? 0) - (a.weight ?? 0) ||
        (a.family ?? "").localeCompare(b.family ?? ""),
    )
    .map((t, i) => ({
      name: `type-${i + 1}`,
      ...t,
    }));

  const spacing = [...spacingCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([value, count]) => ({ value, count }));

  const radius = [...radiusCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([value, count]) => ({ value, count }));

  const shadows = [...shadowMap.values()]
    .sort((a, b) => b.count - a.count)
    .map((s, i) => ({ name: `shadow-${i + 1}`, ...s }));

  return {
    colors,
    typography,
    spacing,
    radius,
    shadows,
    variables: input.variables,
    variableCollections: input.variableCollections,
    styles: input.styles,
  };
}

export function analyzeDesignSystem(input: {
  docId: string;
  nodes: ExtractedNode[];
  components: ExtractedComponent[];
  componentSets: ExtractedComponentSet[];
  styles: ExtractedStyle[];
  variables: ExtractedVariable[];
  variableCollections: ExtractedVariableCollection[];
}): DesignSystemAnalysis {
  const tokens = buildDesignTokensV2(input);
  let styledNodes = 0;
  let variableBoundNodes = 0;
  let frameCount = 0;
  let autoLayoutFrames = 0;
  let unlinkedColorCount = 0;

  for (const n of input.nodes) {
    if (n.styles && Object.values(n.styles).some(Boolean)) styledNodes += 1;
    if (n.boundVariables && Object.keys(n.boundVariables).length > 0) variableBoundNodes += 1;
    if (n.type === "FRAME" || n.type === "COMPONENT") {
      frameCount += 1;
      if (n.layout && n.layout.mode !== "NONE") autoLayoutFrames += 1;
    }
    const hasSolidFill = n.fills?.some((f) => f.type === "SOLID" && f.visible !== false);
    if (hasSolidFill && !n.styles?.fillStyleId && !(n.boundVariables && "fills" in n.boundVariables)) {
      unlinkedColorCount += 1;
    }
  }

  const stylesByType: Record<string, number> = {};
  for (const s of input.styles) {
    stylesByType[s.styleType] = (stylesByType[s.styleType] ?? 0) + 1;
  }

  const variablesByType: Record<string, number> = {};
  for (const v of input.variables) {
    variablesByType[v.resolvedType] = (variablesByType[v.resolvedType] ?? 0) + 1;
  }

  const totalNodes = input.nodes.length;
  const styledNodeRatio = totalNodes > 0 ? Math.round((styledNodes / totalNodes) * 1000) / 1000 : 0;
  const variableBoundNodeRatio =
    totalNodes > 0 ? Math.round((variableBoundNodes / totalNodes) * 1000) / 1000 : 0;
  const autoLayoutFrameRatio =
    frameCount > 0 ? Math.round((autoLayoutFrames / frameCount) * 1000) / 1000 : 0;

  const recommendations: string[] = [];
  if (input.styles.length === 0 && input.variables.length === 0) {
    recommendations.push("No local styles or variables found; consider extracting recurring colors and typography into Figma Variables or Styles.");
  }
  if (unlinkedColorCount > 10) {
    recommendations.push(`${unlinkedColorCount} nodes use hardcoded solid fills without a bound fill style or color variable.`);
  }
  if (frameCount > 5 && autoLayoutFrameRatio < 0.5) {
    recommendations.push(`Only ${Math.round(autoLayoutFrameRatio * 100)}% of frames use Auto Layout; adopting Auto Layout improves responsive implementation.`);
  }

  return {
    docId: input.docId,
    summary: {
      totalNodes,
      totalComponents: input.components.length,
      totalComponentSets: input.componentSets.length,
      totalStyles: input.styles.length,
      totalVariables: input.variables.length,
      totalVariableCollections: input.variableCollections.length,
      styledNodeRatio,
      variableBoundNodeRatio,
      autoLayoutFrameRatio,
    },
    stylesByType,
    variablesByType,
    topColors: tokens.colors.slice(0, 15).map((c) => ({ value: c.value, count: c.count })),
    topFonts: tokens.typography
      .filter((t) => t.family)
      .slice(0, 15)
      .map((t) => ({ family: t.family!, size: t.size, count: t.count })),
    unlinkedColorCount,
    recommendations,
  };
}

export function analyzeComponentUsage(input: {
  docId: string;
  components: ExtractedComponent[];
  instances: ExtractedNode[];
}): ComponentUsageReport {
  const countMap = new Map<string, { count: number; pages: Set<string> }>();
  for (const inst of input.instances) {
    if (!inst.componentId) continue;
    const entry = countMap.get(inst.componentId) ?? { count: 0, pages: new Set<string>() };
    entry.count += 1;
    entry.pages.add(inst.pageId);
    countMap.set(inst.componentId, entry);
  }

  const unusedComponents: Array<{ id: string; name: string; pageId: string }> = [];
  const usageByComponent: ComponentUsageReport["usageByComponent"] = [];

  for (const comp of input.components) {
    const usage = countMap.get(comp.id);
    if (!usage || usage.count === 0) {
      unusedComponents.push({ id: comp.id, name: comp.name, pageId: comp.pageId });
    }
    usageByComponent.push({
      componentId: comp.id,
      name: comp.name,
      pageId: comp.pageId,
      instanceCount: usage?.count ?? 0,
      pagesUsedIn: usage ? [...usage.pages] : [],
    });
  }

  usageByComponent.sort((a, b) => b.instanceCount - a.instanceCount || a.name.localeCompare(b.name));

  return {
    docId: input.docId,
    totalComponents: input.components.length,
    totalInstances: input.instances.length,
    usedComponents: input.components.length - unusedComponents.length,
    unusedComponents,
    usageByComponent,
  };
}

export function findDuplicateComponents(
  components: ExtractedComponent[],
  componentNodes: ExtractedNode[],
): DuplicateComponentGroup[] {
  const nodeById = new Map(componentNodes.map((n) => [n.id, n]));
  const byHash = new Map<string, ExtractedNode[]>();
  const byNormalizedSignature = new Map<string, ExtractedNode[]>();

  for (const c of components) {
    const node = nodeById.get(c.id);
    if (!node) continue;

    if (node.contentHash) {
      const list = byHash.get(node.contentHash) ?? [];
      list.push(node);
      byHash.set(node.contentHash, list);
    }

    const normSig = computeContentHash({
      name: c.name.trim().toLowerCase().replace(/\s+/g, " "),
      width: Math.round(node.bbox.width),
      height: Math.round(node.bbox.height),
      childCount: node.childCount,
    });
    const list2 = byNormalizedSignature.get(normSig) ?? [];
    list2.push(node);
    byNormalizedSignature.set(normSig, list2);
  }

  const groups: DuplicateComponentGroup[] = [];
  const seenGroupKeys = new Set<string>();

  for (const [sig, items] of byHash.entries()) {
    if (items.length < 2) continue;
    const idsKey = items.map((i) => i.id).sort().join(",");
    seenGroupKeys.add(idsKey);
    groups.push({
      signature: sig,
      reason: "identical_content_hash",
      count: items.length,
      items: items.map((n) => ({
        id: n.id,
        name: n.name,
        type: n.type,
        pageId: n.pageId,
        bbox: n.bbox,
        contentHash: n.contentHash,
      })),
    });
  }

  for (const [sig, items] of byNormalizedSignature.entries()) {
    if (items.length < 2) continue;
    const idsKey = items.map((i) => i.id).sort().join(",");
    if (seenGroupKeys.has(idsKey)) continue;
    groups.push({
      signature: sig,
      reason: "identical_structure_and_name",
      count: items.length,
      items: items.map((n) => ({
        id: n.id,
        name: n.name,
        type: n.type,
        pageId: n.pageId,
        bbox: n.bbox,
        contentHash: n.contentHash,
      })),
    });
  }

  groups.sort((a, b) => b.count - a.count);
  return groups;
}

export function analyzePageStructure(
  docId: string,
  page: ExtractedPage,
  nodes: ExtractedNode[],
): PageStructureAnalysis {
  const nodeTypeCounts: Record<string, number> = {};
  const depthDistribution: Record<number, number> = {};
  let maxDepth = 0;
  let topLevelFrames = 0;
  let sections = 0;
  let textNodes = 0;
  let imageNodes = 0;
  let vectorNodes = 0;
  let instanceNodes = 0;
  let autoLayoutFrames = 0;

  for (const n of nodes) {
    nodeTypeCounts[n.type] = (nodeTypeCounts[n.type] ?? 0) + 1;
    depthDistribution[n.depth] = (depthDistribution[n.depth] ?? 0) + 1;
    if (n.depth > maxDepth) maxDepth = n.depth;
    if (n.depth <= 1 && (n.type === "FRAME" || n.type === "COMPONENT" || n.type === "COMPONENT_SET")) {
      topLevelFrames += 1;
    }
    if (n.type === "SECTION") sections += 1;
    if (n.type === "TEXT") textNodes += 1;
    if (n.type === "VECTOR" || n.type === "BOOLEAN_OPERATION") vectorNodes += 1;
    if (n.type === "INSTANCE") instanceNodes += 1;
    if (n.imageRefs && n.imageRefs.length > 0) imageNodes += 1;
    if ((n.type === "FRAME" || n.type === "COMPONENT") && n.layout && n.layout.mode !== "NONE") {
      autoLayoutFrames += 1;
    }
  }

  return {
    docId,
    pageId: page.id,
    pageName: page.name,
    totalNodes: nodes.length,
    maxDepth,
    topLevelFrames,
    sections,
    textNodes,
    imageNodes,
    vectorNodes,
    instanceNodes,
    autoLayoutFrames,
    nodeTypeCounts,
    depthDistribution,
  };
}
