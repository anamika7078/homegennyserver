/**
 * QA fix P3 (QA_FIX_PLAN.md, 2026-12-23): database changes for phase P3.
 *
 *   WP3.5  payroll_records.overtime_hours / overtime_amount: overtime is
 *          paid and billed at 1× the hourly equivalent (D5) and shown on its
 *          own line on the slip and the invoice.
 *
 * Additive only (ADD COLUMN IF NOT EXISTS, with defaults). Re-runnable.
 * Declared in schema.prisma, so a `db push` has nothing to change.
 *
 *   node scratch/_qafix_p3_migration.js        (take a backup first on the server)
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  {
    label: 'payroll_records.overtime_hours (WP3.5)',
    sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS overtime_hours NUMERIC(6,1) NOT NULL DEFAULT 0`,
  },
  {
    label: 'payroll_records.overtime_amount (WP3.5)',
    sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS overtime_amount NUMERIC(12,2) NOT NULL DEFAULT 0`,
  },
];

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set — aborting without touching anything.');
    process.exit(1);
  }
  console.log(`Target: ${new URL(url).hostname}:${new URL(url).port || 5432} as ${new URL(url).username}\n`);
  const needsSsl = /render\.com|dpg-|sslmode=require/i.test(url);
  const c = new Client({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : false });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const step of STEPS) {
      const r = await c.query(step.sql);
      console.log(`  ok    ${step.label}${step.count ? ` (${r.rowCount ?? 0} row(s))` : ''}`);
    }
    await c.query('COMMIT');
    console.log('\nDone.');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}

main();
