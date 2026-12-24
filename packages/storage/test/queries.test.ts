import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { CrawlCheckpoint, ExtractedNode, ExtractedPage } from "@figspec/core";
import { FigspecStorage } from "../src/store.js";

let tmp: string;
let store: FigspecStorage;

beforeEach(() => {
  tmp = mkdtempSync(join(os.tmpdir(), "figspec-queries-test-"));
  store = new FigspecStorage({ dataDir: tmp });
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

function node(id: string, parentId: string | null, orderIndex: number, extra: Partial<ExtractedNode> = {}): ExtractedNode {
  return {
    docId: "d", id, pageId: "p1", parentId, depth: parentId ? 1 : 0, orderIndex, name: id,
    type: "FRAME", visible: true, bbox: { x: 0, y: 0, width: 400, height: 400 },
    hasChildren: false, childCount: 0, contentHash: id, ...extra,
  };
}

const text = (id: string, parentId: string, orderIndex: number, extra: Partial<ExtractedNode> = {}) =>
  node(id, parentId, orderIndex, { type: "TEXT", text: { characters: `text ${id}` } as ExtractedNode["text"], ...extra });

const page = (id: string): ExtractedPage => ({
  docId: "d", id, name: id, index: 0, nodeCount: 1, frameCount: 1, contentHash: id,
});

const ingest = (nodes: ExtractedNode[], pageId = "p1", mode?: CrawlCheckpoint["mode"]) =>
  store.ingestBatch({
    jobId: "j", docId: "d", batchIndex: 0, page: page(pageId), nodes,
    ...(mode ? { checkpoint: { mode } as CrawlCheckpoint } : {}),
  });

describe("getTexts", () => {
  it("returns subtree text in layer order and marks text under hidden ancestors", () => {
    ingest([
      node("root", null, 0),
      node("second", "root", 1), text("t3", "second", 0),
      node("first", "root", 0), text("t2", "first", 1), text("t1", "first", 0),
      node("off", "root", 2, { visible: false }), text("t4", "off", 0),
      node("other", null, 1), text("t5", "other", 0),
    ]);
    expect(store.getTexts("d", "root").map((t) => [t.id, t.hidden ?? false])).toEqual([
      ["t1", false], ["t2", false], ["t3", false], ["t4", true],
    ]);
    expect(store.getTexts("d", "p1").map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });
});

describe("getMainFrames", () => {
  it("finds screens at page level and inside sections, sharing the limit across pages", () => {
    const small = { bbox: { x: 0, y: 0, width: 40, height: 40 } };
    ingest([
      node("a1", null, 0), node("a2", null, 1), node("a3", null, 2), node("icon", null, 3, small),
      node("nested", "a1", 0),
      node("section", null, 4, { type: "SECTION" }), node("a4", "section", 0),
    ]);
    ingest([node("b1", null, 0, { pageId: "p2" })], "p2");

    const all = store.getMainFrames("d", { limit: 10 });
    expect(all.frames.map((f) => f.id).sort()).toEqual(["a1", "a2", "a3", "a4", "b1"]);
    const limited = store.getMainFrames("d", { limit: 2 });
    expect(limited.total).toBe(5);
    expect(limited.frames.map((f) => f.pageId).sort()).toEqual(["p1", "p2"]);
    expect(store.getMainFrames("d", { limit: 10, pageIds: ["p2"] }).total).toBe(1);
  });
});

describe("page scan date", () => {
  it("is set by page scans but not by selection scans", () => {
    ingest([node("a", null, 0)], "p1", "selection");
    expect(store.getPage("d", "p1")?.scannedAt).toBeUndefined();
    ingest([node("a", null, 0)], "p1", "full");
    const scannedAt = store.getPage("d", "p1")?.scannedAt;
    expect(scannedAt).toBeDefined();
    ingest([node("a", null, 0)], "p1", "selection");
    expect(store.getPage("d", "p1")?.scannedAt).toBe(scannedAt);
  });

  it("adds new columns to a database created by an older version", async () => {
    ingest([node("a", null, 0)]);
    store.close();
    const db = new Database(join(tmp, "figspec.sqlite"));
    db.exec("ALTER TABLE pages DROP COLUMN scanned_at; ALTER TABLE assets DROP COLUMN scale;");
    db.close();
    store = new FigspecStorage({ dataDir: tmp });
    expect(store.getPage("d", "p1")).toMatchObject({ id: "p1" });
    const asset = await store.saveAsset("d", { nodeId: "a", kind: "png", format: "PNG", bytes: "x", scale: 1 });
    expect(asset.scale).toBe(1);
    expect(store.findAssetByNode("d", "a", "PNG")?.scale).toBe(1);
  });
});
