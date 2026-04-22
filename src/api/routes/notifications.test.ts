import { describe, expect, it } from 'vitest';

import { buildServer } from '../server.js';
import type { Notification, Provider } from '../../lib/types.js';

function makeNotification(id: number, key: string): Notification {
  return {
    id,
    idempotencyKey: key,
    sourceSystem: 'billing',
    providerId: 'demo_echo',
    payload: { user_id: 'u_123', event: 'subscribed' },
    status: 'pending',
    attempts: 0,
    nextRetryAt: new Date('2026-04-22T00:00:00.000Z'),
    lastError: null,
    traceId: 'trace-1',
    createdAt: new Date('2026-04-22T00:00:00.000Z'),
    firstAttemptAt: null,
    lastAttemptAt: null,
    completedAt: null,
  };
}

const provider: Provider = {
  id: 'demo_echo',
  enabled: true,
  urlTemplate: 'https://httpbin.org/post',
  method: 'POST',
  headerTemplate: { 'Content-Type': 'application/json' },
  resolvedHeaders: { 'Content-Type': 'application/json' },
  bodyTemplate: null,
  timeoutMs: 5000,
  concurrency: 5,
  maxAttempts: 4,
  backoffPolicy: { initialMs: 2000, factor: 3, maxMs: 60_000 },
  logRedactPaths: [],
  customAdapter: null,
};

describe('POST /v1/notifications', () => {
  it('same idempotency_key returns original notification and does not create a new row', async () => {
    const store = new Map<string, Notification>();
    let nextId = 1;

    const app = await buildServer({
      getProvider: async () => provider,
      getByIdempotencyKey: async (idempotencyKey) => store.get(idempotencyKey) ?? null,
      insertIdempotent: async (input) => {
        const existing = store.get(input.idempotencyKey);
        if (existing !== undefined) {
          return existing;
        }

        const created = makeNotification(nextId, input.idempotencyKey);
        nextId += 1;
        store.set(input.idempotencyKey, created);
        return created;
      },
      replayNotifications: async () => 0,
      renderMetrics: async () => '',
      checkReady: async () => undefined,
    });

    const payload = {
      source_system: 'billing',
      provider_id: 'demo_echo',
      payload: { user_id: 'u_123', event: 'subscribed' },
    };

    const first = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: {
        'idempotency-key': 'demo-001',
      },
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: {
        'idempotency-key': 'demo-001',
      },
      payload,
    });

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(first.json()).toEqual({ id: 1, status: 'pending' });
    expect(second.json()).toEqual({ id: 1, status: 'pending' });
    expect(store.size).toBe(1);

    await app.close();
  });
});
