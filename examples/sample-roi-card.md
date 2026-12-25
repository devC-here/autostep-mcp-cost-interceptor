# Autostep Sample Workflow P&L & Bottleneck ROI Card

Generated: `2026-12-25T04:47:08.527Z`

## Executive KPIs

| Metric | Value |
| --- | ---: |
| Total Tool Calls | 23 (18 ok / 5 err) |
| Total Estimated Spend | $1.0404 |
| Error Rate | 21.7% |
| Retry Waste | $0.0507 (4 retries) |
| Latency (p50 / p95 / max) | 44.8 ms / 195.0 ms / 219.3 ms |
| Total Tokens (in / out) | 22,998 / 20,056 |
| Est. Savings Opportunity | **$0.1016** (9.8% of spend) |

## Per-Workflow P&L

| Workflow | Calls | Error Rate | Spend | Share | Retry Waste | Avg Out Tok | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `exec-research-brief` | 4 | 25.0% | $0.4679 | 45.0% | $0.0004 | 824 | 144.1 ms |
| `lead-enrichment-pipeline` | 8 | 25.0% | $0.2552 | 24.5% | $0.0100 | 575 | 61.9 ms |
| `compliance-doc-audit` | 6 | 33.3% | $0.2323 | 22.3% | $0.0402 | 1,370 | 214.3 ms |
| `support-ticket-triage` | 5 | 0.0% | $0.0849 | 8.2% | $0.0000 | 788 | 42.7 ms |

## Top Cost Drivers

| Server / Tool | Calls | Spend | Share | Retry Waste | Avg Cost | Avg Out Tok | Flags |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `agent-runtime-sdk:llm_deep_research` | 2 | $0.3874 | 37.2% | $0.0004 | $0.1937 | 1,600 | HIGH_ERROR_RATE, RETRY_LOOP |
| `enterprise-tools-mcp:crm_enrich_company` | 2 | $0.1612 | 15.5% | $0.0000 | $0.0806 | 120 | OK |
| `enterprise-tools-mcp:pdf_ocr_extract` | 2 | $0.1437 | 13.8% | $0.0402 | $0.0718 | 2,056 | HIGH_ERROR_RATE, RETRY_LOOP |
| `enterprise-tools-mcp:vector_rag_query` | 2 | $0.1121 | 10.8% | $0.0000 | $0.0561 | 3,600 | OVERSIZED_OUTPUT |
| `agent-runtime-sdk:crm_enrich_company` | 1 | $0.0805 | 7.7% | $0.0000 | $0.0805 | 95 | OK |
| `agent-runtime-sdk:vector_rag_query` | 2 | $0.0636 | 6.1% | $0.0000 | $0.0318 | 1,656 | OK |
| `enterprise-tools-mcp:sql_warehouse_query` | 2 | $0.0326 | 3.1% | $0.0000 | $0.0163 | 250 | HIGH_ERROR_RATE |
| `enterprise-tools-mcp:llm_summarize_thread` | 1 | $0.0228 | 2.2% | $0.0000 | $0.0228 | 680 | OK |
| `agent-runtime-sdk:llm_summarize_thread` | 2 | $0.0213 | 2.0% | $0.0000 | $0.0106 | 315 | OK |
| `enterprise-tools-mcp:web_search` | 3 | $0.0151 | 1.4% | $0.0100 | $0.0050 | 24 | HIGH_ERROR_RATE, RETRY_LOOP |

## Top Slow & Failing Tools

| Server / Tool | Calls | Errors | Retries | P95 Latency | Top Error Codes |
| --- | ---: | ---: | ---: | ---: | --- |
| `enterprise-tools-mcp:web_search` | 3 | 2 (66.7%) | 2 | 43.9 ms | RATE_LIMITED (2) |
| `enterprise-tools-mcp:pdf_ocr_extract` | 2 | 1 (50.0%) | 1 | 218.3 ms | TIMEOUT (1) |
| `agent-runtime-sdk:llm_deep_research` | 2 | 1 (50.0%) | 1 | 151.0 ms | RATE_LIMITED (1) |
| `enterprise-tools-mcp:sql_warehouse_query` | 2 | 1 (50.0%) | 0 | 71.2 ms | WAREHOUSE_TIMEOUT (1) |
| `enterprise-tools-mcp:vector_rag_query` | 2 | 0 (0.0%) | 0 | 61.8 ms | - |
| `enterprise-tools-mcp:llm_summarize_thread` | 1 | 0 (0.0%) | 0 | 61.7 ms | - |
| `enterprise-tools-mcp:crm_enrich_company` | 2 | 0 (0.0%) | 0 | 44.7 ms | - |
| `agent-runtime-sdk:vector_rag_query` | 2 | 0 (0.0%) | 0 | 44.1 ms | - |
| `agent-runtime-sdk:crm_enrich_company` | 1 | 0 (0.0%) | 0 | 31.6 ms | - |
| `agent-runtime-sdk:llm_summarize_thread` | 2 | 0 (0.0%) | 0 | 30.7 ms | - |

## Estimated Savings Opportunities

- **Retry Elimination ($0.0507):** 4 retry attempt(s) superseded or still failing; fix via backoff, jitter, and idempotency keys.
- **Payload Truncation ($0.0448):** Tools averaging >= 2,500 output tokens (vector_rag_query); ~40% reduction via top-k/pagination.
- **Error Guardrails ($0.0060):** Standalone failed call spend $0.0121; ~50% recoverable via pre-flight schema/rate checks.
