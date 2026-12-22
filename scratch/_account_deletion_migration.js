/**
 * QA fix WP1.12 (QA_FIX_PLAN.md, 2026-12-22): account deletion requests.
 *
 *   account_deletion_requests  one row per request to delete an app account,
 *                              from the app (signed in) or the website form
 *                              (phone + OTP). The office (Admin / HR) completes
 *                              or rejects it; completing removes the personal
 *                              profile and keeps the legal records (D10).
 *
 * Additive and re-runnable: CREATE TABLE / INDEX IF NOT EXISTS. Declared in
 * schema.prisma as AccountDeletionRequest, so a `db push` has nothing to change.
 *
 *   node scratch/_account_deletion_migration.js
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  {
    label: 'account_deletion_requests',
    sql: `CREATE TABLE IF NOT EXISTS account_deletion_requests (
            id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id       UUID,
            role          VARCHAR(20),
            phone         VARCHAR(20) NOT NULL,
            full_name     VARCHAR(200),
            reason        TEXT,
            source        VARCHAR(10) NOT NULL DEFAULT 'APP',
            status        VARCHAR(20) NOT NULL DEFAULT 'PENDING',
            decided_by    UUID,
            decided_at    TIMESTAMPTZ,
            decision_note TEXT,
            summary       JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
          )`,
  },
  {
    label: 'idx_account_deletion_status',
    sql: `CREATE INDEX IF NOT EXISTS idx_account_deletion_status ON account_deletion_requests (status, created_at)`,
  },
  {
    label: 'idx_account_deletion_user',
    sql: `CREATE INDEX IF NOT EXISTS idx_account_deletion_user ON account_deletion_requests (user_id)`,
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
      await c.query(step.sql);
      console.log(`  ok    ${step.label}`);
    }
    await c.query('COMMIT');
    const { rows: [n] } = await c.query(`SELECT count(*)::int AS n FROM account_deletion_requests`);
    console.log(`\nDone. account_deletion_requests has ${n.n} row(s).`);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}

main();
