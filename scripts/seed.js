import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const seedFile = path.resolve(__dirname, '..', 'sql', '002_seed.sql');

async function main() {
  const connectionString =
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rc_rock';
  const client = new Client({ connectionString });
  await client.connect();

  try {
    const sql = await readFile(seedFile, 'utf8');
    await client.query(sql);
    console.log('applied 002_seed.sql');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
