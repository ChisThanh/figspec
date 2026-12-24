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

Only one MCP session serves the bridge at a time. When that session closes, another
running session takes over within a few seconds and the Figma plugin reconnects by itself.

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

## Bridge access

The bridge listens on localhost only, requires a token on every request, and rejects
requests from web pages. The token is created on first use in `~/.figspec/bridge-token`
and embedded in the plugin by `npm run build:plugin`. After deleting or changing the
token, rebuild the plugin, reopen it in Figma, and restart your AI clients.

Set `FIGSPEC_BRIDGE_TOKEN` or `--token` to use your own token (set the variable when
building the plugin too), or `FIGSPEC_TOKEN_FILE` to move the token file.

## MCP tools

The server exposes 36 tools for document, node, design-system, asset, scan,
analysis, and AI design-context queries. It also exposes design-context resources
and the `implement-ui-from-design` prompt.

- `search_nodes`, `find_nodes_by_type`, `find_nodes_by_name`, and `get_all_frames` return
  ID, name, type, text, and position. Pass `detail: "detailed"` for all properties.
- `get_frame_text` lists the text of a frame or page without layout data.
- Context and search results include `scan.scannedAt`, with a `scan.notice` when the data
  is 3 or more days old. figspec cannot detect whether the Figma file changed since.
- After a scan, up to 200 main frames are cached as 1x PNGs in the background, so
  `export_node_png` works for them without Figma. Change this with `previewLimit`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for implementation details.

## Development

```bash
npm test
npm run build:all
npm run typecheck
```

## License

MIT
