import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { type AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import {
  analyzeComponentUsage,
  analyzeDesignSystem,
  analyzePageStructure,
  buildDesignTokensV2,
  buildTreeFromNodes,
  findDuplicateComponents,
  generateId,
  type BridgeCommand,
  type BridgeCommandResponse,
  type BridgeSession,
  type CrawlBatchPayload,
  type CrawlCheckpoint,
  type CrawlJob,
  type DesignSystemPayload,
  type ExtractedAsset,
  type ExtractedDocument,
  type ScanMode,
} from "@figspec/core";
import { FigspecStorage, type NodeText } from "@figspec/storage";
import { resolveBridgeToken } from "./token.js";

export const DEFAULT_BRIDGE_PORT = 47821;
export const DEFAULT_BRIDGE_HOST = "127.0.0.1";

/** The plugin UI runs in a sandboxed iframe, so its origin is "null". The token is what identifies it. */
const ALLOWED_ORIGINS = new Set(["null", "https://www.figma.com"]);
const ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const INTERRUPTED_BY_RESTART = "Interrupted by bridge restart.";
const DEFAULT_PREVIEW_LIMIT = 200;

export interface PreviewProgress {
  status: "running" | "completed" | "stopped";
  total: number;
  exported: number;
  failed: number;
  /** Main frames left out because of the preview limit. */
  skipped: number;
}

export interface NodeTextsResult {
  docId: string;
  nodeId: string;
  name: string;
  scannedAt: string | null;
  count: number;
  hiddenCount: number;
  nextOffset: number | null;
  texts: NodeText[];
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  storage?: FigspecStorage;
  dataDir?: string;
  authToken?: string;
  commandTimeoutMs?: number;
  maxBodyBytes?: number;
}

interface PendingRequest {
  requestId: string;
  resolve: (res: BridgeCommandResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface InternalSession extends BridgeSession {
  ws?: WebSocket;
  commandQueue: BridgeCommand[];
}

export class FigspecBridgeServer extends EventEmitter {
  readonly host: string;
  private requestedPort: number;
  private actualPort: number;
  readonly storage: FigspecStorage;
  private readonly ownsStorage: boolean;
  private readonly authTokenHash: Buffer;
  private readonly commandTimeoutMs: number;
  private readonly maxBodyBytes: number;

  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private sessions = new Map<string, InternalSession>();
  private subscribers = new Set<WebSocket>();
  private sseSubscribers = new Set<ServerResponse>();
  private pendingRequests = new Map<string, PendingRequest>();
  private jobQueue: string[] = [];
  private previewLimits = new Map<string, number>();
  private previews = new Map<string, PreviewProgress>();

  constructor(options: BridgeServerOptions = {}) {
    super();
    const host = options.host ?? DEFAULT_BRIDGE_HOST;
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      throw new Error(`Bridge host must be localhost/loopback only; got '${host}'`);
    }
    this.host = host;
    this.authTokenHash = sha256(resolveBridgeToken(options.authToken));
    this.requestedPort = options.port ?? Number(process.env.FIGSPEC_BRIDGE_PORT || DEFAULT_BRIDGE_PORT);
    this.actualPort = this.requestedPort;
    if (options.storage) {
      this.storage = options.storage;
      this.ownsStorage = false;
    } else {
      this.storage = new FigspecStorage({ dataDir: options.dataDir });
      this.ownsStorage = true;
    }
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 64 * 1024 * 1024; // 64MB per batch/asset
  }

  get port(): number {
    return this.actualPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.actualPort}/ws`;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }> {
    if (this.httpServer) {
      return { host: this.host, port: this.actualPort, baseUrl: this.baseUrl, wsUrl: this.wsUrl };
    }

    this.httpServer = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      path: "/ws",
      verifyClient: ({ req }, done) => {
        const denied = this.denyReason(req);
        if (denied) done(false, denied.status, denied.error);
        else done(true);
      },
    });
    // ws re-emits listen errors here; start() already rejects with them.
    this.wss.on("error", () => undefined);
    this.wss.on("connection", (ws) => this.handleWsConnection(ws));

    await new Promise<void>((resolveStart, rejectStart) => {
      this.httpServer!.once("error", rejectStart);
      this.httpServer!.listen(this.requestedPort, this.host, () => {
        this.httpServer!.removeListener("error", rejectStart);
        const addr = this.httpServer!.address() as AddressInfo | null;
        if (addr) this.actualPort = addr.port;
        resolveStart();
      });
    });

    this.reconcileInterruptedJobs();
    return { host: this.host, port: this.actualPort, baseUrl: this.baseUrl, wsUrl: this.wsUrl };
  }

  private reconcileInterruptedJobs(): void {
    for (const job of this.storage.listJobs(undefined, 1000)) {
      if (job.status !== "running") continue;
      this.storage.updateJob(job.jobId, {
        status: "paused",
        error: INTERRUPTED_BY_RESTART,
      });
    }
  }

  async stop(): Promise<void> {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Bridge server stopped."));
    }
    this.pendingRequests.clear();

    for (const sse of this.sseSubscribers) {
      try {
        sse.end();
      } catch {
        // ignore
      }
    }
    this.sseSubscribers.clear();

    for (const ws of this.subscribers) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.subscribers.clear();

    for (const s of this.sessions.values()) {
      if (s.ws) {
        try {
          s.ws.close();
        } catch {
          // ignore
        }
      }
    }
    this.sessions.clear();

    if (this.wss && this.httpServer) {
      const wss = this.wss;
      const http = this.httpServer;
      this.wss = null;
      this.httpServer = null;
      const clients = [...wss.clients];
      // Release the port first so another session can take over right away.
      const httpClosed = new Promise<void>((r) => http.close(() => r()));
      clients.forEach((ws) => ws.close(1001, "Bridge stopped"));
      // Let in-flight error responses flush before dropping keep-alive connections.
      const drop = setTimeout(() => http.closeAllConnections(), 100);
      const kill = setTimeout(() => clients.forEach((ws) => ws.terminate()), 500);
      await new Promise<void>((r) => wss.close(() => r()));
      await httpClosed;
      clearTimeout(drop);
      clearTimeout(kill);
    }

    if (this.ownsStorage) {
      this.storage.close();
    }
  }

  getSessions(): BridgeSession[] {
    return [...this.sessions.values()].map(({ ws: _ws, commandQueue: _cq, ...pub }) => pub);
  }

  private isLoopback(addr?: string): boolean {
    if (!addr) return true;
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  }

  private isTokenValid(req: IncomingMessage): boolean {
    const header = req.headers["x-figspec-token"];
    const candidate =
      req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ??
      (typeof header === "string" ? header : undefined) ??
      // Browsers cannot set headers on a WebSocket handshake.
      (req.headers.upgrade
        ? new URL(req.url ?? "/", "http://localhost").searchParams.get("token")
        : undefined);
    return Boolean(candidate) && timingSafeEqual(sha256(candidate!), this.authTokenHash);
  }

  /** Browser-facing checks that also apply to CORS preflight, which carries no token. */
  private denyOrigin(req: IncomingMessage): { status: number; error: string } | null {
    if (!this.isLoopback(req.socket.remoteAddress)) {
      return { status: 403, error: "Loopback access only" };
    }
    // A foreign Host header means DNS rebinding.
    const hostname = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!ALLOWED_HOSTNAMES.has(hostname)) {
      return { status: 403, error: "Host not allowed" };
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
      return { status: 403, error: "Origin not allowed" };
    }
    return null;
  }

  private denyReason(req: IncomingMessage): { status: number; error: string } | null {
    const denied = this.denyOrigin(req);
    if (denied) return denied;
    if (this.isTokenValid(req)) return null;
    return {
      status: 401,
      error:
        "Unauthorized: missing or wrong bridge token. Restart figspec in every AI client; " +
        "for the Figma plugin, run `npm run build:plugin` and reopen the plugin.",
    };
  }

  private broadcast(event: string, data: unknown): void {
    const payload = JSON.stringify({ event, data, timestamp: new Date().toISOString() });
    this.emit(event, data);

    for (const ws of this.subscribers) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }

    const sseChunk = `event: ${event}\ndata: ${payload}\n\n`;
    for (const res of this.sseSubscribers) {
      try {
        res.write(sseChunk);
      } catch {
        this.sseSubscribers.delete(res);
      }
    }
  }

  // ---- WebSocket Handling ----

  private handleWsConnection(ws: WebSocket): void {
    let boundSessionId: string | null = null;
    let isSubscriber = false;

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        ws.send(JSON.stringify({ kind: "error", error: "Invalid JSON message" }));
        return;
      }

      const kind = String(msg.kind ?? "");
      if (kind === "subscribe") {
        isSubscriber = true;
        this.subscribers.add(ws);
        ws.send(JSON.stringify({ kind: "subscribed", sessions: this.getSessions() }));
        return;
      }

      if (kind === "hello") {
        const docId = String(msg.docId ?? "");
        if (!docId) {
          ws.send(JSON.stringify({ kind: "error", error: "hello requires docId" }));
          return;
        }
        const session = this.registerOrUpdateSession({
          sessionId: msg.sessionId ? String(msg.sessionId) : undefined,
          docId,
          docName: String(msg.docName ?? "Untitled"),
          editorType: msg.editorType ? String(msg.editorType) : undefined,
          pluginVersion: String(msg.pluginVersion ?? "0.2.0"),
          transport: "ws",
          ws,
        });
        boundSessionId = session.sessionId;
        ws.send(JSON.stringify({ kind: "welcome", sessionId: session.sessionId }));
        // Flush any queued commands
        while (session.commandQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
          const cmd = session.commandQueue.shift()!;
          ws.send(JSON.stringify({ kind: "command", command: cmd }));
        }
        return;
      }

      if (kind === "command_response") {
        const response = msg.response as BridgeCommandResponse | undefined;
        if (response?.requestId) {
          this.resolvePendingRequest(response);
        }
        return;
      }

      if (kind === "batch") {
        const payload = msg.payload as CrawlBatchPayload | undefined;
        if (payload) {
          this.handleBatchIngestion(payload);
          ws.send(
            JSON.stringify({
              kind: "batch_ack",
              jobId: payload.jobId,
              batchIndex: payload.batchIndex,
            }),
          );
        }
        return;
      }

      if (kind === "design_system") {
        const payload = msg.payload as DesignSystemPayload | undefined;
        if (payload) {
          this.storage.ingestDesignSystem(payload);
          this.broadcast("design_system_updated", { docId: payload.docId });
        }
        return;
      }

      if (kind === "job_complete") {
        const jobId = String(msg.jobId ?? "");
        const docId = String(msg.docId ?? "");
        this.handleJobComplete(jobId, docId, msg.doc as ExtractedDocument | undefined);
        return;
      }

      if (kind === "job_paused") {
        const jobId = String(msg.jobId ?? "");
        const checkpoint = msg.checkpoint as CrawlCheckpoint | undefined;
        const job = this.storage.updateJob(jobId, {
          status: "paused",
          ...(checkpoint ? { checkpoint } : {}),
        });
        if (job) this.broadcast("job_updated", job);
        return;
      }

      if (kind === "job_cancelled") {
        const jobId = String(msg.jobId ?? "");
        const job = this.storage.updateJob(jobId, { status: "cancelled" });
        if (job) this.broadcast("job_updated", job);
        return;
      }

      if (kind === "job_error") {
        const jobId = String(msg.jobId ?? "");
        const error = String(msg.error ?? "Unknown plugin crawler error");
        const job = this.storage.updateJob(jobId, { status: "failed", error });
        if (job) this.broadcast("job_updated", job);
      }
    });

    ws.on("close", () => {
      if (isSubscriber) this.subscribers.delete(ws);
      if (boundSessionId) {
        const sess = this.sessions.get(boundSessionId);
        if (sess && sess.ws === ws) {
          this.sessions.delete(boundSessionId);
          this.broadcast("session_disconnected", { sessionId: boundSessionId, docId: sess.docId });
        }
      }
    });
  }

  private registerOrUpdateSession(input: {
    sessionId?: string;
    docId: string;
    docName: string;
    editorType?: string;
    pluginVersion: string;
    transport: "ws" | "http";
    ws?: WebSocket;
  }): InternalSession {
    const now = new Date().toISOString();
    // Deduplicate existing session for same docId if reconnecting
    let existing: InternalSession | undefined;
    if (input.sessionId && this.sessions.has(input.sessionId)) {
      existing = this.sessions.get(input.sessionId);
    } else {
      for (const s of this.sessions.values()) {
        if (s.docId === input.docId) {
          existing = s;
          break;
        }
      }
    }

    if (existing) {
      existing.docName = input.docName;
      existing.editorType = input.editorType;
      existing.pluginVersion = input.pluginVersion;
      existing.lastSeenAt = now;
      existing.transport = input.transport;
      if (input.ws) existing.ws = input.ws;
      this.broadcast("session_updated", this.toPublicSession(existing));
      return existing;
    }

    const sessionId = input.sessionId ?? generateId("sess");
    const created: InternalSession = {
      sessionId,
      docId: input.docId,
      docName: input.docName,
      editorType: input.editorType,
      pluginVersion: input.pluginVersion,
      connectedAt: now,
      lastSeenAt: now,
      transport: input.transport,
      ws: input.ws,
      commandQueue: [],
    };
    this.sessions.set(sessionId, created);
    this.broadcast("session_connected", this.toPublicSession(created));
    return created;
  }

  private toPublicSession(s: InternalSession): BridgeSession {
    const { ws: _ws, commandQueue: _cq, ...pub } = s;
    return pub;
  }

  private findSessionForDoc(docId?: string): InternalSession | null {
    // Prune closed WebSocket sessions
    for (const [id, s] of this.sessions.entries()) {
      if (s.transport === "ws" && s.ws && s.ws.readyState !== WebSocket.OPEN) {
        this.sessions.delete(id);
      }
    }
    if (docId && docId !== "latest") {
      for (const s of this.sessions.values()) {
        if (s.docId === docId) return s;
      }
      return null;
    }
    // Latest active session
    const all = [...this.sessions.values()].sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt),
    );
    return all[0] ?? null;
  }

  private dispatchCommand(
    session: InternalSession,
    type: BridgeCommand["type"],
    payload?: Record<string, unknown>,
    jobId?: string,
    timeoutMs = this.commandTimeoutMs,
  ): Promise<BridgeCommandResponse> {
    const requestId = generateId("req");
    const cmd: BridgeCommand = {
      requestId,
      type,
      docId: session.docId,
      jobId,
      payload,
      issuedAt: new Date().toISOString(),
    };

    return new Promise<BridgeCommandResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Bridge command '${type}' (${requestId}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(requestId, {
        requestId,
        resolve,
        reject,
        timer,
      });

      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ kind: "command", command: cmd }));
      } else {
        session.commandQueue.push(cmd);
      }
    });
  }

  private resolvePendingRequest(res: BridgeCommandResponse): void {
    const pending = this.pendingRequests.get(res.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(res.requestId);
    pending.resolve(res);
  }

  // ---- Batch & Job Lifecycle ----

  private handleBatchIngestion(payload: CrawlBatchPayload): void {
    // Ensure document record exists even on first batch before completion
    const existingDoc = this.storage.getDocument(payload.docId);
    if (!existingDoc) {
      const job = this.storage.getJob(payload.jobId);
      this.storage.upsertDocument({
        docId: payload.docId,
        name: job?.docName ?? payload.docId,
        rootId: "0:0",
        schemaVersion: "2.0",
        pageCount: job?.totalPages ?? 0,
        nodeCount: 0,
        crawledAt: new Date().toISOString(),
        lastScanId: payload.jobId,
      });
    }

    this.storage.ingestBatch(payload);
    let updatedJob = this.storage.getJob(payload.jobId);
    if (updatedJob?.status === "paused" && updatedJob.error === INTERRUPTED_BY_RESTART) {
      // The plugin kept scanning while another session took over the bridge.
      updatedJob = this.storage.updateJob(payload.jobId, { status: "running", error: null });
    }
    this.broadcast("progress", {
      jobId: payload.jobId,
      docId: payload.docId,
      batchIndex: payload.batchIndex,
      nodesInBatch: payload.nodes.length,
      job: updatedJob,
    });
  }

  private handleJobComplete(
    jobId: string,
    docId: string,
    docMeta?: ExtractedDocument,
  ): void {
    const existing = this.storage.getJob(jobId);
    if (docMeta) {
      this.storage.upsertDocument({ ...docMeta, lastScanId: jobId });
    }
    this.storage.recomputeCounts(docId);
    const doc = this.storage.getDocument(docId);
    const job = this.storage.updateJob(jobId, {
      status: "completed",
      completedAt: new Date().toISOString(),
      processedNodes: existing?.processedNodes ?? doc?.nodeCount ?? 0,
      totalNodes: existing?.totalNodes ?? doc?.nodeCount ?? 0,
      processedPages: existing?.processedPages ?? doc?.pageCount ?? 0,
      totalPages: existing?.totalPages ?? doc?.pageCount ?? 0,
      currentPageId: null,
      currentPageName: null,
    });
    this.jobQueue = this.jobQueue.filter((id) => id !== jobId);
    if (job) {
      this.broadcast("job_updated", job);
      void this.exportPreviews(job);
    }
  }

  /** Cache a PNG of each main frame after a scan, so images work later without Figma open. */
  private async exportPreviews(job: CrawlJob): Promise<void> {
    const limit = this.previewLimits.get(job.jobId) ?? DEFAULT_PREVIEW_LIMIT;
    this.previewLimits.delete(job.jobId);
    if (limit <= 0 || job.mode === "selection") return;

    const { frames, total } = this.storage.getMainFrames(job.docId, {
      pageIds: job.checkpoint?.pageOrder,
      limit,
    });
    const progress: PreviewProgress = {
      status: "running",
      total: frames.length,
      exported: 0,
      failed: 0,
      skipped: total - frames.length,
    };
    this.previews.set(job.jobId, progress);

    for (const frame of frames) {
      if (!this.httpServer || !this.findSessionForDoc(job.docId)) {
        progress.status = "stopped";
        return;
      }
      try {
        // Refresh in place without downgrading an image already exported at a higher scale.
        const cached = this.storage.findAssetByNode(job.docId, frame.id, "PNG");
        await this.exportAssetOnDemand({
          docId: job.docId,
          nodeId: frame.id,
          format: "PNG",
          scale: cached ? Math.max(1, cached.scale ?? 2) : 1,
          force: true,
        });
        progress.exported += 1;
      } catch {
        progress.failed += 1;
      }
    }
    progress.status = "completed";
    this.broadcast("previews_completed", { jobId: job.jobId, docId: job.docId, ...progress });
  }

  // ---- Public Operations (used both by HTTP endpoints and in-process callers) ----

  resolveDocId(docId?: string): string {
    if (docId && docId !== "latest") return docId;
    const sess = this.findSessionForDoc();
    if (sess && this.storage.getDocument(sess.docId)) return sess.docId;
    const latest = this.storage.getLatestDocument();
    if (latest) return latest.docId;
    if (sess) return sess.docId;
    throw new Error("No Figma document found in storage or connected plugin sessions. Run a scan first.");
  }

  async startScan(input: {
    docId?: string;
    mode?: ScanMode;
    batchSize?: number;
    pageIds?: string[];
    pageNames?: string[];
    /** Main frames to cache as PNG once the scan completes; 0 disables. */
    previewLimit?: number;
    waitForPluginAck?: boolean;
  }): Promise<{ job: CrawlJob; ack?: BridgeCommandResponse }> {
    const session = this.findSessionForDoc(input.docId);
    if (!session) {
      throw new Error(
        input.docId && input.docId !== "latest"
          ? `No Figma Desktop plugin connected for document '${input.docId}'. Open the document in Figma Desktop and launch the figspec plugin.`
          : "No Figma Desktop plugin connected to the local bridge. Open Figma Desktop and launch the figspec plugin.",
      );
    }

    const mode: ScanMode = input.mode ?? "full";
    const batchSize = Math.max(10, Math.min(input.batchSize ?? 100, 2000));

    // Ensure document exists in storage
    if (!this.storage.getDocument(session.docId)) {
      this.storage.upsertDocument({
        docId: session.docId,
        name: session.docName,
        editorType: session.editorType,
        rootId: "0:0",
        schemaVersion: "2.0",
        pageCount: 0,
        nodeCount: 0,
        crawledAt: new Date().toISOString(),
      });
    }

    const job = this.storage.createJob({
      docId: session.docId,
      docName: session.docName,
      mode,
      status: "running",
      batchSize,
      pageIds: input.pageIds,
      pageNames: input.pageNames,
    });
    this.jobQueue.push(job.jobId);
    if (input.previewLimit !== undefined) this.previewLimits.set(job.jobId, input.previewLimit);
    this.broadcast("job_updated", job);

    let ack: BridgeCommandResponse | undefined;
    if (input.waitForPluginAck !== false) {
      try {
        ack = await this.dispatchCommand(
          session,
          "start_scan",
          {
            jobId: job.jobId,
            mode,
            batchSize,
            pageIds: input.pageIds,
            pageNames: input.pageNames,
          },
          job.jobId,
        );
      } catch (err) {
        this.storage.updateJob(job.jobId, {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      if (!ack.ok) {
        this.storage.updateJob(job.jobId, { status: "failed", error: ack.error ?? "Failed to start scan" });
        throw new Error(ack.error ?? "Plugin rejected start_scan");
      }
    } else {
      void this.dispatchCommand(
        session,
        "start_scan",
        {
          jobId: job.jobId,
          mode,
          batchSize,
          pageIds: input.pageIds,
          pageNames: input.pageNames,
        },
        job.jobId,
      ).catch((err) => {
        this.storage.updateJob(job.jobId, {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    return { job: this.storage.getJob(job.jobId) ?? job, ack };
  }

  async pauseScan(jobId: string): Promise<CrawlJob> {
    const job = this.storage.getJob(jobId);
    if (!job) throw new Error(`Job '${jobId}' not found.`);
    const session = this.findSessionForDoc(job.docId);
    let checkpoint: CrawlCheckpoint | null | undefined;
    if (session) {
      const ack = await this.dispatchCommand(session, "pause_scan", { jobId }, jobId);
      if (!ack.ok) {
        throw new Error(ack.error ?? "Plugin rejected pause_scan");
      }
      const data = ack.data as { checkpoint?: CrawlCheckpoint } | undefined;
      checkpoint = data?.checkpoint;
    }
    const updated = this.storage.updateJob(jobId, {
      status: "paused",
      ...(checkpoint ? { checkpoint } : {}),
    })!;
    this.broadcast("job_updated", updated);
    return updated;
  }

  async resumeScan(jobId?: string, docId?: string): Promise<CrawlJob> {
    const job = jobId
      ? this.storage.getJob(jobId)
      : this.storage.getResumableJob(docId && docId !== "latest" ? docId : undefined);
    if (!job) {
      throw new Error("No paused or interrupted scan job found to resume.");
    }
    const session = this.findSessionForDoc(job.docId);
    if (!session) {
      throw new Error(`No Figma Desktop plugin connected for document '${job.docId}'.`);
    }

    const updated = this.storage.updateJob(job.jobId, { status: "running", error: null })!;
    this.broadcast("job_updated", updated);

    const ack = await this.dispatchCommand(
      session,
      "resume_scan",
      {
        jobId: job.jobId,
        mode: job.mode,
        batchSize: job.batchSize,
        checkpoint: job.checkpoint,
      },
      job.jobId,
    );
    if (!ack.ok) {
      this.storage.updateJob(job.jobId, { status: "paused", error: ack.error ?? "Resume failed" });
      throw new Error(ack.error ?? "Plugin rejected resume_scan");
    }
    return this.storage.getJob(job.jobId) ?? updated;
  }

  async cancelScan(jobId: string): Promise<CrawlJob> {
    const job = this.storage.getJob(jobId);
    if (!job) throw new Error(`Job '${jobId}' not found.`);
    const session = this.findSessionForDoc(job.docId);
    if (session) {
      await this.dispatchCommand(session, "cancel_scan", { jobId }, jobId).catch(() => undefined);
    }
    this.jobQueue = this.jobQueue.filter((id) => id !== jobId);
    const updated = this.storage.updateJob(jobId, { status: "cancelled" })!;
    this.broadcast("job_updated", updated);
    return updated;
  }

  /** Previews are cached at 1x; re-render when a larger PNG is wanted and Figma is available. */
  private needsLargerRender(docId: string, cached: ExtractedAsset, scale = 2): boolean {
    if (cached.format !== "PNG" || cached.scale === undefined) return false;
    return cached.scale < scale && this.findSessionForDoc(docId) !== null;
  }

  async exportAssetOnDemand(input: {
    docId?: string;
    nodeId: string;
    format: "PNG" | "SVG";
    scale?: number;
    force?: boolean;
  }): Promise<ExtractedAsset> {
    const docId = this.resolveDocId(input.docId);
    if (!input.force) {
      const cached = this.storage.findAssetByNode(docId, input.nodeId, input.format);
      if (cached && !this.needsLargerRender(docId, cached, input.scale)) return cached;
    }

    const session = this.findSessionForDoc(docId);
    if (!session) {
      throw new Error(
        `Asset not in cache and no Figma Desktop plugin connected for document '${docId}' to render ${input.format}.`,
      );
    }

    const res = await this.dispatchCommand(session, "export_asset", {
      nodeId: input.nodeId,
      format: input.format,
      scale: input.scale ?? 2,
    });

    if (!res.ok) {
      throw new Error(res.error ?? `Failed to export ${input.format} for node ${input.nodeId}`);
    }

    const data = res.data as {
      bytesBase64?: string;
      svg?: string;
      pageId?: string;
      width?: number;
      height?: number;
    };

    const bytes =
      input.format === "SVG" && data.svg !== undefined
        ? data.svg
        : data.bytesBase64
          ? Buffer.from(data.bytesBase64, "base64")
          : null;

    if (!bytes) {
      throw new Error(`Plugin returned empty ${input.format} payload for node ${input.nodeId}`);
    }

    const node = this.storage.getNode(docId, input.nodeId);
    return this.storage.saveAsset(docId, {
      nodeId: input.nodeId,
      pageId: data.pageId ?? node?.pageId,
      kind: input.format === "SVG" ? "svg" : "png",
      format: input.format,
      bytes,
      width: data.width ?? node?.bbox.width,
      height: data.height ?? node?.bbox.height,
      ...(input.format === "PNG" ? { scale: input.scale ?? 2 } : {}),
    });
  }

  // ---- HTTP Router ----

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const deniedOrigin = this.denyOrigin(req);
    if (deniedOrigin) {
      this.sendJson(res, deniedOrigin.status, { error: deniedOrigin.error });
      return;
    }

    res.setHeader("Vary", "Origin");
    if (req.headers.origin) res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Figspec-Token, X-Figspec-Session");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", this.baseUrl);
    const path = url.pathname;

    const denied = this.denyReason(req);
    if (denied) {
      this.sendJson(res, denied.status, { error: denied.error });
      return;
    }

    try {
      if (req.method === "GET" && path === "/ping") {
        this.sendJson(res, 200, { ok: true });
        return;
      }

      // Health & SSE
      if (req.method === "GET" && path === "/health") {
        this.sendJson(res, 200, {
          ok: true,
          version: "0.2.0",
          host: this.host,
          port: this.actualPort,
          dataDir: this.storage.dataDir,
          sessions: this.getSessions(),
          documents: this.storage.listDocuments().length,
          jobs: this.storage.listJobs(undefined, 10),
        });
        return;
      }

      if (req.method === "GET" && path === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ sessions: this.getSessions() })}\n\n`);
        this.sseSubscribers.add(res);
        req.on("close", () => this.sseSubscribers.delete(res));
        return;
      }

      // ---- Plugin endpoints ----
      if (req.method === "POST" && path === "/plugin/register") {
        const body = await this.readJson<Record<string, unknown>>(req);
        const session = this.registerOrUpdateSession({
          sessionId: body.sessionId ? String(body.sessionId) : undefined,
          docId: String(body.docId ?? ""),
          docName: String(body.docName ?? "Untitled"),
          editorType: body.editorType ? String(body.editorType) : undefined,
          pluginVersion: String(body.pluginVersion ?? "0.2.0"),
          transport: "http",
        });
        const commands = session.commandQueue.splice(0, session.commandQueue.length);
        this.sendJson(res, 200, { sessionId: session.sessionId, commands });
        return;
      }

      if (req.method === "POST" && path === "/plugin/heartbeat") {
        const body = await this.readJson<{ sessionId: string; docId?: string; docName?: string }>(req);
        let sess = this.sessions.get(body.sessionId);
        if (!sess && body.docId) {
          sess = this.registerOrUpdateSession({
            sessionId: body.sessionId,
            docId: body.docId,
            docName: body.docName ?? "Untitled",
            pluginVersion: "0.2.0",
            transport: "http",
          });
        }
        if (!sess) {
          this.sendJson(res, 404, { error: "Session not found" });
          return;
        }
        sess.lastSeenAt = new Date().toISOString();
        const commands = sess.commandQueue.splice(0, sess.commandQueue.length);
        this.sendJson(res, 200, { ok: true, commands });
        return;
      }

      if (req.method === "POST" && path === "/plugin/command-response") {
        const response = await this.readJson<BridgeCommandResponse>(req);
        this.resolvePendingRequest(response);
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && path === "/plugin/batch") {
        const payload = await this.readJson<CrawlBatchPayload>(req);
        this.handleBatchIngestion(payload);
        this.sendJson(res, 200, { ok: true, jobId: payload.jobId, batchIndex: payload.batchIndex });
        return;
      }

      if (req.method === "POST" && path === "/plugin/design-system") {
        const payload = await this.readJson<DesignSystemPayload>(req);
        this.storage.ingestDesignSystem(payload);
        this.broadcast("design_system_updated", { docId: payload.docId });
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && path === "/plugin/assets") {
        const body = await this.readJson<{
          docId: string;
          pageId?: string;
          nodeId?: string;
          kind: "png" | "svg" | "image";
          format: "PNG" | "SVG" | "IMAGE";
          dataBase64?: string;
          svg?: string;
          width?: number;
          height?: number;
          imageHash?: string;
        }>(req);
        const bytes =
          body.svg !== undefined
            ? body.svg
            : body.dataBase64
              ? Buffer.from(body.dataBase64, "base64")
              : Buffer.alloc(0);
        const asset = await this.storage.saveAsset(body.docId, {
          pageId: body.pageId,
          nodeId: body.nodeId,
          kind: body.kind,
          format: body.format,
          bytes,
          width: body.width,
          height: body.height,
          imageHash: body.imageHash,
        });
        this.sendJson(res, 200, asset);
        return;
      }

      const jobCompleteMatch = path.match(/^\/plugin\/jobs\/([^/]+)\/complete$/);
      if (req.method === "POST" && jobCompleteMatch) {
        const jobId = decodeURIComponent(jobCompleteMatch[1]!);
        const body = await this.readJson<{ docId: string; doc?: ExtractedDocument }>(req);
        this.handleJobComplete(jobId, body.docId, body.doc);
        this.sendJson(res, 200, { ok: true, job: this.storage.getJob(jobId) });
        return;
      }

      const jobFailMatch = path.match(/^\/plugin\/jobs\/([^/]+)\/fail$/);
      if (req.method === "POST" && jobFailMatch) {
        const jobId = decodeURIComponent(jobFailMatch[1]!);
        const body = await this.readJson<{ error?: string }>(req);
        const job = this.storage.updateJob(jobId, {
          status: "failed",
          error: body.error ?? "Scan failed",
        });
        if (job) this.broadcast("job_updated", job);
        this.sendJson(res, 200, { ok: true, job });
        return;
      }

      const jobPausedMatch = path.match(/^\/plugin\/jobs\/([^/]+)\/paused$/);
      if (req.method === "POST" && jobPausedMatch) {
        const jobId = decodeURIComponent(jobPausedMatch[1]!);
        const body = await this.readJson<{ checkpoint?: CrawlCheckpoint }>(req);
        const job = this.storage.updateJob(jobId, {
          status: "paused",
          ...(body.checkpoint ? { checkpoint: body.checkpoint } : {}),
        });
        if (job) this.broadcast("job_updated", job);
        this.sendJson(res, 200, { ok: true, job });
        return;
      }

      // ---- Job management endpoints ----
      if (req.method === "POST" && path === "/jobs/scan") {
        const body = await this.readJson<{
          docId?: string;
          mode?: ScanMode;
          batchSize?: number;
          pageIds?: string[];
          pageNames?: string[];
          previewLimit?: number;
          waitForPluginAck?: boolean;
        }>(req);
        const result = await this.startScan(body);
        this.sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && path === "/jobs") {
        const docId = url.searchParams.get("docId") ?? undefined;
        const limit = Number(url.searchParams.get("limit") ?? 50);
        this.sendJson(res, 200, { jobs: this.storage.listJobs(docId, limit) });
        return;
      }

      if (req.method === "POST" && path === "/jobs/resume") {
        const body = await this.readJson<{ jobId?: string; docId?: string }>(req);
        const job = await this.resumeScan(body.jobId, body.docId);
        this.sendJson(res, 200, { job });
        return;
      }

      const jobRouteMatch = path.match(/^\/jobs\/([^/]+)(?:\/(pause|resume|cancel))?$/);
      if (jobRouteMatch) {
        const jobId = decodeURIComponent(jobRouteMatch[1]!);
        const action = jobRouteMatch[2];
        if (req.method === "GET" && !action) {
          const job = this.storage.getJob(jobId);
          if (!job) return this.sendJson(res, 404, { error: `Job '${jobId}' not found` });
          this.sendJson(res, 200, { job, previews: this.previews.get(jobId) });
          return;
        }
        if (req.method === "POST" && action === "pause") {
          const job = await this.pauseScan(jobId);
          this.sendJson(res, 200, { job });
          return;
        }
        if (req.method === "POST" && action === "resume") {
          const job = await this.resumeScan(jobId);
          this.sendJson(res, 200, { job });
          return;
        }
        if (req.method === "POST" && action === "cancel") {
          const job = await this.cancelScan(jobId);
          this.sendJson(res, 200, { job });
          return;
        }
      }

      // ---- Document & Query endpoints ----
      if (req.method === "GET" && path === "/documents") {
        this.sendJson(res, 200, { documents: this.storage.listDocuments() });
        return;
      }

      const docMatch = path.match(/^\/documents\/([^/]+)(.*)$/);
      if (docMatch) {
        const rawDocId = decodeURIComponent(docMatch[1]!);
        const subPath = docMatch[2] || "";
        const docId = this.resolveDocId(rawDocId);

        if (req.method === "GET" && subPath === "") {
          const doc = this.storage.getDocument(docId);
          if (!doc) return this.sendJson(res, 404, { error: `Document '${docId}' not found` });
          const pages = this.storage.getPages(docId);
          const jobs = this.storage.listJobs(docId, 5);
          this.sendJson(res, 200, { document: doc, pages, recentJobs: jobs });
          return;
        }

        if (req.method === "GET" && subPath === "/pages") {
          this.sendJson(res, 200, {
            docId,
            crawledAt: this.storage.getDocument(docId)?.crawledAt ?? null,
            pages: this.storage.getPages(docId),
          });
          return;
        }

        const pageMatch = subPath.match(/^\/pages\/([^/]+)$/);
        if (req.method === "GET" && pageMatch) {
          const pageId = decodeURIComponent(pageMatch[1]!);
          const page = this.storage.getPage(docId, pageId);
          if (!page) return this.sendJson(res, 404, { error: `Page '${pageId}' not found` });
          const maxDepth = url.searchParams.has("maxDepth")
            ? Number(url.searchParams.get("maxDepth"))
            : 2;
          const nodes = this.storage.getNodesByPage(docId, pageId, { maxDepth });
          const tree = buildTreeFromNodes(nodes, null, maxDepth);
          this.sendJson(res, 200, { docId, page, tree, topNodesCount: nodes.length });
          return;
        }

        if (req.method === "GET" && subPath === "/tree") {
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const maxDepth = Number(url.searchParams.get("maxDepth") ?? 5);
          const pages = pageId
            ? [this.storage.getPage(docId, pageId)].filter((p): p is NonNullable<typeof p> => Boolean(p))
            : this.storage.getPages(docId);
          const resultPages = pages.map((p) => {
            const nodes = this.storage.getNodesByPage(docId, p.id, { maxDepth });
            return {
              page: p,
              children: buildTreeFromNodes(nodes, null, maxDepth),
            };
          });
          this.sendJson(res, 200, { docId, pages: resultPages });
          return;
        }

        if (req.method === "GET" && subPath === "/frames") {
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100)));
          const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
          const frames = this.storage.getAllFrames(docId, pageId);
          const pageFrames = frames.slice(offset, offset + limit);
          const nextOffset = offset + pageFrames.length < frames.length
            ? offset + pageFrames.length
            : null;
          this.sendJson(res, 200, {
            docId,
            count: frames.length,
            returnedCount: pageFrames.length,
            limit,
            offset,
            nextOffset,
            truncated: nextOffset !== null,
            frames: pageFrames,
          });
          return;
        }

        const nodeChildrenMatch = subPath.match(/^\/nodes\/([^/]+)\/children$/);
        if (req.method === "GET" && nodeChildrenMatch) {
          const nodeId = decodeURIComponent(nodeChildrenMatch[1]!);
          const limit = Number(url.searchParams.get("limit") ?? 200);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const children = this.storage.getNodeChildren(docId, nodeId, { limit, offset });
          this.sendJson(res, 200, { docId, parentId: nodeId, count: children.length, children });
          return;
        }

        const nodeTextsMatch = subPath.match(/^\/nodes\/([^/]+)\/texts$/);
        if (req.method === "GET" && nodeTextsMatch) {
          const nodeId = decodeURIComponent(nodeTextsMatch[1]!);
          const node = this.storage.getNode(docId, nodeId);
          const page = this.storage.getPage(docId, node?.pageId ?? nodeId);
          if (!node && !page) return this.sendJson(res, 404, { error: `Node '${nodeId}' not found` });
          const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit") ?? 300)));
          const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
          const all = this.storage.getTexts(docId, nodeId);
          const shown =
            url.searchParams.get("includeHidden") === "true" ? all : all.filter((t) => !t.hidden);
          const texts = shown.slice(offset, offset + limit);
          const result: NodeTextsResult = {
            docId,
            nodeId,
            name: node?.name ?? page!.name,
            scannedAt: page?.scannedAt ?? this.storage.getDocument(docId)?.crawledAt ?? null,
            count: shown.length,
            hiddenCount: all.filter((t) => t.hidden).length,
            nextOffset: offset + texts.length < shown.length ? offset + texts.length : null,
            texts,
          };
          this.sendJson(res, 200, result);
          return;
        }

        const nodeMatch = subPath.match(/^\/nodes\/([^/]+)$/);
        if (req.method === "GET" && nodeMatch) {
          const nodeId = decodeURIComponent(nodeMatch[1]!);
          const node = this.storage.getNode(docId, nodeId);
          if (!node) return this.sendJson(res, 404, { error: `Node '${nodeId}' not found` });
          const children = this.storage.getNodeChildren(docId, nodeId, { limit: 100 });
          this.sendJson(res, 200, { docId, node, children });
          return;
        }

        if (req.method === "GET" && subPath === "/search") {
          const q = url.searchParams.get("q") ?? "";
          const type = url.searchParams.get("type") ?? undefined;
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const limit = Number(url.searchParams.get("limit") ?? 50);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const nodes = this.storage.searchNodes(docId, q, { type, pageId, limit, offset });
          this.sendJson(res, 200, { docId, query: q, count: nodes.length, nodes });
          return;
        }

        if (req.method === "GET" && subPath === "/nodes-by-type") {
          const type = url.searchParams.get("type") ?? "FRAME";
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const nodes = this.storage.findNodesByType(docId, type, { pageId, limit, offset });
          this.sendJson(res, 200, { docId, type, count: nodes.length, nodes });
          return;
        }

        if (req.method === "GET" && subPath === "/nodes-by-name") {
          const name = url.searchParams.get("name") ?? "";
          const exact = url.searchParams.get("exact") === "true";
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const nodes = this.storage.findNodesByName(docId, name, { exact, pageId, limit, offset });
          this.sendJson(res, 200, { docId, name, exact, count: nodes.length, nodes });
          return;
        }

        if (req.method === "GET" && subPath === "/components") {
          const components = this.storage.getAllComponents(docId);
          const componentSets = this.storage.getAllComponentSets(docId);
          this.sendJson(res, 200, { docId, components, componentSets });
          return;
        }

        const compInstMatch = subPath.match(/^\/components\/([^/]+)\/instances$/);
        if (req.method === "GET" && compInstMatch) {
          const componentId = decodeURIComponent(compInstMatch[1]!);
          const limit = url.searchParams.get("limit");
          const offset = url.searchParams.get("offset");
          const instances = this.storage.getComponentInstances(docId, componentId, {
            ...(limit ? { limit: Number(limit) } : {}),
            ...(offset ? { offset: Number(offset) } : {}),
          });
          this.sendJson(res, 200, { docId, componentId, count: instances.length, instances });
          return;
        }

        const compMatch = subPath.match(/^\/components\/([^/]+)$/);
        if (req.method === "GET" && compMatch) {
          const componentId = decodeURIComponent(compMatch[1]!);
          const component = this.storage.getComponent(docId, componentId);
          const componentSet = component ? null : this.storage.getComponentSet(docId, componentId);
          if (!component && !componentSet) {
            return this.sendJson(res, 404, { error: `Component '${componentId}' not found` });
          }
          const node = this.storage.getNode(docId, componentId);
          const instances = component
            ? this.storage.getComponentInstances(docId, componentId)
            : [];
          this.sendJson(res, 200, {
            docId,
            component,
            componentSet,
            node,
            instanceCount: instances.length,
          });
          return;
        }

        if (req.method === "GET" && subPath === "/variables") {
          const collectionId = url.searchParams.get("collectionId") ?? undefined;
          const collections = this.storage.getAllVariableCollections(docId);
          const variables = this.storage.getAllVariables(docId, collectionId);
          this.sendJson(res, 200, { docId, collections, variables });
          return;
        }

        if (req.method === "GET" && subPath === "/styles") {
          const type = url.searchParams.get("type") ?? undefined;
          const styles = this.storage.getAllStyles(docId, type);
          this.sendJson(res, 200, { docId, count: styles.length, styles });
          return;
        }

        if (req.method === "GET" && subPath === "/tokens") {
          const tokens = buildDesignTokensV2({
            nodes: this.storage.getAllNodes(docId),
            styles: this.storage.getAllStyles(docId),
            variables: this.storage.getAllVariables(docId),
            variableCollections: this.storage.getAllVariableCollections(docId),
          });
          this.sendJson(res, 200, { docId, tokens });
          return;
        }

        if (req.method === "GET" && subPath === "/assets") {
          const kind = url.searchParams.get("kind") ?? undefined;
          const pageId = url.searchParams.get("pageId") ?? undefined;
          const assets = this.storage.listAssets(docId, { kind, pageId });
          this.sendJson(res, 200, { docId, count: assets.length, assets });
          return;
        }

        if (req.method === "POST" && subPath === "/assets/export") {
          const body = await this.readJson<{
            nodeId: string;
            format: "PNG" | "SVG";
            scale?: number;
            force?: boolean;
          }>(req);
          const asset = await this.exportAssetOnDemand({
            docId,
            nodeId: body.nodeId,
            format: body.format,
            scale: body.scale,
            force: body.force,
          });
          this.sendJson(res, 200, { docId, asset });
          return;
        }

        if (req.method === "POST" && subPath === "/assets/export-page") {
          const body = await this.readJson<{
            pageId: string;
            format?: "PNG" | "SVG";
            scale?: number;
            limit?: number;
          }>(req);
          const page = this.storage.getPage(docId, body.pageId);
          if (!page) return this.sendJson(res, 404, { error: `Page '${body.pageId}' not found` });
          const frames = this.storage.getAllFrames(docId, body.pageId).slice(0, body.limit ?? 50);
          const format = body.format ?? "PNG";
          const exported: ExtractedAsset[] = [];
          const errors: Array<{ nodeId: string; error: string }> = [];
          for (const frame of frames) {
            try {
              const asset = await this.exportAssetOnDemand({
                docId,
                nodeId: frame.id,
                format,
                scale: body.scale ?? 1,
              });
              exported.push(asset);
            } catch (err) {
              errors.push({
                nodeId: frame.id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          this.sendJson(res, 200, { docId, pageId: body.pageId, exported, errors });
          return;
        }

        if (req.method === "POST" && subPath === "/snapshot") {
          const body = await this.readJson<{ outputPath?: string; jobId?: string }>(req);
          const snap = await this.storage.exportDocumentSnapshotStream(
            docId,
            body.outputPath,
            body.jobId,
          );
          this.sendJson(res, 200, snap);
          return;
        }

        if (req.method === "GET" && subPath === "/analysis/design-system") {
          const analysis = analyzeDesignSystem({
            docId,
            nodes: this.storage.getAllNodes(docId),
            components: this.storage.getAllComponents(docId),
            componentSets: this.storage.getAllComponentSets(docId),
            styles: this.storage.getAllStyles(docId),
            variables: this.storage.getAllVariables(docId),
            variableCollections: this.storage.getAllVariableCollections(docId),
          });
          this.sendJson(res, 200, analysis);
          return;
        }

        if (req.method === "GET" && subPath === "/analysis/component-usage") {
          const report = analyzeComponentUsage({
            docId,
            components: this.storage.getAllComponents(docId),
            instances: this.storage.getComponentInstances(docId),
          });
          this.sendJson(res, 200, report);
          return;
        }

        if (req.method === "GET" && subPath === "/analysis/duplicates") {
          const components = this.storage.getAllComponents(docId);
          const compNodes = [
            ...this.storage.findNodesByType(docId, "COMPONENT", { limit: 1000 }),
            ...this.storage.findNodesByType(docId, "COMPONENT_SET", { limit: 1000 }),
          ];
          const duplicates = findDuplicateComponents(components, compNodes);
          this.sendJson(res, 200, { docId, groupCount: duplicates.length, groups: duplicates });
          return;
        }

        const pageStructMatch = subPath.match(/^\/analysis\/page-structure\/([^/]+)$/);
        if (req.method === "GET" && pageStructMatch) {
          const pageId = decodeURIComponent(pageStructMatch[1]!);
          const page = this.storage.getPage(docId, pageId);
          if (!page) return this.sendJson(res, 404, { error: `Page '${pageId}' not found` });
          const nodes = this.storage.getAllNodes(docId, pageId);
          const analysis = analyzePageStructure(docId, page, nodes);
          this.sendJson(res, 200, analysis);
          return;
        }
      }

      this.sendJson(res, 404, { error: `Not found: ${req.method} ${path}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(msg) ? 404 : 400;
      this.sendJson(res, status, { error: msg });
    }
  }

  private readJson<T>(req: IncomingMessage): Promise<T> {
    return new Promise((resolveRead, rejectRead) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > this.maxBodyBytes) {
          rejectRead(new Error(`Request body exceeded ${this.maxBodyBytes} bytes`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (!text) return resolveRead({} as T);
        try {
          resolveRead(JSON.parse(text) as T);
        } catch (err) {
          rejectRead(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
        }
      });
      req.on("error", rejectRead);
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(json),
    });
    res.end(json);
  }
}
