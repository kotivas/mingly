import { loadConfig } from '../config.js';
import { runMigrations } from './migrate.js';
import { createPool } from './pool.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

try {
  const applied = await runMigrations(pool);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing to apply');
} finally {
  await pool.end();
}
