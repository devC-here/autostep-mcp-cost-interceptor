# `track1-direct-cash/autostep-mcp-cost-interceptor/src` — Interceptor Source Modules

## Purpose & Role

Core transparent stdio JSON-RPC proxy, middleware wrapper, token/flat-fee pricing, SQLite/JSONL store, ROI card renderer, mock MCP server, and demo runner.

## Core Files & Key Symbols

| File | Size | Lines | Key Symbols / Summary |
| :--- | ---: | ---: | :--- |
| `demo.mjs` | 11.1 KB | 311 | Funcs: `sleep`, `createRpcClient`, `runProxyWorkflows`, `runMiddlewareWorkflows`, `main` |
| `interceptor.mjs` | 8.8 KB | 284 | Programmatic MCP `tools/call` interceptor middleware and shared telemetry · Exports: `extractErrorCode`, `createInterceptor` |
| `mock-mcp-server.mjs` | 8.8 KB | 294 | Funcs: `sleep`, `send`, `buildOversizedText`, `handleToolCall`, `processLine` |
| `pricing.mjs` | 8.2 KB | 242 | Configurable per-model and per-tool pricing table plus deterministic token · Exports: `roundUsd`, `estimateTokens`, `extractTokenUsage`, `createPricingTable`, `DEFAULT_MODEL_NAME`, `DEFAULT_MODEL_RATES`, `DEFAULT_TOOL_RATES` |
| `proxy.mjs` | 9.5 KB | 334 | Exports: `startStdioProxy`, `parseProxyArgs` |
| `report.mjs` | 35.5 KB | 963 | Exports: `percentile`, `escapeHtml`, `generateReport`, `renderMarkdown`, `renderHtml`, `writeReportFiles` |
| `store.mjs` | 11.0 KB | 349 | Local persistence adapter for MCP tool-call telemetry. · Exports: `normalizeEvent`, `openStore`, `EVENT_FIELDS` |

## Governing `AGENTS.md` Rules

- See [`../../../AGENTS.md`](../../../AGENTS.md).
