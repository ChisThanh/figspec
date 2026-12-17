import type {
  BridgeCommand,
  BridgeCommandResponse,
  CrawlBatchPayload,
  CrawlCheckpoint,
  DesignSystemPayload,
  ExtractedDocument,
} from "@figspec/core";

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const connBadge = el<HTMLSpanElement>("connBadge");
const docTitle = el<HTMLDivElement>("docTitle");
const statusEl = el<HTMLDivElement>("status");
const progressBar = el<HTMLProgressElement>("progressBar");
const logEl = el<HTMLPreElement>("log");
const portInput = el<HTMLInputElement>("portInput");
const batchInput = el<HTMLInputElement>("batchInput");
const modeSelect = el<HTMLSelectElement>("modeSelect");

const btnConnect = el<HTMLButtonElement>("btnConnect");
const btnHide = el<HTMLButtonElement>("btnHide");
const btnScan = el<HTMLButtonElement>("btnScan");
const btnPause = el<HTMLButtonElement>("btnPause");
const btnResume = el<HTMLButtonElement>("btnResume");
const btnCancel = el<HTMLButtonElement>("btnCancel");

let docInfo: {
  docId: string;
  docName: string;
  editorType?: string;
  pluginVersion: string;
  savedCheckpoint?: CrawlCheckpoint | null;
} | null = null;

let sessionId: string | null = null;
let ws: WebSocket | null = null;
let heartbeatTimer: number | null = null;
let reconnectTimer: number | null = null;
let reconnectAttempts = 0;
let lastCheckpoint: CrawlCheckpoint | null = null;
let uploadChain: Promise<void> = Promise.resolve();
const pendingBatchAcks = new Map<
  string,
  { resolve: () => void; reject: (err: Error) => void; timer: number }
>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bridgeOfflineError(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Cannot reach Local Bridge at ${httpBase()} (${detail}). Start \`figspec mcp\`; the plugin reconnects by itself.`,
  );
}

function batchAckKey(jobId: string, batchIndex: number): string {
  return `${jobId}:${batchIndex}`;
}

