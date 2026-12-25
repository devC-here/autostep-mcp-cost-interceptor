/**
 * Configurable per-model and per-tool pricing table plus deterministic token
 * usage extraction and cost estimation helpers.
 *
 * Rates are expressed in USD per 1,000,000 tokens (`inputPer1MTokens`,
 * `outputPer1MTokens`) plus an optional flat per-call API fee (`flatUsd`).
 */

export const DEFAULT_MODEL_NAME = 'claude-sonnet-4';

export const DEFAULT_MODEL_RATES = Object.freeze({
  default: Object.freeze({ inputPer1MTokens: 3.0, outputPer1MTokens: 15.0 }),
  'claude-opus-4': Object.freeze({ inputPer1MTokens: 15.0, outputPer1MTokens: 75.0 }),
  'claude-sonnet-4': Object.freeze({ inputPer1MTokens: 3.0, outputPer1MTokens: 15.0 }),
  'claude-haiku-4': Object.freeze({ inputPer1MTokens: 0.8, outputPer1MTokens: 4.0 }),
  'gpt-5': Object.freeze({ inputPer1MTokens: 1.25, outputPer1MTokens: 10.0 }),
  'gpt-4.1': Object.freeze({ inputPer1MTokens: 2.0, outputPer1MTokens: 8.0 }),
  'gpt-4o': Object.freeze({ inputPer1MTokens: 2.5, outputPer1MTokens: 10.0 }),
  'gpt-4o-mini': Object.freeze({ inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 }),
  'gemini-2.5-pro': Object.freeze({ inputPer1MTokens: 1.25, outputPer1MTokens: 10.0 }),
  'gemini-2.5-flash': Object.freeze({ inputPer1MTokens: 0.3, outputPer1MTokens: 2.5 }),
});

export const DEFAULT_TOOL_RATES = Object.freeze({
  crm_enrich_company: Object.freeze({ flatUsd: 0.08, model: 'claude-haiku-4' }),
  pdf_ocr_extract: Object.freeze({ flatUsd: 0.04, model: 'claude-sonnet-4' }),
  sql_warehouse_query: Object.freeze({ flatUsd: 0.012, model: 'claude-sonnet-4' }),
  web_search: Object.freeze({ flatUsd: 0.005, model: 'gpt-4o-mini' }),
  vector_rag_query: Object.freeze({ flatUsd: 0.002, model: 'claude-sonnet-4' }),
  llm_summarize_thread: Object.freeze({ flatUsd: 0, model: 'claude-sonnet-4' }),
  llm_deep_research: Object.freeze({ flatUsd: 0, model: 'claude-opus-4' }),
  slack_post_message: Object.freeze({ flatUsd: 0, model: 'gpt-4o-mini' }),
  jira_create_issue: Object.freeze({ flatUsd: 0, model: 'gpt-4o-mini' }),
});

/** Round USD amounts cleanly to 6 decimal places (micro-dollars). */
export function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 1_000_000) / 1_000_000;
}

function toNonNegativeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function toNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

/**
 * Fast deterministic token count estimate (~4 characters per token).
 * Handles strings, MCP content block arrays, and arbitrary JSON values.
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') {
    return value.length === 0 ? 0 : Math.ceil(value.length / 4);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return 1;
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) {
      if (item && typeof item === 'object' && typeof item.text === 'string') {
        total += estimateTokens(item.text);
      } else if (item && typeof item === 'object' && typeof item.data === 'string') {
        // Binary/base64 MCP blocks (images/audio) approximate compact token cost.
        total += Math.min(2048, Math.ceil(item.data.length / 16));
      } else {
        total += estimateTokens(item);
      }
    }
    return total;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Math.ceil(serialized.length / 4) : 0;
  } catch {
    return Math.ceil(String(value).length / 4);
  }
}

function readUsageObject(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const inputRaw =
    candidate.input_tokens ??
    candidate.prompt_tokens ??
    candidate.inputTokens ??
    candidate.promptTokens;
  const outputRaw =
    candidate.output_tokens ??
    candidate.completion_tokens ??
    candidate.outputTokens ??
    candidate.completionTokens;

  if (inputRaw === undefined && outputRaw === undefined) return null;
  return {
    inputTokens: toNonNegativeInt(inputRaw, 0),
    outputTokens: toNonNegativeInt(outputRaw, 0),
    source: 'metadata',
  };
}

/**
 * Extract token usage and optional model identifier from MCP call params/result.
 * Falls back to deterministic character-length estimates when explicit usage
 * metadata is absent.
 */
