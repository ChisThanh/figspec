import { describe, expect, it, vi } from "vitest";
import { BridgeClient } from "@figspec/bridge";
import type { ExtractedNode } from "@figspec/core";
import { getDesignContext, getPageContext } from "../src/context.js";

function node(id: string, childCount = 0): ExtractedNode {
  return {
    docId: "latest",
    id,
    pageId: "0:1",
    parentId: null,
    depth: 0,
    orderIndex: 0,
    name: `Node ${id}`,
    type: "FRAME",
    visible: true,
    bbox: { x: 0, y: 0, width: 320, height: 640 },
    layout: {
      mode: "VERTICAL",
      itemSpacing: 8,
      paddingTop: 16,
      paddingRight: 16,
      paddingBottom: 16,
      paddingLeft: 16,
    },
    fills: [{ type: "SOLID", color: "#ffffff" }],
    hasChildren: childCount > 0,
    childCount,
    contentHash: id,
  };
}

describe("AI design context response budget", () => {
  it("marks exported assets as available when asset paths are resolved", async () => {
    const target = node("10:1");
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      let body: unknown = {};
      if (url.endsWith("/pages")) {
        body = { docId: "latest", pages: [] };
      } else if (url.endsWith("/nodes/10%3A1")) {
        body = { docId: "latest", node: target, children: [] };
      } else if (url.includes("/nodes/10%3A1/children")) {
        body = { docId: "latest", parentId: target.id, count: 0, children: [] };
      } else if (url.endsWith("/variables")) {
        body = { docId: "latest", collections: [], variables: [] };
      } else if (url.endsWith("/styles")) {
        body = { docId: "latest", count: 0, styles: [] };
      } else if (url.includes("/assets")) {
        body = {
          docId: "latest",
          count: 1,
          assets: [{
            docId: "latest",
            assetId: "10_1_png",
            nodeId: target.id,
            kind: "png",
            format: "PNG",
            filePath: "/tmp/10_1_png.png",
            sha256: "abc",
            bytesSize: 10,
            width: 320,
            height: 640,
            createdAt: "2026-01-01T00:00:00.000Z",
          }],
        };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    try {
      const client = new BridgeClient({ baseUrl: "http://localhost:47821" });
      const response = await getDesignContext(client, target.id, {
        docId: "latest",
        targetType: "node",
        detail: "detailed",
        depth: 1,
        limit: 50,
      });
      expect(response.target.availability.assets).toBe("available");
      expect(response.target.assets).toMatchObject({
        assetIds: ["10_1_png"],
        localPaths: ["/tmp/10_1_png.png"],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("paginates a 34k-node frame without exceeding 64 KB", async () => {
    const target = node("10:1", 34_469);
    const children = Array.from({ length: 50 }, (_, i) => node(`10:${i + 2}`));
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      let body: unknown = {};
      if (url.endsWith("/pages")) body = { docId: "latest", pages: [] };
      else if (url.includes("/components/10%3A1")) {
        body = { docId: "latest", component: null, componentSet: null, node: null, instanceCount: 0 };
      } else if (url.endsWith("/nodes/10%3A1")) {
        body = { docId: "latest", node: target, children: [] };
      } else if (url.includes("/nodes/10%3A1/children")) {
        body = { docId: "latest", parentId: target.id, count: 50, children };
      } else if (url.endsWith("/variables")) {
        body = { docId: "latest", collections: [], variables: [] };
      } else if (url.endsWith("/styles")) {
        body = { docId: "latest", count: 0, styles: [] };
      } else if (url.includes("/assets")) {
        body = { docId: "latest", count: 0, assets: [] };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    });
    vi.stubGlobal("fetch", fetchSpy);

    try {
      const client = new BridgeClient({ baseUrl: "http://localhost:47821" });
      const response = await getDesignContext(client, target.id, {
        docId: "latest",
        targetType: "node",
        detail: "compact",
        depth: 1,
        limit: 50,
      });
      expect(JSON.stringify(response).length).toBeLessThan(64 * 1024);
      expect(response.truncated).toBe(true);
      expect(response.nextCursor).toBe(50);
      expect(response.omittedCount).toBe(34_419);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves the target when nested context exceeds 64 KB", async () => {
    const target = node("10:1", 100);
    const children = Array.from({ length: 50 }, (_, i) => {
      const id = `10:${i + 2}`;
      const child = node(id);
      child.type = "TEXT";
      child.text = {
        characters: "x".repeat(40_000),
        fontFamily: "Inter",
        fontStyle: "Regular",
        fontWeight: 400,
        fontSize: 16,
      };
      return child;
    });
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      let body: unknown = {};
      if (url.endsWith("/pages")) body = { docId: "latest", pages: [] };
      else if (url.endsWith("/nodes/10%3A1")) {
        body = { docId: "latest", node: target, children: [] };
      } else if (url.includes("/nodes/10%3A1/children")) {
        body = { docId: "latest", parentId: target.id, count: 50, children };
      } else if (url.includes("/children")) {
        body = { docId: "latest", parentId: "", count: 0, children: [] };
      } else if (url.includes("/nodes/10%3A")) {
        const child = children.find((entry) => url.endsWith(`/${entry.id.replace(":", "%3A")}`));
        body = { docId: "latest", node: child, children: [] };
      } else if (url.endsWith("/variables")) {
        body = { docId: "latest", collections: [], variables: [] };
      } else if (url.endsWith("/styles")) {
        body = { docId: "latest", count: 0, styles: [] };
      } else if (url.includes("/assets")) {
        body = { docId: "latest", count: 0, assets: [] };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    });
    vi.stubGlobal("fetch", fetchSpy);

    try {
      const client = new BridgeClient({ baseUrl: "http://localhost:47821" });
      const response = await getDesignContext(client, target.id, {
        docId: "latest",
        targetType: "node",
        detail: "compact",
        depth: 3,
        limit: 50,
      });
      expect(response.unavailable).toBeUndefined();
      expect(response.target).toMatchObject({
        id: target.id,
        geometry: expect.any(Object),
        layout: expect.any(Object),
      });
      expect(response.target.children.length).toBeGreaterThan(0);
      expect(response.nextCursor).toBeGreaterThan(0);
      expect(response.omittedCount).toBeGreaterThan(0);
      expect(JSON.stringify(response).length).toBeLessThan(64 * 1024);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves page summary and hierarchy when design tokens exceed 64 KB", async () => {
    const page = {
      docId: "latest",
      id: "0:1",
      name: "Live",
      index: 0,
      nodeCount: 100,
      frameCount: 50,
      contentHash: "page",
    };
    const topLevel = Array.from({ length: 50 }, (_, i) => node(`10:${i + 2}`));
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      let body: unknown = {};
      if (url.endsWith("/pages")) {
        body = { docId: "latest", pages: [page] };
      } else if (url.includes("/pages/0%3A1?maxDepth=1")) {
        body = {
          docId: "latest",
          page,
          tree: topLevel.map((entry) => ({
            id: entry.id,
            name: entry.name,
            type: entry.type,
            pageId: entry.pageId,
            parentId: entry.parentId,
            depth: entry.depth,
            bbox: entry.bbox,
            visible: entry.visible,
            childCount: entry.childCount,
          })),
          topNodesCount: 100,
        };
      } else if (url.endsWith("/components")) {
        body = { docId: "latest", components: [], componentSets: [] };
      } else if (url.endsWith("/tokens")) {
        body = {
          docId: "latest",
          tokens: {
            colors: Array.from({ length: 100 }, (_, i) => ({
              name: `Color ${i}`,
              value: "#ffffff",
              count: 1,
              source: "node",
            })),
            typography: [],
            spacing: [],
            radius: [],
            shadows: [],
            variables: [],
            variableCollections: [],
            styles: [],
          },
        };
      } else if (url.endsWith("/variables")) {
        body = { docId: "latest", collections: [], variables: [] };
      } else if (url.endsWith("/styles")) {
        body = { docId: "latest", count: 0, styles: [] };
      } else if (url.includes("/assets")) {
        body = { docId: "latest", count: 0, assets: [] };
      } else if (url.includes("/nodes/10%3A")) {
        const target = topLevel.find((entry) => url.endsWith(`/${entry.id.replace(":", "%3A")}`));
        body = { docId: "latest", node: target, children: [] };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    try {
      const client = new BridgeClient({ baseUrl: "http://localhost:47821" });
      const response = await getPageContext(client, page.id, {
        docId: "latest",
        detail: "compact",
        depth: 1,
        limit: 50,
      });
      expect(response.unavailable).toBeUndefined();
      expect(response.page).toMatchObject({ id: page.id, name: page.name });
      expect(response.topLevelFrames.length).toBeGreaterThan(0);
      expect(JSON.stringify(response).length).toBeLessThan(64 * 1024);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