function enqueueUpload(task: () => Promise<void>): Promise<void> {
  const run = uploadChain.then(task, task);
  uploadChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function bridgePort(): number {
  const n = Number(portInput.value);
  return Number.isFinite(n) && n > 0 ? n : 47821;
}

function httpBase(): string {
  return `http://localhost:${bridgePort()}`;
}

function wsEndpoint(): string {
  return `ws://localhost:${bridgePort()}/ws`;
}

function appendLog(line: string): void {
  const ts = new Date().toLocaleTimeString();
  logEl.textContent = `[${ts}] ${line}\n` + logEl.textContent!.slice(0, 4000);
}

function setConnectedState(connected: boolean, label?: string): void {
  connBadge.textContent = label ?? (connected ? "Connected" : "Disconnected");
  connBadge.className = `badge ${connected ? "ok" : "off"}`;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function postBridge(path: string, body: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${httpBase()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw bridgeOfflineError(err);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Bridge ${res.status}: ${txt}`);
  }
  return res.json();
}

async function postBridgeWithRetry(
  path: string,
  body: unknown,
  attempts = 4,
): Promise<unknown> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await postBridge(path, body);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(250 * 2 ** i);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function handleBridgeCommand(cmd: BridgeCommand): void {
  appendLog(`Bridge cmd: ${cmd.type} (${cmd.requestId})`);
  parent.postMessage({ pluginMessage: { type: "bridge_command", command: cmd } }, "*");
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;

// The window may be hidden, so a lost bridge has to be recovered without a click.
function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  reconnectAttempts++;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
}

function stopHeartbeat(): void {
  if (heartbeatTimer === null) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function connectBridge(): void {
  if (!docInfo) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }

  // Automatic retries stay quiet, and an HTTP fallback keeps serving until the socket is back.
  if (reconnectAttempts === 0) appendLog(`Connecting to ${wsEndpoint()}…`);
  if (heartbeatTimer === null) setConnectedState(false, "Connecting…");

  try {
    const socket = new WebSocket(wsEndpoint());
    ws = socket;

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          kind: "hello",
          sessionId,
          docId: docInfo!.docId,
          docName: docInfo!.docName,
          editorType: docInfo!.editorType,
          pluginVersion: docInfo!.pluginVersion,
        }),
      );
    };

    socket.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.kind === "welcome") {
        sessionId = String(msg.sessionId);
        reconnectAttempts = 0;
        stopHeartbeat();
        setConnectedState(true, `Connected (${bridgePort()})`);
        appendLog(`Registered session ${sessionId}`);
      } else if (msg.kind === "command") {
        handleBridgeCommand(msg.command as BridgeCommand);
      } else if (msg.kind === "batch_ack") {
        const key = batchAckKey(String(msg.jobId ?? ""), Number(msg.batchIndex));
        const pending = pendingBatchAcks.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          pendingBatchAcks.delete(key);
          pending.resolve();
        }
      }
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      if (reconnectAttempts === 0) {
        appendLog("WebSocket error; falling back to HTTP registration.");
      }
      if (heartbeatTimer === null) void startHttpFallback();
    };

    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        if (heartbeatTimer === null) setConnectedState(false, "Disconnected");
        for (const [key, pending] of pendingBatchAcks) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`WebSocket closed before batch ack (${key})`));
          pendingBatchAcks.delete(key);
        }
        scheduleReconnect();
      }
    };
  } catch {
    if (heartbeatTimer === null) void startHttpFallback();
    scheduleReconnect();
  }
}

async function startHttpFallback(): Promise<void> {
  if (!docInfo) return;
  try {
    const res = (await postBridge("/plugin/register", {
      sessionId,
      docId: docInfo.docId,
      docName: docInfo.docName,
      editorType: docInfo.editorType,
      pluginVersion: docInfo.pluginVersion,
    })) as { sessionId: string; commands?: BridgeCommand[] };
    sessionId = res.sessionId;
    res.commands?.forEach(handleBridgeCommand);
    // The socket may have recovered while this request was in flight.
    if (ws?.readyState === WebSocket.OPEN) return;
    setConnectedState(true, `HTTP (${bridgePort()})`);

    if (heartbeatTimer === null) {
      heartbeatTimer = window.setInterval(async () => {
        if (!sessionId || !docInfo) return;
        try {
          const hb = (await postBridge("/plugin/heartbeat", {
            sessionId,
            docId: docInfo.docId,
            docName: docInfo.docName,
          })) as { commands?: BridgeCommand[] };
          hb.commands?.forEach(handleBridgeCommand);
        } catch {
          if (ws?.readyState === WebSocket.OPEN) return;
          stopHeartbeat();
          setConnectedState(false, "Bridge offline");
        }
      }, 2000);
    }
  } catch (err) {
    if (ws?.readyState === WebSocket.OPEN) return;
    setConnectedState(false, "Bridge offline");
    if (reconnectAttempts <= 1) {
      appendLog(`Bridge unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function sendToBridgeWsOrHttp(wsMsg: unknown, httpPath: string, httpBody: unknown): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(wsMsg));
    return Promise.resolve();
  }
  return postBridgeWithRetry(httpPath, httpBody).then(() => undefined);
}

async function uploadBatch(payload: CrawlBatchPayload): Promise<void> {
  const key = batchAckKey(payload.jobId, payload.batchIndex);
  if (ws && ws.readyState === WebSocket.OPEN) {
    const ack = new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingBatchAcks.delete(key);
        reject(new Error(`Timed out waiting for batch_ack (${key})`));
      }, 15_000);
      pendingBatchAcks.set(key, { resolve, reject, timer });
    });
    try {
      ws.send(JSON.stringify({ kind: "batch", payload }));
      await ack;
      return;
    } catch (err) {
      appendLog(`WS batch ${payload.batchIndex} failed (${String(err)}); retrying over HTTP…`);
      const pending = pendingBatchAcks.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        pendingBatchAcks.delete(key);
      }
    }
  }
  await postBridgeWithRetry("/plugin/batch", payload);
}

function pauseScanForBridgeFailure(detail: string): void {
  statusEl.textContent = `Scan paused — Local Bridge unreachable. ${detail}`;
  appendLog(detail);
  parent.postMessage({ pluginMessage: { type: "ui_pause_scan" } }, "*");
  btnResume.disabled = false;
  setConnectedState(false, "Bridge offline");
}

// ---- UI Buttons ----

btnConnect.onclick = () => {
  reconnectAttempts = 0;
  connectBridge();
};

