import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { BridgeClient, BridgeSupervisor } from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function setup(count: number, watchIntervalMs = 50) {
  const dataDir = mkdtempSync(join(os.tmpdir(), "figspec-supervisor-test-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const baseUrl = `http://127.0.0.1:${await freePort()}`;
  return Array.from({ length: count }, () => {
    const client = new BridgeClient({ baseUrl });
    const supervisor = new BridgeSupervisor({ client, dataDir, watchIntervalMs });
    cleanups.push(() => supervisor.stop());
    return { client, supervisor };
  });
}

describe("BridgeSupervisor", () => {
  it("lets exactly one of several simultaneous sessions own the bridge", async () => {
    const sessions = await setup(4);
    await Promise.all(sessions.map((s) => s.supervisor.ensure()));
    expect(sessions.filter((s) => s.supervisor.ownsBridge)).toHaveLength(1);
    await Promise.all(sessions.map((s) => s.client.listDocuments()));
  });

  it("restarts the bridge and retries when a tool call finds it gone", async () => {
    const [first, second] = await setup(2);
    await first!.supervisor.ensure();
    await second!.supervisor.ensure();
    expect(second!.supervisor.ownsBridge).toBe(false);

    await first!.supervisor.stop();
    expect(await second!.client.listDocuments()).toEqual({ documents: [] });
    expect(second!.supervisor.ownsBridge).toBe(true);
  });

  it("takes over without waiting for a tool call", async () => {
    const [first, ...others] = await setup(3);
    await first!.supervisor.ensure();
    for (const s of others) {
      await s.supervisor.ensure();
      s.supervisor.watch();
    }
    await first!.supervisor.stop();
    await vi.waitFor(() =>
      expect(others.filter((s) => s.supervisor.ownsBridge)).toHaveLength(1),
    );
  });

  it("does not repeat an action whose connection dropped midway", async () => {
    const [session] = await setup(1);
    const seen: string[] = [];
    const port = Number(new URL(session!.client.baseUrl).port);
    const flaky = createServer((req) => {
      seen.push(req.url!);
      req.socket.destroy();
      flaky.close();
    });
    await new Promise<void>((resolve) => flaky.listen(port, "127.0.0.1", resolve));

    await expect(session!.client.startScan({})).rejects.toThrow(/dropped during POST \/jobs\/scan/);
    expect(seen).toEqual(["/jobs/scan"]);
    expect(session!.supervisor.ownsBridge).toBe(true);
  });
});
