import WebSocket from "ws";
import type {
  BridgeSession,
  ComponentUsageReport,
  CrawlJob,
  DesignSystemAnalysis,
  DesignTokensV2,
  DuplicateComponentGroup,
  ExtractedAsset,
  ExtractedComponent,
  ExtractedComponentSet,
  ExtractedDocument,
  ExtractedNode,
  ExtractedPage,
  ExtractedStyle,
  ExtractedVariable,
  ExtractedVariableCollection,
  PageStructureAnalysis,
  ScanMode,
  TreeNodeSummary,
} from "@figspec/core";
import type { SnapshotResult } from "@figspec/storage";
import type { NodeTextsResult, PreviewProgress } from "./server.js";
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from "./server.js";
import { resolveBridgeToken } from "./token.js";

export interface BridgeClientOptions {
  baseUrl?: string;
  authToken?: string;
  timeoutMs?: number;
}

/** The bridge could not be reached, or dropped the connection mid-request. */
export class BridgeConnectionError extends Error {
  constructor(
    readonly baseUrl: string,
    readonly reason: string,
  ) {
    super(
      `Cannot connect to Local Bridge at ${baseUrl} (${reason}). ` +
        "The bridge runs inside the figspec MCP server: restart figspec in your AI client, " +
        "or run `figspec mcp` without --no-auto-bridge.",
    );
    this.name = "BridgeConnectionError";
  }
}

export class BridgeClient {
  readonly baseUrl: string;
  readonly authToken: string;
  private readonly timeoutMs: number;
  private recover: (() => Promise<void>) | null = null;

