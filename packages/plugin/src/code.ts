import {
  generateId,
  type BridgeCommand,
  type BridgeCommandResponse,
  type CrawlCheckpoint,
  type ScanMode,
} from "@figspec/core";
import { DocumentCrawler, resolvePluginDocId, type PluginRuntimeAPI } from "./crawler.js";

const VERSION = "0.2.0";

figma.showUI(__html__, { width: 420, height: 520 });

const runtimeApi = figma as unknown as PluginRuntimeAPI;
const crawler = new DocumentCrawler(runtimeApi);

const pendingUiUploads = new Map<
  string,
  { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

function post(msg: unknown): void {
  figma.ui.postMessage(msg);
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function waitForUiUpload(key: string, timeoutMs = 60_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingUiUploads.delete(key);
      reject(new Error(`Timed out waiting for UI upload (${key})`));
    }, timeoutMs);
    pendingUiUploads.set(key, {
      timer,
      resolve: () => {
        clearTimeout(timer);
        pendingUiUploads.delete(key);
        resolve();
      },
      reject: (err) => {
        clearTimeout(timer);
        pendingUiUploads.delete(key);
        reject(err);
      },
    });
  });
}

function resolveUiUpload(key: string, ok: boolean, error?: string): void {
  const pending = pendingUiUploads.get(key);
  if (!pending) return;
  if (ok) pending.resolve();
  else pending.reject(new Error(error ?? `UI upload failed (${key})`));
}

function respondCommand(
  requestId: string,
  ok: boolean,
  data?: unknown,
  error?: string,
): void {
  const response: BridgeCommandResponse = {
    requestId,
    responseId: generateId("res"),
    ok,
    ...(data !== undefined ? { data } : {}),
    ...(error ? { error } : {}),
    respondedAt: new Date().toISOString(),
  };
  post({ type: "command_response", response });
}

async function init(): Promise<void> {
  const docId = resolvePluginDocId(runtimeApi);
  const savedCp = await crawler.loadSavedCheckpoint();
  post({
    type: "init",
    docId,
    docName: figma.root.name,
    editorType: figma.editorType,
    pluginVersion: VERSION,
    pageCount: figma.root.children.length,
    currentPageName: figma.currentPage.name,
    pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
    savedCheckpoint: savedCp,
  });
}

async function startCrawlerJob(input: {
  jobId: string;
  mode: ScanMode;
  batchSize?: number;
  pageIds?: string[];
  pageNames?: string[];
  resumeCheckpoint?: CrawlCheckpoint | null;
}): Promise<void> {
  await crawler.run(
    {
      jobId: input.jobId,
      mode: input.mode,
      batchSize: input.batchSize ?? 100,
      pageIds: input.pageIds,
      pageNames: input.pageNames,
      resumeCheckpoint: input.resumeCheckpoint,
    },
    {
      onDesignSystem: async (payload) => {
        const key = `design_system:${payload.docId}`;
        const wait = waitForUiUpload(key);
        post({ type: "bridge_design_system", payload, uploadKey: key });
        await wait;
      },
      onBatch: async (payload) => {
        const key = `batch:${payload.jobId}:${payload.batchIndex}`;
        const wait = waitForUiUpload(key);
        post({ type: "bridge_batch", payload, uploadKey: key });
        await wait;
      },
      onProgress: (info) => {
        post({ type: "scan_progress", info });
      },
      onComplete: async (doc) => {
        const key = `complete:${input.jobId}`;
        const wait = waitForUiUpload(key, 30_000);
        post({ type: "bridge_job_complete", jobId: input.jobId, docId: doc.docId, doc, uploadKey: key });
        try {
          await wait;
        } catch {
          // Completion notify is best-effort; crawl data is already persisted per batch.
        }
      },
      onPaused: (checkpoint) => {
        post({ type: "bridge_job_paused", jobId: input.jobId, checkpoint });
      },
      onCancelled: () => {
        post({ type: "bridge_job_cancelled", jobId: input.jobId });
      },
    },
  );
}

async function handleExportAsset(input: {
  nodeId: string;
  format: "PNG" | "SVG";
  scale?: number;
}): Promise<{
  nodeId: string;
  format: "PNG" | "SVG";
  svg?: string;
  bytes?: Uint8Array;
  width?: number;
  height?: number;
}> {
  const node = await figma.getNodeByIdAsync(input.nodeId);
  if (!node || !("exportAsync" in node)) {
    throw new Error(`Node '${input.nodeId}' not found or does not support export.`);
  }
  const scene = node as SceneNode;
  const width = "width" in scene ? scene.width : undefined;
  const height = "height" in scene ? scene.height : undefined;

  if (input.format === "SVG") {
    const svg = await scene.exportAsync({ format: "SVG_STRING" });
    return { nodeId: input.nodeId, format: "SVG", svg, width, height };
  }

  const scale = input.scale ?? 2;
  const constraint =
    scale < 1 && typeof width === "number" && width > 0
      ? { type: "WIDTH" as const, value: Math.max(1, Math.round(width * scale)) }
      : { type: "SCALE" as const, value: scale };
  const bytes = await scene.exportAsync({
    format: "PNG",
    constraint,
  });
  const actual = pngDimensions(bytes);
  return {
    nodeId: input.nodeId,
    format: "PNG",
    bytes,
    width: actual?.width ?? width,
    height: actual?.height ?? height,
  };
}

