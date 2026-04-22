import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Notification, Provider } from '../lib/types.js';
import { ProviderCircuit } from './circuit.js';
import { dispatchTask, type NotificationRepo } from './dispatch-task.js';

type ServerBehavior = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

let server: Server;
let port: number;
let behavior: ServerBehavior = { status: 200, body: '{"ok":true}' };
let lastRequest: { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: string } | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      lastRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      if (behavior.headers !== undefined) {
        for (const [key, value] of Object.entries(behavior.headers)) {
          res.setHeader(key, value);
        }
      }
      res.statusCode = behavior.status;
      res.end(behavior.body ?? '');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

function makeNotification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: 42,
    idempotencyKey: 'integ-key-001',
    sourceSystem: 'billing',
    providerId: 'test_provider',
    payload: { user_id: 'u_123', event: 'subscribed' },
    status: 'in_flight',
    attempts: 1,
    nextRetryAt: new Date(0),
    lastError: null,
    traceId: 'trace-integ-1',
    createdAt: new Date(0),
    firstAttemptAt: new Date(),
    lastAttemptAt: new Date(),
    completedAt: null,
    ...overrides,
  };
}

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  const headers = { 'Content-Type': 'application/json' };
  return {
    id: 'test_provider',
    enabled: true,
    urlTemplate: `http://127.0.0.1:${port}/hook/{{user_id}}`,
    method: 'POST',
    headerTemplate: headers,
    resolvedHeaders: headers,
    bodyTemplate: null,
    timeoutMs: 2000,
    concurrency: 1,
    maxAttempts: 6,
    backoffPolicy: { initialMs: 60_000, factor: 5, maxMs: 43_200_000 },
    logRedactPaths: [],
    customAdapter: null,
    ...overrides,
  };
}

function makeRepo(): NotificationRepo & { mocks: Record<keyof NotificationRepo, ReturnType<typeof vi.fn>> } {
  const markSucceeded = vi.fn(async () => undefined);
  const markRetrying = vi.fn(async () => undefined);
  const markDead = vi.fn(async () => undefined);
  return {
    markSucceeded,
    markRetrying,
    markDead,
    mocks: { markSucceeded, markRetrying, markDead },
  };
}

describe('dispatchTask (integration with real HTTP)', () => {
  let circuit: ProviderCircuit;

  beforeEach(() => {
    circuit = new ProviderCircuit();
    lastRequest = null;
  });

  it('2xx → succeeded; URL template rendered; idempotency + trace headers forwarded', async () => {
    behavior = { status: 200, body: '{"ok":true}' };
    const repo = makeRepo();

    await dispatchTask({
      notification: makeNotification(),
      provider: makeProvider(),
      circuit,
      repo,
    });

    expect(repo.mocks.markSucceeded).toHaveBeenCalledTimes(1);
    expect(repo.mocks.markSucceeded).toHaveBeenCalledWith(42);
    expect(repo.mocks.markRetrying).not.toHaveBeenCalled();
    expect(repo.mocks.markDead).not.toHaveBeenCalled();

    expect(lastRequest?.url).toBe('/hook/u_123');
    expect(lastRequest?.headers['idempotency-key']).toBe('integ-key-001');
    expect(lastRequest?.headers['x-trace-id']).toBe('trace-integ-1');
    expect(JSON.parse(lastRequest?.body ?? 'null')).toEqual({ user_id: 'u_123', event: 'subscribed' });
  });

  it('5xx → retrying with exponential backoff (attempt 1 → initialMs)', async () => {
    behavior = { status: 503, body: 'Service Unavailable' };
    const repo = makeRepo();
    const before = Date.now();

    await dispatchTask({
      notification: makeNotification({ attempts: 1 }),
      provider: makeProvider(),
      circuit,
      repo,
    });

    expect(repo.mocks.markRetrying).toHaveBeenCalledTimes(1);
    const call = repo.mocks.markRetrying.mock.calls[0];
    const [id, nextRetryAt, lastError] = call as [number, Date, Record<string, unknown>];
    expect(id).toBe(42);
    const delayMs = nextRetryAt.getTime() - before;
    expect(delayMs).toBeGreaterThanOrEqual(59_000);
    expect(delayMs).toBeLessThanOrEqual(61_500);
    expect(lastError.error_class).toBe('5xx');
    expect(lastError.status).toBe(503);
  });

  it('429 with Retry-After seconds → retrying honors that delay, circuit not incremented', async () => {
    behavior = { status: 429, headers: { 'Retry-After': '120' }, body: '' };
    const repo = makeRepo();
    const before = Date.now();

    await dispatchTask({
      notification: makeNotification(),
      provider: makeProvider(),
      circuit,
      repo,
    });

    expect(repo.mocks.markRetrying).toHaveBeenCalledTimes(1);
    const call = repo.mocks.markRetrying.mock.calls[0];
    const [, nextRetryAt] = call as [number, Date, Record<string, unknown>];
    const delayMs = nextRetryAt.getTime() - before;
    expect(delayMs).toBeGreaterThanOrEqual(119_000);
    expect(delayMs).toBeLessThanOrEqual(121_500);

    expect(circuit.getState('test_provider').consecutiveFailures).toBe(0);
  });

  it('400 → dead with reason=permanent_400, circuit increments', async () => {
    behavior = { status: 400, body: '{"error":"bad_request"}' };
    const repo = makeRepo();

    await dispatchTask({
      notification: makeNotification(),
      provider: makeProvider(),
      circuit,
      repo,
    });

    expect(repo.mocks.markDead).toHaveBeenCalledTimes(1);
    const [id, lastError] = repo.mocks.markDead.mock.calls[0] as [number, Record<string, unknown>];
    expect(id).toBe(42);
    expect(lastError.reason).toBe('permanent_400');
    expect(lastError.status).toBe(400);

    expect(circuit.getState('test_provider').consecutiveFailures).toBe(1);
  });

  it('retryable error at attempt = maxAttempts → dead with reason=max_attempts_exceeded', async () => {
    behavior = { status: 503, body: '' };
    const repo = makeRepo();

    await dispatchTask({
      notification: makeNotification({ attempts: 6 }),
      provider: makeProvider({ maxAttempts: 6 }),
      circuit,
      repo,
    });

    expect(repo.mocks.markRetrying).not.toHaveBeenCalled();
    expect(repo.mocks.markDead).toHaveBeenCalledTimes(1);
    const [, lastError] = repo.mocks.markDead.mock.calls[0] as [number, Record<string, unknown>];
    expect(lastError.reason).toBe('max_attempts_exceeded');
  });
});
