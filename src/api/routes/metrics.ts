import type { FastifyInstance } from 'fastify';

type MetricsRouteDeps = {
  renderMetrics: () => Promise<string>;
};

export async function registerMetricsRoutes(
  app: FastifyInstance,
  deps: MetricsRouteDeps,
): Promise<void> {
  app.get('/metrics', async (_request, reply) => {
    const body = await deps.renderMetrics();
    reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    return reply.send(body);
  });
}
