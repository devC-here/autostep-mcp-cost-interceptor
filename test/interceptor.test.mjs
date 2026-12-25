import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createInterceptor, extractErrorCode } from '../src/interceptor.mjs';
import { createPricingTable, estimateTokens, extractTokenUsage, roundUsd } from '../src/pricing.mjs';
import { startStdioProxy } from '../src/proxy.mjs';
import { escapeHtml, generateReport, percentile, renderHtml, renderMarkdown } from '../src/report.mjs';
import { openStore } from '../src/store.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_SERVER = path.join(ROOT, 'src', 'mock-mcp-server.mjs');
const PROXY_CLI = path.join(ROOT, 'src', 'proxy.mjs');
const REPORT_CLI = path.join(ROOT, 'src', 'report.mjs');
const SCHEMA_SQL = path.join(ROOT, 'postgres_schema.sql');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostep-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('1. pricing table resolves server:tool, tool, model, and fallback defaults cleanly', () => {
  const pricing = createPricingTable({
    defaultModel: 'claude-sonnet-4',
    models: {
      'custom-llm': { inputPer1MTokens: 10, outputPer1MTokens: 30 },
    },
    tools: {
      my_flat_tool: { flatUsd: 0.025, model: 'custom-llm' },
      'billing:my_flat_tool': { flatUsd: 0.05, inputPer1MTokens: 2, outputPer1MTokens: 4 },
    },
  });

  // Fallback default for unknown tool/model
  const fallback = pricing.estimateCost({
    toolName: 'unknown_tool',
    model: 'nonexistent-model',
    inputTokens: 1_000_000,
    outputTokens: 0,
  });
  assert.equal(fallback.estimatedCostUsd, 3);
  assert.equal(fallback.flatUsd, 0);

  // Tool-level flat fee + custom model
  const toolOnly = pricing.estimateCost({
    toolName: 'my_flat_tool',
    serverName: 'other',
    inputTokens: 1000,
    outputTokens: 2000,
  });
  assert.equal(toolOnly.model, 'custom-llm');
  assert.equal(toolOnly.estimatedCostUsd, roundUsd(0.025 + 0.01 + 0.06));

  // Server-qualified override takes highest precedence
  const qualified = pricing.estimateCost({
    toolName: 'my_flat_tool',
    serverName: 'billing',
    inputTokens: 1000,
    outputTokens: 1000,
  });
  assert.equal(qualified.flatUsd, 0.05);
  assert.equal(qualified.estimatedCostUsd, roundUsd(0.05 + 0.002 + 0.004));

  // Floating-point noise is cleanly rounded to 6 decimals
  assert.equal(roundUsd(0.0001 + 0.0002), 0.0003);
});

test('2. token estimator and usage metadata extractor handle metadata and content fallbacks', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens([{ type: 'text', text: '123456789' }]), 3);

  const fromMeta = extractTokenUsage({
    params: { arguments: { q: 'hi' } },
    result: {
      content: [{ type: 'text', text: 'ignored because usage present' }],
      _meta: { model: 'gpt-4o-mini', usage: { prompt_tokens: 410, completion_tokens: 95 } },
    },
  });
  assert.deepEqual(fromMeta, {
    inputTokens: 410,
    outputTokens: 95,
    model: 'gpt-4o-mini',
    source: 'metadata',
  });

  const estimated = extractTokenUsage({
    args: { query: '12345678' },
    result: { content: [{ type: 'text', text: 'a'.repeat(400) }] },
  });
  assert.equal(estimated.source, 'estimated');
  assert.equal(estimated.outputTokens, 100);
  assert.ok(estimated.inputTokens > 0);
});

