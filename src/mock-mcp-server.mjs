#!/usr/bin/env node
/**
 * Deterministic simulated MCP stdio JSON-RPC 2.0 server for end-to-end tests
 * and the sample ROI card demo. Zero external dependencies.
 */

const TOOL_CATALOG = [
  {
    name: 'crm_enrich_company',
    description: 'Enrich company firmographics via external CRM provider (flat fee).',
    inputSchema: { type: 'object', properties: { domain: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'vector_rag_query',
    description: 'Retrieve document chunks from vector store; supports oversized=true.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, oversized: { type: 'boolean' }, simulate_error: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'sql_warehouse_query',
    description: 'Execute analytical SQL query against warehouse.',
    inputSchema: { type: 'object', properties: { sql: { type: 'string' }, rows: { type: 'number' }, protocol_error: { type: 'boolean' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'pdf_ocr_extract',
    description: 'Extract text from PDF documents via OCR; supports oversized=true.',
    inputSchema: { type: 'object', properties: { file: { type: 'string' }, pages: { type: 'number' }, oversized: { type: 'boolean' }, simulate_error: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'web_search',
    description: 'Run web search query with deterministic rate-limit simulation.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, simulate_error: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'llm_summarize_thread',
    description: 'Summarize ticket/thread returning explicit usage metadata.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, input_tokens: { type: 'number' }, output_tokens: { type: 'number' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'slack_post_message',
    description: 'Post notification to Slack channel.',
    inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
  {
    name: 'jira_create_issue',
    description: 'Create follow-up Jira issue.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, summary: { type: 'string' }, delay_ms: { type: 'number' } } },
  },
];

function sleep(ms) {
  const clamped = Math.min(5000, Math.max(0, Number(ms) || 0));
  if (clamped <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, clamped));
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function buildOversizedText(prefix, approxChars) {
  const chunk = `${prefix} | contract clause verification excerpt showing redundant unpaginated retrieval payload. `;
  const repeats = Math.max(1, Math.ceil(approxChars / chunk.length));
  return chunk.repeat(repeats).slice(0, approxChars);
}

async function handleToolCall(name, args = {}) {
  await sleep(args.delay_ms ?? 0);

  if (args.protocol_error) {
    return {
      rpcError: {
        code: -32603,
        message: `Warehouse internal error executing ${name}`,
        data: { code: 'WAREHOUSE_TIMEOUT' },
      },
    };
  }

  if (args.simulate_error) {
    const code = String(args.simulate_error);
    return {
      result: {
        isError: true,
        content: [{ type: 'text', text: `${code}: simulated failure in ${name}` }],
        _meta: { error_code: code },
      },
    };
  }

  switch (name) {
    case 'crm_enrich_company':
      return {
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                domain: args.domain ?? 'acme.example',
                employees: 420,
                arr_band: '$25M-$50M',
                industry: 'B2B SaaS',
              }),
            },
          ],
          _meta: {
            model: 'claude-haiku-4',
            usage: { input_tokens: 180, output_tokens: 120 },
          },
        },
      };

    case 'vector_rag_query': {
      const text = args.oversized
        ? buildOversizedText(`RAG[${args.query ?? 'policy'}]`, 14_400)
        : `Top 3 chunks for "${args.query ?? 'policy'}": [1] SLA 99.9%. [2] Net-30 billing. [3] SOC2 Type II.`;
      return {
        result: {
          content: [{ type: 'text', text }],
        },
      };
    }

    case 'sql_warehouse_query': {
      const rows = Math.max(1, Math.min(20, Number(args.rows) || 5));
      const payload = Array.from({ length: rows }, (_, i) => ({
        account_id: `acct_${100 + i}`,
        mrr_usd: 1200 + i * 350,
        status: 'active',
      }));
      return {
        result: {
          content: [{ type: 'text', text: JSON.stringify({ rows: payload }) }],
          _meta: {
            model: 'claude-sonnet-4',
            usage: { input_tokens: 340, output_tokens: 180 + rows * 40 },
          },
        },
      };
    }

    case 'pdf_ocr_extract': {
      const pages = Math.max(1, Number(args.pages) || 12);
      const text = args.oversized
        ? buildOversizedText(`OCR[${args.file ?? 'msa.pdf'}] p1-${pages}`, 16_000)
        : `Extracted ${pages} page(s) from ${args.file ?? 'msa.pdf'}. Summary: standard enterprise MSA.`;
      return {
        result: {
          content: [{ type: 'text', text }],
          _meta: {
            model: 'claude-sonnet-4',
            usage: { input_tokens: 650, output_tokens: args.oversized ? 4100 : 480 },
          },
        },
      };
    }

    case 'web_search':
      return {
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                query: args.query ?? 'market pricing',
                results: [
                  { title: 'Benchmark Report 2026', snippet: 'Enterprise margin benchmarks.' },
                  { title: 'Vendor Pricing Sheet', snippet: 'Tiered per-seat pricing.' },
                ],
              }),
            },
          ],
        },
      };

    case 'llm_summarize_thread':
      return {
        result: {
          content: [{ type: 'text', text: `Summary: ${(args.text ?? 'thread').slice(0, 80)}` }],
          _meta: {
            model: 'claude-sonnet-4',
            usage: {
              input_tokens: Number(args.input_tokens) || 1200,
              output_tokens: Number(args.output_tokens) || 320,
            },
          },
        },
      };

    case 'slack_post_message':
      return {
        result: {
          content: [{ type: 'text', text: `Posted to ${args.channel ?? '#ops'}` }],
        },
      };

    case 'jira_create_issue':
      return {
        result: {
          content: [{ type: 'text', text: JSON.stringify({ key: 'OPS-402', project: args.project ?? 'OPS' }) }],
        },
      };

    default:
      return {
        rpcError: {
          code: -32601,
          message: `Unknown tool: ${name}`,
        },
      };
  }
}

async function processLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  if (!msg || typeof msg !== 'object') return;

  // Notifications have no id and expect no reply.
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp-server', version: '0.1.0' },
      },
    });
    return;
  }

  if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: TOOL_CATALOG },
    });
    return;
  }

  if (msg.method === 'tools/call') {
    const outcome = await handleToolCall(msg.params?.name, msg.params?.arguments ?? {});
    if (outcome.rpcError) {
      send({ jsonrpc: '2.0', id: msg.id, error: outcome.rpcError });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: outcome.result });
    }
    return;
  }

  send({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
}

let buffer = '';
let queue = Promise.resolve();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    let line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > 0) {
      queue = queue.then(() => processLine(line));
    }
  }
});

process.stdin.on('end', () => {
  const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
  if (trailing.length > 0) {
    queue = queue.then(() => processLine(trailing));
  }
  queue.finally(() => process.exit(0));
});