btnHide.onclick = () => {
  parent.postMessage({ pluginMessage: { type: "ui_hide" } }, "*");
};

btnScan.onclick = async () => {
  if (!docInfo) return;
  const mode = modeSelect.value as "full" | "incremental" | "selection";
  const batchSize = Math.max(10, Number(batchInput.value) || 100);
  statusEl.textContent = `Starting ${mode} scan…`;
  progressBar.value = 0;

  try {
    // Bridge dispatches start_scan to the plugin; do not also post ui_start_scan.
    const res = (await postBridge("/jobs/scan", {
      docId: docInfo.docId,
      mode,
      batchSize,
      waitForPluginAck: true,
    })) as { job: { jobId: string } };
    appendLog(`Queued job ${res.job.jobId} via Bridge`);
  } catch {
    const localJobId = `local_${Date.now()}`;
    appendLog(`Bridge offline — running local crawler job ${localJobId}`);
    parent.postMessage(
      {
        pluginMessage: {
          type: "ui_start_scan",
          jobId: localJobId,
          mode,
          batchSize,
        },
      },
      "*",
    );
  }
};

btnPause.onclick = () => {
  parent.postMessage({ pluginMessage: { type: "ui_pause_scan" } }, "*");
  appendLog("Pause requested…");
};

btnResume.onclick = () => {
  parent.postMessage(
    { pluginMessage: { type: "ui_resume_scan", checkpoint: lastCheckpoint } },
    "*",
  );
  appendLog("Resume requested…");
};

btnCancel.onclick = () => {
  parent.postMessage({ pluginMessage: { type: "ui_cancel_scan" } }, "*");
  appendLog("Cancel requested…");
};

// ---- Messages from Sandbox code.ts ----

