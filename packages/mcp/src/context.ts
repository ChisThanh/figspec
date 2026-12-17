import type { BridgeClient } from "@figspec/bridge";
import type {
  ExtractedComponent,
  ExtractedComponentSet,
  ExtractedNode,
  ExtractedPage,
  ExtractedStyle,
  ExtractedVariable,
} from "@figspec/core";
import { COMPACT_FORMAT, compactTree, type CompactRefs, type CompactSource } from "./compact.js";

export type ContextDetail = "compact" | "detailed";

export interface ContextOptions {
  docId?: string;
  detail?: ContextDetail;
  depth?: number;
  cursor?: number;
  limit?: number;
}

interface Pagination {
  truncated: boolean;
  nextCursor: number | null;
  omittedCount: number;
}

const RESPONSE_BUDGET_BYTES = 64 * 1024;

function compactTokens(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = Array.isArray(item) ? item.slice(0, 10) : item;
  }
  return result;
}

function enforceBudget(response: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(response).length <= RESPONSE_BUDGET_BYTES) return response;
  const copy = JSON.parse(JSON.stringify(response)) as Record<string, unknown>;
  const trimNode = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const typography = record.typography as Record<string, unknown> | undefined;
    if (typography) {
      delete typography.styledSegments;
      const characters = typography.characters;
      if (typeof characters === "string" && characters.length > 8192) {
        typography.characters = characters.slice(0, 8192);
        typography.characterTruncated = true;
      }
    }
    if (Array.isArray(record.fills) && record.fills.length > 20) record.fills = record.fills.slice(0, 20);
    if (Array.isArray(record.effects) && record.effects.length > 20) record.effects = record.effects.slice(0, 20);
    const children = record.children;
    if (Array.isArray(children)) {
      record.children = children.slice(0, 20);
      if (children.length > 20) {
        record.childrenTruncated = true;
        record.childrenOmittedCount = children.length - 20;
      }
      (record.children as unknown[]).forEach(trimNode);
    }
  };
  const trim = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) value.forEach(trim);
    else {
      const record = value as Record<string, unknown>;
      if ("id" in record && "type" in record && "geometry" in record) trimNode(record);
      Object.values(record).forEach(trim);
    }
  };
  trim(copy);
  if (JSON.stringify(copy).length <= RESPONSE_BUDGET_BYTES) {
    (copy as Record<string, unknown>).truncated = true;
    return copy;
  }
  const fallback: Record<string, unknown> = {
    docId: response.docId,
    targetType: response.targetType,
    ...(response.format ? { format: response.format } : {}),
    truncated: true,
    nextCursor: response.nextCursor ?? null,
    omittedCount: Math.max(1, Number(response.omittedCount) || 0),
    budgetNotice: "Response exceeded 64 KB; nested or secondary content was omitted.",
  };
  if (copy.target && typeof copy.target === "object") {
    const target = copy.target as Record<string, unknown>;
    const originalChildren = Array.isArray(target.children) ? target.children : [];
    const trimOmittedCount = Number(target.childrenOmittedCount) || 0;
    let budgetChildren = originalChildren.slice(0, 10);
    target.children = budgetChildren;
    budgetChildren.forEach((child) => {
      if (child && typeof child === "object") {
        delete (child as Record<string, unknown>).children;
      }
    });
    target.childrenTruncated = true;
    fallback.omittedCount = Math.max(
      Number(fallback.omittedCount) || 0,
      (Number(response.omittedCount) || 0) +
        trimOmittedCount +
        Math.max(0, originalChildren.length - budgetChildren.length),
    );
    fallback.nextCursor = budgetChildren.length;
    fallback.target = target;
    while (
      budgetChildren.length > 0 &&
      JSON.stringify(fallback).length > RESPONSE_BUDGET_BYTES
    ) {
      budgetChildren.pop();
      fallback.nextCursor = budgetChildren.length;
      fallback.omittedCount = Math.max(
        Number(fallback.omittedCount) || 0,
        (Number(response.omittedCount) || 0) +
          trimOmittedCount +
          Math.max(0, originalChildren.length - budgetChildren.length),
      );
    }
  }
  if (copy.page) fallback.page = copy.page;
  if (Array.isArray(copy.topLevelFrames)) {
    const topLevelFrames = copy.topLevelFrames.slice(0, 10);
    fallback.topLevelFrames = topLevelFrames;
    while (
      topLevelFrames.length > 0 &&
      JSON.stringify(fallback).length > RESPONSE_BUDGET_BYTES
    ) {
      topLevelFrames.pop();
    }
  }
  if (copy.definition) fallback.definition = copy.definition;
  if (copy.properties) fallback.properties = copy.properties;
  if (Array.isArray(copy.instances)) fallback.instances = copy.instances.slice(0, 10);
  if (Array.isArray(copy.overrides)) fallback.overrides = copy.overrides.slice(0, 10);
  if (Array.isArray(copy.components)) fallback.components = copy.components.slice(0, 10);
  if (Array.isArray(copy.componentSets)) fallback.componentSets = copy.componentSets.slice(0, 10);
  if (Array.isArray(copy.variables)) fallback.variables = copy.variables.slice(0, 10);
  if (Array.isArray(copy.styles)) fallback.styles = copy.styles.slice(0, 10);
  if (copy.tokens) fallback.tokens = compactTokens(copy.tokens);
  if (copy.designTokens && typeof copy.designTokens === "object") {
    const designTokens = copy.designTokens as Record<string, unknown>;
    fallback.designTokens = {
      variables: Array.isArray(designTokens.variables)
        ? designTokens.variables.slice(0, 10)
        : designTokens.variables,
      styles: Array.isArray(designTokens.styles)
        ? designTokens.styles.slice(0, 10)
        : designTokens.styles,
      consolidated: compactTokens(designTokens.consolidated),
    };
  }
  if (Array.isArray(copy.assets)) fallback.assets = copy.assets.slice(0, 10);
  if (Array.isArray(copy.unusedComponents)) fallback.unusedComponents = copy.unusedComponents.slice(0, 10);
  if (Array.isArray(copy.duplicateComponents)) fallback.duplicateComponents = copy.duplicateComponents.slice(0, 10);
  if (JSON.stringify(fallback).length <= RESPONSE_BUDGET_BYTES) return fallback;
  return {
    docId: response.docId,
    targetType: response.targetType,
    truncated: true,
    nextCursor: response.nextCursor ?? null,
    omittedCount: Math.max(1, Number(response.omittedCount) || 0),
    unavailable: "Response exceeded the 64 KB context budget. Reduce limit or depth.",
  };
}