// ---- Message Handling from UI / Bridge ----

figma.ui.onmessage = async (msg: Record<string, unknown>) => {
  const kind = String(msg.type ?? "");

  if (kind === "ui_upload_result") {
    resolveUiUpload(String(msg.uploadKey ?? ""), Boolean(msg.ok), msg.error ? String(msg.error) : undefined);
    return;
  }

  if (kind === "bridge_command") {
    const cmd = msg.command as BridgeCommand;
    try {
      if (cmd.type === "ping") {
        respondCommand(cmd.requestId, true, { pong: true, docName: figma.root.name });
        return;
      }

      if (cmd.type === "start_scan") {
        const p = (cmd.payload ?? {}) as {
          jobId?: string;
          mode?: ScanMode;
          batchSize?: number;
          pageIds?: string[];
          pageNames?: string[];
        };
        const jobId = p.jobId ?? cmd.jobId ?? generateId("job");
        const mode: ScanMode = p.mode ?? "full";
        if (crawler.isRunning) {
          respondCommand(cmd.requestId, false, undefined, "A scan is already running.");
          return;
        }
        respondCommand(cmd.requestId, true, { accepted: true, jobId });
        startCrawlerJob({
          jobId,
          mode,
          batchSize: p.batchSize ?? 100,
          pageIds: p.pageIds,
          pageNames: p.pageNames,
        }).catch((err) => {
          post({
            type: "bridge_job_error",
            jobId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }

      if (cmd.type === "pause_scan") {
        if (!crawler.isRunning) {
          respondCommand(cmd.requestId, false, undefined, "No active scan to pause.");
          return;
        }
        const checkpoint = await crawler.pauseAndWait();
        respondCommand(cmd.requestId, true, { paused: true, checkpoint });
        return;
      }

      if (cmd.type === "cancel_scan") {
        crawler.cancel();
        respondCommand(cmd.requestId, true, { cancelling: true });
        return;
      }

      if (cmd.type === "resume_scan") {
        const p = (cmd.payload ?? {}) as {
          jobId?: string;
          mode?: ScanMode;
          batchSize?: number;
          checkpoint?: CrawlCheckpoint | null;
        };
        const cp = p.checkpoint ?? (await crawler.loadSavedCheckpoint());
        if (!cp) {
          respondCommand(cmd.requestId, false, undefined, "No checkpoint found to resume.");
          return;
        }
        if (crawler.isRunning) {
          respondCommand(cmd.requestId, false, undefined, "A scan is already running.");
          return;
        }
        const jobId = p.jobId ?? cp.jobId;
        respondCommand(cmd.requestId, true, { resumed: true, jobId });
        startCrawlerJob({
          jobId,
          mode: p.mode ?? cp.mode,
          batchSize: p.batchSize ?? cp.batchSize,
          resumeCheckpoint: cp,
        }).catch((err) => {
          post({
            type: "bridge_job_error",
            jobId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }

      if (cmd.type === "export_asset") {
        const p = (cmd.payload ?? {}) as {
          nodeId: string;
          format: "PNG" | "SVG";
          scale?: number;
        };
        const result = await handleExportAsset(p);
        respondCommand(cmd.requestId, true, result);
        return;
      }

      respondCommand(cmd.requestId, false, undefined, `Unknown command type: ${cmd.type}`);
    } catch (err) {
      respondCommand(
        cmd.requestId,
        false,
        undefined,
        err instanceof Error ? err.message : String(err),
      );
    }
    return;
  }

  if (kind === "ui_start_scan") {
    const jobId = String(msg.jobId ?? generateId("job"));
    const mode = (msg.mode as ScanMode) ?? "full";
    const batchSize = Number(msg.batchSize ?? 100);
    const pageIds = Array.isArray(msg.pageIds) ? (msg.pageIds as string[]) : undefined;
    if (crawler.isRunning) {
      post({ type: "error", message: "A scan is already running." });
      return;
    }
    startCrawlerJob({ jobId, mode, batchSize, pageIds }).catch((err) => {
      post({
        type: "bridge_job_error",
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }

  if (kind === "ui_hide") {
    figma.ui.hide();
    figma.notify("figspec is running in the background. Run the plugin again to show it.");
    return;
  }

  if (kind === "ui_pause_scan") {
    crawler.pause();
    return;
  }

  if (kind === "ui_cancel_scan") {
    crawler.cancel();
    return;
  }

  if (kind === "ui_resume_scan") {
    const cp = (msg.checkpoint as CrawlCheckpoint | undefined) ?? (await crawler.loadSavedCheckpoint());
    if (!cp) {
      post({ type: "error", message: "No saved checkpoint to resume." });
      return;
    }
    startCrawlerJob({
      jobId: cp.jobId,
      mode: cp.mode,
      batchSize: cp.batchSize,
      resumeCheckpoint: cp,
    }).catch((err) => {
      post({
        type: "bridge_job_error",
        jobId: cp.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }

};

init().catch((e: unknown) => {
  post({ type: "error", message: e instanceof Error ? e.message : String(e) });
});
