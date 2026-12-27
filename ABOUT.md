---
project_id: "autostep-mcp-cost-interceptor"
name: "Autostep MCP Cost Interceptor"
folder: "BROWSER/BROWSER-AUTO/track1-direct-cash/autostep-mcp-cost-interceptor"
category: "mcp-developer-tool"
tags:
  - mcp
  - unit-economics
  - sqlite
  - postgres
  - zero-deps
status: "live-public-repo"
priority: "high"
tech_stack:
  - Node.js >=22.5 ESM
  - node:sqlite
  - PostgreSQL 15+
git_repo: true
git_remote: "git@github.com:devC-here/autostep-mcp-cost-interceptor.git"
related_or_duplicate_of: "Public repo https://github.com/devC-here/autostep-mcp-cost-interceptor (commit c4ead24)"
entrypoints:
  - "src/proxy.mjs"
  - "src/interceptor.mjs"
  - "src/demo.mjs"
  - "test/interceptor.test.mjs"
ports: []
last_modified: "2026-12-27"
---

# `autostep-mcp-cost-interceptor` — MCP Unit-Economics Interceptor

## Overview & Goal

Zero-dependency Node.js (`>=22.5`, verified on `v26.7.0`) stdio JSON-RPC proxy + programmatic middleware recording MCP `tools/call` telemetry into `node:sqlite` (with JSONL fallback) and generating JSON/Markdown/HTML Workflow P&L ROI cards. Git: `main` @ `c4ead24`.

## Key Subfolders

| Subfolder | Role | Child Map |
| :--- | :--- | :--- |
| `src/` | 7 zero-dep ESM modules (`proxy`, `interceptor`, `pricing`, `store`, `report`, `mock-mcp-server`, `demo`) | [`src/ABOUT.md`](src/ABOUT.md) |
| `examples/` | Generated sample ROI cards (`.html`, `.json`, `.md`) | [`examples/ABOUT.md`](examples/ABOUT.md) |
| `test/` | 14 `node --test` unit/E2E/XSS/retry-waste tests | [`test/ABOUT.md`](test/ABOUT.md) |

## Core Files & Key Symbols

| File | Size | Lines | Key Symbols / Summary |
| :--- | ---: | ---: | :--- |
| `.gitignore` | 123 B | 14 | 14 lines |
| `LICENSE` | 1.0 KB | 21 | 21 lines |
| `README.md` | 6.9 KB | 135 | H1: Autostep MCP Cost Interceptor · Sections: Architecture; 60-Second Quickstart; Sample ROI Card Output; PostgreSQL Drop-In Integration |
| `package.json` | 925 B | 36 | pkg `autostep-mcp-cost-interceptor@0.1.0` · scripts: `demo`, `proxy`, `report`, `test` |
| `postgres_schema.sql` | 11.6 KB | 291 | Tables: `mcp_tool_calls`, `mcp_pricing_overrides` |

## Run / Test

```powershell
cd "d:\PROJECT\BROWSER\BROWSER-AUTO\track1-direct-cash\autostep-mcp-cost-interceptor"; npm test; npm run demo
```