test('3. SQLite store (node:sqlite) persists, filters, and reloads events round-trip', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'nested', 'traces.sqlite');
    const store = await openStore({ filePath: dbPath, backend: 'sqlite' });
    assert.equal(store.backend, 'sqlite');

    const e1 = store.record({
      call_id: 'c1',
      workflow_id: 'wf-alpha',
      tool_name: 'web_search',
      server_name: 'srv-1',
      latency_ms: 42.345,
      input_tokens: 120,
      output_tokens: 340,
      estimated_cost_usd: 0.0102,
      status: 'ok',
    });
    store.record({
      call_id: 'c2',
      workflow_id: 'wf-alpha',
      tool_name: 'web_search',
      server_name: 'srv-1',
      latency_ms: 88.1,
      input_tokens: 120,
      output_tokens: 0,
      estimated_cost_usd: 0.005,
      status: 'error',
      error_code: 'RATE_LIMITED',
      retry_of_call_id: 'c1',
    });
    store.record({
      call_id: 'c3',
      workflow_id: 'wf-beta',
      tool_name: 'crm_enrich_company',
      server_name: 'srv-2',
      latency_ms: 15.0,
      input_tokens: 50,
      output_tokens: 80,
      estimated_cost_usd: 0.08,
      status: 'ok',
    });
    assert.equal(store.count(), 3);
    assert.equal(store.getById('c1').latency_ms, 42.35);
    assert.equal(store.getById('missing'), null);
    assert.equal(e1.error_code, null);
    store.close();

    // Reopen to verify durability
    const reopened = await openStore({ filePath: dbPath, backend: 'auto' });
    try {
      assert.equal(reopened.backend, 'sqlite');
      assert.equal(reopened.count(), 3);
      assert.equal(reopened.query({ workflowId: 'wf-alpha' }).length, 2);
      assert.equal(reopened.query({ status: 'error' })[0].error_code, 'RATE_LIMITED');
      assert.equal(reopened.query({ workflowId: 'wf-alpha', limit: 1 })[0].call_id, 'c1');
      assert.equal(reopened.query({ serverName: 'srv-2' })[0].tool_name, 'crm_enrich_company');
    } finally {
      reopened.close();
    }
  });
});

test('4. atomic JSONL store round-trips and enforces unique call_id', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'traces.jsonl');
    const store = await openStore({ filePath, backend: 'jsonl' });
    assert.equal(store.backend, 'jsonl');

    store.record({
      call_id: 'j1',
      workflow_id: 'wf-j',
      tool_name: 'sql_warehouse_query',
      server_name: 'dw',
      latency_ms: 19.5,
      input_tokens: 80,
      output_tokens: 220,
      estimated_cost_usd: 0.01554,
      status: 'ok',
    });
    assert.throws(() => {
      store.record({
        call_id: 'j1',
        workflow_id: 'wf-j',
        tool_name: 'sql_warehouse_query',
        server_name: 'dw',
      });
    }, /Duplicate call_id/);
    store.close();

    const reopened = await openStore({ filePath, backend: 'auto' });
    try {
      assert.equal(reopened.backend, 'jsonl');
      assert.equal(reopened.count(), 1);
      assert.equal(reopened.getById('j1').tool_name, 'sql_warehouse_query');
      assert.equal(reopened.query({ toolName: 'sql_warehouse_query' }).length, 1);
    } finally {
      reopened.close();
    }
  });
});

test('5. middleware passes arguments and return payload identity through untouched', async () => {
  const store = await openStore({ filePath: ':memory:', backend: 'sqlite' });
  try {
    const seenArgs = [];
    const expectedResult = {
      content: [{ type: 'text', text: 'exact payload' }],
      _meta: { model: 'claude-haiku-4', usage: { input_tokens: 250, output_tokens: 100 } },
    };

    const interceptor = createInterceptor({ store, serverName: 'crm', workflowId: 'wf-pass' });
    const wrapped = interceptor.wrapToolHandler('crm_enrich_company', async (args) => {
      seenArgs.push(args);
      return expectedResult;
    });

    const input = { domain: 'example.com' };
    const actual = await wrapped(input);
    assert.strictEqual(actual, expectedResult);
    assert.strictEqual(seenArgs[0], input);

    const [ev] = store.query();
    assert.equal(ev.workflow_id, 'wf-pass');
    assert.equal(ev.server_name, 'crm');
    assert.equal(ev.tool_name, 'crm_enrich_company');
    assert.equal(ev.status, 'ok');
    assert.equal(ev.input_tokens, 250);
    assert.equal(ev.output_tokens, 100);
    assert.equal(ev.estimated_cost_usd, roundUsd(0.08 + 0.0002 + 0.0004));
    assert.ok(ev.latency_ms >= 0);
  } finally {
    store.close();
  }
});

