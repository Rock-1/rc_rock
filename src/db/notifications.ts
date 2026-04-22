import type { Pool, PoolClient, QueryResultRow } from 'pg';

import { metricsRegistry } from '../dispatcher/metrics.js';
import type { Notification, QueueDepthSnapshot, TaskStatus } from '../lib/types.js';
import { getPool } from './pool.js';

type Queryable = Pool | PoolClient;

type TransitionTarget = 'in_flight' | 'succeeded' | 'retrying' | 'dead';

const LEGAL_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['in_flight'],
  retrying: ['in_flight'],
  in_flight: ['succeeded', 'retrying', 'dead'],
  succeeded: [],
  failed: [],
  dead: [],
};

function mapNotification(row: QueryResultRow): Notification {
  return {
    id: Number(row.id),
    idempotencyKey: String(row.idempotency_key),
    sourceSystem: String(row.source_system),
    providerId: String(row.provider_id),
    payload: row.payload as Record<string, unknown>,
    status: row.status as TaskStatus,
    attempts: Number(row.attempts),
    nextRetryAt: new Date(row.next_retry_at),
    lastError: row.last_error === null ? null : (row.last_error as Record<string, unknown>),
    traceId: String(row.trace_id),
    createdAt: new Date(row.created_at),
    firstAttemptAt: row.first_attempt_at === null ? null : new Date(row.first_attempt_at),
    lastAttemptAt: row.last_attempt_at === null ? null : new Date(row.last_attempt_at),
    completedAt: row.completed_at === null ? null : new Date(row.completed_at),
  };
}

function allowedSources(target: TransitionTarget): readonly TaskStatus[] {
  switch (target) {
    case 'in_flight':
      return ['pending', 'retrying'];
    case 'succeeded':
    case 'retrying':
    case 'dead':
      return ['in_flight'];
  }
}

async function loadStatus(id: number, db: Queryable): Promise<TaskStatus | null> {
  const current = await db.query('SELECT status FROM notifications WHERE id = $1', [id]);
  const row = current.rows[0];
  return row === undefined ? null : (row.status as TaskStatus);
}

async function transitionNotification(params: {
  id: number;
  target: TransitionTarget;
  db?: Queryable;
  lastError?: Record<string, unknown> | null;
  nextRetryAt?: Date;
}): Promise<Notification> {
  const db = params.db ?? getPool();
  const fromStatuses = allowedSources(params.target);
  const result = await db.query(
    `
      UPDATE notifications
      SET
        status = $2,
        attempts = CASE WHEN $2 = 'in_flight' THEN attempts + 1 ELSE attempts END,
        first_attempt_at = CASE
          WHEN $2 = 'in_flight' THEN COALESCE(first_attempt_at, NOW())
          ELSE first_attempt_at
        END,
        last_attempt_at = CASE
          WHEN $2 = 'in_flight' THEN NOW()
          ELSE last_attempt_at
        END,
        next_retry_at = CASE
          WHEN $2 = 'retrying' THEN $3
          ELSE next_retry_at
        END,
        last_error = CASE
          WHEN $2 = 'succeeded' THEN NULL
          ELSE $4
        END,
        completed_at = CASE
          WHEN $2 IN ('succeeded', 'dead') THEN NOW()
          WHEN $2 IN ('retrying', 'in_flight') THEN NULL
          ELSE completed_at
        END
      WHERE id = $1 AND status = ANY($5::text[])
      RETURNING *
    `,
    [params.id, params.target, params.nextRetryAt ?? null, params.lastError ?? null, fromStatuses],
  );

  if (result.rowCount === 1) {
    const notification = mapNotification(result.rows[0]);
    metricsRegistry.incrementNotification(notification.providerId, notification.status);
    return notification;
  }

  const currentStatus = await loadStatus(params.id, db);
  const fromState = currentStatus ?? 'missing';
  throw new Error(`Illegal notification transition: ${fromState} -> ${params.target}`);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!LEGAL_TRANSITIONS[from].includes(to)) {
    throw new Error(`Illegal notification transition: ${from} -> ${to}`);
  }
}

