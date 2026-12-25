# Autostep MCP Cost Interceptor

Zero-dependency **MCP tool-call unit-economics interceptor** and **Workflow P&L / Bottleneck ROI Card** generator built for **Autostep (YC P26)** ("P&L for knowledge work").

Runs natively on Node.js (`>=22.5`, verified on `v26.7.0`) using ESM + built-in `node:sqlite` (with automatic atomic JSONL fallback) and **zero external runtime dependencies**.

## Architecture

```mermaid
flowchart LR
    C["MCP Client / Agent"] --> P["src/proxy.mjs (stdio JSON-RPC 2.0)"]
    P -- "untouched messages" --> S["Any Child MCP Server"]
    A["Programmatic Agent SDK"] --> M["src/interceptor.mjs (middleware)"]
    P -- "tools/call telemetry" --> DB[("src/store.mjs\nSQLite / JSONL")]
    M -- "tools/call telemetry" --> DB
    PR["src/pricing.mjs\nmodel + flat tool rates"] --> P
    PR --> M
    DB --> R["src/report.mjs\nJSON · Markdown · HTML"]
    DB -. "drop-in parity" .-> PG[("postgres_schema.sql\nPostgreSQL 15+")]
```

| File | Responsibility |
| --- | --- |
| `src/pricing.mjs` | Configurable per-model token rates (`inputPer1MTokens`, `outputPer1MTokens`), per-tool flat API fees (`flatUsd`), server-qualified overrides (`server:tool`), fallback defaults, and token usage extractor (`usage` metadata or content-length estimate). |
| `src/store.mjs` | Canonical event persistence using `node:sqlite` (`DatabaseSync`, WAL mode) with automatic atomic pure-JSONL fallback. Stores `call_id`, `workflow_id`, `tool_name`, `server_name`, `model`, `latency_ms`, `input_tokens`, `output_tokens`, `estimated_cost_usd`, `status`, `error_code`, `retry_of_call_id`, `timestamp`. |
| `src/interceptor.mjs` | Programmatic `wrapToolHandler()` and `wrapToolsCallDispatcher()` middleware preserving input arguments, return object identity, and thrown error instances untouched. Captures JS exceptions, MCP `isError: true`, JSON-RPC errors, and retry chains. |
| `src/proxy.mjs` | Transparent stdio JSON-RPC 2.0 CLI proxy forwarding `initialize`, `tools/list`, `ping`, notifications, and raw wire payloads untouched while logging `tools/call` telemetry and orphaned calls on child exit. |
| `src/report.mjs` | Generates Workflow P&L / Bottleneck ROI Cards as JSON, GitHub-flavored Markdown, and self-contained offline HTML (inline SVG + CSS bars, zero external URLs/CDNs, strict XSS escaping). |
| `src/mock-mcp-server.mjs` | Deterministic stdio MCP server simulating CRM enrichment, OCR, warehouse SQL, web search rate limits, oversized RAG responses, and protocol errors. |
| `src/demo.mjs` | End-to-end demo running live workflows through both `proxy.mjs` and `interceptor.mjs`, writing `examples/sample-roi-card.{json,md,html}`. |
| `postgres_schema.sql` | Production PostgreSQL 15+ schema with deferred self-referencing retry FK, pricing override table, targeted partial indexes, and views (`v_workflow_pnl`, `v_tool_cost_drivers`, `v_retry_chains`, `v_bottlenecks`). |
| `test/interceptor.test.mjs` | 14 `node --test` unit, integration, proxy E2E, SQLite/JSONL, retry-waste math, XSS escaping, and CLI smoke tests. |

## 60-Second Quickstart

```bash
# 1. Run the deterministic demo (live stdio proxy + middleware -> examples/sample-roi-card.{json,md,html})
npm run demo

# 2. Run the full test suite (14 tests, zero external deps)
npm test

# 3. Wrap any existing stdio MCP server transparently
node src/proxy.mjs \
  --store ./tmp/traces.sqlite \
  --server enterprise-mcp \
  --workflow billing-reconcile \
  -- node /path/to/your-mcp-server.mjs

# 4. Generate ROI cards from captured traces
node src/report.mjs \
  --store ./tmp/traces.sqlite \
  --out-dir ./tmp/reports \
  --format json,md,html
```

