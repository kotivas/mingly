import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { buildReport, formatReport } from './report.js';

// npm run metrics [-- --days 30] [-- --json]
const args = process.argv.slice(2);
const json = args.includes('--json');
const i = args.indexOf('--days');
const days = i >= 0 ? Number(args[i + 1]) : 30;
if (!Number.isInteger(days) || days < 1 || days > 366) {
  console.error('Usage: npm run metrics -- [--days 1..366] [--json]');
  process.exit(2);
}

const pool = createPool(loadConfig().databaseUrl, { max: 1 });
try {
  const report = await buildReport(pool, days);
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
} finally {
  await pool.end();
}
