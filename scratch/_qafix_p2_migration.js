/**
 * QA fix P2 (QA_FIX_PLAN.md, 2026-12-22): database changes for phase P2.
 *
 *   WP2.5  recipient-less "Attendance Warning" notifications are removed.
 *   WP2.3  care_tasks.review_status may also be REJECTED: the RM rejects a
 *          proof with a reason. The check constraint is replaced by one that
 *          allows every old value plus REJECTED, in one transaction, so no
 *          moment exists without a check and no existing row can fail it.
 *
 * Widening only, nothing dropped or rewritten. Re-runnable.
 *
 *   node scratch/_qafix_p2_migration.js        (take a backup first on the server)
 */
const { Client } = require('pg');
require('dotenv').config();

const REVIEW_STATUSES = ['NONE', 'PENDING', 'APPROVED', 'REJECTED', 'ESCALATED', 'EXCEPTION'];

const STEPS = [
  {
    // WP2.5: the old checkUnmarkedAttendance cron filed one recipient-less
    // "Attendance Warning" per office employee per day into the shared HR /
    // Admin inbox (448 by 2026-12-22). The cron no longer does; these rows
    // carry no action and belong to no one, so they go. Nothing else is touched.
    label: 'remove recipient-less "Attendance Warning" rows (WP2.5)',
    sql: `DELETE FROM notifications WHERE user_id IS NULL AND title = 'Attendance Warning' AND template IS NULL`,
    count: true,
  },
  {
    label: 'care_tasks review_status allows REJECTED (WP2.3)',
    sql: `ALTER TABLE care_tasks DROP CONSTRAINT IF EXISTS care_tasks_review_status_check;
          ALTER TABLE care_tasks ADD CONSTRAINT care_tasks_review_status_check
            CHECK (review_status IN (${REVIEW_STATUSES.map((s) => `'${s}'`).join(',')}))`,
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
    const { rows } = await c.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'care_tasks_review_status_check'`);
    console.log(`\nDone. ${rows[0]?.def ?? '(no check found)'}`);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}

main();
