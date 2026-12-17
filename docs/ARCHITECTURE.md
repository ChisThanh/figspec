# FIGSPEC — MCP-only Architecture & Limitations

## Overview

```
AI Agent (Cursor / Claude Desktop / Codex)
  │  MCP (stdio JSON-RPC via @modelcontextprotocol/sdk)
  ▼
MCP Server (@figspec/mcp)
  │  Local HTTP (127.0.0.1:47821)
  ▼
Local Bridge Server (@figspec/bridge) ◄──► Persistent Storage (@figspec/storage)
  │  WebSocket + HTTP fallback                  ├── SQLite (figspec.sqlite)
  ▼                                             ├── Streaming JSON snapshots
Figma Desktop Plugin (@figspec/plugin)          └── Filesystem assets (PNG/SVG)
  │  Figma Plugin API (dynamic-page)
  ▼
Figma Document (all pages, frames, components, variables, styles)
```

## MCP-only Data Path

In zero-token mode:
- No Figma personal access token is required.
- No Figma REST API client is included.
- The public CLI surface contains only `figspec mcp`.
- All extraction happens locally via the Figma Desktop Plugin API (`figma.loadAllPagesAsync()`, `figma.root`, `figma.variables`, `figma.getLocal*StylesAsync()`, `node.exportAsync()`).
- `@figspec/mcp` talks exclusively to the Local Bridge Server (`BridgeClient`), never to the Figma REST API.

## Large Document Processing

1. **Iterative Traversal**: `DocumentCrawler` uses an explicit LIFO stack rather than recursion to prevent call-stack overflows on deeply nested trees.
2. **Event-Loop Yielding**: Yields back to the Figma runtime every 25 nodes so pause/cancel commands and UI updates remain responsive.
3. **Configurable Batching**: Nodes are buffered in configurable batches (default `100`), uploaded incrementally to the Local Bridge, and immediately discarded from plugin memory.
4. **Checkpointing & Resume**: Every flushed batch persists a `CrawlCheckpoint` (`pageOrder`, `currentPageIndex`, `pendingStack`, `processedNodes`) in both SQLite (`jobs` table) and `figma.clientStorage`. Interrupted scans resume without duplicating already-extracted nodes (`visitedIds` + SQLite `ON CONFLICT` upserts).
5. **Streaming Snapshot Export**: `FigspecStorage.exportDocumentSnapshotStream()` reads SQLite rows in cursor chunks (`rowid > lastRowId LIMIT 500`) and writes JSON directly to a file write stream without assembling one giant document object in RAM.
6. **Lazy Image Handling**: During tree traversal, only `imageHash` references are recorded. Raw PNG/SVG binaries are only rendered on demand via `export_node_png`, `export_node_svg`, or `export_page_assets`.

## Known Plugin API Limitations

1. **Font Binaries**: Figma's Plugin API does not expose `.ttf`/`.woff2` font files. `figspec` extracts font family, style, inferred weight, size, line-height, letter-spacing, decoration, and mixed styled segments.
2. **Remote Library Internals**: For components or styles from external team libraries that are not local, `remote: true` and keys/IDs are preserved, while unlinked library internals outside the open document cannot be traversed unless opened in their source file.
3. **Mixed Text/Corner/Stroke Properties**: When a `TextNode` or vector has `figma.mixed` properties, `figspec` records `"MIXED"` and extracts `getStyledTextSegments` (for text) or individual corner/stroke weights where exposed by Plugin API.
4. **Local Draft File Key**: Unsaved/draft files may have `figma.fileKey === undefined`. The plugin generates and persists a stable `figspecDocId` on `figma.root.setPluginData` so multi-session checkpoints and queries remain consistent.
5. **Manifest Network Allowlist**: Figma Desktop enforces `networkAccess.devAllowedDomains` in `packages/plugin/manifest.json` and rejects raw IP literals like `127.0.0.1`. By default `http://localhost:47821` and `ws://localhost:47821` are allowed; if you change the bridge port, update `manifest.json` and rebuild `@figspec/plugin`.

## MCP Contract and AI Context

- The existing MCP tool names and input schemas are preserved. Every tool declares an
  `outputSchema`, returns `structuredContent`, and retains JSON text fallback.
- Tool responses use an envelope (`ok`, `data` or `error`) for structured content. Errors use a
  stable `FIGSPEC_TOOL_ERROR` code and message.
- Read-only, destructive, idempotent, and local-only behavior is represented by MCP tool
  annotations.
- `get_design_context`, `get_page_context`, `get_component_context`, and
  `get_design_system_context` provide compact, paginated AI-oriented views. `depth` is capped at
  20 and context responses include `truncated`, `nextCursor`, and `omittedCount`.
- `detail: "compact"` (the default, built in `packages/mcp/src/compact.ts`) omits default values,
  invisible paints and hidden layers, names variables and styles instead of repeating their
  definitions, and collapses vector-only icons. The response explains this in `format`. When a
  compact node response exceeds 64 KB, the deepest levels are dropped and `returnedDepth` is set.
  `detail: "detailed"` returns every raw field.
- Resource templates expose design, page, and component context by URI. The
  `implement-ui-from-design` prompt directs agents to use structured references and report
  missing or unsupported fields.