test('6. middleware rethrows exact error instance and records status=error + error_code', async () => {
  const store = await openStore({ filePath: ':memory:', backend: 'sqlite' });
  try {
    const boom = new Error('429 too many requests from upstream');
    boom.code = 'RATE_LIMITED';

    const interceptor = createInterceptor({ store, serverName: 'search', workflowId: 'wf-err' });
    const wrapped = interceptor.wrapToolHandler('web_search', async () => {
      throw boom;
    });

    await assert.rejects(() => wrapped({ query: 'autostep' }), (err) => err === boom);

    const [ev] = store.query();
    assert.equal(ev.status, 'error');
    assert.equal(ev.error_code, 'RATE_LIMITED');
    assert.equal(ev.output_tokens, 0);
    assert.ok(ev.estimated_cost_usd >= 0.005);
  } finally {
    store.close();
  }
});

test('7. middleware records MCP isError responses and retry_of_call_id chains via dispatcher', async () => {
  const store = await openStore({ filePath: ':memory:', backend: 'sqlite' });
  try {
    const interceptor = createInterceptor({ store, serverName: 'tools', workflowId: 'wf-retry' });
    let attempt = 0;
    const dispatch = interceptor.wrapToolsCallDispatcher(async () => {
      attempt += 1;
      if (attempt === 1) {
        return { isError: true, content: [{ type: 'text', text: '429 rate limited' }] };
      }
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    const r1 = await dispatch({
      name: 'web_search',
      arguments: { q: 'yc p26' },
      _meta: { call_id: 'call-1' },
    });
    const r2 = await dispatch({
      name: 'web_search',
      arguments: { q: 'yc p26' },
      _meta: { call_id: 'call-2', retry_of_call_id: 'call-1' },
    });

    assert.equal(r1.isError, true);
    assert.equal(r2.content[0].text, 'ok');

    const events = store.query();
    assert.equal(events.length, 2);
    assert.equal(events[0].status, 'error');
    assert.equal(events[0].error_code, 'RATE_LIMITED');
    assert.equal(events[1].status, 'ok');
    assert.equal(events[1].retry_of_call_id, 'call-1');

    assert.equal(extractErrorCode({ rpcError: { code: -32603, message: 'boom' } }), '-32603');
    assert.equal(extractErrorCode({ rpcError: { code: -32603, data: { code: 'DB_DOWN' } } }), 'DB_DOWN');
  } finally {
    store.close();
  }
});

test('8. retry waste attribution matches exact P&L semantics across chain types', () => {
  const events = [
    // Chain 1: err($0.02) -> err($0.02) -> ok($0.02) => waste = $0.04
    { call_id: 'a1', workflow_id: 'wf1', tool_name: 'search', server_name: 's', latency_ms: 20, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.02, status: 'error', error_code: 'RATE_LIMITED', retry_of_call_id: null },
    { call_id: 'a2', workflow_id: 'wf1', tool_name: 'search', server_name: 's', latency_ms: 25, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.02, status: 'error', error_code: 'RATE_LIMITED', retry_of_call_id: 'a1' },
    { call_id: 'a3', workflow_id: 'wf1', tool_name: 'search', server_name: 's', latency_ms: 30, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.02, status: 'ok', error_code: null, retry_of_call_id: 'a2' },
    // Chain 2: unrecovered err($0.03) -> err($0.03) => waste = $0.06
    { call_id: 'b1', workflow_id: 'wf1', tool_name: 'ocr', server_name: 's', latency_ms: 100, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.03, status: 'error', error_code: 'TIMEOUT', retry_of_call_id: null },
    { call_id: 'b2', workflow_id: 'wf1', tool_name: 'ocr', server_name: 's', latency_ms: 120, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.03, status: 'error', error_code: 'TIMEOUT', retry_of_call_id: 'b1' },
    // Chain 3: redundant ok($0.01) -> ok($0.01) => waste = $0.01
    { call_id: 'c1', workflow_id: 'wf2', tool_name: 'rag', server_name: 's', latency_ms: 15, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.01, status: 'ok', error_code: null, retry_of_call_id: null },
    { call_id: 'c2', workflow_id: 'wf2', tool_name: 'rag', server_name: 's', latency_ms: 16, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.01, status: 'ok', error_code: null, retry_of_call_id: 'c1' },
    // Standalone unretried error($0.05) => retry_waste = 0, error_cost = $0.05
    { call_id: 'd1', workflow_id: 'wf2', tool_name: 'sql', server_name: 's', latency_ms: 40, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.05, status: 'error', error_code: '-32603', retry_of_call_id: null },
    // Clean ok call($0.10)
    { call_id: 'e1', workflow_id: 'wf2', tool_name: 'crm', server_name: 's', latency_ms: 10, input_tokens: 10, output_tokens: 10, estimated_cost_usd: 0.1, status: 'ok', error_code: null, retry_of_call_id: null },
  ];

  const report = generateReport(events);
  assert.equal(report.total_calls, 9);
  assert.equal(report.ok_calls, 4);
  assert.equal(report.error_calls, 5);
  assert.equal(report.retry_calls, 4);
  assert.equal(report.total_cost_usd, 0.29);
  assert.equal(report.retry_waste_usd, 0.11); // 0.04 + 0.06 + 0.01
  assert.equal(report.error_cost_usd, 0.05);
  assert.equal(report.estimated_savings_opportunity_usd, roundUsd(0.11 + 0.025));
  assert.ok(report.estimated_savings_opportunity_usd <= report.total_cost_usd);
});

test('9. latency percentiles match linear interpolation (PERCENTILE_CONT)', () => {
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([42.5], 0.95), 42.5);
  const seq = Array.from({ length: 21 }, (_, i) => i * 10); // 0..200
  assert.equal(percentile(seq, 0.5), 100);
  assert.equal(percentile(seq, 0.95), 190);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);
});

