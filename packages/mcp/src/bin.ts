#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeClient, FigspecBridgeServer } from "@figspec/bridge";
import { createFigspecMcpServer } from "./server.js";

export interface StartMcpStdioOptions {
  bridgeUrl?: string;
  authToken?: string;
  autoStartBridge?: boolean;
  port?: number;
  dataDir?: string;
}

export async function startMcpStdioServer(options: StartMcpStdioOptions = {}): Promise<void> {
  const client = new BridgeClient({
    baseUrl: options.bridgeUrl,
    authToken: options.authToken,
  });

  let embeddedBridge: FigspecBridgeServer | null = null;
  const shouldAutoBridge =
    options.autoStartBridge ?? process.env.FIGSPEC_NO_AUTO_BRIDGE !== "1";

  if (shouldAutoBridge) {
    try {
      await client.health();
      process.stderr.write(`[figspec-mcp] Connected to existing Local Bridge at ${client.baseUrl}\n`);
    } catch {
      embeddedBridge = new FigspecBridgeServer({
        port: options.port,
        dataDir: options.dataDir,
        authToken: options.authToken,
      });
      const started = await embeddedBridge.start();
      process.stderr.write(
        `[figspec-mcp] Started embedded Local Bridge at ${started.baseUrl} (data: ${embeddedBridge.storage.dataDir})\n`,
      );
    }
  }

  const { server } = createFigspecMcpServer({
    bridgeClient: embeddedBridge
      ? new BridgeClient({ baseUrl: embeddedBridge.baseUrl, authToken: options.authToken })
      : client,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[figspec-mcp] MCP server listening on stdio (zero-token local bridge mode)\n");

  const shutdown = async () => {
    await server.close().catch(() => undefined);
    if (embeddedBridge) {
      await embeddedBridge.stop().catch(() => undefined);
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// Run when executed directly as binary
const isDirect =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (process.argv[1].endsWith("/bin.js") || process.argv[1].endsWith("/bin.ts"));

if (isDirect) {
  startMcpStdioServer().catch((err) => {
    process.stderr.write(`[figspec-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
