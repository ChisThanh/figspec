import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  generateId,
  type BridgeCommand,
  type BridgeCommandResponse,
  type CrawlCheckpoint,
} from "@figspec/core";
import { BridgeClient, FigspecBridgeServer } from "../src/index.js";
import { DocumentCrawler } from "../../plugin/src/crawler.js";
import { createMockFigmaApi } from "../../plugin/test/fixtures/mock-figma.js";

function connectMockPluginWs(
  wsUrl: string,
  docId: string,
  docName: string,
  onCommand: (cmd: BridgeCommand, send: (msg: unknown) => void) => void,
): Promise<{ ws: WebSocket; send: (msg: unknown) => void }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=test-token`);
    const send = (msg: unknown) => ws.send(JSON.stringify(msg));
    ws.on("open", () => {
      send({ kind: "hello", docId, docName, pluginVersion: "0.2.0" });
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as { kind: string; command?: BridgeCommand };
      if (msg.kind === "welcome") {
        resolve({ ws, send });
      } else if (msg.kind === "command" && msg.command) {
        onCommand(msg.command, send);
      }
    });
    ws.on("error", reject);
  });
}

describe("FigspecBridgeServer + BridgeClient", () => {
  it("enforces localhost-only binding", () => {
    expect(() => new FigspecBridgeServer({ host: "0.0.0.0" })).toThrow(/localhost\/loopback/);
  });

  it("persists a real checkpoint before reporting a scan paused", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-bridge-pause-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 500 });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });
    const { api } = createMockFigmaApi({
      fileKey: "pause_doc",
      docName: "Pause Test",
      pages: [
        {
          id: "0:1",
          name: "Page",
          children: Array.from({ length: 200 }, (_, i) => ({
            id: `1:${i + 1}`,
            name: `Node ${i + 1}`,
            type: "FRAME",
            width: 10,
            height: 10,
          })),
        },
      ],
    });
    const crawler = new DocumentCrawler(api);
    const { ws } = await connectMockPluginWs(
      bridge.wsUrl,
      "pause_doc",
      "Pause Test",
      (cmd, send) => {
        const reply = (ok: boolean, data?: unknown) => {
          const response: BridgeCommandResponse = {
            requestId: cmd.requestId,
            responseId: generateId("res"),
            ok,
            data,
            respondedAt: new Date().toISOString(),
          };
          send({ kind: "command_response", response });
        };
        if (cmd.type === "start_scan") {
          const payload = cmd.payload as { jobId: string; batchSize: number };
          reply(true, { accepted: true });
          void crawler.run(
            {
              jobId: payload.jobId,
              mode: "full",
              batchSize: payload.batchSize,
              yieldEvery: 2,
            },
            {
              onBatch: (batch) => send({ kind: "batch", payload: batch }),
              onPaused: (checkpoint) =>
                send({ kind: "job_paused", jobId: payload.jobId, checkpoint }),
            },
          );
        } else if (cmd.type === "pause_scan") {
          void crawler.pauseAndWait().then((checkpoint) => {
            reply(true, { paused: true, checkpoint });
          });
        }
      },
    );

    try {
      const { job } = await client.startScan({
        docId: "pause_doc",
        mode: "full",
        batchSize: 2,
      });
      for (let i = 0; i < 40 && !crawler.isRunning; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(crawler.isRunning).toBe(true);
      const paused = (await client.pauseScan(job.jobId)).job;
      expect(paused.status).toBe("paused");
      expect(paused.checkpoint).toBeDefined();
      expect(paused.checkpoint?.processedNodes).toBeGreaterThan(0);
      const progress = (await client.getScanProgress(job.jobId)).job;
      expect(progress.status).toBe("paused");
      expect(progress.checkpoint?.processedNodes).toBeGreaterThan(0);
    } finally {
      ws.close();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("marks a scan failed when plugin acknowledgement times out", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-bridge-timeout-test-"));
    const bridge = new FigspecBridgeServer({
      port: 0,
      dataDir: tmp,
      commandTimeoutMs: 100,
    });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });
    const { ws } = await connectMockPluginWs(
      bridge.wsUrl,
      "timeout_doc",
      "Timeout Doc",
      () => {
        // intentionally never acknowledge start_scan
      },
    );

    try {
      await expect(
        client.startScan({
          docId: "timeout_doc",
          mode: "full",
          batchSize: 10,
        }),
      ).rejects.toThrow(/timed out/i);

      const jobs = await client.listJobs("timeout_doc");
      expect(jobs.jobs).toHaveLength(1);
      expect(jobs.jobs[0]?.status).toBe("failed");
    } finally {
      ws.close();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("marks persisted running scans paused when the bridge restarts", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-bridge-restart-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 500 });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });
    const { ws } = await connectMockPluginWs(
      bridge.wsUrl,
      "restart_doc",
      "Restart Test",
      (cmd, send) => {
        const response: BridgeCommandResponse = {
          requestId: cmd.requestId,
          responseId: generateId("res"),
          ok: true,
          data: { accepted: true },
          respondedAt: new Date().toISOString(),
        };
        send({ kind: "command_response", response });
      },
    );

    const { job } = await client.startScan({
      docId: "restart_doc",
      mode: "full",
      batchSize: 10,
    });
    expect(job.status).toBe("running");

    ws.close();
    await bridge.stop();

    const restarted = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 500 });
    await restarted.start();
    try {
      const restartedClient = new BridgeClient({ baseUrl: restarted.baseUrl });
      const jobs = await restartedClient.listJobs("restart_doc");
      expect(jobs.jobs).toHaveLength(1);
      expect(jobs.jobs[0]?.status).toBe("paused");
      expect(jobs.jobs[0]?.error).toBe("Interrupted by bridge restart.");
    } finally {
      await restarted.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves incremental job counts when the document contains other pages", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-bridge-incremental-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 500 });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });
    const { api } = createMockFigmaApi({
      fileKey: "incremental_doc",
      docName: "Incremental Test",
      pages: [
        {
          id: "0:1",
          name: "Page 1",
          children: [{ id: "1:1", name: "Existing", type: "FRAME" }],
        },
        {
          id: "0:2",
          name: "Page 2",
          children: [
            { id: "2:1", name: "Target A", type: "FRAME" },
            { id: "2:2", name: "Target B", type: "FRAME" },
          ],
        },
      ],
    });
    const crawler = new DocumentCrawler(api);
    const existingJob = bridge.storage.createJob({
      docId: "incremental_doc",
      mode: "full",
      status: "completed",
    });
    bridge.storage.upsertDocument({
      docId: "incremental_doc",
      name: "Incremental Test",
      rootId: "0:0",
      schemaVersion: "2.0",
      pageCount: 1,
      nodeCount: 1,
      crawledAt: new Date().toISOString(),
    });
    bridge.storage.ingestBatch({
      jobId: existingJob.jobId,
      docId: "incremental_doc",
      batchIndex: 0,
      page: {
        docId: "incremental_doc",
        id: "0:1",
        name: "Page 1",
        index: 0,
        nodeCount: 1,
        frameCount: 1,
        contentHash: "page-1",
      },
      nodes: [
        {
          docId: "incremental_doc",
          id: "1:1",
          pageId: "0:1",
          parentId: null,
          depth: 0,
          orderIndex: 0,
          name: "Existing",
          type: "FRAME",
          visible: true,
          bbox: { x: 0, y: 0, width: 100, height: 40 },
          hasChildren: false,
          childCount: 0,
          contentHash: "existing",
        },
      ],
    });

    const { ws } = await connectMockPluginWs(
      bridge.wsUrl,
      "incremental_doc",
      "Incremental Test",
      (cmd, send) => {
        const reply = (ok: boolean, data?: unknown) => {
          const response: BridgeCommandResponse = {
            requestId: cmd.requestId,
            responseId: generateId("res"),
            ok,
            data,
            respondedAt: new Date().toISOString(),
          };
          send({ kind: "command_response", response });
        };
        if (cmd.type === "start_scan") {
          const payload = cmd.payload as {
            jobId: string;
            mode: "incremental";
            batchSize: number;
            pageNames: string[];
          };
          reply(true, { accepted: true });
          void crawler.run(
            {
              jobId: payload.jobId,
              mode: payload.mode,
              batchSize: payload.batchSize,
              pageNames: payload.pageNames,
            },
            {
              onBatch: (batch) => send({ kind: "batch", payload: batch }),
              onComplete: (doc) =>
                send({ kind: "job_complete", jobId: payload.jobId, docId: doc.docId, doc }),
            },
          );
        }
      },
    );

    try {
      const { job } = await client.startScan({
        docId: "incremental_doc",
        mode: "incremental",
        batchSize: 10,
        pageNames: ["Page 2"],
      });
      let final = job;
      for (let i = 0; i < 40; i++) {
        final = (await client.getScanProgress(job.jobId)).job;
        if (final.status === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(final.status).toBe("completed");
      expect(final.processedNodes).toBe(2);
      expect(final.totalNodes).toBe(2);
      expect(final.processedPages).toBe(1);
      expect(final.totalPages).toBe(1);
    } finally {
      ws.close();
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("coordinates full scan, pause/resume checkpointing, asset export, and request timeouts", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-bridge-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 500 });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });

    const { api } = createMockFigmaApi({
      fileKey: "bridge_doc_1",
      docName: "Bridge Test Doc",
      pages: [
        {
          id: "0:1",
          name: "Main",
          children: Array.from({ length: 12 }, (_, i) => ({
            id: `1:${i + 1}`,
            name: `Card ${i + 1}`,
            type: "FRAME",
            width: 200,
            height: 120,
          })),
        },
      ],
    });
    const crawler = new DocumentCrawler(api);

    let assetCalls = 0;

    const { ws } = await connectMockPluginWs(bridge.wsUrl, "bridge_doc_1", "Bridge Test Doc", (cmd, send) => {
      const reply = (ok: boolean, data?: unknown, error?: string) => {
        const response: BridgeCommandResponse = {
          requestId: cmd.requestId,
          responseId: generateId("res"),
          ok,
          data,
          error,
          respondedAt: new Date().toISOString(),
        };
        send({ kind: "command_response", response });
      };

      if (cmd.type === "start_scan") {
        const p = cmd.payload as { jobId: string; mode: "full"; batchSize: number };
        reply(true, { accepted: true });
        void crawler.run(
          { jobId: p.jobId, mode: p.mode, batchSize: p.batchSize, yieldEvery: 2 },
          {
            onBatch: (payload) => send({ kind: "batch", payload }),
            onComplete: (doc) => send({ kind: "job_complete", jobId: p.jobId, docId: doc.docId, doc }),
            onPaused: () => send({ kind: "job_paused", jobId: p.jobId }),
          },
        );
      } else if (cmd.type === "pause_scan") {
        crawler.pause();
        reply(true, { pausing: true });
      } else if (cmd.type === "resume_scan") {
        const p = cmd.payload as { jobId: string; batchSize: number; checkpoint: CrawlCheckpoint };
        reply(true, { resumed: true });
        void crawler.run(
          {
            jobId: p.jobId,
            mode: "full",
            batchSize: p.batchSize,
            yieldEvery: 2,
            resumeCheckpoint: p.checkpoint,
          },
          {
            onBatch: (payload) => send({ kind: "batch", payload }),
            onComplete: (doc) => send({ kind: "job_complete", jobId: p.jobId, docId: doc.docId, doc }),
          },
        );
      } else if (cmd.type === "export_asset") {
        assetCalls += 1;
        const p = cmd.payload as { format: "PNG" | "SVG" };
        if (p.format === "SVG") {
          reply(true, { svg: "<svg><rect width='10' height='10'/></svg>", width: 10, height: 10 });
        } else {
          reply(true, {
            bytesBase64: Buffer.from("fake-png-bytes").toString("base64"),
            width: 200,
            height: 120,
          });
        }
      }
    });

    try {
      const health = await client.health();
      expect(health.ok).toBe(true);
      expect(health.sessions).toHaveLength(1);

      const { job } = await client.startScan({ docId: "bridge_doc_1", mode: "full", batchSize: 4 });
      // Wait for completion
      let finalJob = job;
      for (let i = 0; i < 40; i++) {
        finalJob = (await client.getScanProgress(job.jobId)).job;
        if (finalJob.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalJob.status).toBe("completed");
      expect(finalJob.processedNodes).toBe(12);

      // Asset export hits plugin once, then serves from local storage cache
      const png1 = await client.exportNodeAsset("bridge_doc_1", { nodeId: "1:1", format: "PNG" });
      const png2 = await client.exportNodeAsset("bridge_doc_1", { nodeId: "1:1", format: "PNG" });
      expect(png1.asset.filePath).toBe(png2.asset.filePath);
      expect(assetCalls).toBe(1);

      // Snapshot export
      const snap = await client.exportFullDocument("bridge_doc_1");
      expect(snap.nodeCount).toBe(12);

      const disconnected = new Promise<void>((resolveDisc) => {
        bridge.once("session_disconnected", () => resolveDisc());
      });
      ws.close();
      await disconnected;

      // After WS disconnect, no session remains -> throws clear error immediately
      await expect(
        client.exportNodeAsset("bridge_doc_1", { nodeId: "1:2", format: "SVG" }),
      ).rejects.toThrow(/no Figma Desktop plugin connected/i);

      // Test command timeout when a connected plugin does not respond
      const silent = await connectMockPluginWs(
        bridge.wsUrl,
        "bridge_doc_silent",
        "Silent Doc",
        () => {
          // intentionally never reply
        },
      );
      await expect(
        client.exportNodeAsset("bridge_doc_silent", { nodeId: "1:2", format: "SVG" }),
      ).rejects.toThrow(/timed out/i);
      silent.ws.close();
    } finally {
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }

    await expect(client.health()).rejects.toThrow(/Cannot connect to Local Bridge.*restart figspec/);
  });

  it("caches main frames after a scan and serves them once Figma is closed", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "figspec-preview-test-"));
    const bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp, commandTimeoutMs: 1000 });
    await bridge.start();
    const client = new BridgeClient({ baseUrl: bridge.baseUrl });
    const frame = (id: string) => ({ id, name: id, type: "FRAME", width: 300, height: 300 });
    const { api } = createMockFigmaApi({
      fileKey: "preview_doc",
      docName: "Preview",
      pages: [{ id: "0:1", name: "Main", children: [frame("1:1"), frame("1:2"), frame("1:3")] }],
    });
    const scales: Array<[string, number]> = [];
    const { ws } = await connectMockPluginWs(bridge.wsUrl, "preview_doc", "Preview", (cmd, send) => {
      const reply = (data: unknown) =>
        send({
          kind: "command_response",
          response: {
            requestId: cmd.requestId,
            responseId: "r",
            ok: true,
            data,
            respondedAt: new Date().toISOString(),
          },
        });
      if (cmd.type === "start_scan") {
        const { jobId } = cmd.payload as { jobId: string };
        reply({});
        void new DocumentCrawler(api).run(
          { jobId, mode: "full" },
          {
            onBatch: (payload) => send({ kind: "batch", payload }),
            onComplete: (doc) => send({ kind: "job_complete", jobId, docId: doc.docId, doc }),
          },
        );
      } else if (cmd.type === "export_asset") {
        const { nodeId, scale } = cmd.payload as { nodeId: string; scale: number };
        scales.push([nodeId, scale]);
        // Report a capped size: the cache must not re-render forever because of it.
        reply({ bytesBase64: Buffer.from("png").toString("base64"), width: 300, height: 300 });
      }
    });

    const scan = async (previewLimit: number) => {
      const done = new Promise((resolve) => bridge.once("previews_completed", resolve));
      const { job } = await client.startScan({ docId: "preview_doc", previewLimit });
      await done;
      return (await client.getScanProgress(job.jobId)).previews;
    };

    try {
      expect(await scan(2)).toEqual({
        status: "completed", total: 2, exported: 2, failed: 0, skipped: 1,
      });
      expect(scales).toEqual([["1:1", 1], ["1:2", 1]]);

      // An explicit 2x export upgrades the preview once, and the next scan keeps that scale.
      await client.exportNodeAsset("preview_doc", { nodeId: "1:1", format: "PNG" });
      await client.exportNodeAsset("preview_doc", { nodeId: "1:1", format: "PNG" });
      expect(scales.slice(2)).toEqual([["1:1", 2]]);
      await scan(2);
      expect(scales.slice(3)).toEqual([["1:1", 2], ["1:2", 1]]);

      const disconnected = new Promise((resolve) => bridge.once("session_disconnected", resolve));
      ws.close();
      await disconnected;
      const { asset } = await client.exportNodeAsset("preview_doc", { nodeId: "1:2", format: "PNG" });
      expect(asset.scale).toBe(1);
    } finally {
      await bridge.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
