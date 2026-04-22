import { buildServer } from './api/server.js';
import { loadConfig } from './config.js';
import { closePool, getPool } from './db/pool.js';
import { logger } from './lib/logger.js';
import { Dispatcher } from './dispatcher/dispatcher.js';

async function main(): Promise<void> {
  const config = loadConfig();
  process.env.DATABASE_URL = config.databaseUrl;
  logger.level = config.logLevel;
  getPool(config.databaseUrl);

  const server = await buildServer();
  const dispatcher = new Dispatcher(
    config.dispatcherPollIntervalMs,
    config.dispatcherBatchSize,
  );

  await server.listen({
    host: '0.0.0.0',
    port: config.port,
  });
  dispatcher.start();

  const shutdown = async (): Promise<void> => {
    logger.info('sigterm_received');
    const dispatcherShutdown = dispatcher.stop(10_000).catch((error) => {
      logger.error({ err: error }, 'dispatcher_shutdown_failed');
      throw error;
    });
    await server.close();
    await dispatcherShutdown;
    await closePool();
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
}

main().catch(async (error) => {
  logger.error({ err: error }, 'startup_failed');
  await closePool();
  process.exit(1);
});
