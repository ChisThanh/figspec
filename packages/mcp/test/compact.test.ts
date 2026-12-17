import { describe, expect, it } from "vitest";
import type { ExtractedNode, ExtractedVariable } from "@figspec/core";
import { compactTree } from "../src/compact.js";

const refs = {
  variables: new Map([["V:1", { id: "V:1", name: "ink" } as ExtractedVariable]]),
  styles: new Map(),
};

function node(overrides: Partial<ExtractedNode>): ExtractedNode {
  return {
    docId: "doc", id: "1:1", pageId: "0:1", parentId: null, depth: 0, orderIndex: 0,
    name: "Node", type: "FRAME", visible: true, bbox: { x: 100, y: 50, width: 24, height: 24 },
    hasChildren: false, childCount: 0, contentHash: "hash", ...overrides,
  };
}

const ink = { type: "SOLID", color: "#0c0c10", boundVariables: { color: "V:1" } };

describe("compactTree", () => {
  it("drops defaults and keeps values that change the rendering", () => {
    const result = compactTree(
      {
        node: node({
          opacity: 0.5,
          layout: { mode: "HORIZONTAL", wrap: "NO_WRAP", itemSpacing: 0, paddingTop: 4, minWidth: null },
          fills: [{ type: "SOLID", visible: false, color: "#ffffff" }, ink],
          strokes: { paints: [ink], weight: "MIXED", individualWeights: { top: 1 } },
        }),
      },
      refs,
    );
    expect(result).toMatchObject({
      opacity: 0.5,
      layout: { mode: "HORIZONTAL", padding: [4, 0, 0, 0] },
      fills: [{ color: "#0c0c10", token: "ink" }],
      strokes: { weight: "MIXED", individualWeights: { top: 1 } },
    });
    expect(result.layout).not.toHaveProperty("wrap");
    expect(result.layout).not.toHaveProperty("minWidth");
  });

  it("omits hidden layers, counts them, and positions children relative to the parent", () => {
    const result = compactTree(
      {
        node: node({ childCount: 2 }),
        children: [
          { node: node({ id: "1:2", visible: false }) },
          { node: node({ id: "1:3", type: "TEXT", bbox: { x: 110, y: 70, width: 5, height: 5 } }) },
        ],
      },
      refs,
    );
    expect(result.hiddenChildren).toBe(1);
    expect(result.children).toEqual([
      expect.objectContaining({ id: "1:3", geometry: { x: 10, y: 20, width: 5, height: 5 } }),
    ]);
  });

  it("collapses an icon but not a tile that has its own background", () => {
    const icon = {
      node: node({ id: "1:3", childCount: 1 }),
      children: [{ node: node({ id: "1:4", type: "VECTOR", fills: [ink] }) }],
    };
    const tile = { node: node({ id: "1:2", childCount: 1, fills: [ink] }), children: [icon] };
    const result = compactTree({ node: node({ childCount: 1 }), children: [tile] }, refs) as any;
    expect(result.children[0].icon).toEqual(["#0c0c10 ink"]);
    expect(result.children[0].fills).toHaveLength(1);

    const painted = { ...icon, node: node({ id: "1:3", childCount: 1, fills: [ink] }) };
    const kept = compactTree(
      { node: node({ childCount: 1 }), children: [{ ...tile, children: [painted] }] },
      refs,
    ) as any;
    expect(kept.children[0].icon).toBeUndefined();
    expect(kept.children[0].children[0].icon).toEqual(["#0c0c10 ink"]);
  });

  it("marks children cut by the depth limit", () => {
    const source = { node: node({ childCount: 1 }), children: [{ node: node({ id: "1:2", type: "TEXT" }) }] };
    const result = compactTree(source, refs, undefined, 0);
    expect(result.childCount).toBe(1);
    expect(result.children).toBeUndefined();
  });
});