export function extractTokenUsage({ args, params, result, fallbackOutput } = {}) {
  const effectiveArgs = args !== undefined ? args : params?.arguments;
  const metaUsage =
    readUsageObject(result?.usage) ??
    readUsageObject(result?._meta?.usage) ??
    readUsageObject(result?.meta?.usage) ??
    readUsageObject(params?._meta?.usage);

  const model =
    result?._meta?.model ??
    result?.model ??
    params?._meta?.model ??
    null;

  if (metaUsage) {
    return {
      inputTokens: metaUsage.inputTokens,
      outputTokens: metaUsage.outputTokens,
      model: typeof model === 'string' && model.trim() ? model.trim() : null,
      source: 'metadata',
    };
  }

  const inputTokens = estimateTokens(effectiveArgs);
  const outputPayload =
    result?.content !== undefined
      ? result.content
      : fallbackOutput !== undefined
        ? fallbackOutput
        : result;
  const outputTokens = estimateTokens(outputPayload);

  return {
    inputTokens,
    outputTokens,
    model: typeof model === 'string' && model.trim() ? model.trim() : null,
    source: 'estimated',
  };
}

/**
 * Build a configurable pricing table instance.
 *
 * Lookup precedence for a call:
 *   1. `tools["<serverName>:<toolName>"]`
 *   2. `tools["<toolName>"]`
 *   3. `models[explicitModel]` -> `models[toolRule.model]` -> `models[defaultModel]` -> `models.default`
 *
 * Tool rules may specify `flatUsd` (additive), `model`, and/or direct
 * `inputPer1MTokens` / `outputPer1MTokens` overrides.
 */
export function createPricingTable(config = {}) {
  const defaultModel = config.defaultModel ?? DEFAULT_MODEL_NAME;
  const models = {
    ...DEFAULT_MODEL_RATES,
    ...(config.models ?? {}),
  };
  const tools = {
    ...DEFAULT_TOOL_RATES,
    ...(config.tools ?? {}),
  };

  function resolveToolRule(toolName, serverName) {
    if (serverName && toolName) {
      const qualified = `${serverName}:${toolName}`;
      if (Object.hasOwn(tools, qualified)) return tools[qualified];
    }
    if (toolName && Object.hasOwn(tools, toolName)) {
      return tools[toolName];
    }
    return {};
  }

  function resolveRate({ toolName, serverName, model } = {}) {
    const toolRule = resolveToolRule(toolName, serverName);
    const resolvedModel =
      (typeof model === 'string' && model.trim() ? model.trim() : null) ??
      toolRule.model ??
      defaultModel;

    const modelRate = Object.hasOwn(models, resolvedModel)
      ? models[resolvedModel]
      : models[defaultModel] ?? models.default ?? DEFAULT_MODEL_RATES.default;

    return {
      model: Object.hasOwn(models, resolvedModel) ? resolvedModel : (model ?? defaultModel),
      inputPer1MTokens: toNonNegativeNumber(
        toolRule.inputPer1MTokens,
        toNonNegativeNumber(modelRate.inputPer1MTokens, DEFAULT_MODEL_RATES.default.inputPer1MTokens)
      ),
      outputPer1MTokens: toNonNegativeNumber(
        toolRule.outputPer1MTokens,
        toNonNegativeNumber(modelRate.outputPer1MTokens, DEFAULT_MODEL_RATES.default.outputPer1MTokens)
      ),
      flatUsd: toNonNegativeNumber(toolRule.flatUsd, 0),
    };
  }

  function estimateCost({ toolName, serverName, model, inputTokens = 0, outputTokens = 0 } = {}) {
    const rate = resolveRate({ toolName, serverName, model });
    const inTok = toNonNegativeInt(inputTokens, 0);
    const outTok = toNonNegativeInt(outputTokens, 0);
    const tokenCost =
      (inTok / 1_000_000) * rate.inputPer1MTokens +
      (outTok / 1_000_000) * rate.outputPer1MTokens;
    const totalUsd = roundUsd(rate.flatUsd + tokenCost);
    return {
      estimatedCostUsd: totalUsd,
      flatUsd: roundUsd(rate.flatUsd),
      tokenCostUsd: roundUsd(tokenCost),
      model: rate.model,
      rate,
    };
  }

  function toJSON() {
    return {
      defaultModel,
      models: structuredClone(models),
      tools: structuredClone(tools),
    };
  }

  return {
    defaultModel,
    resolveRate,
    estimateCost,
    toJSON,
  };
}
