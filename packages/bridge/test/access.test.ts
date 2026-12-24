import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import os from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { FigspecBridgeServer, resolveBridgeToken } from "../src/index.js";

let tmp: string;
let bridge: FigspecBridgeServer;

beforeEach(async () => {
  tmp = mkdtempSync(join(os.tmpdir(), "figspec-access-test-"));
  bridge = new FigspecBridgeServer({ port: 0, dataDir: tmp });
  await bridge.start();
});

afterEach(async () => {
  await bridge.stop();
  rmSync(tmp, { recursive: true, force: true });
});

function send(headers: Record<string, string>, path = "/documents", method = "GET") {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: bridge.port, path, method, headers },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
}

function wsOutcome(url: string, origin?: string): Promise<"open" | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin ? { origin } : {});
    ws.on("open", () => {
      ws.close();
      resolve("open");
    });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!));
    ws.on("error", reject);
  });
}

const auth = { Authorization: "Bearer test-token" };

describe("bridge access control", () => {
  it("requires the token on every endpoint", async () => {
    for (const path of ["/documents", "/health", "/ping", "/events"]) {
      expect((await send({}, path)).status).toBe(401);
      expect((await send({ Authorization: "Bearer wrong" }, path)).status).toBe(401);
    }
    expect((await send(auth)).status).toBe(200);
    // Only a WebSocket handshake may carry the token in the URL.
    expect((await send({}, "/documents?token=test-token")).status).toBe(401);
  });

  it("rejects web pages even when they know the token", async () => {
    const res = await send({ ...auth, Origin: "https://example.com" });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const preflight = await send({ Origin: "https://example.com" }, "/documents", "OPTIONS");
    expect(preflight.status).toBe(403);
  });

  it("accepts the Figma plugin origin with a token", async () => {
    const preflight = await send({ Origin: "null" }, "/plugin/register", "OPTIONS");
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("null");
    expect(preflight.headers["access-control-allow-headers"]).toContain("Authorization");
    expect((await send({ ...auth, Origin: "null" })).status).toBe(200);
    expect((await send({ Origin: "null" })).status).toBe(401);
  });

  it("rejects DNS rebinding hosts", async () => {
    expect((await send({ ...auth, Host: "evil.example:47821" })).status).toBe(403);
    expect((await send({ ...auth, Host: "localhost:47821" })).status).toBe(200);
  });

  it("guards the WebSocket handshake", async () => {
    const good = `${bridge.wsUrl}?token=test-token`;
    expect(await wsOutcome(bridge.wsUrl)).toBe(401);
    expect(await wsOutcome(good, "https://example.com")).toBe(403);
    expect(await wsOutcome(good, "null")).toBe("open");
  });
});

describe("bridge token file", () => {
  it("creates one private token and reuses it", () => {
    const file = join(tmp, "nested", "bridge-token");
    vi.stubEnv("FIGSPEC_BRIDGE_TOKEN", "");
    vi.stubEnv("FIGSPEC_TOKEN_FILE", file);
    try {
      const token = resolveBridgeToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(file, "utf8").trim()).toBe(token);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(resolveBridgeToken()).toBe(token);
      expect(resolveBridgeToken("explicit")).toBe("explicit");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
