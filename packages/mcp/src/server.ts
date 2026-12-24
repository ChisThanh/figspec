import {
  McpServer,
  ResourceTemplate,
  type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { BridgeClient } from "@figspec/bridge";
import type { ExtractedNode } from "@figspec/core";
import { z } from "zod";
import {
  getComponentContext,
  getDesignContext,
  getDesignSystemContext,
  getPageContext,
  getScanInfo,
} from "./context.js";

export const FIGSPEC_MCP_TOOL_NAMES = [
  // Document Tools
  "get_document_info",
  "get_all_pages",
  "get_page_details",
  "get_document_tree",
  "get_all_frames",
  // Node Tools
  "get_node_details",
  "get_node_children",
  "search_nodes",
  "find_nodes_by_type",
  "find_nodes_by_name",
  "get_frame_text",
  // Design System Tools
  "get_all_components",
  "get_component_details",
  "get_component_instances",
  "get_all_variables",
  "get_all_styles",
  "get_design_tokens",
  // Asset Tools
  "export_node_png",
  "export_node_svg",
  "get_image_assets",
  "export_page_assets",
  // Crawler Tools
  "start_full_document_scan",
  "get_scan_progress",
  "pause_scan",
  "resume_scan",
  "cancel_scan",
  "get_scan_results",
  "export_full_document",
  // Analysis Tools
  "analyze_design_system",
  "analyze_component_usage",
  "find_duplicate_components",
  "analyze_page_structure",
] as const;

export interface FigspecMcpOptions {
  bridgeClient?: BridgeClient;
  bridgeUrl?: string;
  authToken?: string;
}

type ToolTextResponse = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: {
    ok: boolean;
    data?: unknown;
    error?: {
      code: string;
      message: string;
      details?: unknown;
    };
  };
  isError?: boolean;
};

const toolOutputSchema = {
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    })
    .optional(),
};

const COMPACT_TEXT_LIMIT = 300;

function summarizeNode(node: ExtractedNode) {
  const text = node.text?.characters;
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    pageId: node.pageId,
    ...(text
      ? {
          text: text.length > COMPACT_TEXT_LIMIT ? `${text.slice(0, COMPACT_TEXT_LIMIT)}…` : text,
        }
      : {}),
    x: node.bbox.x,
    y: node.bbox.y,
    width: node.bbox.width,
    height: node.bbox.height,
    ...(node.visible ? {} : { visible: false }),
  };
}

/** List results keep only identity, text, and position unless full properties are requested. */
async function listNodes<K extends "nodes" | "frames", T extends Record<K, ExtractedNode[]>>(
  client: BridgeClient,
  docId: string | undefined,
  detail: "compact" | "detailed" | undefined,
  key: K,
  request: Promise<T>,
) {
  const [result, scan] = await Promise.all([request, getScanInfo(client, docId ?? "latest")]);
  return {
    ...result,
    ...(detail === "detailed" ? {} : { [key]: result[key].map(summarizeNode) }),
    scan,
  };
}

const TEXT_FALLBACK_BUDGET_BYTES = 64 * 1024;

function okJson(data: unknown): ToolTextResponse {
  const text = JSON.stringify(data);
  const fallback =
    text.length <= TEXT_FALLBACK_BUDGET_BYTES
      ? text
      : JSON.stringify({
          ok: true,
          data: {
            truncated: true,
            notice:
              "Structured data exceeds the text fallback budget; use structuredContent.",
            bytes: text.length,
          },
        });
  return {
    content: [{ type: "text", text: fallback }],
    structuredContent: { ok: true, data },
  };
}

function errJson(err: unknown): ToolTextResponse {
  const message = err instanceof Error ? err.message : String(err);
  const error = { code: "FIGSPEC_TOOL_ERROR", message };
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }],
    structuredContent: { ok: false, error },
    isError: true,
  };
}

async function runTool(fn: () => Promise<unknown>): Promise<ToolTextResponse> {
  try {
    const result = await fn();
    return okJson(result);
  } catch (err) {
    return errJson(err);
  }
}

