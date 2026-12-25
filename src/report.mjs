#!/usr/bin/env node
/**
 * Automated Workflow P&L / Bottleneck ROI Card generator.
 *
 * Outputs:
 *   - JSON summary
 *   - Crisp Markdown tables
 *   - Self-contained styled HTML report (zero external CDN links, strict XSS escaping)
 *
 * CLI usage:
 *   node src/report.mjs --store ./traces.sqlite --out-dir ./out [--format json,md,html] [--title "..."]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundUsd } from './pricing.mjs';
import { openStore } from './store.mjs';

function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function round4(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10_000) / 10_000;
}

/**
 * Compute linear-interpolated percentile (matching PostgreSQL PERCENTILE_CONT).
 */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = values
    .map(Number)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return round2(sorted[0]);
  const clamped = Math.min(1, Math.max(0, p));
  const rank = clamped * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return round2(sorted[low]);
  const weight = rank - low;
  return round2(sorted[low] + (sorted[high] - sorted[low]) * weight);
}

/** Strict HTML escaping for every dynamic value rendered in HTML/SVG. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeMd(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ');
}

function fmtUsd(value) {
  const num = Number(value) || 0;
  if (num > 0 && num < 0.01) return `$${num.toFixed(4)}`;
  return `$${num.toFixed(4)}`;
}

function fmtUsdShort(value) {
  const num = Number(value) || 0;
  return `$${num.toFixed(4)}`;
}

function fmtPct(ratio) {
  return `${((Number(ratio) || 0) * 100).toFixed(1)}%`;
}

function fmtMs(value) {
  return `${round2(value).toFixed(1)} ms`;
}

function fmtInt(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US');
}

/**
 * Determine retry-waste membership matching `postgres_schema.sql`:
 *   - Superseded call (referenced by another call's `retry_of_call_id`), OR
 *   - Retry attempt (`retry_of_call_id` set) that ended in `error`.
 */
function buildSupersededSet(events) {
  const superseded = new Set();
  for (const ev of events) {
    if (ev.retry_of_call_id) {
      superseded.add(ev.retry_of_call_id);
    }
  }
  return superseded;
}

function isRetryWaste(ev, supersededSet) {
  return supersededSet.has(ev.call_id) || (Boolean(ev.retry_of_call_id) && ev.status === 'error');
}

function isStandaloneError(ev, supersededSet) {
  return ev.status === 'error' && !supersededSet.has(ev.call_id) && !ev.retry_of_call_id;
}

/**
 * Build a complete Workflow P&L / Bottleneck ROI Card report object.
 */
