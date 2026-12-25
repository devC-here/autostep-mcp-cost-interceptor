#!/usr/bin/env node
/**
 * Stdio JSON-RPC 2.0 MCP cost-interceptor proxy.
 *
 * Sits transparently between any MCP client and any child MCP server command:
 *   - Forwards ALL newline-delimited JSON-RPC messages untouched (`initialize`,
 *     `tools/list`, `resources/*`, `notifications/*`, `ping`, etc.).
 *   - Intercepts `tools/call` requests/responses purely for read-only telemetry
 *     recording (latency, token usage, cost, status, error code, retry chain).
 *
 * CLI usage:
 *   node src/proxy.mjs [options] -- <command> [args...]
 *
 * Options:
 *   --store <path>     SQLite or JSONL path (env: AUTOSTEP_STORE)
 *   --backend <mode>   auto | sqlite | jsonl (env: AUTOSTEP_BACKEND)
 *   --server <name>    Logical server name (env: AUTOSTEP_SERVER)
 *   --workflow <id>    Default workflow_id (env: AUTOSTEP_WORKFLOW)
 *   --pricing <path>   Optional JSON pricing config file (env: AUTOSTEP_PRICING)
 *   --model <name>     Fallback model name (env: AUTOSTEP_MODEL)
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createInterceptor } from './interceptor.mjs';
import { createPricingTable } from './pricing.mjs';
import { openStore } from './store.mjs';

function makeIdKey(id) {
  return typeof id === 'number' ? `n:${id}` : `s:${String(id)}`;
}

function attachLineReader(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        onLine(line);
      }
    }
  });
  stream.on('end', () => {
    const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
    buffer = '';
    if (trailing.length > 0) {
      onLine(trailing);
    }
  });
}

function parseJsonSafe(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Start a stdio JSON-RPC 2.0 proxy wrapping a child MCP server process.
 */
