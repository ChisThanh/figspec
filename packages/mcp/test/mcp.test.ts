import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { generateId, type BridgeCommand, type BridgeCommandResponse } from "@figspec/core";
import { BridgeClient, FigspecBridgeServer } from "@figspec/bridge";
import { createFigspecMcpServer, FIGSPEC_MCP_TOOL_NAMES } from "../src/index.js";
import { DocumentCrawler } from "../../plugin/src/crawler.js";
import { createMockFigmaApi } from "../../plugin/test/fixtures/mock-figma.js";

function parseToolJson(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const txt = result.content[0]?.text ?? "{}";
  return JSON.parse(txt) as Record<string, unknown>;
}

function parseStructuredContent(result: {
  structuredContent?: { ok?: boolean; data?: unknown; error?: unknown };
}) {
  return result.structuredContent;
}

describe("MCP Server (Zero-Token Local Bridge Mode)", () => {
  it("exposes all 36 tools and executes document, node, design system, asset, crawler, and analysis tools without FIGMA_TOKEN or REST API calls", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-mcp-test-"));
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.figma.com")) {
        throw new Error("FORBIDDEN: Figma REST API must never be called!");
      }
      return originalFetch(input, init);
    });
    vi.stubGlobal("fetch", fetchSpy);

    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp });
    await bridge.start();
    const bridgeClient = new BridgeClient({ baseUrl: bridge.baseUrl });

    const btnComp = {
      id: "10:1",
      name: "Button",
      type: "COMPONENT",
      layoutMode: "HORIZONTAL" as const,
      itemSpacing: 8,
      fills: [{ type: "SOLID", color: { r: 0.1, g: 0.5, b: 0.9, a: 1 } }],
      children: [
        {
          id: "10:2",
          name: "ButtonText",
          type: "TEXT",
          characters: "Continue",
          fontName: { family: "Inter", style: "SemiBold" },
          fontSize: 15,
        },
      ],
    };

    const { api } = createMockFigmaApi({
      fileKey: "mcp_doc_1",
      docName: "Product UI",
      pages: [
        {
          id: "0:1",
          name: "UI Kit",
          children: [
            btnComp,
            {
              id: "10:3",
              name: "Button Instance",
              type: "INSTANCE",
              mainComponent: btnComp,
            },
            {
              id: "10:4",
              name: "Second Frame",
              type: "FRAME",
              children: [],
            },
          ],
        },
      ],
      paintStyles: [
        {
          id: "S:1",
          name: "Brand/Primary",
          remote: false,
          paints: [{ type: "SOLID", color: { r: 0.1, g: 0.5, b: 0.9, a: 1 } }],
        },
      ],
      variableCollections: [
        {
          id: "VC:1",
          name: "Core",
          defaultModeId: "m1",
          modes: [{ modeId: "m1", name: "Default" }],
          remote: false,
        },
      ],
      variables: [
        {
          id: "V:1",
          variableCollectionId: "VC:1",
          name: "spacing/sm",
          resolvedType: "FLOAT",
          valuesByMode: { m1: 8 },
          remote: false,
        },
      ],
    });
    const crawler = new DocumentCrawler(api);

    const ws = new WebSocket(`${bridge.wsUrl}?token=test-token`);
    await new Promise<void>((resolveWs) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ kind: "hello", docId: "mcp_doc_1", docName: "Product UI", pluginVersion: "0.2.0" }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { kind: string; command?: BridgeCommand };
        if (msg.kind === "welcome") resolveWs();
        if (msg.kind === "command" && msg.command) {
          const cmd = msg.command;
          const reply = (ok: boolean, data?: unknown) => {
            const response: BridgeCommandResponse = {
              requestId: cmd.requestId,
              responseId: generateId("res"),
              ok,
              data,
              respondedAt: new Date().toISOString(),
            };
            ws.send(JSON.stringify({ kind: "command_response", response }));
          };
          if (cmd.type === "start_scan") {
            const p = cmd.payload as { jobId: string; mode: "full"; batchSize: number };
            reply(true, { accepted: true });
            void crawler.run(
              { jobId: p.jobId, mode: p.mode, batchSize: p.batchSize },
              {
                onDesignSystem: (ds) => ws.send(JSON.stringify({ kind: "design_system", payload: ds })),
                onBatch: (b) => ws.send(JSON.stringify({ kind: "batch", payload: b })),
                onComplete: (doc) =>
                  ws.send(JSON.stringify({ kind: "job_complete", jobId: p.jobId, docId: doc.docId, doc })),
              },
            );
          } else if (cmd.type === "pause_scan") {
            reply(true, { paused: true });
          } else if (cmd.type === "resume_scan") {
            reply(true, { resumed: true });
          } else if (cmd.type === "cancel_scan") {
            reply(true, { cancelled: true });
          } else if (cmd.type === "export_asset") {
            const p = cmd.payload as { format: "PNG" | "SVG" };
            if (p.format === "SVG") reply(true, { svg: "<svg></svg>", width: 24, height: 24 });
            else reply(true, { bytesBase64: Buffer.from("png").toString("base64"), width: 100, height: 40 });
          }
        }
      });

    });

    const { server } = createFigspecMcpServer({ bridgeClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const listed = await mcpClient.listTools();
      const names = listed.tools.map((t) => t.name);
      for (const expected of FIGSPEC_MCP_TOOL_NAMES) {
        expect(names).toContain(expected);
      }
      expect(names).toHaveLength(36);
      expect(names).toEqual(
        expect.arrayContaining([
          "get_design_context",
          "get_page_context",
          "get_component_context",
          "get_design_system_context",
        ]),
      );
      for (const tool of listed.tools) {
        expect(tool.outputSchema).toBeDefined();
        expect(tool.inputSchema).toBeDefined();
        expect(tool.annotations).toMatchObject({
          readOnlyHint: expect.any(Boolean),
          destructiveHint: expect.any(Boolean),
          idempotentHint: expect.any(Boolean),
          openWorldHint: false,
        });
      }
      const resourceTemplates = await mcpClient.listResourceTemplates();
      expect(resourceTemplates.resourceTemplates.map((r) => r.uriTemplate)).toEqual(
        expect.arrayContaining([
          "figspec://design-context/{docId}/{targetId}",
          "figspec://page-context/{docId}/{pageId}",
          "figspec://component-context/{docId}/{componentId}",
        ]),
      );
      const prompts = await mcpClient.listPrompts();
      expect(prompts.prompts.map((p) => p.name)).toContain("implement-ui-from-design");

      // 1. Trigger full scan via MCP
      const scanRes = parseToolJson(
        (await mcpClient.callTool({
          name: "start_full_document_scan",
          arguments: { docId: "mcp_doc_1", batchSize: 10 },
        })) as never,
      ) as { job: { jobId: string } };
      expect(parseStructuredContent(
        (await mcpClient.callTool({
          name: "get_scan_progress",
          arguments: { jobId: scanRes.job.jobId },
        })) as never,
      )?.ok).toBe(true);
      const jobId = scanRes.job.jobId;

      for (let i = 0; i < 40; i++) {
        const prog = parseToolJson(
          (await mcpClient.callTool({ name: "get_scan_progress", arguments: { jobId } })) as never,
        ) as { job: { status: string } };
        if (prog.job.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      // 2. Document & Node queries
      const docInfo = parseToolJson(
        (await mcpClient.callTool({ name: "get_document_info", arguments: {} })) as never,
      ) as { document: { docId: string; nodeCount: number } };
      expect(docInfo.document.docId).toBe("mcp_doc_1");
      expect(docInfo.document.nodeCount).toBe(4);

      const designContextResult = (await mcpClient.callTool({
        name: "get_design_context",
        arguments: { targetId: "10:1", targetType: "node", detail: "detailed" },
      })) as never;
      const designContext = parseStructuredContent(designContextResult)?.data as {
        targetType: string;
        target: { id: string; geometry: unknown; typography: unknown; component: unknown };
      };
      expect(designContext.targetType).toBe("node");
      expect(designContext.target.id).toBe("10:1");
      expect(designContext.target.geometry).toBeDefined();
      expect(designContext.target.typography).toBeDefined();
      expect(designContext.target.component).toBeDefined();

      const pageContext = parseStructuredContent(
        (await mcpClient.callTool({
          name: "get_page_context",
          arguments: { pageId: "0:1" },
        })) as never,
      )?.data as { targetType: string; topLevelFrames: unknown[] };
      expect(pageContext.targetType).toBe("page");
      expect(pageContext.topLevelFrames).toHaveLength(3);

      const componentContext = parseStructuredContent(
        (await mcpClient.callTool({
          name: "get_component_context",
          arguments: { componentId: "10:1" },
        })) as never,
      )?.data as { definition: { id: string }; instances: unknown[] };
      expect(componentContext.definition.id).toBe("10:1");
      expect(componentContext.instances).toHaveLength(1);

      const designSystemContext = parseStructuredContent(
        (await mcpClient.callTool({
          name: "get_design_system_context",
          arguments: {},
        })) as never,
      )?.data as { components: unknown[]; variables: unknown[]; styles: unknown[] };
      expect(designSystemContext.components).toHaveLength(1);
      expect(designSystemContext.variables).toHaveLength(1);
      expect(designSystemContext.styles).toHaveLength(1);

      const search = parseToolJson(
        (await mcpClient.callTool({ name: "search_nodes", arguments: { query: "Continue" } })) as never,
      ) as { count: number };
      expect(search.count).toBe(1);

      const byType = parseToolJson(
        (await mcpClient.callTool({ name: "find_nodes_by_type", arguments: { type: "INSTANCE" } })) as never,
      ) as { count: number };
      expect(byType.count).toBe(1);

      // 3. Design System & Tokens
      const tokens = parseToolJson(
        (await mcpClient.callTool({ name: "get_design_tokens", arguments: {} })) as never,
      ) as { tokens: { colors: unknown[]; variables: unknown[]; styles: unknown[] } };
      expect(tokens.tokens.variables).toHaveLength(1);
      expect(tokens.tokens.styles).toHaveLength(1);

      // 4. Asset export
      const svgRes = parseToolJson(
        (await mcpClient.callTool({ name: "export_node_svg", arguments: { nodeId: "10:1" } })) as never,
      ) as { asset: { format: string } };
      expect(svgRes.asset.format).toBe("SVG");

      // 5. Analysis tools
      const compUsage = parseToolJson(
        (await mcpClient.callTool({ name: "analyze_component_usage", arguments: {} })) as never,
      ) as { totalInstances: number };
      expect(compUsage.totalInstances).toBe(1);

      const pageAnalysis = parseToolJson(
        (await mcpClient.callTool({ name: "analyze_page_structure", arguments: { pageId: "0:1" } })) as never,
      ) as { textNodes: number };
      expect(pageAnalysis.textNodes).toBe(1);

      const snap = parseToolJson(
        (await mcpClient.callTool({ name: "export_full_document", arguments: {} })) as never,
      ) as { nodeCount: number };
      expect(snap.nodeCount).toBe(4);

      const callOk = async (name: string, arguments_: Record<string, unknown>) => {
        const result = (await mcpClient.callTool({ name, arguments: arguments_ })) as never;
        expect(parseStructuredContent(result)?.ok).toBe(true);
        return result;
      };
      await callOk("get_document_info", {});
      await callOk("get_all_pages", {});
      await callOk("get_page_details", { pageId: "0:1", maxDepth: 20 });
      await callOk("get_document_tree", { maxDepth: 20 });
      const framesResult = parseToolJson(
        (await mcpClient.callTool({
          name: "get_all_frames",
          arguments: { limit: 1, offset: 0 },
        })) as never,
      ) as {
        count: number;
        returnedCount: number;
        limit: number;
        offset: number;
        nextOffset: number | null;
        truncated: boolean;
        frames: unknown[];
      };
      expect(framesResult.count).toBeGreaterThan(1);
      expect(framesResult.returnedCount).toBe(1);
      expect(framesResult.frames).toHaveLength(1);
      expect(framesResult.limit).toBe(1);
      expect(framesResult.offset).toBe(0);
      expect(framesResult.nextOffset).toBe(1);
      expect(framesResult.truncated).toBe(true);
      await callOk("get_node_details", { nodeId: "10:1" });
      await callOk("get_node_children", { nodeId: "10:1", limit: 10, offset: 0 });
      await callOk("search_nodes", { query: "Continue", limit: 10, offset: 0 });
      await callOk("find_nodes_by_type", { type: "INSTANCE", limit: 10, offset: 0 });
      await callOk("find_nodes_by_name", { name: "Button", exact: true, limit: 10, offset: 0 });
      await callOk("get_all_components", {});
      await callOk("get_component_details", { componentId: "10:1" });
      await callOk("get_component_instances", { componentId: "10:1" });
      await callOk("get_all_variables", {});
      await callOk("get_all_styles", {});
      await callOk("get_design_tokens", {});
      await callOk("export_node_png", { nodeId: "10:1" });
      await callOk("export_node_svg", { nodeId: "10:1" });
      await callOk("get_image_assets", {});
      await callOk("export_page_assets", { pageId: "0:1", format: "SVG", limit: 10 });
      await callOk("get_scan_progress", { jobId });
      await callOk("pause_scan", { jobId });
      await callOk("resume_scan", { jobId });
      await callOk("get_scan_results", { jobId });
      await callOk("analyze_design_system", {});
      await callOk("analyze_component_usage", {});
      await callOk("find_duplicate_components", {});
      await callOk("analyze_page_structure", { pageId: "0:1" });
      await callOk("export_full_document", {});
      await callOk("cancel_scan", { jobId });

      // 6. Error handling for missing node
      const missingNode = (await mcpClient.callTool({
        name: "get_node_details",
        arguments: { nodeId: "999:999" },
      })) as { isError?: boolean };
      expect(missingNode.isError).toBe(true);
      expect(parseStructuredContent(missingNode)?.ok).toBe(false);

      // Verify zero Figma REST API calls
      expect(
        fetchSpy.mock.calls.some((c) => String(c[0]).includes("api.figma.com")),
      ).toBe(false);
    } finally {
      ws.close();
      await mcpClient.close();
      await server.close();
      await bridge.stop();
      vi.unstubAllGlobals();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps text fallback compact for large structured tool responses", async () => {
    const large = "x".repeat(1_000_000);
    const fakeClient = {
      getAllPages: async () => ({ docId: "doc", pages: [] }),
      getAllFrames: async () => ({
        docId: "doc",
        count: 1,
        returnedCount: 1,
        limit: 1,
        offset: 0,
        nextOffset: null,
        truncated: false,
        frames: [{ id: "1:1", name: "Large", type: "FRAME", props: large }],
      }),
    } as unknown as BridgeClient;
    const { server } = createFigspecMcpServer({ bridgeClient: fakeClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const result = (await client.callTool({
        name: "get_all_frames",
        arguments: { limit: 1, offset: 0, detail: "detailed" },
      })) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { data?: { frames?: Array<{ props?: string }> } };
      };
      expect(result.content[0]?.text?.length ?? 0).toBeLessThan(64 * 1024);
      expect(result.structuredContent?.data?.frames?.[0]?.props).toBe(large);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns short search results by default, frame text, and the scan age", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-compact-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp });
    await bridge.start();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    bridge.storage.upsertDocument({
      docId: "doc", name: "Doc", rootId: "0:0", schemaVersion: "2.0",
      pageCount: 1, nodeCount: 2, crawledAt: old,
    });
    bridge.storage.upsertPage({
      docId: "doc", id: "0:1", name: "Page", index: 0, nodeCount: 2, frameCount: 1, contentHash: "p",
    });
    const base = {
      docId: "doc", pageId: "0:1", orderIndex: 0, visible: true,
      bbox: { x: 5, y: 6, width: 70, height: 20 }, contentHash: "h",
    };
    bridge.storage.ingestBatch({
      jobId: "none", docId: "doc", batchIndex: 0,
      nodes: [
        { ...base, id: "1:1", parentId: null, depth: 0, name: "Login", type: "FRAME", hasChildren: true, childCount: 1 },
        {
          ...base, id: "1:2", parentId: "1:1", depth: 1, name: "Login label", type: "TEXT",
          hasChildren: false, childCount: 0, text: { characters: "Sign in" },
          fills: [{ type: "SOLID", color: "#ffffff" }],
        },
      ],
    });

    const { server } = createFigspecMcpServer({
      bridgeClient: new BridgeClient({ baseUrl: bridge.baseUrl }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name, arguments: args })) as { structuredContent: { data: any } })
        .structuredContent.data;

    try {
      const found = await call("search_nodes", { query: "sign in" });
      expect(found.nodes).toEqual([
        {
          id: "1:2", name: "Login label", type: "TEXT", pageId: "0:1", text: "Sign in",
          x: 5, y: 6, width: 70, height: 20,
        },
      ]);
      expect(found.scan).toMatchObject({ scannedAt: old, ageDays: 10 });
      expect(found.scan.notice).toMatch(/10 days ago/);
      const full = await call("search_nodes", { query: "sign in", detail: "detailed" });
      expect(full.nodes[0].fills).toHaveLength(1);

      const texts = await call("get_frame_text", { nodeId: "1:1" });
      expect(texts).toMatchObject({
        name: "Login", scannedAt: old, count: 1, nextOffset: null,
        texts: [{ id: "1:2", text: "Sign in", x: 5, y: 6 }],
      });

      const context = await call("get_design_context", { targetId: "1:1" });
      expect(context.scan).toMatchObject({ scannedAt: old, ageDays: 10 });
    } finally {
      await client.close();
      await server.close();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
