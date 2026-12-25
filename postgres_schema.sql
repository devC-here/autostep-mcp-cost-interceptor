-- ============================================================================
-- Autostep MCP Cost Interceptor — Production PostgreSQL Schema (PG 15+)
-- ============================================================================
-- Drop-in schema matching the exact local SQLite / JSONL event model.
-- Apply with: psql "$DATABASE_URL" -f postgres_schema.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS mcp_tool_calls (
    call_id            TEXT             PRIMARY KEY,
    workflow_id        TEXT             NOT NULL,
    tool_name          TEXT             NOT NULL,
    server_name        TEXT             NOT NULL,
    model              TEXT,
    latency_ms         DOUBLE PRECISION NOT NULL CHECK (latency_ms >= 0),
    input_tokens       INTEGER          NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens      INTEGER          NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    estimated_cost_usd NUMERIC(14, 6)   NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
    status             TEXT             NOT NULL CHECK (status IN ('ok', 'error')),
    error_code         TEXT,
    retry_of_call_id   TEXT             REFERENCES mcp_tool_calls(call_id)
                                        ON DELETE SET NULL
                                        DEFERRABLE INITIALLY DEFERRED,
    timestamp          TIMESTAMPTZ      NOT NULL DEFAULT NOW()
);

-- Optional database-managed pricing overrides matching src/pricing.mjs
CREATE TABLE IF NOT EXISTS mcp_pricing_overrides (
    override_id           BIGSERIAL      PRIMARY KEY,
    scope_type            TEXT           NOT NULL CHECK (scope_type IN ('model', 'tool', 'server_tool')),
    scope_key             TEXT           NOT NULL,
    model_override        TEXT,
    input_per_1m_tokens   NUMERIC(12, 6) CHECK (input_per_1m_tokens >= 0),
    output_per_1m_tokens  NUMERIC(12, 6) CHECK (output_per_1m_tokens >= 0),
    flat_usd              NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (flat_usd >= 0),
    updated_at            TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
    UNIQUE (scope_type, scope_key)
);

