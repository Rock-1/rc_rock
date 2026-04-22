import Fastify, { type FastifyInstance } from 'fastify';

import { metricsRegistry } from '../dispatcher/metrics.js';
import { getProvider } from '../db/providers.js';
import {
  getByIdempotencyKey,
  insertIdempotent,
  pingDatabase,
  queueDepthByProviderStatus,
  replayNotifications,
} from '../db/notifications.js';
import { logger } from '../lib/logger.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMetricsRoutes } from './routes/metrics.js';
import { registerNotificationRoutes } from './routes/notifications.js';

type ServerDeps = {
  insertIdempotent: typeof insertIdempotent;
  getByIdempotencyKey: typeof getByIdempotencyKey;
  getProvider: typeof getProvider;
  replayNotifications: typeof replayNotifications;
  renderMetrics: () => Promise<string>;
  checkReady: typeof pingDatabase;
};

export async function buildServer(overrides: Partial<ServerDeps> = {}): Promise<FastifyInstance> {
  const app = Fastify();

  app.setErrorHandler((error, _request, reply) => {
    if ('validation' in error) {
      return reply.code(400).send({
        error: 'validation_error',
        message: error.message,
      });
    }

    logger.error({ err: error }, 'request_failed');
    return reply.code(500).send({
      error: 'internal_error',
    });
  });

  const deps: ServerDeps = {
    insertIdempotent: overrides.insertIdempotent ?? insertIdempotent,
    getByIdempotencyKey: overrides.getByIdempotencyKey ?? getByIdempotencyKey,
    getProvider: overrides.getProvider ?? getProvider,
    replayNotifications: overrides.replayNotifications ?? replayNotifications,
    renderMetrics:
      overrides.renderMetrics ??
      (() => metricsRegistry.render(queueDepthByProviderStatus)),
    checkReady: overrides.checkReady ?? pingDatabase,
  };

  await registerNotificationRoutes(app, deps);
  await registerAdminRoutes(app, deps);
  await registerMetricsRoutes(app, deps);
  await registerHealthRoutes(app, deps);

  return app;
}
