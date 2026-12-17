import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { computeContentHash, type ExtractedNode } from "@figspec/core";
import { FigspecStorage } from "../src/store.js";

function makeNode(docId: string, pageId: string, id: string, extra: Partial<ExtractedNode> = {}): ExtractedNode {
  return {
    docId,
    id,
    pageId,
    parentId: null,
    depth: 0,
    orderIndex: 0,
    name: `Node ${id}`,
    type: "FRAME",
    visible: true,
    bbox: { x: 0, y: 0, width: 100, height: 50 },
    hasChildren: false,
    childCount: 0,
    contentHash: computeContentHash({ docId, id }),
    ...extra,
  };
}

describe("FigspecStorage", () => {
  it("persists multiple documents independently across reopen, supports incremental page updates, and streams JSON snapshots", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-storage-test-"));
    try {
      const store = new FigspecStorage({ dataDir: tmp });

      store.upsertDocument({
        docId: "docA",
        name: "Design A",
        rootId: "0:0",
        schemaVersion: "2.0",
        pageCount: 2,
        nodeCount: 0,
        crawledAt: new Date().toISOString(),
      });
      store.upsertDocument({
        docId: "docB",
        name: "Design B",
        rootId: "0:0",
        schemaVersion: "2.0",
        pageCount: 1,
        nodeCount: 0,
        crawledAt: new Date().toISOString(),
      });

      const jobA = store.createJob({ docId: "docA", mode: "full", batchSize: 2, totalPages: 2 });

      store.ingestBatch({
        jobId: jobA.jobId,
        docId: "docA",
        batchIndex: 0,
        page: {
          docId: "docA",
          id: "0:1",
          name: "Home",
          index: 0,
          nodeCount: 2,
          frameCount: 1,
          contentHash: "p1",
        },
        nodes: [
          makeNode("docA", "0:1", "1:1", { name: "Primary Button", hasChildren: true, childCount: 1 }),
          makeNode("docA", "0:1", "1:2", {
            parentId: "1:1",
            depth: 1,
            type: "TEXT",
            name: "Label",
            text: { characters: "Buy Now" },
          }),
        ],
      });

      store.ingestBatch({
        jobId: jobA.jobId,
        docId: "docA",
        batchIndex: 1,
        page: {
          docId: "docA",
          id: "0:2",
          name: "Settings",
          index: 1,
          nodeCount: 1,
          frameCount: 1,
          contentHash: "p2",
        },
        nodes: [makeNode("docA", "0:2", "2:1", { name: "Settings Card" })],
      });

      store.ingestBatch({
        jobId: store.createJob({ docId: "docB", mode: "full", batchSize: 10 }).jobId,
        docId: "docB",
        batchIndex: 0,
        page: {
          docId: "docB",
          id: "0:1",
          name: "Mobile",
          index: 0,
          nodeCount: 1,
          frameCount: 1,
          contentHash: "pb1",
        },
        nodes: [makeNode("docB", "0:1", "9:1", { name: "Mobile Navbar" })],
      });

      const asset = await store.saveAsset("docA", {
        nodeId: "1:1",
        pageId: "0:1",
        kind: "svg",
        format: "SVG",
        bytes: "<svg viewBox='0 0 10 10'></svg>",
      });
      expect(asset.bytesSize).toBeGreaterThan(10);

      store.close();

      // Reopen storage from disk
      const reopened = new FigspecStorage({ dataDir: tmp });
      expect(reopened.listDocuments()).toHaveLength(2);
      expect(reopened.getDocument("docA")!.nodeCount).toBe(3);
      expect(reopened.getDocument("docB")!.nodeCount).toBe(1);
      expect(reopened.getPage("docA", "0:1")!.nodeCount).toBe(2);
      expect(reopened.getPage("docA", "0:2")!.nodeCount).toBe(1);

      // Batches that still send page.nodeCount=0 are healed from the nodes table
      const healJob = reopened.createJob({ docId: "docA", mode: "incremental", batchSize: 10 });
      reopened.ingestBatch({
        jobId: healJob.jobId,
        docId: "docA",
        batchIndex: 0,
        page: {
          docId: "docA",
          id: "0:2",
          name: "Settings",
          index: 1,
          nodeCount: 0,
          frameCount: 1,
          contentHash: "p2-healed",
        },
        nodes: [makeNode("docA", "0:2", "2:1", { name: "Settings Card" })],
      });
      expect(reopened.getPage("docA", "0:2")!.nodeCount).toBe(1);
      reopened.recomputeCounts("docA");
      expect(reopened.getPage("docA", "0:2")!.nodeCount).toBe(1);

      expect(reopened.searchNodes("docA", "Buy Now")).toHaveLength(1);
      expect(reopened.searchNodes("docB", "Buy Now")).toHaveLength(0);

      // Incremental clear & re-ingest on page 0:1 without affecting page 0:2
      reopened.clearPageNodes("docA", "0:1");
      expect(reopened.getNodesByPage("docA", "0:1")).toHaveLength(0);
      expect(reopened.getPage("docA", "0:1")!.nodeCount).toBe(0);
      expect(reopened.getDocument("docA")!.nodeCount).toBe(1);
      expect(reopened.getNodesByPage("docA", "0:2")).toHaveLength(1);

      // Stream snapshot export
      const snap = await reopened.exportDocumentSnapshotStream("docA");
      const parsed = JSON.parse(readFileSync(snap.filePath, "utf8")) as {
        document: { docId: string };
        nodes: ExtractedNode[];
      };
      expect(parsed.document.docId).toBe("docA");
      expect(parsed.nodes).toHaveLength(1);

      reopened.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("treats SQL wildcard characters in node searches literally", () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-storage-search-test-"));
    try {
      const store = new FigspecStorage({ dataDir: tmp });
      store.upsertDocument({
        docId: "doc",
        name: "Search",
        rootId: "0:0",
        schemaVersion: "2.0",
        pageCount: 1,
        nodeCount: 0,
        crawledAt: new Date().toISOString(),
      });
      const job = store.createJob({ docId: "doc", mode: "full" });
      store.ingestBatch({
        jobId: job.jobId,
        docId: "doc",
        batchIndex: 0,
        page: {
          docId: "doc",
          id: "0:1",
          name: "Page",
          index: 0,
          nodeCount: 2,
          frameCount: 0,
          contentHash: "p",
        },
        nodes: [
          makeNode("doc", "0:1", "1:1", { name: "Literal 100%" }),
          makeNode("doc", "0:1", "1:2", { name: "Literal 100X" }),
        ],
      });

      expect(store.searchNodes("doc", "100%").map((n) => n.id)).toEqual(["1:1"]);
      expect(store.findNodesByName("doc", "100%").map((n) => n.id)).toEqual(["1:1"]);
      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