interface NodeContext {
  id: string;
  name: string;
  type: string;
  pageId: string;
  parentId: string | null;
  depth: number;
  geometry: Record<string, unknown>;
  layout: Record<string, unknown>;
  typography: Record<string, unknown>;
  fills: unknown;
  strokes: unknown;
  radius: unknown;
  effects: unknown;
  component: Record<string, unknown>;
  references: Record<string, unknown>;
  assets: Record<string, unknown>;
  availability: Record<string, "available" | "missing" | "unsupported">;
  limitations: string[];
  children?: NodeContext[];
}

function pagination(offset: number, count: number, total: number): Pagination {
  const next = offset + count;
  return {
    truncated: next < total,
    nextCursor: next < total ? next : null,
    omittedCount: Math.max(0, total - next),
  };
}

function valueOrMissing(value: unknown, unsupported = false): "available" | "missing" | "unsupported" {
  if (unsupported) return "unsupported";
  return value === undefined || value === null ? "missing" : "available";
}

const extractedNodes = new WeakMap<NodeContext, ExtractedNode>();

function presentNodes(
  nodes: NodeContext[],
  detail: ContextDetail,
  refs: CompactRefs,
  depth?: number,
): Array<NodeContext | Record<string, unknown>> {
  if (detail === "detailed") return nodes;
  const toSource = (context: NodeContext): CompactSource => ({
    node: extractedNodes.get(context)!,
    children: context.children?.map(toSource),
    assetPaths: context.assets.localPaths as string[] | undefined,
  });
  return nodes.map((context) => compactTree(toSource(context), refs, undefined, depth));
}