export function generateReport(events = [], options = {}) {
  const {
    title = 'Autostep Workflow P&L & Bottleneck ROI Card',
    generatedAt = new Date().toISOString(),
    oversizedThresholdTokens = 2500,
    highLatencyMs = 500,
    highErrorRate = 0.1,
    oversizedReductionFactor = 0.4,
    unretriedErrorRecoveryFactor = 0.5,
    topN = 10,
  } = options;

  const list = Array.isArray(events) ? events : [];
  const supersededSet = buildSupersededSet(list);

  let okCalls = 0;
  let errorCalls = 0;
  let retryCalls = 0;
  let totalCostUsd = 0;
  let retryWasteUsd = 0;
  let errorCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const latencies = [];

  const workflowMap = new Map();
  const toolMap = new Map();

  for (const ev of list) {
    const cost = Number(ev.estimated_cost_usd) || 0;
    const latency = Number(ev.latency_ms) || 0;
    const inTok = Number(ev.input_tokens) || 0;
    const outTok = Number(ev.output_tokens) || 0;
    const wasted = isRetryWaste(ev, supersededSet);
    const standaloneErr = isStandaloneError(ev, supersededSet);

    if (ev.status === 'error') errorCalls += 1;
    else okCalls += 1;
    if (ev.retry_of_call_id) retryCalls += 1;

    totalCostUsd += cost;
    if (wasted) retryWasteUsd += cost;
    if (standaloneErr) errorCostUsd += cost;
    totalInputTokens += inTok;
    totalOutputTokens += outTok;
    latencies.push(latency);

    // Per-workflow accumulator
    let wf = workflowMap.get(ev.workflow_id);
    if (!wf) {
      wf = {
        workflow_id: ev.workflow_id,
        total_calls: 0,
        ok_calls: 0,
        error_calls: 0,
        retry_calls: 0,
        total_cost_usd: 0,
        retry_waste_usd: 0,
        error_cost_usd: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        latencies: [],
      };
      workflowMap.set(ev.workflow_id, wf);
    }
    wf.total_calls += 1;
    if (ev.status === 'error') wf.error_calls += 1;
    else wf.ok_calls += 1;
    if (ev.retry_of_call_id) wf.retry_calls += 1;
    wf.total_cost_usd += cost;
    if (wasted) wf.retry_waste_usd += cost;
    if (standaloneErr) wf.error_cost_usd += cost;
    wf.total_input_tokens += inTok;
    wf.total_output_tokens += outTok;
    wf.latencies.push(latency);

    // Per-(server, tool) accumulator
    const toolKey = `${ev.server_name}::${ev.tool_name}`;
    let tool = toolMap.get(toolKey);
    if (!tool) {
      tool = {
        server_name: ev.server_name,
        tool_name: ev.tool_name,
        total_calls: 0,
        ok_calls: 0,
        error_calls: 0,
        retry_calls: 0,
        total_cost_usd: 0,
        retry_waste_usd: 0,
        error_cost_usd: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        non_wasted_cost_usd: 0,
        latencies: [],
        error_codes: new Map(),
      };
      toolMap.set(toolKey, tool);
    }
    tool.total_calls += 1;
    if (ev.status === 'error') {
      tool.error_calls += 1;
      const code = ev.error_code ?? 'ERROR';
      tool.error_codes.set(code, (tool.error_codes.get(code) ?? 0) + 1);
    } else {
      tool.ok_calls += 1;
    }
    if (ev.retry_of_call_id) tool.retry_calls += 1;
    tool.total_cost_usd += cost;
    if (wasted) tool.retry_waste_usd += cost;
    else tool.non_wasted_cost_usd += cost;
    if (standaloneErr) tool.error_cost_usd += cost;
    tool.total_input_tokens += inTok;
    tool.total_output_tokens += outTok;
    tool.latencies.push(latency);
  }

  const totalCalls = list.length;
  const roundedTotalCost = roundUsd(totalCostUsd);
  const roundedRetryWaste = roundUsd(retryWasteUsd);
  const roundedErrorCost = roundUsd(errorCostUsd);

  const workflows = Array.from(workflowMap.values())
    .map((wf) => ({
      workflow_id: wf.workflow_id,
      total_calls: wf.total_calls,
      ok_calls: wf.ok_calls,
      error_calls: wf.error_calls,
      error_rate: round4(wf.total_calls > 0 ? wf.error_calls / wf.total_calls : 0),
      total_cost_usd: roundUsd(wf.total_cost_usd),
      cost_share_pct: roundedTotalCost > 0 ? round2((wf.total_cost_usd / totalCostUsd) * 100) : 0,
      retry_calls: wf.retry_calls,
      retry_waste_usd: roundUsd(wf.retry_waste_usd),
      error_cost_usd: roundUsd(wf.error_cost_usd),
      total_input_tokens: wf.total_input_tokens,
      total_output_tokens: wf.total_output_tokens,
      latency_avg_ms: wf.latencies.length > 0
        ? round2(wf.latencies.reduce((a, b) => a + b, 0) / wf.latencies.length)
        : 0,
      latency_p95_ms: percentile(wf.latencies, 0.95),
    }))
    .sort((a, b) => b.total_cost_usd - a.total_cost_usd);

  const toolRows = Array.from(toolMap.values()).map((tool) => {
    const errorRate = tool.total_calls > 0 ? tool.error_calls / tool.total_calls : 0;
    const avgOut = tool.total_calls > 0 ? tool.total_output_tokens / tool.total_calls : 0;
    const avgIn = tool.total_calls > 0 ? tool.total_input_tokens / tool.total_calls : 0;
    const p95 = percentile(tool.latencies, 0.95);
    const avgLat = tool.latencies.length > 0
      ? round2(tool.latencies.reduce((a, b) => a + b, 0) / tool.latencies.length)
      : 0;

    const flags = [];
    if (p95 >= highLatencyMs) flags.push('HIGH_LATENCY');
    if (errorRate >= highErrorRate) flags.push('HIGH_ERROR_RATE');
    if (tool.retry_calls >= 1) flags.push('RETRY_LOOP');
    if (avgOut >= oversizedThresholdTokens) flags.push('OVERSIZED_OUTPUT');

    const topErrorCodes = Array.from(tool.error_codes.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([code, count]) => ({ code, count }));

    return {
      server_name: tool.server_name,
      tool_name: tool.tool_name,
      total_calls: tool.total_calls,
      error_calls: tool.error_calls,
      error_rate: round4(errorRate),
      retry_calls: tool.retry_calls,
      total_cost_usd: roundUsd(tool.total_cost_usd),
      cost_share_pct: roundedTotalCost > 0 ? round2((tool.total_cost_usd / totalCostUsd) * 100) : 0,
      retry_waste_usd: roundUsd(tool.retry_waste_usd),
      error_cost_usd: roundUsd(tool.error_cost_usd),
      non_wasted_cost_usd: roundUsd(tool.non_wasted_cost_usd),
      avg_cost_per_call_usd: roundUsd(tool.total_calls > 0 ? tool.total_cost_usd / tool.total_calls : 0),
      avg_input_tokens: round2(avgIn),
      avg_output_tokens: round2(avgOut),
      latency_avg_ms: avgLat,
      latency_p95_ms: p95,
      bottleneck_flags: flags,
      top_error_codes: topErrorCodes,
      severity_score: round4(errorRate * 2 + p95 / 1000 + tool.retry_calls * 0.25 + (avgOut >= oversizedThresholdTokens ? 0.3 : 0)),
    };
  });

  const topCostDrivers = [...toolRows]
    .sort((a, b) => b.total_cost_usd - a.total_cost_usd || b.total_calls - a.total_calls)
    .slice(0, topN)
    .map(({ non_wasted_cost_usd, severity_score, ...rest }) => rest);

  const topSlowFailingTools = [...toolRows]
    .filter((t) => t.bottleneck_flags.length > 0 || t.error_calls > 0 || t.retry_calls > 0 || t.latency_p95_ms > 0)
    .sort((a, b) => b.severity_score - a.severity_score || b.total_cost_usd - a.total_cost_usd)
    .slice(0, topN)
    .map(({ non_wasted_cost_usd, severity_score, ...rest }) => rest);

  // Conservative, non-overlapping savings model capped at total spend.
  let oversizedSavingsRaw = 0;
  const oversizedTools = [];
  for (const tool of toolRows) {
    if (tool.avg_output_tokens >= oversizedThresholdTokens) {
      // Exclude retry waste & standalone error cost to avoid double-counting.
      const eligibleUsefulCost = Math.max(0, tool.non_wasted_cost_usd - tool.error_cost_usd);
      const saving = eligibleUsefulCost * oversizedReductionFactor;
      if (saving > 0) {
        oversizedSavingsRaw += saving;
        oversizedTools.push(tool.tool_name);
      }
    }
  }

  const savingsBreakdown = [];
  if (roundedRetryWaste > 0) {
    savingsBreakdown.push({
      category: 'Retry Elimination',
      estimated_savings_usd: roundedRetryWaste,
      rationale: `${retryCalls} retry attempt(s) superseded or still failing; fix via backoff, jitter, and idempotency keys.`,
    });
  }
  const roundedOversizedSavings = roundUsd(oversizedSavingsRaw);
  if (roundedOversizedSavings > 0) {
    savingsBreakdown.push({
      category: 'Payload Truncation',
      estimated_savings_usd: roundedOversizedSavings,
      rationale: `Tools averaging >= ${fmtInt(oversizedThresholdTokens)} output tokens (${oversizedTools.join(', ')}); ~${Math.round(oversizedReductionFactor * 100)}% reduction via top-k/pagination.`,
    });
  }
  const roundedErrorSavings = roundUsd(roundedErrorCost * unretriedErrorRecoveryFactor);
  if (roundedErrorSavings > 0) {
    savingsBreakdown.push({
      category: 'Error Guardrails',
      estimated_savings_usd: roundedErrorSavings,
      rationale: `Standalone failed call spend ${fmtUsdShort(roundedErrorCost)}; ~${Math.round(unretriedErrorRecoveryFactor * 100)}% recoverable via pre-flight schema/rate checks.`,
    });
  }

  const rawSavingsTotal = savingsBreakdown.reduce((acc, s) => acc + s.estimated_savings_usd, 0);
  const estimatedSavingsOpportunityUsd = roundUsd(Math.min(roundedTotalCost, rawSavingsTotal));
  const savingsPct = roundedTotalCost > 0
    ? round2((estimatedSavingsOpportunityUsd / roundedTotalCost) * 100)
    : 0;

  return {
    title,
    generated_at: generatedAt,
    total_calls: totalCalls,
    ok_calls: okCalls,
    error_calls: errorCalls,
    error_rate: round4(totalCalls > 0 ? errorCalls / totalCalls : 0),
    total_cost_usd: roundedTotalCost,
    retry_calls: retryCalls,
    retry_waste_usd: roundedRetryWaste,
    error_cost_usd: roundedErrorCost,
    total_input_tokens: totalInputTokens,
    total_output_tokens: totalOutputTokens,
    latency_avg_ms: latencies.length > 0
      ? round2(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0,
    latency_p50_ms: percentile(latencies, 0.5),
    latency_p95_ms: percentile(latencies, 0.95),
    latency_max_ms: latencies.length > 0 ? round2(Math.max(...latencies)) : 0,
    estimated_savings_opportunity_usd: estimatedSavingsOpportunityUsd,
    savings_pct: savingsPct,
    savings_breakdown: savingsBreakdown,
    workflows,
    top_cost_drivers: topCostDrivers,
    top_slow_failing_tools: topSlowFailingTools,
  };
}

/** Render the ROI card as crisp GitHub-Flavored Markdown. */
export function renderMarkdown(report) {
  const lines = [
    `# ${escapeMd(report.title)}`,
    '',
    `Generated: \`${escapeMd(report.generated_at)}\``,
    '',
    '## Executive KPIs',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| Total Tool Calls | ${fmtInt(report.total_calls)} (${fmtInt(report.ok_calls)} ok / ${fmtInt(report.error_calls)} err) |`,
    `| Total Estimated Spend | ${fmtUsd(report.total_cost_usd)} |`,
    `| Error Rate | ${fmtPct(report.error_rate)} |`,
    `| Retry Waste | ${fmtUsd(report.retry_waste_usd)} (${fmtInt(report.retry_calls)} retries) |`,
    `| Latency (p50 / p95 / max) | ${fmtMs(report.latency_p50_ms)} / ${fmtMs(report.latency_p95_ms)} / ${fmtMs(report.latency_max_ms)} |`,
    `| Total Tokens (in / out) | ${fmtInt(report.total_input_tokens)} / ${fmtInt(report.total_output_tokens)} |`,
    `| Est. Savings Opportunity | **${fmtUsd(report.estimated_savings_opportunity_usd)}** (${report.savings_pct.toFixed(1)}% of spend) |`,
    '',
    '## Per-Workflow P&L',
    '',
    '| Workflow | Calls | Error Rate | Spend | Share | Retry Waste | Avg Out Tok | P95 Latency |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  if (report.workflows.length === 0) {
    lines.push('| *(no events)* | 0 | 0.0% | $0.0000 | 0.0% | $0.0000 | 0 | 0.0 ms |');
  } else {
    for (const wf of report.workflows) {
      const avgOut = wf.total_calls > 0 ? Math.round(wf.total_output_tokens / wf.total_calls) : 0;
      lines.push(
        `| \`${escapeMd(wf.workflow_id)}\` | ${fmtInt(wf.total_calls)} | ${fmtPct(wf.error_rate)} | ${fmtUsd(wf.total_cost_usd)} | ${wf.cost_share_pct.toFixed(1)}% | ${fmtUsd(wf.retry_waste_usd)} | ${fmtInt(avgOut)} | ${fmtMs(wf.latency_p95_ms)} |`,
      );
    }
  }

  lines.push(
    '',
    '## Top Cost Drivers',
    '',
    '| Server / Tool | Calls | Spend | Share | Retry Waste | Avg Cost | Avg Out Tok | Flags |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  );

  if (report.top_cost_drivers.length === 0) {
    lines.push('| *(none)* | 0 | $0.0000 | 0.0% | $0.0000 | $0.0000 | 0 | - |');
  } else {
    for (const t of report.top_cost_drivers) {
      const flags = t.bottleneck_flags.length > 0 ? t.bottleneck_flags.join(', ') : 'OK';
      lines.push(
        `| \`${escapeMd(t.server_name)}:${escapeMd(t.tool_name)}\` | ${fmtInt(t.total_calls)} | ${fmtUsd(t.total_cost_usd)} | ${t.cost_share_pct.toFixed(1)}% | ${fmtUsd(t.retry_waste_usd)} | ${fmtUsd(t.avg_cost_per_call_usd)} | ${fmtInt(t.avg_output_tokens)} | ${escapeMd(flags)} |`,
      );
    }
  }

  lines.push(
    '',
    '## Top Slow & Failing Tools',
    '',
    '| Server / Tool | Calls | Errors | Retries | P95 Latency | Top Error Codes |',
    '| --- | ---: | ---: | ---: | ---: | --- |',
  );

  if (report.top_slow_failing_tools.length === 0) {
    lines.push('| *(none)* | 0 | 0 | 0 | 0.0 ms | - |');
  } else {
    for (const t of report.top_slow_failing_tools) {
      const errCodes = t.top_error_codes?.length
        ? t.top_error_codes.map((e) => `${escapeMd(e.code)} (${e.count})`).join(', ')
        : '-';
      lines.push(
        `| \`${escapeMd(t.server_name)}:${escapeMd(t.tool_name)}\` | ${fmtInt(t.total_calls)} | ${fmtInt(t.error_calls)} (${fmtPct(t.error_rate)}) | ${fmtInt(t.retry_calls)} | ${fmtMs(t.latency_p95_ms)} | ${errCodes} |`,
      );
    }
  }

  lines.push('', '## Estimated Savings Opportunities', '');
  if (report.savings_breakdown.length === 0) {
    lines.push('- No immediate optimization opportunities flagged.');
  } else {
    for (const item of report.savings_breakdown) {
      lines.push(`- **${escapeMd(item.category)} (${fmtUsd(item.estimated_savings_usd)}):** ${escapeMd(item.rationale)}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

function buildCostDriverSvg(drivers) {
  const rows = drivers.slice(0, 7);
  if (rows.length === 0) {
    return '<p class="muted">No tool calls recorded.</p>';
  }
  const maxCost = Math.max(...rows.map((d) => d.total_cost_usd), 0.0001);
  const labelW = 195;
  const barAreaW = 360;
  const valueW = 145;
  const totalW = labelW + barAreaW + valueW;
  const rowH = 34;
  const topPad = 14;
  const totalH = topPad + rows.length * rowH + 28;

  const bars = rows.map((d, idx) => {
    const y = topPad + idx * rowH;
    const totalBarW = Math.max(2, (d.total_cost_usd / maxCost) * barAreaW);
    const wasteRatio = d.total_cost_usd > 0 ? Math.min(1, d.retry_waste_usd / d.total_cost_usd) : 0;
    const wasteW = Math.round(totalBarW * wasteRatio * 10) / 10;
    const usefulW = Math.max(0, Math.round((totalBarW - wasteW) * 10) / 10);
    const label = `${d.tool_name}`;
    const trimmedLabel = label.length > 26 ? `${label.slice(0, 25)}…` : label;
    const valueText = d.retry_waste_usd > 0
      ? `${fmtUsd(d.total_cost_usd)} (${fmtUsd(d.retry_waste_usd)} waste)`
      : `${fmtUsd(d.total_cost_usd)} (${d.cost_share_pct.toFixed(1)}%)`;

    return `
      <g>
        <text x="${labelW - 10}" y="${y + 16}" text-anchor="end" class="svg-label">${escapeHtml(trimmedLabel)}</text>
        <rect x="${labelW}" y="${y + 4}" width="${barAreaW}" height="18" rx="4" class="svg-track" />
        ${usefulW > 0 ? `<rect x="${labelW}" y="${y + 4}" width="${usefulW}" height="18" rx="4" class="svg-bar-useful" />` : ''}
        ${wasteW > 0 ? `<rect x="${labelW + usefulW}" y="${y + 4}" width="${wasteW}" height="18" rx="3" class="svg-bar-waste" />` : ''}
        <text x="${labelW + barAreaW + 10}" y="${y + 16}" class="svg-value">${escapeHtml(valueText)}</text>
      </g>`;
  }).join('');

  const legendY = totalH - 12;
  return `
    <svg viewBox="0 0 ${totalW} ${totalH}" class="chart-svg" role="img" aria-label="Cost drivers vs retry waste">
      ${bars}
      <rect x="${labelW}" y="${legendY - 9}" width="10" height="10" rx="2" class="svg-bar-useful" />
      <text x="${labelW + 15}" y="${legendY}" class="svg-legend">Direct / Useful Spend</text>
      <rect x="${labelW + 155}" y="${legendY - 9}" width="10" height="10" rx="2" class="svg-bar-waste" />
      <text x="${labelW + 170}" y="${legendY}" class="svg-legend">Retry Waste</text>
    </svg>`;
}

function renderFlagPills(flags) {
  if (!flags || flags.length === 0) return '<span class="pill pill-ok">HEALTHY</span>';
  return flags.map((flag) => {
    const cls = flag === 'HIGH_ERROR_RATE' || flag === 'RETRY_LOOP'
      ? 'pill-bad'
      : flag === 'HIGH_LATENCY'
        ? 'pill-warn'
        : 'pill-info';
    return `<span class="pill ${cls}">${escapeHtml(flag)}</span>`;
  }).join(' ');
}

/**
 * Render a fully self-contained, XSS-safe HTML ROI Card with zero external links.
 */
export function renderHtml(report) {
  const maxWfCost = Math.max(...report.workflows.map((w) => w.total_cost_usd), 0.0001);
  const workflowRowsHtml = report.workflows.length === 0
    ? '<tr><td colspan="7" class="muted">No events recorded.</td></tr>'
    : report.workflows.map((wf) => {
      const shareWidth = Math.max(2, (wf.total_cost_usd / maxWfCost) * 100).toFixed(1);
      const wasteWidth = wf.total_cost_usd > 0
        ? Math.min(100, (wf.retry_waste_usd / wf.total_cost_usd) * 100).toFixed(1)
        : '0.0';
      return `
        <tr>
          <td class="mono">${escapeHtml(wf.workflow_id)}</td>
          <td class="num">${fmtInt(wf.total_calls)}</td>
          <td class="num">${escapeHtml(fmtPct(wf.error_rate))}</td>
          <td class="num">${escapeHtml(fmtUsd(wf.total_cost_usd))}</td>
          <td class="bar-cell">
            <div class="css-bar-track" style="width:${shareWidth}%">
              <div class="css-bar-fill"></div>
              <div class="css-bar-waste" style="width:${wasteWidth}%"></div>
            </div>
            <span class="bar-pct">${wf.cost_share_pct.toFixed(1)}%</span>
          </td>
          <td class="num ${wf.retry_waste_usd > 0 ? 'text-rose' : ''}">${escapeHtml(fmtUsd(wf.retry_waste_usd))}</td>
          <td class="num">${escapeHtml(fmtMs(wf.latency_p95_ms))}</td>
        </tr>`;
    }).join('');

  const costDriverRowsHtml = report.top_cost_drivers.length === 0
    ? '<tr><td colspan="6" class="muted">No tool calls recorded.</td></tr>'
    : report.top_cost_drivers.map((t) => `
      <tr>
        <td class="mono"><span class="srv">${escapeHtml(t.server_name)}:</span>${escapeHtml(t.tool_name)}</td>
        <td class="num">${fmtInt(t.total_calls)}</td>
        <td class="num">${escapeHtml(fmtUsd(t.total_cost_usd))}</td>
        <td class="num ${t.retry_waste_usd > 0 ? 'text-rose' : ''}">${escapeHtml(fmtUsd(t.retry_waste_usd))}</td>
        <td class="num">${fmtInt(t.avg_output_tokens)}</td>
        <td>${renderFlagPills(t.bottleneck_flags)}</td>
      </tr>`).join('');

  const bottleneckRowsHtml = report.top_slow_failing_tools.length === 0
    ? '<tr><td colspan="5" class="muted">No bottlenecks detected.</td></tr>'
    : report.top_slow_failing_tools.map((t) => {
      const codes = t.top_error_codes?.length
        ? t.top_error_codes.map((e) => `${escapeHtml(e.code)} (${e.count})`).join(', ')
        : '<span class="muted">—</span>';
      return `
        <tr>
          <td class="mono"><span class="srv">${escapeHtml(t.server_name)}:</span>${escapeHtml(t.tool_name)}</td>
          <td class="num">${fmtInt(t.error_calls)} / ${fmtInt(t.total_calls)}</td>
          <td class="num">${fmtInt(t.retry_calls)}</td>
          <td class="num">${escapeHtml(fmtMs(t.latency_p95_ms))}</td>
          <td class="mono">${codes}</td>
        </tr>`;
    }).join('');

  const savingsHtml = report.savings_breakdown.length === 0
    ? '<p class="muted">No optimization opportunities flagged in this window.</p>'
    : report.savings_breakdown.map((s) => {
      const pct = report.total_cost_usd > 0
        ? Math.min(100, (s.estimated_savings_usd / report.total_cost_usd) * 100).toFixed(1)
        : '0.0';
      return `
        <div class="saving-item">
          <div class="saving-head">
            <strong>${escapeHtml(s.category)}</strong>
            <span class="saving-amt">${escapeHtml(fmtUsd(s.estimated_savings_usd))} <span class="muted">(${pct}%)</span></span>
          </div>
          <div class="css-bar-track full"><div class="css-bar-save" style="width:${pct}%"></div></div>
          <p class="saving-desc">${escapeHtml(s.rationale)}</p>
        </div>`;
    }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(report.title)}</title>
<style>
  :root {
    --bg: #0b1020;
    --panel: #131a2e;
    --panel-alt: #19223a;
    --border: #25304f;
    --text: #e6ecf5;
    --muted: #93a1be;
    --accent: #38bdf8;
    --emerald: #34d399;
    --amber: #fbbf24;
    --rose: #fb7185;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 24px 48px;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: radial-gradient(circle at top right, #162344 0%, var(--bg) 52%);
    color: var(--text);
    line-height: 1.45;
  }
  .container { max-width: 1120px; margin: 0 auto; }
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 18px;
    margin-bottom: 24px;
  }
  h1 { margin: 0; font-size: 1.65rem; letter-spacing: -0.02em; }
  .subtitle { color: var(--muted); font-size: 0.9rem; margin: 4px 0 0; }
  .badge {
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--accent);
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.35);
    padding: 4px 10px;
    border-radius: 999px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
    gap: 14px;
    margin-bottom: 24px;
  }
  .kpi {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
  }
  .kpi-label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi-value { font-size: 1.45rem; font-weight: 700; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 0.78rem; color: var(--muted); margin-top: 4px; font-variant-numeric: tabular-nums; }
  .text-rose { color: var(--rose); }
  .text-emerald { color: var(--emerald); }
  .text-amber { color: var(--amber); }
  .grid-2 {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
    gap: 18px;
    margin-bottom: 22px;
  }
  @media (max-width: 880px) { .grid-2 { grid-template-columns: 1fr; } }
  section.card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
    margin-bottom: 22px;
  }
  .grid-2 > section.card { margin-bottom: 0; }
  h2 { margin: 0 0 14px; font-size: 1.05rem; letter-spacing: -0.01em; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.87rem; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: middle; }
  th { font-size: 0.73rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; }
  .srv { color: var(--muted); }
  .muted { color: var(--muted); }
  .pill {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 600;
    letter-spacing: 0.03em;
    margin: 1px 2px 1px 0;
  }
  .pill-ok { background: rgba(52, 211, 153, 0.14); color: var(--emerald); border: 1px solid rgba(52, 211, 153, 0.35); }
  .pill-bad { background: rgba(251, 113, 133, 0.14); color: var(--rose); border: 1px solid rgba(251, 113, 133, 0.35); }
  .pill-warn { background: rgba(251, 191, 36, 0.14); color: var(--amber); border: 1px solid rgba(251, 191, 36, 0.35); }
  .pill-info { background: rgba(56, 189, 248, 0.14); color: var(--accent); border: 1px solid rgba(56, 189, 248, 0.35); }
  .chart-svg { width: 100%; height: auto; display: block; }
  .svg-label { fill: var(--text); font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .svg-value { fill: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  .svg-legend { fill: var(--muted); font-size: 10.5px; }
  .svg-track { fill: var(--panel-alt); }
  .svg-bar-useful { fill: var(--accent); }
  .svg-bar-waste { fill: var(--rose); }
  .bar-cell { min-width: 150px; }
  .css-bar-track {
    position: relative;
    display: inline-flex;
    height: 10px;
    background: var(--panel-alt);
    border-radius: 999px;
    overflow: hidden;
    vertical-align: middle;
    max-width: 100px;
  }
  .css-bar-track.full { display: flex; width: 100%; max-width: none; height: 7px; margin: 6px 0; }
  .css-bar-fill { background: var(--accent); flex: 1; }
  .css-bar-waste { background: var(--rose); height: 100%; }
  .css-bar-save { background: var(--emerald); height: 100%; border-radius: 999px; }
  .bar-pct { font-size: 0.78rem; color: var(--muted); margin-left: 6px; font-variant-numeric: tabular-nums; }
  .saving-item { margin-bottom: 14px; }
  .saving-item:last-child { margin-bottom: 0; }
  .saving-head { display: flex; justify-content: space-between; font-size: 0.88rem; }
  .saving-amt { color: var(--emerald); font-weight: 600; font-variant-numeric: tabular-nums; }
  .saving-desc { margin: 2px 0 0; font-size: 0.8rem; color: var(--muted); }
  footer { color: var(--muted); font-size: 0.78rem; text-align: center; margin-top: 12px; }
  @media print {
    body { background: #fff; color: #111; padding: 12px; }
    .kpi, section.card { border-color: #cbd5e1; background: #fff; break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="container">
  <header>
    <div>
      <h1>${escapeHtml(report.title)}</h1>
      <p class="subtitle">Generated ${escapeHtml(report.generated_at)} &middot; Self-contained offline report (zero external assets)</p>
    </div>
    <span class="badge">MCP Unit Economics</span>
  </header>

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">Total Calls</div>
      <div class="kpi-value">${fmtInt(report.total_calls)}</div>
      <div class="kpi-sub">${fmtInt(report.ok_calls)} ok &middot; ${fmtInt(report.error_calls)} err</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Total Spend</div>
      <div class="kpi-value">${escapeHtml(fmtUsd(report.total_cost_usd))}</div>
      <div class="kpi-sub">${fmtInt(report.total_input_tokens)} in / ${fmtInt(report.total_output_tokens)} out tok</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Error Rate</div>
      <div class="kpi-value ${report.error_rate >= 0.1 ? 'text-rose' : ''}">${escapeHtml(fmtPct(report.error_rate))}</div>
      <div class="kpi-sub">Standalone err cost ${escapeHtml(fmtUsd(report.error_cost_usd))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Retry Waste</div>
      <div class="kpi-value ${report.retry_waste_usd > 0 ? 'text-rose' : ''}">${escapeHtml(fmtUsd(report.retry_waste_usd))}</div>
      <div class="kpi-sub">${fmtInt(report.retry_calls)} retry attempt(s)</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Latency P95</div>
      <div class="kpi-value ${report.latency_p95_ms >= 500 ? 'text-amber' : ''}">${escapeHtml(fmtMs(report.latency_p95_ms))}</div>
      <div class="kpi-sub">p50 ${escapeHtml(fmtMs(report.latency_p50_ms))} &middot; max ${escapeHtml(fmtMs(report.latency_max_ms))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Est. Savings</div>
      <div class="kpi-value text-emerald">${escapeHtml(fmtUsd(report.estimated_savings_opportunity_usd))}</div>
      <div class="kpi-sub">${report.savings_pct.toFixed(1)}% of total spend</div>
    </div>
  </div>

  <div class="grid-2">
    <section class="card">
      <h2>Cost Drivers: Useful Spend vs Retry Waste</h2>
      ${buildCostDriverSvg(report.top_cost_drivers)}
    </section>
    <section class="card">
      <h2>Savings Opportunities</h2>
      ${savingsHtml}
    </section>
  </div>

  <section class="card" style="margin-top:22px;">
    <h2>Per-Workflow P&amp;L</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th class="num">Calls</th>
            <th class="num">Error Rate</th>
            <th class="num">Spend</th>
            <th>Cost Share</th>
            <th class="num">Retry Waste</th>
            <th class="num">P95 Latency</th>
          </tr>
        </thead>
        <tbody>${workflowRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <h2>Top Cost Drivers</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th class="num">Calls</th>
            <th class="num">Total Spend</th>
            <th class="num">Retry Waste</th>
            <th class="num">Avg Out Tok</th>
            <th>Flags</th>
          </tr>
        </thead>
        <tbody>${costDriverRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <h2>Top Slow &amp; Failing Tools</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th class="num">Errors / Calls</th>
            <th class="num">Retries</th>
            <th class="num">P95 Latency</th>
            <th>Error Codes</th>
          </tr>
        </thead>
        <tbody>${bottleneckRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <footer>Autostep MCP Cost Interceptor &middot; Local telemetry aggregated with zero external dependencies</footer>
</div>
</body>
</html>
`;
}

export function writeReportFiles(report, outDir, formats = ['json', 'md', 'html'], baseName = 'roi-card') {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const written = {};
  for (const fmt of formats) {
    if (fmt === 'json') {
      const target = path.join(dir, `${baseName}.json`);
      fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      written.json = target;
    } else if (fmt === 'md') {
      const target = path.join(dir, `${baseName}.md`);
      fs.writeFileSync(target, renderMarkdown(report), 'utf8');
      written.md = target;
    } else if (fmt === 'html') {
      const target = path.join(dir, `${baseName}.html`);
      fs.writeFileSync(target, renderHtml(report), 'utf8');
      written.html = target;
    }
  }
  return written;
}

async function runCli() {
  const argv = process.argv.slice(2);
  let storePath = process.env.AUTOSTEP_STORE ?? './autostep-traces.sqlite';
  let backend = process.env.AUTOSTEP_BACKEND ?? 'auto';
  let outDir = './out';
  let baseName = 'roi-card';
  let formats = ['json', 'md', 'html'];
  let workflowId;
  let title;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--store':
        storePath = next;
        i += 1;
        break;
      case '--backend':
        backend = next;
        i += 1;
        break;
      case '--out-dir':
        outDir = next;
        i += 1;
        break;
      case '--name':
        baseName = next;
        i += 1;
        break;
      case '--format':
        formats = next.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        i += 1;
        break;
      case '--workflow':
        workflowId = next;
        i += 1;
        break;
      case '--title':
        title = next;
        i += 1;
        break;
      case '--help':
      case '-h':
        process.stderr.write(
          'Usage: node src/report.mjs [--store path] [--backend auto|sqlite|jsonl] [--out-dir dir] [--name base] [--format json,md,html] [--workflow id] [--title text]\n',
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }

  const store = await openStore({ filePath: storePath, backend });
  try {
    const events = store.query(workflowId ? { workflowId } : {});
    const report = generateReport(events, title ? { title } : {});
    const written = writeReportFiles(report, outDir, formats, baseName);
    process.stdout.write(`${JSON.stringify({ events: events.length, backend: store.backend, written }, null, 2)}\n`);
  } finally {
    store.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(`[autostep-report] ${err.message}\n`);
    process.exit(1);
  });
}
