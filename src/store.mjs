/**
 * Local persistence adapter for MCP tool-call telemetry.
 *
 * Uses native `node:sqlite` (`DatabaseSync`) when cleanly available and falls
 * back automatically to an atomic pure-JSONL store when requested or if
 * `node:sqlite` is unavailable or fails to initialize.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EVENT_FIELDS = Object.freeze([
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
]);

function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100) / 100;
}

function round6(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 1_000_000) / 1_000_000;
}

function toInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

/** Validate and normalize a raw tool-call event into the canonical schema. */
export function normalizeEvent(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Event must be an object');
  }
  const status = raw.status === 'error' ? 'error' : 'ok';
  const workflowId = String(raw.workflow_id ?? 'default').trim() || 'default';
  const toolName = String(raw.tool_name ?? '').trim();
  const serverName = String(raw.server_name ?? 'unknown').trim() || 'unknown';
  if (!toolName) {
    throw new TypeError('Event requires a non-empty tool_name');
  }

  return {
    call_id: raw.call_id ? String(raw.call_id) : crypto.randomUUID(),
    workflow_id: workflowId,
    tool_name: toolName,
    server_name: serverName,
    model: raw.model ? String(raw.model) : null,
    latency_ms: round2(raw.latency_ms ?? 0),
    input_tokens: toInt(raw.input_tokens ?? 0),
    output_tokens: toInt(raw.output_tokens ?? 0),
    estimated_cost_usd: round6(raw.estimated_cost_usd ?? 0),
    status,
    error_code: status === 'error' ? String(raw.error_code ?? 'UNKNOWN_ERROR') : (raw.error_code ? String(raw.error_code) : null),
    retry_of_call_id: raw.retry_of_call_id ? String(raw.retry_of_call_id) : null,
    timestamp: raw.timestamp ? new Date(raw.timestamp).toISOString() : new Date().toISOString(),
  };
}

function ensureParentDir(filePath) {
  if (!filePath || filePath === ':memory:') return;
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true });
}

function matchesFilter(event, filter = {}) {
  if (filter.workflowId && event.workflow_id !== filter.workflowId) return false;
  if (filter.toolName && event.tool_name !== filter.toolName) return false;
  if (filter.serverName && event.server_name !== filter.serverName) return false;
  if (filter.status && event.status !== filter.status) return false;
  if (filter.since && event.timestamp < filter.since) return false;
  if (filter.until && event.timestamp > filter.until) return false;
  return true;
}