/** Drops the deepest levels first, so a large compact tree keeps its upper structure. */
function fitDepth(
  build: (depth: number) => Record<string, unknown>,
  detail: ContextDetail,
  depth: number,
): Record<string, unknown> {
  let response = build(depth);
  if (detail === "detailed") return response;
  for (let current = depth - 1; current >= 1; current--) {
    if (JSON.stringify(response).length <= RESPONSE_BUDGET_BYTES) break;
    response = { ...build(current), returnedDepth: current };
  }
  return response;
}

function formatNote(detail: ContextDetail): { format?: string } {
  return detail === "compact" ? { format: COMPACT_FORMAT } : {};
}

function compactNode(node: ExtractedNode, detail: ContextDetail): NodeContext {
  const text = node.text;
  const layout = node.layout;
  const typography = text
    ? {
        characters: text.characters,
        fontFamily: text.fontFamily,
        fontStyle: text.fontStyle,
        fontWeight: text.fontWeight,
        fontSize: text.fontSize,
        lineHeight: text.lineHeight,
        letterSpacing: text.letterSpacing,
        textAlignHorizontal: text.textAlignHorizontal,
        textAlignVertical: text.textAlignVertical,
        textDecoration: text.textDecoration,
        textCase: text.textCase,
        textAutoResize: text.textAutoResize,
        textStyleId: text.textStyleId,
        styledSegments: detail === "detailed" ? text.styledSegments : undefined,
      }
    : {};
  const geometry = {
    bbox: node.bbox,
    absoluteRenderBounds: node.absoluteRenderBounds,
    relativeTransform: node.relativeTransform,
    rotation: node.rotation,
    constraints: node.constraints,
  };
  const layoutContext = layout
    ? {
        mode: layout.mode,
        wrap: layout.wrap,
        primaryAxisAlignItems: layout.primaryAxisAlignItems,
        counterAxisAlignItems: layout.counterAxisAlignItems,
        primaryAxisSizingMode: layout.primaryAxisSizingMode,
        counterAxisSizingMode: layout.counterAxisSizingMode,
        itemSpacing: layout.itemSpacing,
        counterAxisSpacing: layout.counterAxisSpacing,
        padding: {
          top: layout.paddingTop,
          right: layout.paddingRight,
          bottom: layout.paddingBottom,
          left: layout.paddingLeft,
        },
        layoutAlign: layout.layoutAlign,
        layoutGrow: layout.layoutGrow,
        layoutPositioning: layout.layoutPositioning,
        minWidth: layout.minWidth,
        maxWidth: layout.maxWidth,
        minHeight: layout.minHeight,
        maxHeight: layout.maxHeight,
      }
    : {};
  const component = {
    componentId: node.componentId,
    componentKey: node.componentKey,
    componentSetId: node.componentSetId,
    properties: node.componentProperties,
    definitions: node.componentPropertyDefinitions,
    overrides: node.overrides,
    variantProperties: node.variantProperties,
  };
  const references = {
    boundVariables: node.boundVariables,
    styleIds: node.styles,
  };
  const assets = {
    imageRefs: node.imageRefs,
    exportSettings: node.exportSettings,
  };

  const context: NodeContext = {
    id: node.id,
    name: node.name,
    type: node.type,
    pageId: node.pageId,
    parentId: node.parentId,
    depth: node.depth,
    geometry,
    layout: layoutContext,
    typography,
    fills: detail === "detailed" ? node.fills : node.fills?.map((paint) => ({
      type: paint.type,
      color: paint.color,
      opacity: paint.opacity,
      gradientStops: paint.gradientStops,
      imageHash: paint.imageHash,
      boundVariables: paint.boundVariables,
    })),
    strokes: detail === "detailed" ? node.strokes : node.strokes
      ? {
          paints: node.strokes.paints.map((paint) => ({
            type: paint.type,
            color: paint.color,
            opacity: paint.opacity,
            imageHash: paint.imageHash,
          })),
          weight: node.strokes.weight,
          align: node.strokes.align,
        }
      : undefined,
    radius:
      node.cornerRadius !== undefined || node.rectangleCornerRadii !== undefined
        ? { cornerRadius: node.cornerRadius, rectangleCornerRadii: node.rectangleCornerRadii }
        : undefined,
    effects: detail === "detailed" ? node.effects : node.effects?.map((effect) => ({
      type: effect.type,
      color: effect.color,
      offset: effect.offset,
      radius: effect.radius,
      spread: effect.spread,
    })),
    component,
    references,
    assets,
    availability: {
      geometry: valueOrMissing(node.bbox),
      layout: valueOrMissing(layout, node.type === "TEXT"),
      typography: valueOrMissing(text, node.type !== "TEXT"),
      fills: valueOrMissing(node.fills),
      strokes: valueOrMissing(node.strokes),
      radius: valueOrMissing(node.cornerRadius ?? node.rectangleCornerRadii),
      effects: valueOrMissing(node.effects),
      componentProps: valueOrMissing(node.componentProperties, node.type !== "INSTANCE"),
      overrides: valueOrMissing(node.overrides, node.type !== "INSTANCE"),
      variables: valueOrMissing(node.boundVariables),
      styles: valueOrMissing(node.styles),
      assets: valueOrMissing(node.imageRefs),
    },
    limitations: node.limitations ?? [],
  };
  extractedNodes.set(context, node);
  return context;
}

