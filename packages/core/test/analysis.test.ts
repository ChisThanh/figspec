import { describe, it, expect } from "vitest";
import {
  analyzeComponentUsage,
  analyzeDesignSystem,
  analyzePageStructure,
  buildDesignTokensV2,
  buildTreeFromNodes,
  computeContentHash,
  findDuplicateComponents,
  type ExtractedComponent,
  type ExtractedNode,
  type ExtractedPage,
  type ExtractedStyle,
  type ExtractedVariable,
  type ExtractedVariableCollection,
} from "../src/index.js";

function makeNode(over: Partial<ExtractedNode> & { id: string }): ExtractedNode {
  return {
    docId: "doc1",
    pageId: "0:1",
    parentId: null,
    depth: 0,
    orderIndex: 0,
    name: over.name ?? over.id,
    type: over.type ?? "FRAME",
    visible: true,
    bbox: { x: 0, y: 0, width: 100, height: 40 },
    hasChildren: false,
    childCount: 0,
    contentHash: over.contentHash ?? computeContentHash({ id: over.id, name: over.name ?? over.id }),
    ...over,
  };
}

describe("Core v2 analysis and tree helpers", () => {
  it("builds bounded depth tree from flat nodes", () => {
    const nodes = [
      makeNode({ id: "f1", parentId: null, depth: 0, orderIndex: 0, hasChildren: true, childCount: 1 }),
      makeNode({ id: "f2", parentId: "f1", depth: 1, orderIndex: 0, hasChildren: true, childCount: 1 }),
      makeNode({ id: "t1", parentId: "f2", depth: 2, orderIndex: 0, type: "TEXT" }),
    ];
    const tree = buildTreeFromNodes(nodes, null, 1);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.children).toHaveLength(1);
    expect(tree[0]!.children![0]!.children).toBeUndefined();

    const fullTree = buildTreeFromNodes(nodes, null, 5);
    expect(fullTree[0]!.children![0]!.children![0]!.id).toBe("t1");
  });

  it("keeps typography tokens that differ only by text alignment", () => {
    const nodes = [
      makeNode({
        id: "t1",
        type: "TEXT",
        text: {
          characters: "Left",
          fontFamily: "Inter",
          fontSize: 16,
          textAlignHorizontal: "LEFT",
        },
      }),
      makeNode({
        id: "t2",
        type: "TEXT",
        text: {
          characters: "Center",
          fontFamily: "Inter",
          fontSize: 16,
          textAlignHorizontal: "CENTER",
        },
      }),
    ];

    const tokens = buildDesignTokensV2({
      nodes,
      styles: [],
      variables: [],
      variableCollections: [],
    });

    expect(tokens.typography).toHaveLength(2);
    expect(tokens.typography[0]).toMatchObject({
      name: "type-1",
      family: "Inter",
      size: 16,
      align: "LEFT",
      count: 1,
    });
    expect(tokens.typography[1]).toMatchObject({
      name: "type-2",
      family: "Inter",
      size: 16,
      align: "CENTER",
      count: 1,
    });
  });

  it("extracts tokens v2, analyzes design system, component usage, duplicates, and page structure", () => {
    const collections: ExtractedVariableCollection[] = [
      {
        docId: "doc1",
        id: "vc1",
        name: "Brand",
        defaultModeId: "m1",
        modes: [{ modeId: "m1", name: "Light" }],
        remote: false,
      },
    ];
    const variables: ExtractedVariable[] = [
      {
        docId: "doc1",
        id: "v1",
        collectionId: "vc1",
        name: "color/primary",
        resolvedType: "COLOR",
        valuesByMode: { m1: { r: 0.1, g: 0.2, b: 0.9, a: 1 } },
        remote: false,
      },
    ];
    const styles: ExtractedStyle[] = [
      {
        docId: "doc1",
        id: "s1",
        name: "Primary",
        styleType: "PAINT",
        remote: false,
        value: [{ type: "SOLID", color: "#1a33e6" }],
      },
    ];
    const components: ExtractedComponent[] = [
      { docId: "doc1", id: "c1", name: "Button", pageId: "0:1", remote: false },
      { docId: "doc1", id: "c2", name: "Button", pageId: "0:2", remote: false },
      { docId: "doc1", id: "c3", name: "Badge", pageId: "0:1", remote: false },
    ];

    const dupHash = "deadbeef00000001";
    const nodes: ExtractedNode[] = [
      makeNode({
        id: "c1",
        type: "COMPONENT",
        name: "Button",
        pageId: "0:1",
        contentHash: dupHash,
        layout: { mode: "HORIZONTAL", itemSpacing: 8, paddingTop: 8, paddingBottom: 8, paddingLeft: 16, paddingRight: 16 },
        fills: [{ type: "SOLID", color: "#1a33e6" }],
        styles: { fillStyleId: "s1" },
      }),
      makeNode({
        id: "c2",
        type: "COMPONENT",
        name: "Button",
        pageId: "0:2",
        contentHash: dupHash,
        fills: [{ type: "SOLID", color: "#ff0000" }],
      }),
      makeNode({
        id: "c3",
        type: "COMPONENT",
        name: "Badge",
        pageId: "0:1",
      }),
      makeNode({
        id: "i1",
        type: "INSTANCE",
        componentId: "c1",
        pageId: "0:1",
      }),
      makeNode({
        id: "t1",
        type: "TEXT",
        pageId: "0:1",
        depth: 1,
        parentId: "c1",
        text: { characters: "Click me", fontFamily: "Inter", fontSize: 14, fontWeight: 600 },
      }),
    ];

    const tokens = buildDesignTokensV2({ nodes, styles, variables, variableCollections: collections });
    expect(tokens.colors.length).toBeGreaterThanOrEqual(2);
    expect(tokens.spacing.map((s) => s.value)).toEqual([8, 16]);
    expect(tokens.typography[0]!.family).toBe("Inter");

    const dsAnalysis = analyzeDesignSystem({
      docId: "doc1",
      nodes,
      components,
      componentSets: [],
      styles,
      variables,
      variableCollections: collections,
    });
    expect(dsAnalysis.summary.totalComponents).toBe(3);
    expect(dsAnalysis.unlinkedColorCount).toBe(1);

    const usage = analyzeComponentUsage({
      docId: "doc1",
      components,
      instances: nodes.filter((n) => n.type === "INSTANCE"),
    });
    expect(usage.totalInstances).toBe(1);
    expect(usage.unusedComponents.map((u) => u.id)).toEqual(["c2", "c3"]);

    const dups = findDuplicateComponents(
      components,
      nodes.filter((n) => n.type === "COMPONENT"),
    );
    expect(dups).toHaveLength(1);
    expect(dups[0]!.items.map((i) => i.id)).toEqual(["c1", "c2"]);

    const page: ExtractedPage = {
      docId: "doc1",
      id: "0:1",
      name: "Home",
      index: 0,
      nodeCount: 4,
      frameCount: 2,
      contentHash: "abc",
    };
    const pageAnalysis = analyzePageStructure("doc1", page, nodes.filter((n) => n.pageId === "0:1"));
    expect(pageAnalysis.textNodes).toBe(1);
    expect(pageAnalysis.instanceNodes).toBe(1);
  });
});