test('10. stdio proxy end-to-end passes non-tool messages untouched and logs tools/call retries', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'proxy.sqlite');
    const clientIn = new PassThrough();
    const clientOut = new PassThrough();

    const replies = [];
    let buf = '';
    clientOut.setEncoding('utf8');
    clientOut.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        replies.push(JSON.parse(buf.slice(0, idx)));
        buf = buf.slice(idx + 1);
      }
    });

    const proxy = await startStdioProxy({
      command: process.execPath,
      args: [MOCK_SERVER],
      storePath: dbPath,
      serverName: 'mock-mcp',
      workflowId: 'wf-proxy-e2e',
      input: clientIn,
      output: clientOut,
    });

    const sendLine = (obj) => clientIn.write(`${JSON.stringify(obj)}\n`);
    sendLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    sendLine({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    sendLine({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    sendLine({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} });
    sendLine({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'web_search',
        arguments: { query: 'autostep', simulate_error: 'RATE_LIMITED' },
        _meta: { call_id: 'px-1' },
      },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'web_search',
        arguments: { query: 'autostep' },
        _meta: { call_id: 'px-2', retry_of_call_id: 'px-1' },
      },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 'str-6',
      method: 'tools/call',
      params: {
        name: 'sql_warehouse_query',
        arguments: { sql: 'SELECT 1', protocol_error: true },
        _meta: { call_id: 'px-3' },
      },
    });
    clientIn.end();

    const exit = await proxy.done;
    assert.equal(exit.code, 0);
    assert.equal(replies.length, 6); // notification produces no reply
    assert.equal(replies[0].result.serverInfo.name, 'mock-mcp-server');
    assert.ok(replies[1].result.tools.length >= 6);
    assert.deepEqual(replies[2].result, {});
    assert.equal(replies[3].result.isError, true);
    assert.equal(replies[4].result.isError, undefined);
    assert.equal(replies[5].error.code, -32603);

    const store = await openStore({ filePath: dbPath, backend: 'sqlite' });
    try {
      const events = store.query();
      // Only the 3 tools/call requests must be recorded.
      assert.equal(events.length, 3);
      assert.equal(events[0].call_id, 'px-1');
      assert.equal(events[0].status, 'error');
      assert.equal(events[0].error_code, 'RATE_LIMITED');
      assert.equal(events[1].call_id, 'px-2');
      assert.equal(events[1].status, 'ok');
      assert.equal(events[1].retry_of_call_id, 'px-1');
      assert.equal(events[2].call_id, 'px-3');
      assert.equal(events[2].status, 'error');
      assert.equal(events[2].error_code, 'WAREHOUSE_TIMEOUT');
    } finally {
      store.close();
    }
  });
});