async function resolveReferences(
  client: BridgeClient,
  docId: string,
): Promise<{
  variables: Map<string, ExtractedVariable>;
  styles: Map<string, ExtractedStyle>;
}> {
  const [variablesResult, stylesResult] = await Promise.all([
    client.getAllVariables(docId),
    client.getAllStyles(docId),
  ]);
  return {
    variables: new Map(variablesResult.variables.map((variable) => [variable.id, variable])),
    styles: new Map(stylesResult.styles.map((style) => [style.id, style])),
  };
}

function resolveNodeReferences(
  node: NodeContext,
  refs: { variables: Map<string, ExtractedVariable>; styles: Map<string, ExtractedStyle> },
): void {
  const bound = node.references.boundVariables as Record<string, unknown> | undefined;
  const resolvedVariables: Record<string, unknown> = {};
  if (bound) {
    for (const [key, value] of Object.entries(bound)) {
      const id = typeof value === "string" ? value : undefined;
      const variable = id ? refs.variables.get(id) : undefined;
      resolvedVariables[key] = variable
        ? { id: variable.id, name: variable.name, resolvedType: variable.resolvedType, valuesByMode: variable.valuesByMode }
        : value;
    }
  }
  const styleIds = node.references.styleIds as Record<string, string> | undefined;
  const resolvedStyles: Record<string, unknown> = {};
  if (styleIds) {
    for (const [key, value] of Object.entries(styleIds)) {
      const style = refs.styles.get(value);
      resolvedStyles[key] = style
        ? { id: style.id, name: style.name, styleType: style.styleType, value: style.value }
        : value;
    }
  }
  node.references = {
    ...node.references,
    resolvedVariables,
    resolvedStyles,
  };
}

