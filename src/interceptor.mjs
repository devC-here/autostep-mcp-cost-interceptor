/**
 * Programmatic MCP `tools/call` interceptor middleware and shared telemetry
 * recording helpers.
 *
 * Wraps tool handlers or generic `tools/call` dispatchers without mutating
 * arguments, payloads, or thrown error instances.
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createPricingTable, extractTokenUsage } from './pricing.mjs';

const KNOWN_ERROR_PATTERNS = [
  ['RATE_LIMITED', /\b(429|rate[_\s-]?limit(?:ed)?|too many requests)\b/i],
  ['TIMEOUT', /\b(timeout|timed[_\s-]?out|etimedout|deadline exceeded)\b/i],
  ['UNAVAILABLE', /\b(503|service unavailable|overloaded)\b/i],
  ['UNAUTHORIZED', /\b(401|403|unauthorized|forbidden)\b/i],
  ['NOT_FOUND', /\b(404|not[_\s-]?found)\b/i],
];

/**
 * Derive a compact machine-readable error_code from a thrown error, an MCP
 * `isError: true` result, or a JSON-RPC error object.
 */
export function extractErrorCode({ error, result, rpcError } = {}) {
  if (rpcError && typeof rpcError === 'object') {
    if (rpcError.data?.code) return String(rpcError.data.code);
    if (rpcError.code !== undefined && rpcError.code !== null) return String(rpcError.code);
    return 'RPC_ERROR';
  }

  if (error !== undefined && error !== null) {
    if (typeof error === 'object') {
      if (error.code !== undefined && error.code !== null && String(error.code).trim()) {
        return String(error.code).trim();
      }
      if (error.status !== undefined && error.status !== null) {
        return `HTTP_${error.status}`;
      }
      if (error.name && error.name !== 'Error') return String(error.name);
      const msg = typeof error.message === 'string' ? error.message : '';
      for (const [label, pattern] of KNOWN_ERROR_PATTERNS) {
        if (pattern.test(msg)) return label;
      }
    }
    return 'ERROR';
  }

  if (result?.isError) {
    if (result._meta?.error_code) return String(result._meta.error_code);
    if (result.error?.code !== undefined) return String(result.error.code);
    const text = Array.isArray(result.content)
      ? result.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join(' ')
      : String(result.content ?? '');
    for (const [label, pattern] of KNOWN_ERROR_PATTERNS) {
      if (pattern.test(text)) return label;
    }
    return 'TOOL_ERROR';
  }

  return null;
}

/**
 * Create a reusable interceptor bound to a store and pricing table.
 *
 * @param {object} config
 * @param {object} config.store Telemetry store returned by `openStore()`.
 * @param {object} [config.pricing] Pricing table returned by `createPricingTable()`.
 * @param {string} [config.serverName='mcp-server'] Logical MCP server name.
 * @param {string} [config.workflowId='default'] Default workflow identifier.
 * @param {string} [config.defaultModel] Optional fallback model override.
 * @param {(event: object) => void} [config.onEvent] Optional live observer callback.
 */
