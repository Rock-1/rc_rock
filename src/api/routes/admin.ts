import type { FastifyInstance } from 'fastify';

type AdminRouteDeps = {
  replayNotifications: (params: {
    providerId?: string;
    status?: 'dead';
    maxRatePerSec: number;
  }) => Promise<number>;
};

export async function registerAdminRoutes(
  app: FastifyInstance,
  deps: AdminRouteDeps,
): Promise<void> {
  app.post<{
    Body: {
      provider_id?: string;
      status?: 'dead';
      max_rate_per_sec?: number;
    };
  }>(
    '/v1/admin/replay',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            provider_id: { type: 'string', minLength: 1 },
            status: { type: 'string', enum: ['dead'] },
            max_rate_per_sec: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request) => {
      const body = request.body ?? {};
      const updated = await deps.replayNotifications({
        providerId: body.provider_id,
        status: body.status ?? 'dead',
        maxRatePerSec: body.max_rate_per_sec ?? 10,
      });

      return {
        updated,
        status: 'retrying',
      };
    },
  );
}
