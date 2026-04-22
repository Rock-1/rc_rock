import { Pool } from 'pg';

let poolSingleton: Pool | undefined;

export function getPool(connectionString?: string): Pool {
  if (poolSingleton === undefined) {
    const databaseUrl =
      connectionString ?? process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rc_rock';
    poolSingleton = new Pool({ connectionString: databaseUrl });
  }

  return poolSingleton;
}

export async function closePool(): Promise<void> {
  if (poolSingleton !== undefined) {
    await poolSingleton.end();
    poolSingleton = undefined;
  }
}
