#!/usr/bin/env node
import { parseArgs } from "node:util";
import { startMcpStdioServer } from "@figspec/mcp";

const VERSION = "0.2.0";

const HELP = `figspec ${VERSION} — MCP-only Figma design context server

Usage:
  figspec mcp [options]                 Start the stdio MCP Server for AI agents

Options:
  --bridge <url>     Existing bridge URL (default: http://127.0.0.1:47821)
  --port <n>         Bridge port (default: 47821)
  --data-dir <dir>   Local storage directory (default: ~/.figspec/data)
  --no-auto-bridge   Do not start an embedded bridge when one is unavailable
  --token <token>    Local Bridge token (default: ~/.figspec/bridge-token, created on first run)
  -h, --help         Show this help
  -v, --version      Show version
`;

async function cmdMcp(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      bridge: { type: "string" },
      port: { type: "string" },
      "data-dir": { type: "string" },
      "no-auto-bridge": { type: "boolean", default: false },
      token: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  await startMcpStdioServer({
    bridgeUrl: values.bridge ?? (values.port ? `http://127.0.0.1:${values.port}` : undefined),
    port: values.port ? Number(values.port) : undefined,
    dataDir: values["data-dir"],
    authToken: values.token,
    autoStartBridge: !values["no-auto-bridge"],
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sub = argv[0];

  if (!sub || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP);
    return;
  }
  if (sub === "--version" || sub === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (sub === "mcp") {
    await cmdMcp(argv.slice(1));
    return;
  }

  throw new Error(`Unknown command '${sub}'. Use 'figspec mcp'.`);
}

main().catch((err: unknown) => {
  process.stderr.write(`\nfigspec: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