test('11. stdio proxy handles fragmented chunks and records orphaned calls on child exit', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'orphan.sqlite');
    const clientIn = new PassThrough();
    const clientOut = new PassThrough();

    // Child ignores stdin and exits immediately with code 2.
    const proxy = await startStdioProxy({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => process.exit(2), 40)'],
      storePath: dbPath,
      serverName: 'flaky-child',
      workflowId: 'wf-frag',
      input: clientIn,
      output: clientOut,
    });

    const payload = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'pdf_ocr_extract', arguments: { file: 'big.pdf' }, _meta: { call_id: 'orph-1' } },
    })}\n`;

    // Split JSON line mid-message across 3 chunks.
    clientIn.write(payload.slice(0, 25));
    await new Promise((r) => setTimeout(r, 5));
    clientIn.write(payload.slice(25, 70));
    await new Promise((r) => setTimeout(r, 5));
    clientIn.write(payload.slice(70));

    const exit = await proxy.done;
    assert.equal(exit.code, 2);

    const store = await openStore({ filePath: dbPath, backend: 'sqlite' });
    try {
      const events = store.query();
      assert.equal(events.length, 1);
      assert.equal(events[0].call_id, 'orph-1');
      assert.equal(events[0].status, 'error');
      assert.equal(events[0].error_code, 'SERVER_EXIT_2');
    } finally {
      store.close();
    }
  });
});

test('12. report renders valid JSON, Markdown, and zero-external-link self-contained HTML', () => {
  const report = generateReport([
    {
      call_id: 'r1',
      workflow_id: 'wf-demo',
      tool_name: 'vector_rag_query',
      server_name: 'kb',
      latency_ms: 620,
      input_tokens: 150,
      output_tokens: 3600,
      estimated_cost_usd: 0.056,
      status: 'ok',
      error_code: null,
      retry_of_call_id: null,
    },
    {
      call_id: 'r2',
      workflow_id: 'wf-demo',
      tool_name: 'web_search',
      server_name: 'search',
      latency_ms: 140,
      input_tokens: 80,
      output_tokens: 0,
      estimated_cost_usd: 0.005,
      status: 'error',
      error_code: 'RATE_LIMITED',
      retry_of_call_id: null,
    },
    {
      call_id: 'r3',
      workflow_id: 'wf-demo',
      tool_name: 'web_search',
      server_name: 'search',
      latency_ms: 180,
      input_tokens: 80,
      output_tokens: 120,
      estimated_cost_usd: 0.0051,
      status: 'ok',
      error_code: null,
      retry_of_call_id: 'r2',
    },
  ]);

  for (const key of [
    'total_calls',
    'total_cost_usd',
    'error_rate',
    'retry_waste_usd',
    'latency_p95_ms',
    'top_cost_drivers',
    'top_slow_failing_tools',
    'estimated_savings_opportunity_usd',
  ]) {
    assert.ok(Object.hasOwn(report, key), `Missing report key: ${key}`);
  }

  const md = renderMarkdown(report);
  assert.match(md, /## Executive KPIs/);
  assert.match(md, /## Per-Workflow P&L/);
  assert.match(md, /\| Workflow \| Calls \| Error Rate \| Spend \|/);
  assert.match(md, /vector_rag_query/);

  const html = renderHtml(report);
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /<svg viewBox=/);
  assert.doesNotMatch(html, /https?:\/\//i, 'HTML must contain zero external URLs or CDN links');
  assert.doesNotMatch(html, /<link\b/i, 'HTML must not load external stylesheets');
  assert.doesNotMatch(html, /<script\b/i, 'HTML report must be pure static markup without script tags');
});

test('13. HTML and Markdown reports escape XSS payloads in tool names, workflows, and errors', () => {
  const xssTool = '<script>alert("tool")</script>';
  const xssWorkflow = 'wf"><img src=x onerror=alert(1)>|pipe\nnewline';
  const xssServer = "srv'<b>x</b>";
  const xssError = '"><svg onload=alert(2)>';

  assert.equal(escapeHtml(xssTool), '&lt;script&gt;alert(&quot;tool&quot;)&lt;/script&gt;');

  const report = generateReport([
    {
      call_id: 'x1',
      workflow_id: xssWorkflow,
      tool_name: xssTool,
      server_name: xssServer,
      latency_ms: 90,
      input_tokens: 100,
      output_tokens: 20,
      estimated_cost_usd: 0.01,
      status: 'error',
      error_code: xssError,
      retry_of_call_id: null,
    },
  ]);

  const html = renderHtml(report);
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img src=x/i);
  assert.doesNotMatch(html, /<svg onload=/i);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;tool&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;svg onload=alert(2)&gt;'));

  const md = renderMarkdown(report);
  assert.ok(md.includes('\\|pipe newline'));
});

test('14. postgres_schema.sql matches store columns and CLI proxy/report round-trip works', async () => {
  const sql = fs.readFileSync(SCHEMA_SQL, 'utf8');
  for (const col of [
    'call_id',
    'workflow_id',
    'tool_name',
    'server_name',
    'model',
    'latency_ms',
    'input_tokens',
    'output_tokens',
    'estimated_cost_usd',
    'status',
    'error_code',
    'retry_of_call_id',
    'timestamp',
  ]) {
    assert.match(sql, new RegExp(`\\b${col}\\b`), `Schema missing column ${col}`);
  }
  for (const view of ['v_workflow_pnl', 'v_tool_cost_drivers', 'v_retry_chains', 'v_bottlenecks']) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE VIEW ${view}\\b`), `Schema missing view ${view}`);
  }

  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'cli.sqlite');
    const outDir = path.join(dir, 'out');

    // Run proxy CLI with piped stdin
    await new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [PROXY_CLI, '--store', dbPath, '--server', 'cli-mcp', '--workflow', 'wf-cli', '--', process.execPath, MOCK_SERVER],
        (err) => (err ? reject(err) : resolve()),
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slack_post_message', arguments: { channel: '#ops', text: 'hi' } } })}\n`);
      child.stdin.end();
    });

    // Run report CLI
    const { stdout } = await execFileAsync(process.execPath, [
      REPORT_CLI,
      '--store', dbPath,
      '--out-dir', outDir,
      '--name', 'cli-card',
      '--format', 'json,md,html',
    ]);
    const meta = JSON.parse(stdout);
    assert.equal(meta.events, 1);
    assert.equal(meta.backend, 'sqlite');
    assert.ok(fs.existsSync(path.join(outDir, 'cli-card.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'cli-card.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'cli-card.html')));
  });
});
