import type { PluginRuntimeAPI, PluginRuntimePage } from "../../src/crawler.js";

export interface MockNodeSpec {
  id: string;
  name: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible?: boolean;
  locked?: boolean;
  characters?: string;
  fontName?: { family: string; style: string } | symbol;
  fontSize?: number | symbol;
  lineHeight?: { value?: number; unit: string } | symbol;
  letterSpacing?: { value: number; unit: string } | symbol;
  textAlignHorizontal?: string;
  textDecoration?: string | symbol;
  fills?: unknown[] | symbol;
  strokes?: unknown[];
  strokeWeight?: number | symbol;
  effects?: unknown[];
  cornerRadius?: number | symbol;
  topLeftRadius?: number;
  topRightRadius?: number;
  bottomRightRadius?: number;
  bottomLeftRadius?: number;
  opacity?: number;
  blendMode?: string;
  rotation?: number;
  constraints?: { horizontal: string; vertical: string };
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL";
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  fillStyleId?: string;
  textStyleId?: string;
  boundVariables?: Record<string, unknown>;
  exportSettings?: unknown[];
  mainComponent?: MockNodeSpec;
  componentProperties?: Record<string, unknown>;
  overrides?: Array<{ id: string; overriddenFields: string[] }>;
  variantProperties?: Record<string, string>;
  variantGroupProperties?: Record<string, { values: string[] }>;
  componentPropertyDefinitions?: Record<string, unknown>;
  key?: string;
  description?: string;
  remote?: boolean;
  children?: MockNodeSpec[];
  parent?: MockNodeSpec | null;
  getStyledTextSegments?: () => Array<Record<string, unknown>>;
}

export const MOCK_MIXED = Symbol("figma.mixed");

export function createMockFigmaApi(opts: {
  fileKey?: string;
  docName?: string;
  pages: Array<{ id: string; name: string; selectionIds?: string[]; children: MockNodeSpec[] }>;
  variables?: unknown[];
  variableCollections?: unknown[];
  paintStyles?: unknown[];
  textStyles?: unknown[];
  failOnNodeId?: string;
}): { api: PluginRuntimeAPI; stats: { loadAllPagesCalled: number; nodeLookups: number } } {
  const byId = new Map<string, Record<string, unknown>>();
  const stats = { loadAllPagesCalled: 0, nodeLookups: 0 };
  const pluginData = new Map<string, string>();
  const storageMap = new Map<string, unknown>();

  const registerTree = (node: MockNodeSpec, parent: MockNodeSpec | null) => {
    const raw = node as unknown as Record<string, unknown>;
    raw.parent = parent;
    if (raw.absoluteBoundingBox === undefined) {
      raw.absoluteBoundingBox = {
        x: node.x ?? 0,
        y: node.y ?? 0,
        width: node.width ?? 100,
        height: node.height ?? 40,
      };
    }
    if (node.type === "INSTANCE" && node.mainComponent) {
      raw.getMainComponentAsync = async () => node.mainComponent as unknown as Record<string, unknown>;
    }
    byId.set(node.id, raw);
    if (node.children) {
      for (const child of node.children) {
        registerTree(child, node);
      }
    }
  };

  const runtimePages: PluginRuntimePage[] = opts.pages.map((p) => {
    for (const child of p.children) registerTree(child, null);
    const selSet = new Set(p.selectionIds ?? []);
    return {
      id: p.id,
      name: p.name,
      backgrounds: [{ type: "SOLID", visible: true, color: { r: 0.96, g: 0.96, b: 0.96, a: 1 } }],
      children: p.children as unknown as ReadonlyArray<Record<string, unknown>>,
      selection: p.children.filter((c) => selSet.has(c.id)) as unknown as ReadonlyArray<
        Record<string, unknown>
      >,
      loadAsync: async () => undefined,
    };
  });

  const api: PluginRuntimeAPI = {
    fileKey: opts.fileKey,
    editorType: "figma",
    mixed: MOCK_MIXED,
    root: {
      id: "0:0",
      name: opts.docName ?? "Mock Design System",
      children: runtimePages,
      getPluginData: (k) => pluginData.get(k) ?? "",
      setPluginData: (k, v) => {
        pluginData.set(k, v);
      },
    },
    currentPage: runtimePages[0]!,
    loadAllPagesAsync: async () => {
      stats.loadAllPagesCalled += 1;
    },
    getNodeByIdAsync: async (id: string) => {
      stats.nodeLookups += 1;
      if (opts.failOnNodeId && id === opts.failOnNodeId) {
        throw new Error(`Simulated transient error reading ${id}`);
      }
      return byId.get(id) ?? null;
    },
    getLocalPaintStylesAsync: async () => opts.paintStyles ?? [],
    getLocalTextStylesAsync: async () => opts.textStyles ?? [],
    getLocalEffectStylesAsync: async () => [],
    getLocalGridStylesAsync: async () => [],
    variables: {
      getLocalVariableCollectionsAsync: async () => opts.variableCollections ?? [],
      getLocalVariablesAsync: async () => opts.variables ?? [],
    },
    clientStorage: {
      getAsync: async (k) => storageMap.get(k),
      setAsync: async (k, v) => {
        storageMap.set(k, v);
      },
      deleteAsync: async (k) => {
        storageMap.delete(k);
      },
    },
  };

  return { api, stats };
}

export function buildLargeMockDocument(pagesCount: number, framesPerPage: number, leavesPerFrame: number) {
  const pages: Array<{ id: string; name: string; children: MockNodeSpec[] }> = [];
  let seq = 1;
  for (let p = 0; p < pagesCount; p++) {
    const pageId = `0:${p + 1}`;
    const children: MockNodeSpec[] = [];
    for (let f = 0; f < framesPerPage; f++) {
      const frameId = `${p + 1}:${seq++}`;
      const leaves: MockNodeSpec[] = [];
      for (let l = 0; l < leavesPerFrame; l++) {
        leaves.push({
          id: `${p + 1}:${seq++}`,
          name: l % 2 === 0 ? `Label ${l}` : `Icon/Star ${l}`,
          type: l % 2 === 0 ? "TEXT" : "VECTOR",
          width: 24,
          height: 24,
          ...(l % 2 === 0
            ? {
                characters: `Item ${f}-${l}`,
                fontName: { family: "Inter", style: "Regular" },
                fontSize: 14,
              }
            : {}),
        });
      }
      children.push({
        id: frameId,
        name: `Frame ${p}-${f}`,
        type: "FRAME",
        width: 320,
        height: 200,
        layoutMode: "VERTICAL",
        itemSpacing: 8,
        children: leaves,
      });
    }
    pages.push({ id: pageId, name: `Page ${p + 1}`, children });
  }
  return createMockFigmaApi({
    fileKey: "large_doc_key",
    docName: "Large Enterprise File",
    pages,
  });
}