  constructor(options: BridgeClientOptions = {}) {
    const envPort = process.env.FIGSPEC_BRIDGE_PORT || String(DEFAULT_BRIDGE_PORT);
    this.baseUrl = (
      options.baseUrl ??
      process.env.FIGSPEC_BRIDGE_URL ??
      `http://${DEFAULT_BRIDGE_HOST}:${envPort}`
    ).replace(/\/+$/, "");
    this.authToken = resolveBridgeToken(options.authToken);
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Called when the bridge is unreachable; must resolve once a bridge answers again. */
  setRecovery(recover: () => Promise<void>): void {
    this.recover = recover;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return await this.send<T>(method, path, body);
    } catch (err) {
      if (!(err instanceof BridgeConnectionError) || !this.recover) throw err;
      try {
        await this.recover();
      } catch (recoverErr) {
        const detail = recoverErr instanceof Error ? recoverErr.message : String(recoverErr);
        throw new Error(`${err.message} Automatic restart failed: ${detail}`);
      }
      // A refused connection never reached the bridge. Anything else may have been processed.
      if (method === "GET" || err.reason === "ECONNREFUSED") {
        return this.send<T>(method, path, body);
      }
      throw new Error(
        `Local Bridge connection dropped during ${method} ${path} (${err.reason}). ` +
          "The bridge is running again; check whether the action took effect before retrying.",
      );
    }
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      headers["Authorization"] = `Bearer ${this.authToken}`;

      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const text = await res.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!res.ok) {
        const errMsg = typeof parsed.error === "string" ? parsed.error : `Bridge HTTP ${res.status}`;
        throw new Error(errMsg);
      }
      return parsed as T;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`Bridge request timed out (${method} ${path})`);
      }
      if (err instanceof TypeError) {
        const cause = err.cause as { code?: string; message?: string } | undefined;
        const reason = cause?.code ?? cause?.message ?? err.message;
        throw new BridgeConnectionError(this.baseUrl, reason);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Cheap liveness check. Rejects with BridgeConnectionError only when nothing answers. */
  async ping(): Promise<void> {
    await this.send("GET", "/ping");
  }

  health(): Promise<{
    ok: boolean;
    version: string;
    host: string;
    port: number;
    dataDir: string;
    sessions: BridgeSession[];
    documents: number;
    jobs: CrawlJob[];
  }> {
    return this.request("GET", "/health");
  }

  listDocuments(): Promise<{ documents: ExtractedDocument[] }> {
    return this.request("GET", "/documents");
  }

  getDocumentInfo(docId = "latest"): Promise<{
    document: ExtractedDocument;
    pages: ExtractedPage[];
    recentJobs: CrawlJob[];
  }> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}`);
  }

  getAllPages(
    docId = "latest",
  ): Promise<{ docId: string; crawledAt?: string | null; pages: ExtractedPage[] }> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/pages`);
  }

  getPageDetails(
    docId = "latest",
    pageId: string,
    maxDepth = 2,
  ): Promise<{ docId: string; page: ExtractedPage; tree: TreeNodeSummary[]; topNodesCount: number }> {
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/pages/${encodeURIComponent(pageId)}?maxDepth=${maxDepth}`,
    );
  }

  getDocumentTree(
    docId = "latest",
    opts: { pageId?: string; maxDepth?: number } = {},
  ): Promise<{ docId: string; pages: Array<{ page: ExtractedPage; children: TreeNodeSummary[] }> }> {
    const q = new URLSearchParams();
    if (opts.pageId) q.set("pageId", opts.pageId);
    if (opts.maxDepth !== undefined) q.set("maxDepth", String(opts.maxDepth));
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/tree?${q.toString()}`);
  }

  getAllFrames(
    docId = "latest",
    pageId?: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<{
    docId: string;
    count: number;
    returnedCount: number;
    limit: number;
    offset: number;
    nextOffset: number | null;
    truncated: boolean;
    frames: ExtractedNode[];
  }> {
    const q = new URLSearchParams();
    if (pageId) q.set("pageId", pageId);
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    const query = q.toString();
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/frames${query ? `?${query}` : ""}`,
    );
  }

  getNodeDetails(
    docId = "latest",
    nodeId: string,
  ): Promise<{ docId: string; node: ExtractedNode; children: ExtractedNode[] }> {
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/nodes/${encodeURIComponent(nodeId)}`,
    );
  }

  getNodeChildren(
    docId = "latest",
    nodeId: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<{ docId: string; parentId: string; count: number; children: ExtractedNode[] }> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/nodes/${encodeURIComponent(nodeId)}/children?${q.toString()}`,
    );
  }

  getNodeTexts(
    docId = "latest",
    nodeId: string,
    opts: { includeHidden?: boolean; limit?: number; offset?: number } = {},
  ): Promise<NodeTextsResult> {
    const q = new URLSearchParams();
    if (opts.includeHidden) q.set("includeHidden", "true");
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/nodes/${encodeURIComponent(nodeId)}/texts?${q.toString()}`,
    );
  }

  searchNodes(
    docId = "latest",
    query: string,
    opts: { type?: string; pageId?: string; limit?: number; offset?: number } = {},
  ): Promise<{ docId: string; query: string; count: number; nodes: ExtractedNode[] }> {
    const q = new URLSearchParams({ q: query });
    if (opts.type) q.set("type", opts.type);
    if (opts.pageId) q.set("pageId", opts.pageId);
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/search?${q.toString()}`);
  }

  findNodesByType(
    docId = "latest",
    type: string,
    opts: { pageId?: string; limit?: number; offset?: number } = {},
  ): Promise<{ docId: string; type: string; count: number; nodes: ExtractedNode[] }> {
    const q = new URLSearchParams({ type });
    if (opts.pageId) q.set("pageId", opts.pageId);
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/nodes-by-type?${q.toString()}`);
  }

  findNodesByName(
    docId = "latest",
    name: string,
    opts: { exact?: boolean; pageId?: string; limit?: number; offset?: number } = {},
  ): Promise<{ docId: string; name: string; exact: boolean; count: number; nodes: ExtractedNode[] }> {
    const q = new URLSearchParams({ name });
    if (opts.exact) q.set("exact", "true");
    if (opts.pageId) q.set("pageId", opts.pageId);
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/nodes-by-name?${q.toString()}`);
  }

  getAllComponents(docId = "latest"): Promise<{
    docId: string;
    components: ExtractedComponent[];
    componentSets: ExtractedComponentSet[];
  }> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/components`);
  }

  getComponentDetails(
    docId = "latest",
    componentId: string,
  ): Promise<{
    docId: string;
    component: ExtractedComponent | null;
    componentSet: ExtractedComponentSet | null;
    node: ExtractedNode | null;
    instanceCount: number;
  }> {
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/components/${encodeURIComponent(componentId)}`,
    );
  }

  getComponentInstances(
    docId = "latest",
    componentId: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<{ docId: string; componentId: string; count: number; instances: ExtractedNode[] }> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/components/${encodeURIComponent(componentId)}/instances?${q.toString()}`,
    );
  }

  getAllVariables(
    docId = "latest",
    collectionId?: string,
  ): Promise<{
    docId: string;
    collections: ExtractedVariableCollection[];
    variables: ExtractedVariable[];
  }> {
    const q = collectionId ? `?collectionId=${encodeURIComponent(collectionId)}` : "";
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/variables${q}`);
  }

  getAllStyles(
    docId = "latest",
    styleType?: string,
  ): Promise<{ docId: string; count: number; styles: ExtractedStyle[] }> {
    const q = styleType ? `?type=${encodeURIComponent(styleType)}` : "";
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/styles${q}`);
  }

  getDesignTokens(docId = "latest"): Promise<{ docId: string; tokens: DesignTokensV2 }> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/tokens`);
  }

  getImageAssets(
    docId = "latest",
    opts: { kind?: string; pageId?: string } = {},
  ): Promise<{ docId: string; count: number; assets: ExtractedAsset[] }> {
    const q = new URLSearchParams();
    if (opts.kind) q.set("kind", opts.kind);
    if (opts.pageId) q.set("pageId", opts.pageId);
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/assets?${q.toString()}`);
  }

  exportNodeAsset(
    docId = "latest",
    input: { nodeId: string; format: "PNG" | "SVG"; scale?: number; force?: boolean },
  ): Promise<{ docId: string; asset: ExtractedAsset }> {
    return this.request("POST", `/documents/${encodeURIComponent(docId)}/assets/export`, input);
  }

  exportPageAssets(
    docId = "latest",
    input: { pageId: string; format?: "PNG" | "SVG"; scale?: number; limit?: number },
  ): Promise<{
    docId: string;
    pageId: string;
    exported: ExtractedAsset[];
    errors: Array<{ nodeId: string; error: string }>;
  }> {
    return this.request("POST", `/documents/${encodeURIComponent(docId)}/assets/export-page`, input);
  }

  startScan(input: {
    docId?: string;
    mode?: ScanMode;
    batchSize?: number;
    pageIds?: string[];
    pageNames?: string[];
    previewLimit?: number;
    waitForPluginAck?: boolean;
  }): Promise<{ job: CrawlJob }> {
    return this.request("POST", "/jobs/scan", input);
  }

  listJobs(docId?: string, limit = 20): Promise<{ jobs: CrawlJob[] }> {
    const q = new URLSearchParams({ limit: String(limit) });
    if (docId) q.set("docId", docId);
    return this.request("GET", `/jobs?${q.toString()}`);
  }

  getScanProgress(jobId: string): Promise<{ job: CrawlJob; previews?: PreviewProgress }> {
    return this.request("GET", `/jobs/${encodeURIComponent(jobId)}`);
  }

  pauseScan(jobId: string): Promise<{ job: CrawlJob }> {
    return this.request("POST", `/jobs/${encodeURIComponent(jobId)}/pause`, {});
  }

  resumeScan(input: { jobId?: string; docId?: string } = {}): Promise<{ job: CrawlJob }> {
    return this.request("POST", `/jobs/resume`, input);
  }

  cancelScan(jobId: string): Promise<{ job: CrawlJob }> {
    return this.request("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, {});
  }

  exportFullDocument(
    docId = "latest",
    input: { outputPath?: string; jobId?: string } = {},
  ): Promise<SnapshotResult> {
    return this.request("POST", `/documents/${encodeURIComponent(docId)}/snapshot`, input);
  }

  analyzeDesignSystem(docId = "latest"): Promise<DesignSystemAnalysis> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/analysis/design-system`);
  }

  analyzeComponentUsage(docId = "latest"): Promise<ComponentUsageReport> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/analysis/component-usage`);
  }

  findDuplicateComponents(docId = "latest"): Promise<{
    docId: string;
    groupCount: number;
    groups: DuplicateComponentGroup[];
  }> {
    return this.request("GET", `/documents/${encodeURIComponent(docId)}/analysis/duplicates`);
  }

  analyzePageStructure(docId = "latest", pageId: string): Promise<PageStructureAnalysis> {
    return this.request(
      "GET",
      `/documents/${encodeURIComponent(docId)}/analysis/page-structure/${encodeURIComponent(pageId)}`,
    );
  }

  subscribeEvents(onEvent: (event: string, data: unknown) => void): () => void {
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/ws";
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({ kind: "subscribe" }));
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as { event?: string; data?: unknown };
        if (msg.event) onEvent(msg.event, msg.data);
      } catch {
        // ignore
      }
    });
    return () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }
}
