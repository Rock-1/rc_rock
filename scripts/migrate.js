import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sqlDir = path.resolve(__dirname, '..', 'sql');

async function main() {
  const connectionString =
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rc_rock';
  const client = new Client({ connectionString });
  await client.connect();

  try {
    const files = (await readdir(sqlDir))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const sql = await readFile(path.join(sqlDir, file), 'utf8');
      await client.query(sql);
      console.log(`applied ${file}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
