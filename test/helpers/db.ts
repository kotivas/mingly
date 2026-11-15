import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export interface TestDb {
  pool: pg.Pool;
  drop(): Promise<void>;
}

/** Isolated schema with all migrations applied; dropped by `drop()`. */
export async function createTestDb(): Promise<TestDb> {
  if (!TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is not set');
  const schema = `t_${randomBytes(6).toString('hex')}`;

  const admin = createPool(TEST_DATABASE_URL, { max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);

  const pool = createPool(TEST_DATABASE_URL, { options: `-c search_path=${schema}` });
  await runMigrations(pool);

  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