const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_tool_calls (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id            TEXT    NOT NULL UNIQUE,
  workflow_id        TEXT    NOT NULL,
  tool_name          TEXT    NOT NULL,
  server_name        TEXT    NOT NULL,
  model              TEXT,
  latency_ms         REAL    NOT NULL CHECK (latency_ms >= 0),
  input_tokens       INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd REAL    NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  status             TEXT    NOT NULL CHECK (status IN ('ok', 'error')),
  error_code         TEXT,
  retry_of_call_id   TEXT,
  timestamp          TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_workflow ON mcp_tool_calls (workflow_id, seq);
CREATE INDEX IF NOT EXISTS idx_calls_tool ON mcp_tool_calls (server_name, tool_name, seq);
CREATE INDEX IF NOT EXISTS idx_calls_retry ON mcp_tool_calls (retry_of_call_id);
`;

async function createSqliteStore(filePath) {
  const { DatabaseSync } = await import('node:sqlite');
  const resolved = filePath === ':memory:' ? ':memory:' : path.resolve(filePath);
  if (resolved !== ':memory:') {
    ensureParentDir(resolved);
  }
  const db = new DatabaseSync(resolved);
  if (resolved !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }
  db.exec(SQLITE_SCHEMA_SQL);

  const insertStmt = db.prepare(`
    INSERT INTO mcp_tool_calls (
      call_id, workflow_id, tool_name, server_name, model,
      latency_ms, input_tokens, output_tokens, estimated_cost_usd,
      status, error_code, retry_of_call_id, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const getByIdStmt = db.prepare(`
    SELECT call_id, workflow_id, tool_name, server_name, model,
           latency_ms, input_tokens, output_tokens, estimated_cost_usd,
           status, error_code, retry_of_call_id, timestamp
    FROM mcp_tool_calls
    WHERE call_id = ?
  `);

  const countStmt = db.prepare('SELECT COUNT(*) AS cnt FROM mcp_tool_calls');

  let closed = false;

  function toPlainRow(row) {
    if (!row) return null;
    return {
      call_id: row.call_id,
      workflow_id: row.workflow_id,
      tool_name: row.tool_name,
      server_name: row.server_name,
      model: row.model ?? null,
      latency_ms: row.latency_ms,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      estimated_cost_usd: row.estimated_cost_usd,
      status: row.status,
      error_code: row.error_code ?? null,
      retry_of_call_id: row.retry_of_call_id ?? null,
      timestamp: row.timestamp,
    };
  }

  return {
    backend: 'sqlite',
    path: resolved,
    record(rawEvent) {
      if (closed) throw new Error('Store is closed');
      const event = normalizeEvent(rawEvent);
      insertStmt.run(
        event.call_id,
        event.workflow_id,
        event.tool_name,
        event.server_name,
        event.model,
        event.latency_ms,
        event.input_tokens,
        event.output_tokens,
        event.estimated_cost_usd,
        event.status,
        event.error_code,
        event.retry_of_call_id,
        event.timestamp,
      );
      return event;
    },
    getById(callId) {
      if (closed) throw new Error('Store is closed');
      return toPlainRow(getByIdStmt.get(String(callId)));
    },
    query(filter = {}) {
      if (closed) throw new Error('Store is closed');
      const clauses = [];
      const params = [];
      if (filter.workflowId) {
        clauses.push('workflow_id = ?');
        params.push(filter.workflowId);
      }
      if (filter.toolName) {
        clauses.push('tool_name = ?');
        params.push(filter.toolName);
      }
      if (filter.serverName) {
        clauses.push('server_name = ?');
        params.push(filter.serverName);
      }
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.since) {
        clauses.push('timestamp >= ?');
        params.push(filter.since);
      }
      if (filter.until) {
        clauses.push('timestamp <= ?');
        params.push(filter.until);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      let limitSql = '';
      if (Number.isInteger(filter.limit) && filter.limit > 0) {
        limitSql = 'LIMIT ?';
        params.push(filter.limit);
      }
      const stmt = db.prepare(`
        SELECT call_id, workflow_id, tool_name, server_name, model,
               latency_ms, input_tokens, output_tokens, estimated_cost_usd,
               status, error_code, retry_of_call_id, timestamp
        FROM mcp_tool_calls
        ${where}
        ORDER BY seq ASC
        ${limitSql}
      `);
      return stmt.all(...params).map(toPlainRow);
    },
    count() {
      if (closed) throw new Error('Store is closed');
      return Number(countStmt.get().cnt);
    },
    close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}

function createJsonlStore(filePath) {
  const resolved = path.resolve(filePath);
  ensureParentDir(resolved);
  if (!fs.existsSync(resolved)) {
    const tmp = `${resolved}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, '', 'utf8');
    fs.renameSync(tmp, resolved);
  }

  let closed = false;

  function readAll() {
    if (!fs.existsSync(resolved)) return [];
    const text = fs.readFileSync(resolved, 'utf8');
    if (!text) return [];
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rows.push(JSON.parse(trimmed));
    }
    return rows;
  }

  function writeAtomically(rows) {
    const content = rows.length > 0 ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    const tmp = `${resolved}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, resolved);
  }

  return {
    backend: 'jsonl',
    path: resolved,
    record(rawEvent) {
      if (closed) throw new Error('Store is closed');
      const event = normalizeEvent(rawEvent);
      const existing = readAll();
      if (existing.some((r) => r.call_id === event.call_id)) {
        throw new Error(`Duplicate call_id: ${event.call_id}`);
      }
      // Atomic append via temp-file swap guarantees no torn lines on crash.
      existing.push(event);
      writeAtomically(existing);
      return event;
    },
    getById(callId) {
      if (closed) throw new Error('Store is closed');
      const target = String(callId);
      return readAll().find((r) => r.call_id === target) ?? null;
    },
    query(filter = {}) {
      if (closed) throw new Error('Store is closed');
      let rows = readAll().filter((row) => matchesFilter(row, filter));
      if (Number.isInteger(filter.limit) && filter.limit > 0) {
        rows = rows.slice(0, filter.limit);
      }
      return rows;
    },
    count() {
      if (closed) throw new Error('Store is closed');
      return readAll().length;
    },
    close() {
      closed = true;
    },
  };
}

/**
 * Open a local telemetry store.
 *
 * @param {object} options
 * @param {string} [options.filePath='./autostep-traces.sqlite'] File path or ':memory:' for SQLite.
 * @param {'auto'|'sqlite'|'jsonl'} [options.backend='auto'] Storage engine selection.
 */
export async function openStore(options = {}) {
  const {
    filePath = './autostep-traces.sqlite',
    backend = 'auto',
  } = options;

  if (backend === 'jsonl' || (backend === 'auto' && filePath.toLowerCase().endsWith('.jsonl'))) {
    return createJsonlStore(filePath === ':memory:' ? './autostep-traces.jsonl' : filePath);
  }

  if (backend === 'sqlite') {
    return createSqliteStore(filePath);
  }

  try {
    return await createSqliteStore(filePath);
  } catch {
    const fallbackPath = filePath === ':memory:'
      ? './autostep-traces.jsonl'
      : filePath.replace(/\.(sqlite|db)$/i, '.jsonl');
    return createJsonlStore(fallbackPath === filePath ? `${filePath}.jsonl` : fallbackPath);
  }
}