export function createInterceptor(config = {}) {
  const {
    store,
    pricing = createPricingTable(),
    serverName = 'mcp-server',
    workflowId = 'default',
    defaultModel = undefined,
    onEvent = null,
  } = config;

  if (!store || typeof store.record !== 'function') {
    throw new TypeError('createInterceptor requires a store with a record() method');
  }

  function recordToolCall({
    callId,
    workflowId: callWorkflowId,
    toolName,
    serverName: callServerName,
    args,
    params,
    result,
    error,
    rpcError,
    latencyMs,
    retryOfCallId,
    model: explicitModel,
    timestamp,
  }) {
    const isError = Boolean(error !== undefined && error !== null) || Boolean(rpcError) || Boolean(result?.isError);
    const status = isError ? 'error' : 'ok';
    const errorCode = isError ? extractErrorCode({ error, result, rpcError }) : null;

    const usage = extractTokenUsage({
      args,
      params,
      result: rpcError ? undefined : result,
      fallbackOutput: rpcError ? rpcError.message : error?.message,
    });

    const effectiveServer = callServerName ?? serverName;
    const effectiveModel = explicitModel ?? usage.model ?? defaultModel;
    const cost = pricing.estimateCost({
      toolName,
      serverName: effectiveServer,
      model: effectiveModel,
      inputTokens: usage.inputTokens,
      outputTokens: isError && !result?.isError ? 0 : usage.outputTokens,
    });

    const event = store.record({
      call_id: callId ?? crypto.randomUUID(),
      workflow_id: callWorkflowId ?? workflowId,
      tool_name: toolName,
      server_name: effectiveServer,
      model: cost.model,
      latency_ms: latencyMs ?? 0,
      input_tokens: usage.inputTokens,
      output_tokens: isError && !result?.isError ? 0 : usage.outputTokens,
      estimated_cost_usd: cost.estimatedCostUsd,
      status,
      error_code: errorCode,
      retry_of_call_id: retryOfCallId ?? null,
      timestamp: timestamp ?? new Date().toISOString(),
    });

    if (typeof onEvent === 'function') {
      onEvent(event);
    }
    return event;
  }

  /**
   * Wrap an async tool handler `(args, context) => result`.
   * Preserves exact input arguments, resolved result reference, and thrown error.
   */
  function wrapToolHandler(toolName, handler, options = {}) {
    if (typeof handler !== 'function') {
      throw new TypeError(`Handler for "${toolName}" must be a function`);
    }
    return async function interceptedToolHandler(args, context = {}) {
      const meta = args && typeof args === 'object' ? args._meta : undefined;
      const callId =
        context?.callId ??
        context?.call_id ??
        meta?.call_id ??
        crypto.randomUUID();
      const callWorkflowId =
        context?.workflowId ??
        context?.workflow_id ??
        meta?.workflow_id ??
        options.workflowId ??
        workflowId;
      const retryOfCallId =
        context?.retryOfCallId ??
        context?.retry_of_call_id ??
        meta?.retry_of_call_id ??
        options.retryOfCallId ??
        null;
      const explicitModel = context?.model ?? meta?.model ?? options.model;
      const callServerName = context?.serverName ?? options.serverName ?? serverName;

      const start = performance.now();
      try {
        const result = await handler(args, context);
        const latencyMs = performance.now() - start;
        recordToolCall({
          callId,
          workflowId: callWorkflowId,
          toolName,
          serverName: callServerName,
          args,
          result,
          latencyMs,
          retryOfCallId,
          model: explicitModel,
        });
        return result;
      } catch (error) {
        const latencyMs = performance.now() - start;
        recordToolCall({
          callId,
          workflowId: callWorkflowId,
          toolName,
          serverName: callServerName,
          args,
          error,
          latencyMs,
          retryOfCallId,
          model: explicitModel,
        });
        throw error;
      }
    };
  }

  /**
   * Wrap a generic MCP `tools/call` dispatcher `(params, context) => result`.
   */
  function wrapToolsCallDispatcher(dispatchFn, options = {}) {
    if (typeof dispatchFn !== 'function') {
      throw new TypeError('dispatchFn must be a function');
    }
    return async function interceptedDispatcher(params, context = {}) {
      const toolName = String(params?.name ?? 'unknown_tool');
      const meta = params?._meta;
      const callId =
        context?.callId ??
        context?.call_id ??
        meta?.call_id ??
        crypto.randomUUID();
      const callWorkflowId =
        context?.workflowId ??
        context?.workflow_id ??
        meta?.workflow_id ??
        options.workflowId ??
        workflowId;
      const retryOfCallId =
        context?.retryOfCallId ??
        context?.retry_of_call_id ??
        meta?.retry_of_call_id ??
        options.retryOfCallId ??
        null;
      const explicitModel = context?.model ?? meta?.model ?? options.model;
      const callServerName = context?.serverName ?? options.serverName ?? serverName;

      const start = performance.now();
      try {
        const result = await dispatchFn(params, context);
        const latencyMs = performance.now() - start;
        recordToolCall({
          callId,
          workflowId: callWorkflowId,
          toolName,
          serverName: callServerName,
          params,
          result,
          latencyMs,
          retryOfCallId,
          model: explicitModel,
        });
        return result;
      } catch (error) {
        const latencyMs = performance.now() - start;
        recordToolCall({
          callId,
          workflowId: callWorkflowId,
          toolName,
          serverName: callServerName,
          params,
          error,
          latencyMs,
          retryOfCallId,
          model: explicitModel,
        });
        throw error;
      }
    };
  }

  return {
    store,
    pricing,
    serverName,
    workflowId,
    recordToolCall,
    wrapToolHandler,
    wrapToolsCallDispatcher,
  };
}