function annotationsFor(name: string) {
  const destructive = [
    "start_full_document_scan",
    "pause_scan",
    "resume_scan",
    "cancel_scan",
    "export_node_png",
    "export_node_svg",
    "export_page_assets",
    "export_full_document",
  ].includes(name);
  const idempotent = [
    "get_document_info",
    "get_all_pages",
    "get_page_details",
    "get_document_tree",
    "get_all_frames",
    "get_node_details",
    "get_node_children",
    "search_nodes",
    "find_nodes_by_type",
    "find_nodes_by_name",
    "get_frame_text",
    "get_all_components",
    "get_component_details",
    "get_component_instances",
    "get_all_variables",
    "get_all_styles",
    "get_design_tokens",
    "get_image_assets",
    "get_scan_progress",
    "get_scan_results",
    "analyze_design_system",
    "analyze_component_usage",
    "find_duplicate_components",
    "analyze_page_structure",
    "get_design_context",
    "get_page_context",
    "get_component_context",
    "get_design_system_context",
    "pause_scan",
    "cancel_scan",
  ].includes(name);
  return {
    readOnlyHint: !destructive,
    destructiveHint: destructive,
    idempotentHint: idempotent,
    openWorldHint: false,
  };
}

function registerTool<T extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  config: { description: string; inputSchema: T },
  callback: ToolCallback<T>,
): void {
  const fields = Object.keys(config.inputSchema);
  const pagination = fields.includes("limit") || fields.includes("offset")
    ? " Use limit/offset for pagination."
    : fields.includes("cursor")
      ? " Use cursor/limit for pagination."
      : "";
  const depth = fields.includes("maxDepth") || fields.includes("depth")
    ? " Depth is capped at 20."
    : "";
  const description =
    `${config.description} Use when you need this result. ` +
    `Important fields: ${fields.join(", ") || "none"}.${pagination}${depth}`;

  server.registerTool(
    name,
    {
      description,
      inputSchema: config.inputSchema,
      outputSchema: toolOutputSchema,
      annotations: annotationsFor(name),
    },
    callback,
  );
}