Drop-in MCP client config example (`mcpServers`):

```json
{
  "mcpServers": {
    "enterprise-tools": {
      "command": "node",
      "args": [
        "/path/to/autostep-mcp-cost-interceptor/src/proxy.mjs",
        "--store", "/path/to/traces.sqlite",
        "--server", "enterprise-tools",
        "--workflow", "lead-enrichment",
        "--",
        "node", "/path/to/your-mcp-server.mjs"
      ]
    }
  }
}
```

### Programmatic Middleware Usage

```js
import { createInterceptor } from './src/interceptor.mjs';
import { createPricingTable } from './src/pricing.mjs';
import { openStore } from './src/store.mjs';

const store = await openStore({ filePath: './tmp/traces.sqlite', backend: 'auto' });
const pricing = createPricingTable({
  tools: { crm_enrich_company: { flatUsd: 0.08, model: 'claude-haiku-4' } },
});
const interceptor = createInterceptor({ store, pricing, serverName: 'crm-mcp', workflowId: 'lead-enrich' });

const enrichCompany = interceptor.wrapToolHandler('crm_enrich_company', myRealHandler);
const result = await enrichCompany({ domain: 'acme.example' }, { callId: 'c1' });
```

Propagate retry chains across middleware or proxy calls by passing `_meta.call_id` and `_meta.retry_of_call_id` (or `{ callId, retryOfCallId }` context options).

## Sample ROI Card Output

Measured end-to-end by `npm run demo` (14 live stdio proxy calls + 9 programmatic middleware calls, full artifact in [`examples/sample-roi-card.md`](./examples/sample-roi-card.md) and [`examples/sample-roi-card.html`](./examples/sample-roi-card.html)):

| Workflow | Calls | Error Rate | Spend | Share | Retry Waste | Avg Out Tok | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `exec-research-brief` | 4 | 25.0% | $0.4679 | 45.0% | $0.0004 | 824 | 144.1 ms |
| `lead-enrichment-pipeline` | 8 | 25.0% | $0.2552 | 24.5% | $0.0100 | 575 | 61.9 ms |
| `compliance-doc-audit` | 6 | 33.3% | $0.2323 | 22.3% | $0.0402 | 1,370 | 214.3 ms |
| `support-ticket-triage` | 5 | 0.0% | $0.0849 | 8.2% | $0.0000 | 788 | 42.7 ms |

- **Total Calls:** 23 (18 ok / 5 error, 21.7% error rate)
- **Total Spend:** `$1.0404` (`22,998` input / `20,056` output tokens)
- **Retry Waste:** `$0.0507` (4 retry attempts)
- **Latency P95:** `195.0 ms` (p50 `44.8 ms`, max `219.3 ms`)
- **Est. Savings Opportunity:** **`$0.1016`** (`9.8%` of spend — retry elimination, oversized payload truncation, error guardrails)

### Retry Waste Semantics

Both `src/report.mjs` and `postgres_schema.sql` enforce identical, double-count-free P&L accounting:
- A call counts as **`retry_waste_usd`** if another call retried it (superseded attempt) **or** it is itself a retry (`retry_of_call_id IS NOT NULL`) that ended in `error`.
- Unretried standalone errors are tracked separately as **`error_cost_usd`**.
- Savings estimates cap at `<= total_cost_usd` and exclude retry/error costs from oversized-output savings calculations.

## PostgreSQL Drop-In Integration

Deploy the exact same event schema and analytical views into PostgreSQL 15+:

```bash
psql "$DATABASE_URL" -f postgres_schema.sql
psql "$DATABASE_URL" -c "SELECT * FROM v_workflow_pnl;"
psql "$DATABASE_URL" -c "SELECT * FROM v_tool_cost_drivers LIMIT 10;"
psql "$DATABASE_URL" -c "SELECT * FROM v_retry_chains;"
psql "$DATABASE_URL" -c "SELECT * FROM v_bottlenecks;"
```

## Privacy & License

- **Zero external API calls**, zero telemetry phoning home, zero secrets.
- Licensed under the [MIT License](./LICENSE).