async function buildHierarchy(
  client: BridgeClient,
  docId: string,
  nodeId: string,
  depth: number,
  limit: number,
  cursor: number,
  detail: ContextDetail,
  totalCount?: number,
): Promise<{ children: NodeContext[]; pagination: Pagination }> {
  const response = await client.getNodeChildren(docId, nodeId, { limit, offset: cursor });
  const node = totalCount === undefined
    ? await client.getNodeDetails(docId, nodeId)
    : undefined;
  const children = response.children.map((child) => compactNode(child, detail));
  const page = pagination(
    cursor,
    response.children.length,
    totalCount ?? node?.node.childCount ?? response.children.length,
  );

  if (depth > 1) {
    for (const child of children) {
      const nested = await buildHierarchy(
        client,
        docId,
        child.id,
        depth - 1,
        limit,
        0,
        detail,
      );
      child.children = nested.children;
      if (nested.pagination.truncated) {
        child.availability.layout = "available";
      }
    }
  }
  return { children, pagination: page };
}

async function buildPageHierarchy(
  client: BridgeClient,
  docId: string,
  pageId: string,
  depth: number,
  limit: number,
  cursor: number,
  detail: ContextDetail,
): Promise<{ children: NodeContext[]; pagination: Pagination }> {
  const pageDetails = await client.getPageDetails(docId, pageId, 1);
  const topLevel = pageDetails.tree.slice(cursor, cursor + limit);
  const children: NodeContext[] = [];
  for (const summary of topLevel) {
    const result = await client.getNodeDetails(docId, summary.id);
    const root = compactNode(result.node, detail);
    if (depth > 1) {
      const nested = await buildHierarchy(
        client,
        docId,
        summary.id,
        depth - 1,
        limit,
        0,
        detail,
      );
      root.children = nested.children;
    }
    children.push(root);
  }
  return {
    children,
    pagination: pagination(cursor, children.length, pageDetails.topNodesCount),
  };
}

async function addAssetPaths(
  client: BridgeClient,
  docId: string,
  pageId: string,
  nodes: NodeContext[],
): Promise<void> {
  const result = await client.getImageAssets(docId, { pageId });
  const byNode = new Map<string, typeof result.assets>();
  for (const asset of result.assets) {
    if (!asset.nodeId) continue;
    const current = byNode.get(asset.nodeId) ?? [];
    current.push(asset);
    byNode.set(asset.nodeId, current);
  }
  const visit = (node: NodeContext) => {
    const assets = byNode.get(node.id);
    node.assets = {
      ...node.assets,
      assetIds: assets?.map((asset) => asset.assetId) ?? [],
      localPaths: assets?.map((asset) => asset.filePath) ?? [],
    };
    if (assets?.length) node.availability.assets = "available";
    node.children?.forEach(visit);
  };
  nodes.forEach(visit);
}

function resolveNodeTree(
  nodes: NodeContext[],
  refs: { variables: Map<string, ExtractedVariable>; styles: Map<string, ExtractedStyle> },
): void {
  const visit = (node: NodeContext) => {
    resolveNodeReferences(node, refs);
    node.children?.forEach(visit);
  };
  nodes.forEach(visit);
}

function componentSummary(component: ExtractedComponent | ExtractedComponentSet) {
  return {
    id: component.id,
    name: component.name,
    pageId: component.pageId,
    remote: component.remote,
    description: component.description,
    componentSetId: "componentSetId" in component ? component.componentSetId : undefined,
    variantProperties: "variantProperties" in component ? component.variantProperties : undefined,
    variantGroupProperties:
      "variantGroupProperties" in component ? component.variantGroupProperties : undefined,
    componentPropertyDefinitions: component.componentPropertyDefinitions,
    bbox: component.bbox,
  };
}

