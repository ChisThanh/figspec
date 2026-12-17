import { describe, expect, it } from "vitest";
import { extractNodeFromPlugin } from "../src/extractor.js";

describe("extractNodeFromPlugin", () => {
  it("does not assign the same content hash to components with different child content", async () => {
    const base = {
      id: "1:1",
      name: "Button",
      type: "COMPONENT",
      width: 100,
      height: 40,
      fills: [],
      children: [
        {
          id: "1:2",
          name: "Label A",
          type: "TEXT",
          characters: "A",
          width: 20,
          height: 10,
        },
      ],
    };
    const changed = {
      ...base,
      children: [
        {
          ...base.children[0],
          name: "Label B",
          characters: "B",
        },
      ],
    };

    const first = await extractNodeFromPlugin({
      node: base,
      docId: "doc",
      pageId: "0:1",
      parentId: null,
      depth: 0,
      orderIndex: 0,
      mixedSymbol: Symbol("mixed"),
    });
    const second = await extractNodeFromPlugin({
      node: changed,
      docId: "doc",
      pageId: "0:1",
      parentId: null,
      depth: 0,
      orderIndex: 0,
      mixedSymbol: Symbol("mixed"),
    });

    expect(first.extracted.contentHash).not.toBe(second.extracted.contentHash);
  });

  it("continues extracting when a child variantProperties getter throws", async () => {
    const child: Record<string, unknown> = {
      id: "1:2",
      name: "Broken variant",
      type: "COMPONENT",
      width: 100,
      height: 40,
      componentPropertyDefinitions: {
        Label: { type: "TEXT", defaultValue: "Button" },
      },
    };
    Object.defineProperty(child, "variantProperties", {
      get() {
        throw new Error("Component set for node has existing errors");
      },
    });

    await expect(
      extractNodeFromPlugin({
        node: {
          id: "1:1",
          name: "Parent",
          type: "FRAME",
          width: 100,
          height: 40,
          children: [child],
        },
        docId: "doc",
        pageId: "0:1",
        parentId: null,
        depth: 0,
        orderIndex: 0,
        mixedSymbol: Symbol("mixed"),
      }),
    ).resolves.toMatchObject({ extracted: { id: "1:1" } });

    const result = await extractNodeFromPlugin({
      node: child,
      docId: "doc",
      pageId: "0:1",
      parentId: "1:1",
      depth: 1,
      orderIndex: 0,
      mixedSymbol: Symbol("mixed"),
    });

    expect(result.extracted.limitations).toContain(
      "variantProperties: Component set for node has existing errors",
    );
    expect(result.component?.componentPropertyDefinitions).toEqual({
      Label: { type: "TEXT", defaultValue: "Button" },
    });
  });

  it("extracts a deeply nested node without recursive stack overflow", async () => {
    const root = {
      id: "1:1",
      name: "Deep",
      type: "FRAME",
      width: 100,
      height: 100,
      children: [] as Array<Record<string, unknown>>,
    };
    let cursor = root;
    for (let i = 0; i < 5_000; i++) {
      const child = {
        id: `1:${i + 2}`,
        name: `Level ${i}`,
        type: "FRAME",
        width: 10,
        height: 10,
        children: [] as Array<Record<string, unknown>>,
      };
      cursor.children.push(child);
      cursor = child;
    }

    await expect(
      extractNodeFromPlugin({
        node: root,
        docId: "doc",
        pageId: "0:1",
        parentId: null,
        depth: 0,
        orderIndex: 0,
        mixedSymbol: Symbol("mixed"),
      }),
    ).resolves.toMatchObject({
      extracted: { id: "1:1", hasChildren: true, childCount: 1 },
    });
  });

  it("reads styled text segments when line-height or letter-spacing is mixed", async () => {
    const mixed = Symbol("mixed");
    const node = {
      id: "1:2",
      name: "Mixed text",
      type: "TEXT",
      characters: "Mixed",
      lineHeight: mixed,
      letterSpacing: mixed,
      getStyledTextSegments: () => [
        {
          start: 0,
          end: 5,
          fontName: { family: "Inter", style: "Regular" },
          fontSize: 16,
          lineHeight: { value: 24, unit: "PIXELS" },
          letterSpacing: { value: 0.5, unit: "PIXELS" },
        },
      ],
    };

    const result = await extractNodeFromPlugin({
      node,
      docId: "doc",
      pageId: "0:1",
      parentId: null,
      depth: 0,
      orderIndex: 0,
      mixedSymbol: mixed,
    });

    expect(result.extracted.text?.styledSegments).toHaveLength(1);
  });
});
