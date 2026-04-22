-- rc_rock schema
-- Design notes: see README.md §6 数据模型

CREATE TABLE IF NOT EXISTS providers (
    id                TEXT PRIMARY KEY,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    url_template      TEXT    NOT NULL,
    method            TEXT    NOT NULL DEFAULT 'POST',
    header_template   JSONB   NOT NULL DEFAULT '{}'::jsonb,
    body_template     TEXT,
    timeout_ms        INTEGER NOT NULL DEFAULT 10000,
    concurrency       INTEGER NOT NULL DEFAULT 10,
    max_attempts      INTEGER NOT NULL DEFAULT 6,
    backoff_policy    JSONB   NOT NULL DEFAULT '{"initial_ms":60000,"factor":5,"max_ms":43200000}'::jsonb,
    log_redact_paths  JSONB   NOT NULL DEFAULT '[]'::jsonb,
    custom_adapter    TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
    id                BIGSERIAL PRIMARY KEY,
    idempotency_key   TEXT        NOT NULL UNIQUE,
    source_system     TEXT        NOT NULL,
    provider_id       TEXT        NOT NULL REFERENCES providers(id),
    payload           JSONB       NOT NULL,
    status            TEXT        NOT NULL CHECK (status IN
                          ('pending','in_flight','succeeded','failed','retrying','dead')),
    attempts          INTEGER     NOT NULL DEFAULT 0,
    next_retry_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error        JSONB,
    trace_id          TEXT        NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_attempt_at  TIMESTAMPTZ,
    last_attempt_at   TIMESTAMPTZ,
    completed_at      TIMESTAMPTZ
);

-- Dispatcher hot-path index: per-provider, oldest-due-first scan.
-- Partial index keeps it small; only live tasks are included.
CREATE INDEX IF NOT EXISTS idx_notifications_dispatch
    ON notifications (provider_id, next_retry_at)
    WHERE status IN ('pending', 'retrying');

-- Operational lookups
CREATE INDEX IF NOT EXISTS idx_notifications_status_created
    ON notifications (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_source
    ON notifications (source_system, created_at DESC);

-- Dead-letter view: no physical table, just a semantic alias for status='dead'.
-- See README §6 for the rationale (avoiding dual-write consistency).
CREATE OR REPLACE VIEW dead_letters AS
    SELECT * FROM notifications WHERE status = 'dead';
