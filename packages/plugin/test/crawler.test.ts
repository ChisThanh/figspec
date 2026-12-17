import { describe, it, expect } from "vitest";
import type { CrawlBatchPayload, CrawlCheckpoint, ExtractedNode } from "@figspec/core";
import { DocumentCrawler } from "../src/crawler.js";
import { buildLargeMockDocument, createMockFigmaApi, MOCK_MIXED } from "./fixtures/mock-figma.js";

describe("DocumentCrawler (Figma Plugin Full Document Crawler)", () => {
  it("crawls all pages, nested nodes, design system, mixed text, gradients, images, and components", async () => {
    const primaryButtonComp = {
      id: "10:1",
      name: "Button/Primary",
      type: "COMPONENT",
      key: "comp_key_btn",
      description: "Primary CTA button",
      remote: false,
      layoutMode: "HORIZONTAL" as const,
      itemSpacing: 8,
      paddingTop: 10,
      paddingRight: 16,
      paddingBottom: 10,
      paddingLeft: 16,
      cornerRadius: MOCK_MIXED,
      topLeftRadius: 8,
      topRightRadius: 8,
      bottomRightRadius: 4,
      bottomLeftRadius: 4,
      fills: [
        {
          type: "GRADIENT_LINEAR",
          gradientStops: [
            { position: 0, color: { r: 0.2, g: 0.4, b: 1, a: 1 } },
            { position: 1, color: { r: 0.1, g: 0.2, b: 0.8, a: 1 } },
          ],
        },
      ],
      children: [
        {
          id: "10:2",
          name: "Label",
          type: "TEXT",
          characters: "Submit Order",
          fontName: MOCK_MIXED,
          fontSize: MOCK_MIXED,
          textDecoration: MOCK_MIXED,
          getStyledTextSegments: () => [
            {
              start: 0,
              end: 6,
              fontName: { family: "Inter", style: "Bold" },
              fontSize: 16,
              lineHeight: { value: 24, unit: "PIXELS" },
              letterSpacing: { value: 0.5, unit: "PIXELS" },
              fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
            },
          ],
        },
      ],
    };

    const { api, stats } = createMockFigmaApi({
      docName: "App Spec",
      // intentionally omit fileKey to test persistent pluginData docId generation
      pages: [
        {
          id: "0:1",
          name: "Components",
          children: [primaryButtonComp],
        },
        {
          id: "0:2",
          name: "Checkout Flow",
          children: [
            {
              id: "20:1",
              name: "Checkout Section",
              type: "SECTION",
              children: [
                {
                  id: "20:2",
                  name: "Hero Banner",
                  type: "FRAME",
                  fills: [{ type: "IMAGE", imageHash: "img_hash_hero", scaleMode: "FILL" }],
                  effects: [
                    {
                      type: "DROP_SHADOW",
                      color: { r: 0, g: 0, b: 0, a: 0.2 },
                      offset: { x: 0, y: 4 },
                      radius: 12,
                      spread: 0,
                    },
                  ],
                  children: [
                    {
                      id: "20:3",
                      name: "CTA Instance",
                      type: "INSTANCE",
                      mainComponent: primaryButtonComp,
                      componentProperties: {
                        Label: { type: "TEXT", value: "Pay Now" },
                      },
                      overrides: [{ id: "10:2", overriddenFields: ["characters"] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      variableCollections: [
        {
          id: "VariableCollectionId:1:0",
          name: "Semantic",
          defaultModeId: "1:0",
          modes: [{ modeId: "1:0", name: "Light" }],
          remote: false,
        },
      ],
      variables: [
        {
          id: "VariableID:1:1",
          variableCollectionId: "VariableCollectionId:1:0",
          name: "bg/brand",
          resolvedType: "COLOR",
          valuesByMode: { "1:0": { r: 0.2, g: 0.4, b: 1, a: 1 } },
          remote: false,
        },
      ],
      paintStyles: [
        {
          id: "S:paint1",
          name: "Brand/Blue",
          remote: false,
          paints: [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 1, a: 1 } }],
        },
      ],
      textStyles: [
        {
          id: "S:text1",
          name: "Heading/H1",
          remote: false,
          fontName: { family: "Inter", style: "Bold" },
          fontSize: 32,
        },
      ],
    });

    const crawler = new DocumentCrawler(api);
    const batches: CrawlBatchPayload[] = [];
    let dsCount = 0;
    let completedDocId = "";

    await crawler.run(
      { jobId: "job_full_1", mode: "full", batchSize: 2 },
      {
        onDesignSystem: (ds) => {
          dsCount = ds.styles.length + ds.variables.length + ds.variableCollections.length;
        },
        onBatch: (b) => {
          batches.push(b);
        },
        onComplete: (doc) => {
          completedDocId = doc.docId;
        },
      },
    );

    expect(stats.loadAllPagesCalled).toBe(1);
    expect(dsCount).toBe(4);
    expect(completedDocId).toMatch(/^local_/);

    const allNodes = batches.flatMap((b) => b.nodes);
    expect(allNodes.map((n) => n.id)).toEqual(["10:1", "10:2", "20:1", "20:2", "20:3"]);

    const btn = allNodes.find((n) => n.id === "10:1")!;
    expect(btn.cornerRadius).toBe("MIXED");
    expect(btn.rectangleCornerRadii).toEqual([8, 8, 4, 4]);
    expect(btn.fills![0]!.gradientStops).toHaveLength(2);

    const mixedText = allNodes.find((n) => n.id === "10:2")!;
    expect(mixedText.text?.fontFamily).toBe("MIXED");
    expect(mixedText.text?.styledSegments?.[0]?.fontWeight).toBe(700);
    expect(mixedText.text?.styledSegments?.[0]?.lineHeight).toEqual({
      value: 24,
      unit: "PIXELS",
    });
    expect(mixedText.text?.styledSegments?.[0]?.letterSpacing).toEqual({
      value: 0.5,
      unit: "PIXELS",
    });

    const hero = allNodes.find((n) => n.id === "20:2")!;
    expect(hero.imageRefs).toEqual(["img_hash_hero"]);
    expect(hero.effects?.[0]?.type).toBe("DROP_SHADOW");

    const inst = allNodes.find((n) => n.id === "20:3")!;
    expect(inst.componentId).toBe("10:1");
    expect(inst.overrides).toHaveLength(1);
  });

  it("handles large documents in configurable batches with zero duplicate nodes", async () => {
    // 5 pages * 20 frames * 11 nodes (1 frame + 10 leaves) = 1,100 nodes
    const { api } = buildLargeMockDocument(5, 20, 10);
    const crawler = new DocumentCrawler(api);
    const batchSizes: number[] = [];
    const seenIds = new Set<string>();
    let totalNodes = 0;

    await crawler.run(
      { jobId: "job_large", mode: "full", batchSize: 120, yieldEvery: 200 },
      {
        onBatch: (b) => {
          batchSizes.push(b.nodes.length);
          for (const n of b.nodes) {
            expect(seenIds.has(n.id)).toBe(false);
            seenIds.add(n.id);
            totalNodes += 1;
          }
        },
      },
    );

    expect(totalNodes).toBe(1100);
    expect(seenIds.size).toBe(1100);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(120);
    expect(batchSizes.length).toBeGreaterThan(8);
  });

  it("pauses mid-crawl, persists checkpoint, and resumes cleanly without duplicates", async () => {
    const { api } = buildLargeMockDocument(3, 10, 5); // 3 * 10 * 6 = 180 nodes
    const crawler = new DocumentCrawler(api);
    const collected: ExtractedNode[] = [];
    let pausedCheckpoint: CrawlCheckpoint | null = null;

    await crawler.run(
      { jobId: "job_resume", mode: "full", batchSize: 25, yieldEvery: 10 },
      {
        onBatch: (b) => {
          collected.push(...b.nodes);
          if (collected.length >= 50) {
            crawler.pause();
          }
        },
        onPaused: (cp) => {
          pausedCheckpoint = cp;
        },
      },
    );

    expect(pausedCheckpoint).not.toBeNull();
    const firstPhaseCount = collected.length;
    expect(firstPhaseCount).toBeGreaterThanOrEqual(50);
    expect(firstPhaseCount).toBeLessThan(180);

    // Resume from checkpoint in a fresh crawler instance
    const resumedCrawler = new DocumentCrawler(api);
    let completed = false;
    await resumedCrawler.run(
      {
        jobId: "job_resume",
        mode: "full",
        batchSize: 25,
        yieldEvery: 10,
        resumeCheckpoint: pausedCheckpoint,
      },
      {
        onBatch: (b) => {
          collected.push(...b.nodes);
        },
        onComplete: () => {
          completed = true;
        },
      },
    );

    expect(completed).toBe(true);
    expect(collected).toHaveLength(180);
    const uniqueIds = new Set(collected.map((n) => n.id));
    expect(uniqueIds.size).toBe(180);
  });

  it("supports incremental page-targeted scan and cancellation", async () => {
    const { api } = buildLargeMockDocument(3, 4, 3); // 16 nodes per page
    const crawler = new DocumentCrawler(api);
    const page2Nodes: ExtractedNode[] = [];

    await crawler.run(
      { jobId: "job_inc", mode: "incremental", pageNames: ["Page 2"], batchSize: 50 },
      {
        onBatch: (b) => page2Nodes.push(...b.nodes),
      },
    );
    expect(page2Nodes).toHaveLength(16);
    expect(page2Nodes.every((n) => n.pageId === "0:2")).toBe(true);

    // Cancellation stops before finishing
    let cancelled = false;
    const cancelCollector: ExtractedNode[] = [];
    await crawler.run(
      { jobId: "job_cancel", mode: "full", batchSize: 5, yieldEvery: 5 },
      {
        onBatch: (b) => {
          cancelCollector.push(...b.nodes);
          if (cancelCollector.length >= 10) crawler.cancel();
        },
        onCancelled: () => {
          cancelled = true;
        },
      },
    );
    expect(cancelled).toBe(true);
    expect(cancelCollector.length).toBeLessThan(48);
  });

  it("uses selection mode as an exact selection, including an empty selection", async () => {
    const { api } = createMockFigmaApi({
      fileKey: "selection_doc",
      docName: "Selection",
      pages: [
        {
          id: "0:1",
          name: "Page",
          selectionIds: ["1:2"],
          children: [
            { id: "1:1", name: "First", type: "FRAME", children: [] },
            { id: "1:2", name: "Selected", type: "FRAME", children: [] },
          ],
        },
      ],
    });
    const selectedCrawler = new DocumentCrawler(api);
    const selected: ExtractedNode[] = [];
    await selectedCrawler.run(
      { jobId: "job_selection", mode: "selection", batchSize: 50 },
      { onBatch: (batch) => selected.push(...batch.nodes) },
    );
    expect(selected.map((node) => node.id)).toEqual(["1:2"]);

    api.currentPage.selection = [];
    const emptyCrawler = new DocumentCrawler(api);
    const empty: ExtractedNode[] = [];
    await emptyCrawler.run(
      { jobId: "job_empty_selection", mode: "selection", batchSize: 50 },
      { onBatch: (batch) => empty.push(...batch.nodes) },
    );
    expect(empty).toHaveLength(0);
  });
});