export async function getDesignContext(
  client: BridgeClient,
  targetId: string,
  options: ContextOptions & { targetType?: "auto" | "page" | "component" | "node" },
) {
  const docId = options.docId ?? "latest";
  const detail = options.detail ?? "compact";
  const depth = Math.min(20, Math.max(1, options.depth ?? 3));
  const cursor = Math.max(0, options.cursor ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const targetType = options.targetType ?? "auto";

  const pages = await client.getAllPages(docId);
  const page = pages.pages.find((entry) => entry.id === targetId);
  if (targetType === "page" || (targetType === "auto" && page)) {
    return getPageContext(client, targetId, options);
  }

  let componentDetails:
    | Awaited<ReturnType<BridgeClient["getComponentDetails"]>>
    | undefined;
  if (targetType !== "node") {
    try {
      componentDetails = await client.getComponentDetails(docId, targetId);
    } catch (error) {
      if (
        targetType === "auto" &&
        error instanceof Error &&
        /Component '.+' not found/.test(error.message)
      ) {
        componentDetails = undefined;
      } else {
        throw error;
      }
    }
  }
  if (
    targetType === "component" ||
    (targetType === "auto" &&
      (componentDetails?.component || componentDetails?.componentSet))
  ) {
    return getComponentContext(client, targetId, options);
  }

  const nodeResult = await client.getNodeDetails(docId, targetId);
  const target = compactNode(nodeResult.node, detail);
  const hierarchy = await buildHierarchy(client, docId, targetId, depth, limit, cursor, detail);
  target.children = hierarchy.children;
  const refs = await resolveReferences(client, docId);
  resolveNodeTree([target], refs);
  await addAssetPaths(client, docId, target.pageId, [target]);

  return enforceBudget(fitDepth((maxDepth) => ({
    docId,
    targetType: "node",
    ...formatNote(detail),
    target: presentNodes([target], detail, refs, maxDepth)[0],
    ...hierarchy.pagination,
  }), detail, depth));
}

export async function getPageContext(
  client: BridgeClient,
  pageId: string,
  options: ContextOptions,
) {
  const docId = options.docId ?? "latest";
  const detail = options.detail ?? "compact";
  const depth = Math.min(20, Math.max(1, options.depth ?? 3));
  const cursor = Math.max(0, options.cursor ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const [pages, components, tokens, refs] = await Promise.all([
    client.getAllPages(docId),
    client.getAllComponents(docId),
    client.getDesignTokens(docId),
    resolveReferences(client, docId),
  ]);
  const page = pages.pages.find((entry) => entry.id === pageId);
  if (!page) throw new Error(`Page '${pageId}' not found`);

  const hierarchy = await buildPageHierarchy(
    client,
    docId,
    pageId,
    depth,
    limit,
    cursor,
    detail,
  );
  resolveNodeTree(hierarchy.children, refs);
  await addAssetPaths(client, docId, pageId, hierarchy.children);
  const pageComponents = components.components
    .filter((component) => component.pageId === pageId)
    .map(componentSummary);
  const pageComponentSets = components.componentSets
    .filter((component) => component.pageId === pageId)
    .map(componentSummary);
  const usedVariables = new Set<string>();
  const usedStyles = new Set<string>();
  const collectReferences = (node: NodeContext) => {
    const bound = node.references.boundVariables as Record<string, unknown> | undefined;
    if (bound) Object.values(bound).forEach((value) => typeof value === "string" && usedVariables.add(value));
    const styles = node.references.styleIds as Record<string, string> | undefined;
    if (styles) Object.values(styles).forEach((value) => usedStyles.add(value));
    node.children?.forEach(collectReferences);
  };
  hierarchy.children.forEach(collectReferences);

  return enforceBudget({
    docId,
    targetType: "page",
    page,
    ...formatNote(detail),
    topLevelFrames: presentNodes(hierarchy.children, detail, refs),
    components: pageComponents,
    componentSets: pageComponentSets,
    designTokens: {
      variables: [...refs.variables.values()]
        .filter((variable) => usedVariables.has(variable.id))
        .map((variable) => ({
          id: variable.id,
          name: variable.name,
          resolvedType: variable.resolvedType,
          valuesByMode: variable.valuesByMode,
        })),
      styles: [...refs.styles.values()]
        .filter((style) => usedStyles.has(style.id))
        .map((style) => ({ id: style.id, name: style.name, styleType: style.styleType, value: style.value })),
      consolidated: tokens.tokens,
    },
    assets: hierarchy.children.flatMap((node) => {
      const localPaths = node.assets.localPaths as string[] | undefined;
      return localPaths ?? [];
    }),
    ...hierarchy.pagination,
  });
}

export async function getComponentContext(
  client: BridgeClient,
  componentId: string,
  options: ContextOptions,
) {
  const docId = options.docId ?? "latest";
  const detail = options.detail ?? "compact";
  const cursor = Math.max(0, options.cursor ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const depth = Math.min(20, Math.max(1, options.depth ?? 20));
  const [details, instances, usage, refs] = await Promise.all([
    client.getComponentDetails(docId, componentId),
    client.getComponentInstances(docId, componentId, { limit, offset: cursor }),
    client.analyzeComponentUsage(docId),
    resolveReferences(client, docId),
  ]);
  if (!details.component && !details.componentSet) {
    throw new Error(`Component '${componentId}' not found`);
  }
  const definition = details.component
    ? componentSummary(details.component)
    : componentSummary(details.componentSet!);
  const variants = details.componentSet
    ? details.componentSet.variantGroupProperties
    : details.component?.variantProperties;
  const instancePage = instances.instances;
  const usageEntry = usage.usageByComponent.find((entry) => entry.componentId === componentId);
  const dependencies = new Set<string>();
  const node = details.node;
  if (node) {
    const stack = [{ node, depth: 0 }];
    const visited = new Set<string>();
    while (stack.length) {
      const current = stack.pop()!;
      if (visited.has(current.node.id) || current.depth >= depth) continue;
      visited.add(current.node.id);
      const currentNode = current.node;
      if (currentNode.componentId && currentNode.componentId !== componentId) {
        dependencies.add(currentNode.componentId);
      }
      const childResult = await client.getNodeChildren(docId, currentNode.id, {
        limit: 100,
        offset: 0,
      });
      stack.push(
        ...childResult.children.map((child) => ({
          node: child,
          depth: current.depth + 1,
        })),
      );
    }
  }

  return enforceBudget({
    docId,
    targetType: "component",
    definition,
    variants,
    properties: details.component?.componentPropertyDefinitions ??
      details.componentSet?.componentPropertyDefinitions ??
      {},
    ...formatNote(detail),
    instances: presentNodes(
      instancePage.map((instance) => compactNode(instance, detail)),
      detail,
      refs,
    ),
    overrides: instancePage.flatMap((instance) => instance.overrides ?? []),
    usageCount: usageEntry?.instanceCount ?? details.instanceCount,
    dependencies: [...dependencies],
    ...pagination(cursor, instancePage.length, details.instanceCount),
  });
}

export async function getDesignSystemContext(
  client: BridgeClient,
  options: ContextOptions,
) {
  const docId = options.docId ?? "latest";
  const cursor = Math.max(0, options.cursor ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const [components, variables, styles, tokens, usage, duplicates] = await Promise.all([
    client.getAllComponents(docId),
    client.getAllVariables(docId),
    client.getAllStyles(docId),
    client.getDesignTokens(docId),
    client.analyzeComponentUsage(docId),
    client.findDuplicateComponents(docId),
  ]);
  const componentItems = [
    ...components.components.map(componentSummary),
    ...components.componentSets.map(componentSummary),
  ];
  const componentPage = componentItems.slice(cursor, cursor + limit);
  const unused = usage.unusedComponents.map((component) => ({
    id: component.id,
    name: component.name,
    pageId: component.pageId,
  }));

  return enforceBudget({
    docId,
    targetType: "design-system",
    components: componentPage,
    variables: variables.variables.map((variable) => ({
      id: variable.id,
      collectionId: variable.collectionId,
      name: variable.name,
      resolvedType: variable.resolvedType,
      valuesByMode: variable.valuesByMode,
    })),
    variableCollections: variables.collections,
    styles: styles.styles.map((style) => ({
      id: style.id,
      name: style.name,
      styleType: style.styleType,
      value: style.value,
    })),
    tokens: tokens.tokens,
    unusedComponents: unused,
    duplicateComponents: duplicates.groups,
    ...pagination(cursor, componentPage.length, componentItems.length),
  });
}
