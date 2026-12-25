#!/usr/bin/env node
/**
 * Deterministic multi-workflow demo generating realistic MCP traces through BOTH:
 *   1. Live stdio JSON-RPC 2.0 proxy (`src/proxy.mjs` -> `src/mock-mcp-server.mjs`)
 *   2. Programmatic middleware (`src/interceptor.mjs`)
 *
 * Writes `examples/sample-roi-card.{json,md,html}` and cleans up/rebuilds `tmp/demo-traces.sqlite`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createInterceptor } from './interceptor.mjs';
import { createPricingTable } from './pricing.mjs';
import { startStdioProxy } from './proxy.mjs';
import { generateReport, writeReportFiles } from './report.mjs';
import { openStore } from './store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_SERVER = path.join(ROOT, 'src', 'mock-mcp-server.mjs');
const TMP_DB = path.join(ROOT, 'tmp', 'demo-traces.sqlite');
const EXAMPLES_DIR = path.join(ROOT, 'examples');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRpcClient(proxyInput, proxyOutput) {
  let nextId = 1;
  let buffer = '';
  const waiters = new Map();

  proxyOutput.setEncoding('utf8');
  proxyOutput.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  return {
    send(method, params) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve) => {
        waiters.set(id, resolve);
        proxyInput.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      proxyInput.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    end() {
      proxyInput.end();
    },
  };
}

async function runProxyWorkflows(store) {
  const clientToProxy = new PassThrough();
  const proxyToClient = new PassThrough();

  const proxy = await startStdioProxy({
    command: process.execPath,
    args: [MOCK_SERVER],
    serverName: 'enterprise-tools-mcp',
    workflowId: 'lead-enrichment-pipeline',
    store,
    input: clientToProxy,
    output: proxyToClient,
  });

  const rpc = createRpcClient(clientToProxy, proxyToClient);

  // Non-tools/call messages must pass through untouched without being logged.
  await rpc.send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'demo', version: '0.1.0' } });
  rpc.notify('notifications/initialized');
  await rpc.send('tools/list', {});
  await rpc.send('ping', {});

  // Workflow 1: lead-enrichment-pipeline
  await rpc.send('tools/call', {
    name: 'crm_enrich_company',
    arguments: { domain: 'northwind-ai.example', delay_ms: 28 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-crm-1' },
  });
  await rpc.send('tools/call', {
    name: 'crm_enrich_company',
    arguments: { domain: 'contoso-robotics.example', delay_ms: 34 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-crm-2' },
  });
  // Flaky rate-limited web_search retry chain (2 wasted retries -> 1 success)
  await rpc.send('tools/call', {
    name: 'web_search',
    arguments: { query: 'northwind ai series b', simulate_error: 'RATE_LIMITED', delay_ms: 18 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-search-1' },
  });
  await rpc.send('tools/call', {
    name: 'web_search',
    arguments: { query: 'northwind ai series b', simulate_error: 'RATE_LIMITED', delay_ms: 22 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-search-2', retry_of_call_id: 'wf1-search-1' },
  });
  await rpc.send('tools/call', {
    name: 'web_search',
    arguments: { query: 'northwind ai series b', delay_ms: 35 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-search-3', retry_of_call_id: 'wf1-search-2' },
  });
  // Oversized RAG dump
  await rpc.send('tools/call', {
    name: 'vector_rag_query',
    arguments: { query: 'enterprise pricing playbook', oversized: true, delay_ms: 48 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-rag-1' },
  });
  await rpc.send('tools/call', {
    name: 'llm_summarize_thread',
    arguments: { text: 'Consolidate account brief for AE handoff.', input_tokens: 4200, output_tokens: 680, delay_ms: 52 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-sum-1' },
  });
  await rpc.send('tools/call', {
    name: 'slack_post_message',
    arguments: { channel: '#rev-ops', text: 'Lead brief ready for Northwind AI.', delay_ms: 10 },
    _meta: { workflow_id: 'lead-enrichment-pipeline', call_id: 'wf1-slack-1' },
  });

  // Workflow 2: compliance-doc-audit
  await rpc.send('tools/call', {
    name: 'pdf_ocr_extract',
    arguments: { file: 'vendor-msa-2026.pdf', pages: 24, simulate_error: 'TIMEOUT', delay_ms: 190 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-ocr-1' },
  });
  await rpc.send('tools/call', {
    name: 'pdf_ocr_extract',
    arguments: { file: 'vendor-msa-2026.pdf', pages: 24, oversized: true, delay_ms: 215 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-ocr-2', retry_of_call_id: 'wf2-ocr-1' },
  });
  await rpc.send('tools/call', {
    name: 'vector_rag_query',
    arguments: { query: 'soc2 indemnification clauses', oversized: true, delay_ms: 55 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-rag-1' },
  });
  await rpc.send('tools/call', {
    name: 'sql_warehouse_query',
    arguments: { sql: 'SELECT * FROM vendor_spend_2026 LIMIT 8', rows: 8, delay_ms: 42 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-sql-1' },
  });
  // Standalone JSON-RPC protocol error (not retried)
  await rpc.send('tools/call', {
    name: 'sql_warehouse_query',
    arguments: { sql: 'SELECT * FROM legacy_audit_log', protocol_error: true, delay_ms: 65 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-sql-2' },
  });
  await rpc.send('tools/call', {
    name: 'jira_create_issue',
    arguments: { project: 'LEGAL', summary: 'Review DPA annex on vendor-msa-2026.pdf', delay_ms: 14 },
    _meta: { workflow_id: 'compliance-doc-audit', call_id: 'wf2-jira-1' },
  });

  rpc.end();
  await proxy.done;
}

async function runMiddlewareWorkflows(store, pricing) {
  const interceptor = createInterceptor({
    store,
    pricing,
    serverName: 'agent-runtime-sdk',
  });

  const deepResearch = interceptor.wrapToolHandler('llm_deep_research', async (args) => {
    await sleep(args.delay_ms ?? 60);
    if (args.fail) {
      const err = new Error('429 rate limited by upstream inference gateway');
      err.code = 'RATE_LIMITED';
      throw err;
    }
    return {
      content: [{ type: 'text', text: args.outputText }],
      _meta: {
        model: 'claude-opus-4',
        usage: { input_tokens: args.inputTokens, output_tokens: args.outputTokens },
      },
    };
  });

  const summarize = interceptor.wrapToolHandler('llm_summarize_thread', async (args) => {
    await sleep(args.delay_ms ?? 25);
    return {
      content: [{ type: 'text', text: 'Ticket summary ready.' }],
      _meta: {
        model: 'claude-sonnet-4',
        usage: { input_tokens: args.inputTokens, output_tokens: args.outputTokens },
      },
    };
  });

  const ragSearch = interceptor.wrapToolHandler('vector_rag_query', async (args) => {
    await sleep(args.delay_ms ?? 20);
    return {
      content: [{ type: 'text', text: args.body }],
    };
  });

  const crmEnrich = interceptor.wrapToolHandler('crm_enrich_company', async (args) => {
    await sleep(args.delay_ms ?? 22);
    return {
      content: [{ type: 'text', text: JSON.stringify({ domain: args.domain, tier: 'enterprise' }) }],
      _meta: { model: 'claude-haiku-4', usage: { input_tokens: 160, output_tokens: 95 } },
    };
  });

  const notifySlack = interceptor.wrapToolHandler('slack_post_message', async () => {
    await sleep(8);
    return { content: [{ type: 'text', text: 'ok' }] };
  });

  // Workflow 3: exec-research-brief (high-cost Opus retry chain)
  try {
    await deepResearch(
      { fail: true, delay_ms: 85, prompt: 'Draft quarterly board memo on gross margin erosion across enterprise cohort.' },
      { workflowId: 'exec-research-brief', callId: 'wf3-opus-1' },
    );
  } catch {
    // Retried below with explicit retry_of_call_id linkage.
  }
  await deepResearch(
    {
      delay_ms: 140,
      inputTokens: 9800,
      outputTokens: 3200,
      outputText: 'Board memo draft complete: gross margin dropped 340 bps due to retry storms and unpaginated RAG.',
    },
    { workflowId: 'exec-research-brief', callId: 'wf3-opus-2', retryOfCallId: 'wf3-opus-1' },
  );
  await crmEnrich({ domain: 'fabrikam-cloud.example', delay_ms: 26 }, { workflowId: 'exec-research-brief', callId: 'wf3-crm-1' });
  await notifySlack({ channel: '#exec-briefs' }, { workflowId: 'exec-research-brief', callId: 'wf3-slack-1' });

  // Workflow 4: support-ticket-triage (mostly healthy, one oversized RAG lookup)
  await summarize(
    { inputTokens: 1850, outputTokens: 290, delay_ms: 24 },
    { workflowId: 'support-ticket-triage', callId: 'wf4-sum-1' },
  );
  await summarize(
    { inputTokens: 2100, outputTokens: 340, delay_ms: 29 },
    { workflowId: 'support-ticket-triage', callId: 'wf4-sum-2' },
  );
  await ragSearch(
    { body: 'KB snippet '.repeat(1200), delay_ms: 31 },
    { workflowId: 'support-ticket-triage', callId: 'wf4-rag-1' },
  );
  await ragSearch(
    { body: 'Concise KB hit: reset SSO SAML certificate.', delay_ms: 12 },
    { workflowId: 'support-ticket-triage', callId: 'wf4-rag-2' },
  );
  await notifySlack({ channel: '#support-triage' }, { workflowId: 'support-ticket-triage', callId: 'wf4-slack-1' });
}

async function main() {
  fs.mkdirSync(path.dirname(TMP_DB), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${TMP_DB}${suffix}`;
    if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
  }

  const pricing = createPricingTable();
  const store = await openStore({ filePath: TMP_DB, backend: 'auto' });

  try {
    await runProxyWorkflows(store);
    await runMiddlewareWorkflows(store, pricing);

    const events = store.query();
    const report = generateReport(events, {
      title: 'Autostep Sample Workflow P&L & Bottleneck ROI Card',
    });

    const written = writeReportFiles(report, EXAMPLES_DIR, ['json', 'md', 'html'], 'sample-roi-card');
    process.stdout.write(
      `${JSON.stringify(
        {
          backend: store.backend,
          total_calls: report.total_calls,
          total_cost_usd: report.total_cost_usd,
          error_rate: report.error_rate,
          retry_waste_usd: report.retry_waste_usd,
          latency_p95_ms: report.latency_p95_ms,
          estimated_savings_opportunity_usd: report.estimated_savings_opportunity_usd,
          written,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    store.close();
  }
}

main().catch((err) => {
  process.stderr.write(`[demo] ${err.stack ?? err.message}\n`);
  process.exit(1);
});
