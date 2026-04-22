import type { QueryResultRow } from 'pg';

import { resolveHeaderEnvTemplates } from '../dispatcher/template.js';
import type { Provider } from '../lib/types.js';
import { getPool } from './pool.js';

function mapProvider(row: QueryResultRow): Provider {
  const headerTemplate = row.header_template as Record<string, string>;
  const backoffPolicy = row.backoff_policy as {
    initial_ms?: number;
    factor?: number;
    max_ms?: number;
    initialMs?: number;
    maxMs?: number;
  };

  return {
    id: String(row.id),
    enabled: Boolean(row.enabled),
    urlTemplate: String(row.url_template),
    method: String(row.method).toUpperCase(),
    headerTemplate,
    resolvedHeaders: resolveHeaderEnvTemplates(headerTemplate),
    bodyTemplate: row.body_template === null ? null : String(row.body_template),
    timeoutMs: Number(row.timeout_ms),
    concurrency: Number(row.concurrency),
    maxAttempts: Number(row.max_attempts),
    backoffPolicy: {
      initialMs: Number(backoffPolicy.initial_ms ?? backoffPolicy.initialMs ?? 60_000),
      factor: Number(backoffPolicy.factor ?? 5),
      maxMs: Number(backoffPolicy.max_ms ?? backoffPolicy.maxMs ?? 43_200_000),
    },
    logRedactPaths: Array.isArray(row.log_redact_paths)
      ? row.log_redact_paths.map((entry) => String(entry))
      : [],
    customAdapter: row.custom_adapter === null ? null : String(row.custom_adapter),
  };
}

export async function listEnabledProviders(): Promise<Provider[]> {
  const pool = getPool();
  const result = await pool.query('SELECT * FROM providers WHERE enabled = TRUE ORDER BY id ASC');
  return result.rows.map(mapProvider);
}

export async function getProvider(id: string): Promise<Provider | null> {
  const pool = getPool();
  const result = await pool.query('SELECT * FROM providers WHERE id = $1 LIMIT 1', [id]);
  const row = result.rows[0];
  return row === undefined ? null : mapProvider(row);
}