export function createFigspecMcpServer(options: FigspecMcpOptions = {}): {
  server: McpServer;
  client: BridgeClient;
} {
  const client =
    options.bridgeClient ??
    new BridgeClient({
      baseUrl: options.bridgeUrl,
      authToken: options.authToken,
    });

  const server = new McpServer({
    name: "figspec-next",
    version: "0.2.0",
  });

  const docIdField = z
    .string()
    .optional()
    .describe("Document ID (defaults to the active or most recently scanned document).");

  const listDetailField = z
    .enum(["compact", "detailed"])
    .optional()
    .describe("Default compact: ID, name, type, text, and position. Use detailed for all properties.");

  // ---- Document Tools ----

  registerTool(
    server,
    "get_document_info",
    {
      description:
        "Get metadata, page list, and recent scan jobs for a locally extracted Figma document, or list all stored documents.",
      inputSchema: {
        docId: docIdField,
        listAll: z.boolean().optional().describe("When true, returns all stored Figma documents."),
      },
    },
    async ({ docId, listAll }) =>
      runTool(async () => {
        if (listAll) return client.listDocuments();
        return client.getDocumentInfo(docId ?? "latest");
      }),
  );

   registerTool(
    server,
    "get_all_pages",
    {
      description: "List all pages in the extracted Figma document.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.getAllPages(docId ?? "latest")),
  );

   registerTool(
    server,
    "get_page_details",
    {
      description: "Get detailed metadata and structural node tree for a specific page.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().describe("Page node ID (e.g. '0:1')."),
        maxDepth: z.number().int().min(1).max(20).optional().describe("Max tree depth (default 2)."),
      },
    },
    async ({ docId, pageId, maxDepth }) =>
      runTool(() => client.getPageDetails(docId ?? "latest", pageId, maxDepth ?? 2)),
  );

   registerTool(
    server,
    "get_document_tree",
    {
      description: "Get the hierarchical node tree across all pages or a specific page up to maxDepth.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().optional().describe("Optional page ID filter."),
        maxDepth: z.number().int().min(1).max(20).optional().describe("Max depth per page (default 5)."),
      },
    },
    async ({ docId, pageId, maxDepth }) =>
      runTool(() => client.getDocumentTree(docId ?? "latest", { pageId, maxDepth: maxDepth ?? 5 })),
  );

   registerTool(
    server,
    "get_all_frames",
    {
      description:
        "Get a paginated list of frames, sections, components, and component sets in the document or a page. Use limit/offset to page through large documents; the response includes count, nextOffset, and truncated.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().optional().describe("Optional page ID filter."),
        limit: z.number().int().min(1).max(500).optional().describe("Page size (default 100)."),
        offset: z.number().int().min(0).optional().describe("Zero-based result offset."),
        detail: listDetailField,
      },
    },
    async ({ docId, pageId, limit, offset, detail }) =>
      runTool(() =>
        listNodes(client, docId, detail, "frames",
          client.getAllFrames(docId ?? "latest", pageId, {
            limit: limit ?? 100,
            offset: offset ?? 0,
          }),
        ),
      ),
  );

  // ---- Node Tools ----

   registerTool(
    server,
    "get_node_details",
    {
      description:
        "Get complete extracted properties (layout, typography, fills, strokes, effects, variables, component props) and direct children of a node.",
      inputSchema: {
        docId: docIdField,
        nodeId: z.string().describe("Target Figma node ID (e.g. '12:34')."),
      },
    },
    async ({ docId, nodeId }) => runTool(() => client.getNodeDetails(docId ?? "latest", nodeId)),
  );

   registerTool(
    server,
    "get_node_children",
    {
      description: "List direct children of a specific node with pagination.",
      inputSchema: {
        docId: docIdField,
        nodeId: z.string().describe("Parent node ID."),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async ({ docId, nodeId, limit, offset }) =>
      runTool(() => client.getNodeChildren(docId ?? "latest", nodeId, { limit, offset })),
  );

   registerTool(
    server,
    "search_nodes",
    {
      description: "Search extracted nodes by name, text content, or node ID.",
      inputSchema: {
        docId: docIdField,
        query: z.string().describe("Case-insensitive search text."),
        type: z.string().optional().describe("Optional Figma node type filter (e.g. TEXT, FRAME, INSTANCE)."),
        pageId: z.string().optional().describe("Optional page ID filter."),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
        detail: listDetailField,
      },
    },
    async ({ docId, query, type, pageId, limit, offset, detail }) =>
      runTool(() =>
        listNodes(client, docId, detail, "nodes",
          client.searchNodes(docId ?? "latest", query, { type, pageId, limit, offset }),
        ),
      ),
  );

   registerTool(
    server,
    "find_nodes_by_type",
    {
      description: "Find all nodes matching a Figma node type (e.g. TEXT, FRAME, COMPONENT, INSTANCE, VECTOR, SECTION).",
      inputSchema: {
        docId: docIdField,
        type: z.string().describe("Figma node type."),
        pageId: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        detail: listDetailField,
      },
    },
    async ({ docId, type, pageId, limit, offset, detail }) =>
      runTool(() =>
        listNodes(client, docId, detail, "nodes",
          client.findNodesByType(docId ?? "latest", type, { pageId, limit, offset }),
        ),
      ),
  );

   registerTool(
    server,
    "find_nodes_by_name",
    {
      description: "Find nodes matching a layer name (exact or substring match).",
      inputSchema: {
        docId: docIdField,
        name: z.string().describe("Node name to match."),
        exact: z.boolean().optional().describe("Exact case-insensitive match when true (default false)."),
        pageId: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        detail: listDetailField,
      },
    },
    async ({ docId, name, exact, pageId, limit, offset, detail }) =>
      runTool(() =>
        listNodes(client, docId, detail, "nodes",
          client.findNodesByName(docId ?? "latest", name, { exact, pageId, limit, offset }),
        ),
      ),
  );

  registerTool(
    server,
    "get_frame_text",
    {
      description:
        "Read all text inside a frame, component, section, or page as a short list in layer order, without layout or style data.",
      inputSchema: {
        docId: docIdField,
        nodeId: z.string().describe("Frame, node, or page ID."),
        includeHidden: z.boolean().optional().describe("Include hidden text (default false; see hiddenCount)."),
        limit: z.number().int().min(1).max(1000).optional().describe("Texts per page (default 300)."),
        offset: z.number().int().min(0).optional(),
      },
    },
    async ({ docId, nodeId, includeHidden, limit, offset }) =>
      runTool(() => client.getNodeTexts(docId ?? "latest", nodeId, { includeHidden, limit, offset })),
  );

  // ---- Design System Tools ----

   registerTool(
    server,
    "get_all_components",
    {
      description: "List all components and component sets in the extracted document.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.getAllComponents(docId ?? "latest")),
  );

   registerTool(
    server,
    "get_component_details",
    {
      description: "Get full metadata, property definitions, node properties, and instance count for a component or component set.",
      inputSchema: {
        docId: docIdField,
        componentId: z.string().describe("Component or ComponentSet node ID."),
      },
    },
    async ({ docId, componentId }) =>
      runTool(() => client.getComponentDetails(docId ?? "latest", componentId)),
  );

   registerTool(
    server,
    "get_component_instances",
    {
      description: "List all instances of a specific component, including their component property values and overrides.",
      inputSchema: {
        docId: docIdField,
        componentId: z.string().describe("Main Component ID."),
      },
    },
    async ({ docId, componentId }) =>
      runTool(() => client.getComponentInstances(docId ?? "latest", componentId)),
  );

   registerTool(
    server,
    "get_all_variables",
    {
      description: "Get all local Figma Variable Collections and Variables (tokens, modes, valuesByMode).",
      inputSchema: {
        docId: docIdField,
        collectionId: z.string().optional().describe("Optional VariableCollection ID filter."),
      },
    },
    async ({ docId, collectionId }) =>
      runTool(() => client.getAllVariables(docId ?? "latest", collectionId)),
  );

   registerTool(
    server,
    "get_all_styles",
    {
      description: "Get all local Figma Styles (PAINT, TEXT, EFFECT, GRID).",
      inputSchema: {
        docId: docIdField,
        styleType: z.enum(["PAINT", "TEXT", "EFFECT", "GRID"]).optional(),
      },
    },
    async ({ docId, styleType }) =>
      runTool(() => client.getAllStyles(docId ?? "latest", styleType)),
  );

   registerTool(
    server,
    "get_design_tokens",
    {
      description:
        "Generate consolidated design tokens (colors, typography, spacing, radius, shadows, variables, styles) from the extracted document.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.getDesignTokens(docId ?? "latest")),
  );

  // ---- Asset Tools ----

   registerTool(
    server,
    "export_node_png",
    {
      description:
        "Export a Figma node as a PNG file via the connected Figma Desktop plugin (or return cached PNG) and return its local file path.",
      inputSchema: {
        docId: docIdField,
        nodeId: z.string().describe("Node ID to render as PNG."),
        scale: z.number().min(0.5).max(4).optional().describe("Export scale (default 2)."),
        force: z.boolean().optional().describe("Re-render even if cached locally."),
      },
    },
    async ({ docId, nodeId, scale, force }) =>
      runTool(() =>
        client.exportNodeAsset(docId ?? "latest", { nodeId, format: "PNG", scale, force }),
      ),
  );

   registerTool(
    server,
    "export_node_svg",
    {
      description:
        "Export a Figma node (icon, vector, frame) as an SVG file via the connected Figma Desktop plugin (or return cached SVG) and return its local file path.",
      inputSchema: {
        docId: docIdField,
        nodeId: z.string().describe("Node ID to export as SVG."),
        force: z.boolean().optional().describe("Re-export even if cached locally."),
      },
    },
    async ({ docId, nodeId, force }) =>
      runTool(() => client.exportNodeAsset(docId ?? "latest", { nodeId, format: "SVG", force })),
  );

   registerTool(
    server,
    "get_image_assets",
    {
      description: "List all locally stored image, PNG, and SVG assets for the document.",
      inputSchema: {
        docId: docIdField,
        kind: z.enum(["png", "svg", "image"]).optional(),
        pageId: z.string().optional(),
      },
    },
    async ({ docId, kind, pageId }) =>
      runTool(() => client.getImageAssets(docId ?? "latest", { kind, pageId })),
  );

   registerTool(
    server,
    "export_page_assets",
    {
      description: "Batch-export top-level frames/components/sections on a page as PNG or SVG via the connected plugin.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().describe("Page ID whose frames to export."),
        format: z.enum(["PNG", "SVG"]).optional().describe("Asset format (default PNG)."),
        scale: z.number().min(0.5).max(4).optional().describe("Scale for PNG (default 1)."),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ docId, pageId, format, scale, limit }) =>
      runTool(() =>
        client.exportPageAssets(docId ?? "latest", { pageId, format, scale, limit }),
      ),
  );

  // ---- Crawler Tools ----

   registerTool(
    server,
    "start_full_document_scan",
    {
      description:
        "Start a full or incremental document scan in the connected Figma Desktop plugin. Afterwards the main frames are cached as 1x PNGs in the background; get_scan_progress reports them under previews.",
      inputSchema: {
        docId: docIdField,
        mode: z.enum(["full", "incremental", "selection"]).optional().describe("Scan mode (default 'full')."),
        batchSize: z.number().int().min(10).max(2000).optional().describe("Nodes per incremental batch (default 100)."),
        pageIds: z.array(z.string()).optional().describe("Optional page IDs for incremental scan."),
        pageNames: z.array(z.string()).optional().describe("Optional page names for incremental scan."),
        previewLimit: z
          .number()
          .int()
          .min(0)
          .max(2000)
          .optional()
          .describe("Main frames to cache as PNG after the scan (default 200, 0 disables)."),
      },
    },
    async ({ docId, mode, batchSize, pageIds, pageNames, previewLimit }) =>
      runTool(() =>
        client.startScan({
          docId,
          mode: mode ?? "full",
          batchSize,
          pageIds,
          pageNames,
          previewLimit,
        }),
      ),
  );

   registerTool(
    server,
    "get_scan_progress",
    {
      description: "Get live status and progress for a specific scan job or list recent scan jobs.",
      inputSchema: {
        jobId: z.string().optional().describe("Scan job ID. Omit to list recent jobs."),
        docId: docIdField,
      },
    },
    async ({ jobId, docId }) =>
      runTool(async () => {
        if (jobId) return client.getScanProgress(jobId);
        return client.listJobs(docId === "latest" ? undefined : docId);
      }),
  );

   registerTool(
    server,
    "pause_scan",
    {
      description: "Pause an active document scan job and persist its checkpoint.",
      inputSchema: { jobId: z.string().describe("Active scan job ID.") },
    },
    async ({ jobId }) => runTool(() => client.pauseScan(jobId)),
  );

   registerTool(
    server,
    "resume_scan",
    {
      description: "Resume a paused or interrupted document scan job from its saved checkpoint.",
      inputSchema: {
        jobId: z.string().optional().describe("Job ID to resume (defaults to latest resumable job)."),
        docId: docIdField,
      },
    },
    async ({ jobId, docId }) => runTool(() => client.resumeScan({ jobId, docId })),
  );

   registerTool(
    server,
    "cancel_scan",
    {
      description: "Cancel a running or paused scan job.",
      inputSchema: { jobId: z.string().describe("Job ID to cancel.") },
    },
    async ({ jobId }) => runTool(() => client.cancelScan(jobId)),
  );

   registerTool(
    server,
    "get_scan_results",
    {
      description: "Get the job status along with document summary and extracted page counts.",
      inputSchema: {
        jobId: z.string().describe("Completed or active scan job ID."),
      },
    },
    async ({ jobId }) =>
      runTool(async () => {
        const { job } = await client.getScanProgress(jobId);
        const info = await client.getDocumentInfo(job.docId).catch(() => null);
        return { job, documentInfo: info };
      }),
  );

   registerTool(
    server,
    "export_full_document",
    {
      description:
        "Stream-export the complete extracted document (metadata, pages, design system, assets, all nodes) to a local JSON snapshot file.",
      inputSchema: {
        docId: docIdField,
        outputPath: z.string().optional().describe("Optional destination file path for the JSON snapshot."),
        jobId: z.string().optional(),
      },
    },
    async ({ docId, outputPath, jobId }) =>
      runTool(() => client.exportFullDocument(docId ?? "latest", { outputPath, jobId })),
  );

  // ---- Analysis Tools ----

   registerTool(
    server,
    "analyze_design_system",
    {
      description:
        "Analyze design system adoption: styles, variables, unlinked hardcoded colors, auto-layout adoption, and actionable recommendations.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.analyzeDesignSystem(docId ?? "latest")),
  );

   registerTool(
    server,
    "analyze_component_usage",
    {
      description:
        "Analyze component usage across the document, identifying most-used and unused components.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.analyzeComponentUsage(docId ?? "latest")),
  );

   registerTool(
    server,
    "find_duplicate_components",
    {
      description:
        "Detect duplicate or near-identical components across pages using content hashes and structural signatures.",
      inputSchema: { docId: docIdField },
    },
    async ({ docId }) => runTool(() => client.findDuplicateComponents(docId ?? "latest")),
  );

   registerTool(
    server,
    "analyze_page_structure",
    {
      description:
        "Analyze a page's layer hierarchy: depth distribution, node type counts, top-level frames, sections, text/vector/image counts.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().describe("Target page ID."),
      },
    },
    async ({ docId, pageId }) =>
      runTool(() => client.analyzePageStructure(docId ?? "latest", pageId)),
  );

  // ---- AI Design Context Tools ----

  registerTool(
    server,
    "get_design_context",
    {
      description:
        "Get compact or detailed structured design context for one frame, page, or component in a single call.",
      inputSchema: {
        docId: docIdField,
        targetId: z.string().describe("Page, component, or node ID."),
        targetType: z
          .enum(["auto", "page", "component", "node"])
          .optional()
          .describe("Target type; auto resolves from the ID."),
        detail: z.enum(["compact", "detailed"]).optional().describe("Default compact."),
        depth: z.number().int().min(1).max(20).optional().describe("Hierarchy depth (default 3)."),
        cursor: z.number().int().min(0).optional().describe("Child offset for pagination."),
        limit: z.number().int().min(1).max(100).optional().describe("Children per page (default 50)."),
      },
    },
    async ({ docId, targetId, targetType, detail, depth, cursor, limit }) =>
      runTool(() =>
        getDesignContext(client, targetId, {
          docId,
          targetType,
          detail,
          depth,
          cursor,
          limit,
        }),
      ),
  );

  registerTool(
    server,
    "get_page_context",
    {
      description:
        "Read a page summary, paginated top-level hierarchy, components, used design tokens, and asset references.",
      inputSchema: {
        docId: docIdField,
        pageId: z.string().describe("Page node ID."),
        detail: z.enum(["compact", "detailed"]).optional(),
        depth: z.number().int().min(1).max(20).optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ docId, pageId, detail, depth, cursor, limit }) =>
      runTool(() =>
        getPageContext(client, pageId, { docId, detail, depth, cursor, limit }),
      ),
  );

  registerTool(
    server,
    "get_component_context",
    {
      description:
        "Read a component definition, variants, properties, paginated instances, overrides, usage, and dependencies.",
      inputSchema: {
        docId: docIdField,
        componentId: z.string().describe("Component or component-set ID."),
        detail: z.enum(["compact", "detailed"]).optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ docId, componentId, detail, cursor, limit }) =>
      runTool(() =>
        getComponentContext(client, componentId, { docId, detail, cursor, limit }),
      ),
  );

  registerTool(
    server,
    "get_design_system_context",
    {
      description:
        "Read a paginated design-system overview with components, component sets, variables, modes, styles, tokens, unused components, and duplicates.",
      inputSchema: {
        docId: docIdField,
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ docId, cursor, limit }) =>
      runTool(() => getDesignSystemContext(client, { docId, cursor, limit })),
  );

  server.registerResource(
    "figspec-design-context",
    new ResourceTemplate("figspec://design-context/{docId}/{targetId}", { list: undefined }),
    {
      title: "Figma design context",
      description: "Structured context for one frame, page, or component.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const data = await getDesignContext(client, String(variables.targetId), {
        docId: String(variables.docId),
      });
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "figspec-page-context",
    new ResourceTemplate("figspec://page-context/{docId}/{pageId}", { list: undefined }),
    {
      title: "Figma page context",
      description: "Page summary, hierarchy, components, tokens, and assets.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const data = await getPageContext(client, String(variables.pageId), {
        docId: String(variables.docId),
      });
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "figspec-component-context",
    new ResourceTemplate("figspec://component-context/{docId}/{componentId}", { list: undefined }),
    {
      title: "Figma component context",
      description: "Component definition, variants, properties, instances, overrides, and dependencies.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const data = await getComponentContext(client, String(variables.componentId), {
        docId: String(variables.docId),
      });
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "implement-ui-from-design",
    {
      title: "Implement UI from Figma design context",
      description:
        "Guide an AI coding agent to implement UI from structured Figma context without pixel inference.",
      argsSchema: {
        targetId: z.string().describe("Page, component, or node ID."),
        targetType: z
          .enum(["auto", "page", "component", "node"])
          .optional()
          .describe("Target type; auto resolves from the ID."),
      },
    },
    ({ targetId, targetType }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Implement the UI for target '${targetId}' (${targetType ?? "auto"}). ` +
              "Always call get_design_context first. Never infer spacing or font values from screenshots; " +
              "use the resolved variables and style references in the structured response. " +
              "Do not create a semantic token unless it exists in the design system. " +
              "Check scan.scannedAt; if scan.notice is present, tell the user the design data may be outdated. " +
              "Report every field that is missing or unsupported instead of guessing. " +
              "Use real exported asset IDs and local paths; do not redraw icons. " +
              "When the response is truncated, continue with cursor-based pagination and respect depth limits.",
          },
        },
      ],
    }),
  );

  return { server, client };
}