export async function insertIdempotent(input: {
  idempotencyKey: string;
  sourceSystem: string;
  providerId: string;
  payload: Record<string, unknown>;
  traceId: string;
}): Promise<Notification> {
  const pool = getPool();
  const inserted = await pool.query(
    `
      INSERT INTO notifications (
        idempotency_key,
        source_system,
        provider_id,
        payload,
        status,
        trace_id
      ) VALUES ($1, $2, $3, $4, 'pending', $5)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *
    `,
    [input.idempotencyKey, input.sourceSystem, input.providerId, input.payload, input.traceId],
  );

  if (inserted.rowCount === 1) {
    const notification = mapNotification(inserted.rows[0]);
    metricsRegistry.incrementNotification(notification.providerId, notification.status);
    return notification;
  }

  const existing = await pool.query(
    'SELECT * FROM notifications WHERE idempotency_key = $1 LIMIT 1',
    [input.idempotencyKey],
  );

  if (existing.rowCount !== 1) {
    throw new Error(`Unable to resolve idempotent insert for key ${input.idempotencyKey}`);
  }

  return mapNotification(existing.rows[0]);
}

export async function getByIdempotencyKey(idempotencyKey: string): Promise<Notification | null> {
  const pool = getPool();
  const result = await pool.query(
    'SELECT * FROM notifications WHERE idempotency_key = $1 LIMIT 1',
    [idempotencyKey],
  );
  const row = result.rows[0];
  return row === undefined ? null : mapNotification(row);
}

export async function markInFlight(id: number, db?: Queryable): Promise<Notification> {
  return transitionNotification({ id, target: 'in_flight', db });
}

export async function markSucceeded(id: number, db?: Queryable): Promise<Notification> {
  return transitionNotification({ id, target: 'succeeded', db });
}

export async function markRetrying(
  id: number,
  nextRetryAt: Date,
  lastError: Record<string, unknown>,
  db?: Queryable,
): Promise<Notification> {
  return transitionNotification({
    id,
    target: 'retrying',
    nextRetryAt,
    lastError,
    db,
  });
}

export async function markDead(
  id: number,
  lastError: Record<string, unknown>,
  db?: Queryable,
): Promise<Notification> {
  return transitionNotification({
    id,
    target: 'dead',
    lastError,
    db,
  });
}

export async function queueDepthByProviderStatus(): Promise<QueueDepthSnapshot[]> {
  const pool = getPool();
  const result = await pool.query(
    `
      SELECT provider_id, status, COUNT(*)::bigint AS count
      FROM notifications
      GROUP BY provider_id, status
      ORDER BY provider_id ASC, status ASC
    `,
  );

  return result.rows.map((row) => ({
    providerId: String(row.provider_id),
    status: row.status as TaskStatus,
    count: Number(row.count),
  }));
}

export async function replayNotifications(params: {
  providerId?: string;
  status?: 'dead';
  maxRatePerSec: number;
}): Promise<number> {
  const pool = getPool();
  const status = params.status ?? 'dead';
  const result = await pool.query(
    `
      WITH matched AS (
        SELECT
          id,
          provider_id,
          ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS seq
        FROM notifications
        WHERE status = $1
          AND ($2::text IS NULL OR provider_id = $2)
      ),
      updated AS (
        UPDATE notifications AS notifications
        SET
          status = 'retrying',
          next_retry_at = NOW() + (((matched.seq - 1)::double precision / $3::double precision) * INTERVAL '1 second'),
          completed_at = NULL
        FROM matched
        WHERE notifications.id = matched.id
        RETURNING notifications.provider_id
      )
      SELECT provider_id FROM updated
    `,
    [status, params.providerId ?? null, Math.max(1, params.maxRatePerSec)],
  );

  for (const row of result.rows) {
    metricsRegistry.incrementNotification(String(row.provider_id), 'retrying');
  }

  return result.rowCount ?? 0;
}

export async function pingDatabase(): Promise<void> {
  const pool = getPool();
  await pool.query('SELECT 1');
}