-- Core operational & analytical indexes
CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_workflow_ts
    ON mcp_tool_calls (workflow_id, timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_tool_ts
    ON mcp_tool_calls (server_name, tool_name, timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_timestamp
    ON mcp_tool_calls (timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_errors
    ON mcp_tool_calls (server_name, tool_name, error_code)
    WHERE status = 'error';

CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_retry_of
    ON mcp_tool_calls (retry_of_call_id)
    WHERE retry_of_call_id IS NOT NULL;

-- ============================================================================
-- Analytical Views (identical semantics to src/report.mjs)
-- ============================================================================

-- Retry-waste rule:
--   A call's cost is classified as retry waste when either:
--     1. Another call retried it (superseded attempt), OR
--     2. It is itself a retry (retry_of_call_id IS NOT NULL) that ended in error.
--   Standalone unretried errors are tracked separately as error_cost_usd.

CREATE OR REPLACE VIEW v_workflow_pnl AS
WITH annotated AS (
    SELECT
        c.*,
        EXISTS (
            SELECT 1
            FROM mcp_tool_calls child
            WHERE child.retry_of_call_id = c.call_id
        ) AS was_superseded
    FROM mcp_tool_calls c
),
totals AS (
    SELECT COALESCE(SUM(estimated_cost_usd), 0) AS grand_total_cost_usd
    FROM mcp_tool_calls
)
SELECT
    a.workflow_id,
    COUNT(*)::BIGINT                                                          AS total_calls,
    COUNT(*) FILTER (WHERE a.status = 'ok')::BIGINT                           AS ok_calls,
    COUNT(*) FILTER (WHERE a.status = 'error')::BIGINT                        AS error_calls,
    ROUND(
        (COUNT(*) FILTER (WHERE a.status = 'error'))::NUMERIC / NULLIF(COUNT(*), 0),
        4
    )                                                                         AS error_rate,
    ROUND(SUM(a.estimated_cost_usd), 6)                                       AS total_cost_usd,
    ROUND(
        SUM(a.estimated_cost_usd) * 100.0 / NULLIF(MAX(t.grand_total_cost_usd), 0),
        2
    )                                                                         AS cost_share_pct,
    COUNT(*) FILTER (WHERE a.retry_of_call_id IS NOT NULL)::BIGINT            AS retry_calls,
    ROUND(
        COALESCE(
            SUM(a.estimated_cost_usd) FILTER (
                WHERE a.was_superseded
                   OR (a.retry_of_call_id IS NOT NULL AND a.status = 'error')
            ),
            0
        ),
        6
    )                                                                         AS retry_waste_usd,
    ROUND(
        COALESCE(
            SUM(a.estimated_cost_usd) FILTER (
                WHERE a.status = 'error'
                  AND NOT a.was_superseded
                  AND a.retry_of_call_id IS NULL
            ),
            0
        ),
        6
    )                                                                         AS error_cost_usd,
    SUM(a.input_tokens)::BIGINT                                               AS total_input_tokens,
    SUM(a.output_tokens)::BIGINT                                              AS total_output_tokens,
    ROUND(AVG(a.latency_ms)::NUMERIC, 2)                                      AS latency_avg_ms,
    ROUND(
        PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY a.latency_ms)::NUMERIC,
        2
    )                                                                         AS latency_p50_ms,
    ROUND(
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY a.latency_ms)::NUMERIC,
        2
    )                                                                         AS latency_p95_ms,
    ROUND(MAX(a.latency_ms)::NUMERIC, 2)                                      AS latency_max_ms,
    MIN(a.timestamp)                                                          AS first_call_at,
    MAX(a.timestamp)                                                          AS last_call_at
FROM annotated a
CROSS JOIN totals t
GROUP BY a.workflow_id
ORDER BY total_cost_usd DESC;

CREATE OR REPLACE VIEW v_tool_cost_drivers AS
WITH annotated AS (
    SELECT
        c.*,
        EXISTS (
            SELECT 1
            FROM mcp_tool_calls child
            WHERE child.retry_of_call_id = c.call_id
        ) AS was_superseded
    FROM mcp_tool_calls c
),
totals AS (
    SELECT COALESCE(SUM(estimated_cost_usd), 0) AS grand_total_cost_usd
    FROM mcp_tool_calls
)
SELECT
    a.server_name,
    a.tool_name,
    COUNT(*)::BIGINT                                                          AS total_calls,
    COUNT(*) FILTER (WHERE a.status = 'error')::BIGINT                        AS error_calls,
    ROUND(
        (COUNT(*) FILTER (WHERE a.status = 'error'))::NUMERIC / NULLIF(COUNT(*), 0),
        4
    )                                                                         AS error_rate,
    COUNT(*) FILTER (WHERE a.retry_of_call_id IS NOT NULL)::BIGINT            AS retry_calls,
    ROUND(SUM(a.estimated_cost_usd), 6)                                       AS total_cost_usd,
    ROUND(
        SUM(a.estimated_cost_usd) * 100.0 / NULLIF(MAX(t.grand_total_cost_usd), 0),
        2
    )                                                                         AS cost_share_pct,
    ROUND(
        COALESCE(
            SUM(a.estimated_cost_usd) FILTER (
                WHERE a.was_superseded
                   OR (a.retry_of_call_id IS NOT NULL AND a.status = 'error')
            ),
            0
        ),
        6
    )                                                                         AS retry_waste_usd,
    ROUND(AVG(a.estimated_cost_usd), 6)                                       AS avg_cost_per_call_usd,
    ROUND(AVG(a.input_tokens)::NUMERIC, 1)                                    AS avg_input_tokens,
    ROUND(AVG(a.output_tokens)::NUMERIC, 1)                                   AS avg_output_tokens,
    ROUND(AVG(a.latency_ms)::NUMERIC, 2)                                      AS latency_avg_ms,
    ROUND(
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY a.latency_ms)::NUMERIC,
        2
    )                                                                         AS latency_p95_ms
