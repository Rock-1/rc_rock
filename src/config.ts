const DEFAULTS = {
  PORT: 3000,
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/rc_rock',
  DISPATCHER_POLL_INTERVAL_MS: 1000,
  DISPATCHER_BATCH_SIZE: 50,
  LOG_LEVEL: 'info',
} as const;

export type AppConfig = {
  port: number;
  databaseUrl: string;
  dispatcherPollIntervalMs: number;
  dispatcherBatchSize: number;
  logLevel: string;
};

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim() || DEFAULTS.DATABASE_URL;
  const logLevel = env.LOG_LEVEL?.trim() || DEFAULTS.LOG_LEVEL;

  return {
    port: parsePositiveInt(env.PORT, DEFAULTS.PORT, 'PORT'),
    databaseUrl,
    dispatcherPollIntervalMs: parsePositiveInt(
      env.DISPATCHER_POLL_INTERVAL_MS,
      DEFAULTS.DISPATCHER_POLL_INTERVAL_MS,
      'DISPATCHER_POLL_INTERVAL_MS',
    ),
    dispatcherBatchSize: parsePositiveInt(
      env.DISPATCHER_BATCH_SIZE,
      DEFAULTS.DISPATCHER_BATCH_SIZE,
      'DISPATCHER_BATCH_SIZE',
    ),
    logLevel,
  };
}
