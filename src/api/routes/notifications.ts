import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import type { Notification, Provider } from '../../lib/types.js';

type NotificationRouteDeps = {
  insertIdempotent: (input: {
    idempotencyKey: string;
    sourceSystem: string;
    providerId: string;
    payload: Record<string, unknown>;
    traceId: string;
  }) => Promise<Notification>;
  getByIdempotencyKey: (idempotencyKey: string) => Promise<Notification | null>;
  getProvider: (id: string) => Promise<Provider | null>;
};

function toApiRecord(notification: Notification): Record<string, unknown> {
  return {
    id: notification.id,
    idempotency_key: notification.idempotencyKey,
    source_system: notification.sourceSystem,
    provider_id: notification.providerId,
    payload: notification.payload,
    status: notification.status,
    attempts: notification.attempts,
    next_retry_at: notification.nextRetryAt.toISOString(),
    last_error: notification.lastError,
    trace_id: notification.traceId,
    created_at: notification.createdAt.toISOString(),
    first_attempt_at: notification.firstAttemptAt?.toISOString() ?? null,
    last_attempt_at: notification.lastAttemptAt?.toISOString() ?? null,
    completed_at: notification.completedAt?.toISOString() ?? null,
  };
}

export async function registerNotificationRoutes(
  app: FastifyInstance,
  deps: NotificationRouteDeps,
): Promise<void> {
  app.post<{
    Body: {
      source_system: string;
      provider_id: string;
      payload: Record<string, unknown>;
    };
    Headers: { 'idempotency-key': string; 'x-trace-id'?: string };
  }>(
    '/v1/notifications',
    {
      schema: {
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: {
            'idempotency-key': { type: 'string', minLength: 1 },
            'x-trace-id': { type: 'string' },
          },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['source_system', 'provider_id', 'payload'],
          properties: {
            source_system: { type: 'string', minLength: 1 },
            provider_id: { type: 'string', minLength: 1 },
            payload: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      const existing = await deps.getByIdempotencyKey(request.headers['idempotency-key']);
      if (existing !== null) {
        return reply.code(202).send({
          id: existing.id,
          status: existing.status,
        });
      }

      const provider = await deps.getProvider(request.body.provider_id);
      if (provider === null || !provider.enabled) {
        return reply.code(400).send({ error: 'provider_not_found_or_disabled' });
      }

      const traceId = request.headers['x-trace-id'] ?? randomUUID();
      const notification = await deps.insertIdempotent({
        idempotencyKey: request.headers['idempotency-key'],
        sourceSystem: request.body.source_system,
        providerId: request.body.provider_id,
        payload: request.body.payload,
        traceId,
      });

      return reply.code(202).send({
        id: notification.id,
        status: notification.status,
      });
    },
  );

  app.get<{
    Params: { idempotency_key: string };
  }>(
    '/v1/notifications/:idempotency_key',
    {
      schema: {
        params: {
          type: 'object',
          required: ['idempotency_key'],
          properties: {
            idempotency_key: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const notification = await deps.getByIdempotencyKey(request.params.idempotency_key);
      if (notification === null) {
        return reply.code(404).send({ error: 'notification_not_found' });
      }

      return reply.send(toApiRecord(notification));
    },
  );
}