FROM annotated a
CROSS JOIN totals t
GROUP BY a.server_name, a.tool_name
ORDER BY total_cost_usd DESC;

CREATE OR REPLACE VIEW v_retry_chains AS
WITH RECURSIVE chains AS (
    SELECT
        c.call_id        AS root_call_id,
        c.call_id,
        c.workflow_id,
        c.server_name,
        c.tool_name,
        c.status,
        c.error_code,
        c.estimated_cost_usd,
        c.latency_ms,
        c.timestamp,
        0                AS retry_depth
    FROM mcp_tool_calls c
    WHERE c.retry_of_call_id IS NULL
      AND EXISTS (
          SELECT 1
          FROM mcp_tool_calls child
          WHERE child.retry_of_call_id = c.call_id
      )

    UNION ALL

    SELECT
        ch.root_call_id,
        c.call_id,
        c.workflow_id,
        c.server_name,
        c.tool_name,
        c.status,
        c.error_code,
        c.estimated_cost_usd,
        c.latency_ms,
        c.timestamp,
        ch.retry_depth + 1
    FROM mcp_tool_calls c
    JOIN chains ch ON c.retry_of_call_id = ch.call_id
),
marked AS (
    SELECT
        ch.*,
        EXISTS (
            SELECT 1
            FROM mcp_tool_calls child
            WHERE child.retry_of_call_id = ch.call_id
        ) AS was_superseded
    FROM chains ch
)
SELECT
    root_call_id,
    workflow_id,
    server_name,
    tool_name,
    COUNT(*)::BIGINT                                                          AS chain_attempts,
    MAX(retry_depth)                                                          AS max_retry_depth,
    BOOL_OR(status = 'ok')                                                    AS eventually_succeeded,
    ROUND(SUM(estimated_cost_usd), 6)                                         AS total_chain_cost_usd,
    ROUND(
        COALESCE(
            SUM(estimated_cost_usd) FILTER (
                WHERE was_superseded
                   OR (retry_depth > 0 AND status = 'error')
            ),
            0
        ),
        6
    )                                                                         AS retry_waste_usd,
    ROUND(SUM(latency_ms)::NUMERIC, 2)                                        AS total_chain_latency_ms,
    MIN(timestamp)                                                            AS started_at,
    MAX(timestamp)                                                            AS finished_at
FROM marked
GROUP BY root_call_id, workflow_id, server_name, tool_name
ORDER BY retry_waste_usd DESC, total_chain_latency_ms DESC;

CREATE OR REPLACE VIEW v_bottlenecks AS
SELECT
    server_name,
    tool_name,
    total_calls,
    error_calls,
    error_rate,
    retry_calls,
    retry_waste_usd,
    total_cost_usd,
    avg_output_tokens,
    latency_avg_ms,
    latency_p95_ms,
    ARRAY_REMOVE(ARRAY[
        CASE WHEN latency_p95_ms >= 500 THEN 'HIGH_LATENCY' END,
        CASE WHEN error_rate >= 0.10 THEN 'HIGH_ERROR_RATE' END,
        CASE WHEN retry_calls >= 1 THEN 'RETRY_LOOP' END,
        CASE WHEN avg_output_tokens >= 2500 THEN 'OVERSIZED_OUTPUT' END
    ], NULL)                                                                  AS bottleneck_flags
FROM v_tool_cost_drivers
WHERE latency_p95_ms >= 500
   OR error_rate >= 0.10
   OR retry_calls >= 1
   OR avg_output_tokens >= 2500
ORDER BY
    (error_rate * 2.0 + latency_p95_ms / 1000.0 + retry_calls * 0.25) DESC,
    total_cost_usd DESC;