onmessage = async (e: MessageEvent) => {
  const msg = (e.data as { pluginMessage?: Record<string, unknown> }).pluginMessage;
  if (!msg) return;

  const type = String(msg.type ?? "");

  if (type === "init") {
    docInfo = {
      docId: String(msg.docId),
      docName: String(msg.docName),
      editorType: msg.editorType ? String(msg.editorType) : undefined,
      pluginVersion: String(msg.pluginVersion ?? "0.2.0"),
      savedCheckpoint: (msg.savedCheckpoint as CrawlCheckpoint | null) ?? null,
    };
    lastCheckpoint = docInfo.savedCheckpoint ?? null;
    docTitle.textContent = `${docInfo.docName} (${String(msg.pageCount)} pages)`;
    statusEl.textContent = lastCheckpoint
      ? `Ready. Resumable checkpoint found (${lastCheckpoint.processedNodes} nodes).`
      : "Ready to scan full document or connect to AI agents via Local Bridge.";
    if (lastCheckpoint) btnResume.disabled = false;
    connectBridge();
    return;
  }

  if (type === "command_response") {
    const resp = msg.response as BridgeCommandResponse;
    // Encode raw Uint8Array PNG asset bytes into base64 inside UI before sending over WS/HTTP
    if (resp.ok && resp.data && typeof resp.data === "object" && "bytes" in resp.data) {
      const d = resp.data as { bytes: Uint8Array; [k: string]: unknown };
      const u8 = d.bytes instanceof Uint8Array ? d.bytes : new Uint8Array(d.bytes);
      resp.data = { ...d, bytes: undefined, bytesBase64: uint8ToBase64(u8) };
    }
    await sendToBridgeWsOrHttp(
      { kind: "command_response", response: resp },
      "/plugin/command-response",
      resp,
    ).catch((err) => appendLog(`Failed sending command_response: ${String(err)}`));
    return;
  }

  if (type === "bridge_design_system") {
    const payload = msg.payload as DesignSystemPayload;
    const uploadKey = String(msg.uploadKey ?? `design_system:${payload.docId}`);
    appendLog(
      `Design system: ${payload.styles.length} styles, ${payload.variables.length} variables`,
    );
    await enqueueUpload(async () => {
      try {
        await sendToBridgeWsOrHttp(
          { kind: "design_system", payload },
          "/plugin/design-system",
          payload,
        );
        parent.postMessage({ pluginMessage: { type: "ui_upload_result", uploadKey, ok: true } }, "*");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        appendLog(`Failed sending design system: ${detail}`);
        parent.postMessage(
          { pluginMessage: { type: "ui_upload_result", uploadKey, ok: false, error: detail } },
          "*",
        );
      }
    });
    return;
  }

  if (type === "bridge_batch") {
    const payload = msg.payload as CrawlBatchPayload;
    const uploadKey = String(msg.uploadKey ?? `batch:${payload.jobId}:${payload.batchIndex}`);
    if (payload.checkpoint) lastCheckpoint = payload.checkpoint;
    await enqueueUpload(async () => {
      try {
        await uploadBatch(payload);
        parent.postMessage({ pluginMessage: { type: "ui_upload_result", uploadKey, ok: true } }, "*");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        appendLog(`Batch ${payload.batchIndex} upload error: ${detail}`);
        pauseScanForBridgeFailure(detail);
        parent.postMessage(
          { pluginMessage: { type: "ui_upload_result", uploadKey, ok: false, error: detail } },
          "*",
        );
      }
    });
    return;
  }

  if (type === "scan_progress") {
    const info = msg.info as {
      processedNodes: number;
      processedPages: number;
      totalPages: number;
      currentPageName: string;
    };
    const pct = info.totalPages > 0 ? Math.round((info.processedPages / info.totalPages) * 100) : 0;
    progressBar.value = pct;
    statusEl.textContent = `Page ${info.processedPages}/${info.totalPages} (“${info.currentPageName}”) — ${info.processedNodes} nodes`;
    return;
  }

  if (type === "bridge_job_complete") {
    const doc = msg.doc as ExtractedDocument;
    const jobId = String(msg.jobId);
    const uploadKey = String(msg.uploadKey ?? `complete:${jobId}`);
    progressBar.value = 100;
    lastCheckpoint = null;
    statusEl.textContent = `Completed: ${doc.nodeCount} nodes across ${doc.pageCount} pages.`;
    appendLog(`Job ${jobId} complete (${doc.nodeCount} nodes)`);
    await enqueueUpload(async () => {
      try {
        await sendToBridgeWsOrHttp(
          { kind: "job_complete", jobId, docId: doc.docId, doc },
          `/plugin/jobs/${encodeURIComponent(jobId)}/complete`,
          { docId: doc.docId, doc },
        );
        parent.postMessage({ pluginMessage: { type: "ui_upload_result", uploadKey, ok: true } }, "*");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        appendLog(`Complete notify failed: ${detail}`);
        parent.postMessage(
          { pluginMessage: { type: "ui_upload_result", uploadKey, ok: false, error: detail } },
          "*",
        );
      }
    });
    return;
  }

  if (type === "bridge_job_paused") {
    const jobId = String(msg.jobId);
    lastCheckpoint = msg.checkpoint as CrawlCheckpoint;
    btnResume.disabled = false;
    statusEl.textContent = `Paused at ${lastCheckpoint.processedNodes} nodes. Click Resume to continue.`;
    appendLog(`Job ${jobId} paused`);
    await sendToBridgeWsOrHttp(
      { kind: "job_paused", jobId },
      `/plugin/jobs/${encodeURIComponent(jobId)}/paused`,
      { checkpoint: lastCheckpoint },
    ).catch(() => undefined);
    return;
  }

  if (type === "bridge_job_cancelled") {
    const jobId = String(msg.jobId);
    lastCheckpoint = null;
    progressBar.value = 0;
    statusEl.textContent = "Scan cancelled.";
    appendLog(`Job ${jobId} cancelled`);
    await sendToBridgeWsOrHttp(
      { kind: "job_cancelled", jobId },
      `/plugin/jobs/${encodeURIComponent(jobId)}/cancelled`,
      {},
    ).catch(() => undefined);
    return;
  }

  if (type === "bridge_job_error") {
    const jobId = String(msg.jobId);
    const error = String(msg.error);
    statusEl.textContent = `Error: ${error}`;
    appendLog(`Job ${jobId} error: ${error}`);
    await sendToBridgeWsOrHttp(
      { kind: "job_error", jobId, error },
      `/plugin/jobs/${encodeURIComponent(jobId)}/fail`,
      { error },
    ).catch(() => undefined);
    return;
  }

  if (type === "status") {
    statusEl.textContent = String(msg.message);
    return;
  }

  if (type === "error") {
    statusEl.textContent = "⚠ " + String(msg.message);
    appendLog("Error: " + String(msg.message));
    return;
  }

};
