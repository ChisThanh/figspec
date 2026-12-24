#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeClient, BridgeSupervisor } from "@figspec/bridge";
import { createFigspecMcpServer } from "./server.js";

export interface StartMcpStdioOptions {
  bridgeUrl?: string;
  authToken?: string;
  autoStartBridge?: boolean;
  port?: number;
  dataDir?: string;
}

export async function startMcpStdioServer(options: StartMcpStdioOptions = {}): Promise<void> {
  const log = (message: string) => process.stderr.write(`[figspec-mcp] ${message}\n`);
  const client = new BridgeClient({
    baseUrl: options.bridgeUrl ?? (options.port ? `http://127.0.0.1:${options.port}` : undefined),
    authToken: options.authToken,
  });

  let supervisor: BridgeSupervisor | null = null;
  const shouldAutoBridge =
    options.autoStartBridge ?? process.env.FIGSPEC_NO_AUTO_BRIDGE !== "1";

  if (shouldAutoBridge) {
    supervisor = new BridgeSupervisor({ client, dataDir: options.dataDir, log });
    await supervisor.ensure();
    if (!supervisor.ownsBridge) log(`Connected to existing Local Bridge at ${client.baseUrl}`);
    supervisor.watch();
  }

  const { server } = createFigspecMcpServer({ bridgeClient: client });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[figspec-mcp] MCP server listening on stdio (zero-token local bridge mode)\n");

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => undefined);
    await supervisor?.stop().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // The client went away without a signal: do not linger as an orphan that holds the port.
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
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
