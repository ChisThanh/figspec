# figspec

MCP-only Figma design-context server for AI coding agents.

figspec extracts a complete Figma document through the local Figma Desktop plugin,
stores it in SQLite, and exposes design context through the official MCP SDK.
It does not call the Figma REST API and does not require a Figma personal access token.

## Architecture

```text
AI coding agent
  -> MCP (stdio)
MCP server (@figspec/mcp)
  -> Local Bridge (HTTP + WebSocket)
Figma Desktop plugin (@figspec/plugin)
  -> Figma Plugin API
```

The bridge and plugin are internal transport and extraction components. The only
public command is `figspec mcp`.

## Install

Requirements:

- Node.js 18.17 or newer
- npm
- Figma Desktop

```bash
npm install
npm run build:all
```

## Run

```bash
node packages/cli/dist/cli.js mcp
```

The MCP server starts an embedded local bridge by default. Use
`--no-auto-bridge` when a bridge is already running.

```bash
node packages/cli/dist/cli.js mcp --no-auto-bridge
```

MCP client configuration:

```json
{
  "mcpServers": {
    "figspec": {
      "command": "node",
      "args": ["/ABS/PATH/TO/figspec/packages/cli/dist/cli.js", "mcp"]
    }
  }
}
```

## Figma plugin

Build the plugin:

```bash
npm run build:plugin
```

In Figma Desktop, import `packages/plugin/manifest.json` through
**Plugins -> Development -> Import plugin from manifest...**, then run the
development plugin in the open document.

Click **Hide** to keep the plugin running without its window, and run the plugin
again to show it. Closing the window stops the plugin. If the bridge restarts,
the plugin reconnects by itself.

## MCP tools

The server exposes 35 tools for document, node, design-system, asset, scan,
analysis, and AI design-context queries. It also exposes design-context resources
and the `implement-ui-from-design` prompt.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for implementation details.

## Development

```bash
npm test
npm run build:all
npm run typecheck
```

## License

MIT