export async function startStdioProxy(options = {}) {
  const {
    command,
    args = [],
    storePath = process.env.AUTOSTEP_STORE ?? './autostep-traces.sqlite',
    backend = process.env.AUTOSTEP_BACKEND ?? 'auto',
    serverName = process.env.AUTOSTEP_SERVER ?? (command ? path.basename(command) : 'mcp-server'),
    workflowId = process.env.AUTOSTEP_WORKFLOW ?? 'default',
    pricingConfig = {},
    defaultModel = process.env.AUTOSTEP_MODEL || undefined,
    env = process.env,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    store: externalStore = null,
    onEvent = null,
  } = options;

  if (!command) {
    throw new Error('startStdioProxy requires a child MCP server command');
  }

  const ownsStore = !externalStore;
  const store = externalStore ?? await openStore({ filePath: storePath, backend });
  const pricing = createPricingTable(pricingConfig);
  const interceptor = createInterceptor({
    store,
    pricing,
    serverName,
    workflowId,
    defaultModel,
    onEvent,
  });

  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });

  const pending = new Map();
  let finalized = false;

  function flushOrphanedCalls(exitCode, signal) {
    if (pending.size === 0) return;
    const errorCode = signal ? `SERVER_${signal}` : (exitCode ? `SERVER_EXIT_${exitCode}` : 'SERVER_EXIT');
    for (const entry of pending.values()) {
      interceptor.recordToolCall({
        callId: entry.callId,
        workflowId: entry.workflowId,
        toolName: entry.toolName,
        serverName,
        params: entry.params,
        rpcError: { code: errorCode, message: `Child MCP server exited before replying (${errorCode})` },
        latencyMs: performance.now() - entry.startMs,
        retryOfCallId: entry.retryOfCallId,
        model: entry.model,
      });
    }
    pending.clear();
  }

  // Forward child stderr transparently so stdout stays pure JSON-RPC.
  if (errorOutput && child.stderr) {
    child.stderr.on('data', (chunk) => {
      errorOutput.write(chunk);
    });
  }

  // Client -> Proxy -> Child
  attachLineReader(input, (rawLine) => {
    const msg = parseJsonSafe(rawLine);
    if (
      msg &&
      !Array.isArray(msg) &&
      msg.method === 'tools/call' &&
      msg.id !== undefined &&
      msg.id !== null
    ) {
      const meta = msg.params?._meta;
      pending.set(makeIdKey(msg.id), {
        callId: meta?.call_id ?? crypto.randomUUID(),
        workflowId: meta?.workflow_id ?? workflowId,
        toolName: String(msg.params?.name ?? 'unknown_tool'),
        params: msg.params,
        retryOfCallId: meta?.retry_of_call_id ?? null,
        model: meta?.model ?? defaultModel,
        startMs: performance.now(),
      });
    }
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${rawLine}\n`);
    }
  });

  input.on('end', () => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.end();
    }
  });

  // Child -> Proxy -> Client
  attachLineReader(child.stdout, (rawLine) => {
    const msg = parseJsonSafe(rawLine);
    if (
      msg &&
      !Array.isArray(msg) &&
      msg.id !== undefined &&
      msg.id !== null &&
      (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
    ) {
      const key = makeIdKey(msg.id);
      const entry = pending.get(key);
      if (entry) {
        pending.delete(key);
        interceptor.recordToolCall({
          callId: entry.callId,
          workflowId: entry.workflowId,
          toolName: entry.toolName,
          serverName,
          params: entry.params,
          result: Object.hasOwn(msg, 'result') ? msg.result : undefined,
          rpcError: Object.hasOwn(msg, 'error') ? msg.error : undefined,
          latencyMs: performance.now() - entry.startMs,
          retryOfCallId: entry.retryOfCallId,
          model: entry.model,
        });
      }
    }
    if (output && !output.destroyed && output.writable) {
      output.write(`${rawLine}\n`);
    }
  });

  const done = new Promise((resolve, reject) => {
    child.once('error', (err) => {
      if (finalized) return;
      finalized = true;
      flushOrphanedCalls(1, null);
      if (ownsStore) store.close();
      reject(err);
    });

    child.once('close', (code, signal) => {
      if (finalized) return;
      finalized = true;
      flushOrphanedCalls(code, signal);
      if (ownsStore) store.close();
      resolve({ code: code ?? (signal ? 1 : 0), signal, backend: store.backend });
    });
  });

  return {
    child,
    store,
    done,
    stop() {
      if (!child.killed) {
        child.kill();
      }
    },
  };
}

export function parseProxyArgs(argv) {
  const separatorIdx = argv.indexOf('--');
  const flagArgs = separatorIdx === -1 ? argv : argv.slice(0, separatorIdx);
  const cmdArgs = separatorIdx === -1 ? [] : argv.slice(separatorIdx + 1);

  const opts = {
    storePath: process.env.AUTOSTEP_STORE ?? './autostep-traces.sqlite',
    backend: process.env.AUTOSTEP_BACKEND ?? 'auto',
    serverName: process.env.AUTOSTEP_SERVER ?? undefined,
    workflowId: process.env.AUTOSTEP_WORKFLOW ?? 'default',
    pricingPath: process.env.AUTOSTEP_PRICING ?? undefined,
    defaultModel: process.env.AUTOSTEP_MODEL || undefined,
    command: cmdArgs[0],
    args: cmdArgs.slice(1),
  };

  for (let i = 0; i < flagArgs.length; i += 1) {
    const arg = flagArgs[i];
    const next = flagArgs[i + 1];
    switch (arg) {
      case '--store':
        opts.storePath = next;
        i += 1;
        break;
      case '--backend':
        opts.backend = next;
        i += 1;
        break;
      case '--server':
        opts.serverName = next;
        i += 1;
        break;
      case '--workflow':
        opts.workflowId = next;
        i += 1;
        break;
      case '--pricing':
        opts.pricingPath = next;
        i += 1;
        break;
      case '--model':
        opts.defaultModel = next;
        i += 1;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}. Use --help for usage.`);
    }
  }

  return opts;
}

async function runCli() {
  const opts = parseProxyArgs(process.argv.slice(2));
  if (opts.help || !opts.command) {
    process.stderr.write(
      'Usage: node src/proxy.mjs [--store path] [--backend auto|sqlite|jsonl] [--server name] [--workflow id] [--pricing file.json] [--model name] -- <cmd> [args...]\n',
    );
    process.exit(opts.help ? 0 : 1);
  }

  const pricingConfig = opts.pricingPath
    ? JSON.parse(fs.readFileSync(path.resolve(opts.pricingPath), 'utf8'))
    : {};

  const proxy = await startStdioProxy({
    command: opts.command,
    args: opts.args,
    storePath: opts.storePath,
    backend: opts.backend,
    serverName: opts.serverName,
    workflowId: opts.workflowId,
    pricingConfig,
    defaultModel: opts.defaultModel,
  });

  const forwardSignal = (sig) => {
    if (!proxy.child.killed) proxy.child.kill(sig);
  };
  process.once('SIGINT', () => forwardSignal('SIGINT'));
  process.once('SIGTERM', () => forwardSignal('SIGTERM'));

  const result = await proxy.done;
  process.exit(result.code);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(`[autostep-proxy] ${err.message}\n`);
    process.exit(1);
  });
}
