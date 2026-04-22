import type { Notification } from '../lib/types.js';
import { metricsRegistry } from '../dispatcher/metrics.js';
import { getPool } from './pool.js';

function mapNotification(row: Record<string, unknown>): Notification {
  return {
    id: Number(row.id),
    idempotencyKey: String(row.idempotency_key),
    sourceSystem: String(row.source_system),
    providerId: String(row.provider_id),
    payload: row.payload as Record<string, unknown>,
    status: row.status as Notification['status'],
    attempts: Number(row.attempts),
    nextRetryAt: new Date(String(row.next_retry_at)),
    lastError: row.last_error === null ? null : (row.last_error as Record<string, unknown>),
    traceId: String(row.trace_id),
    createdAt: new Date(String(row.created_at)),
    firstAttemptAt: row.first_attempt_at === null ? null : new Date(String(row.first_attempt_at)),
    lastAttemptAt: row.last_attempt_at === null ? null : new Date(String(row.last_attempt_at)),
    completedAt: row.completed_at === null ? null : new Date(String(row.completed_at)),
  };
}

export interface TaskQueue {
  dequeueBatch(providerId: string, limit: number): Promise<Notification[]>;
}

export class PostgresTaskQueue implements TaskQueue {
  async dequeueBatch(providerId: string, limit: number): Promise<Notification[]> {
    if (limit <= 0) {
      return [];
    }

    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const result = await client.query(
        `
          WITH picked AS (
            SELECT id
            FROM notifications
            WHERE provider_id = $1
              AND status IN ('pending', 'retrying')
              AND next_retry_at <= NOW()
            ORDER BY next_retry_at ASC, id ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          UPDATE notifications AS notifications
          SET
            status = 'in_flight',
            attempts = notifications.attempts + 1,
            first_attempt_at = COALESCE(notifications.first_attempt_at, NOW()),
            last_attempt_at = NOW(),
            completed_at = NULL
          FROM picked
          WHERE notifications.id = picked.id
          RETURNING notifications.*
        `,
        [providerId, limit],
      );
      await client.query('COMMIT');

      const notifications = result.rows.map((row) => mapNotification(row as Record<string, unknown>));
      for (const notification of notifications) {
        metricsRegistry.incrementNotification(notification.providerId, notification.status);
      }
      return notifications;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
