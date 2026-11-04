/**
 * The daily snapshot behind the P&L (L4, STAFF_LEDGER_PLAN.md). Additive and re-runnable.
 *
 *   daily_pnl_snapshots   one row per placement per day: how the day was marked, and
 *                         what it adds to the month's bill, pay, statutory and fee.
 *                         Rebuilt on demand, so a late attendance correction is picked
 *                         up by running the day again.
 *
 *   node scratch/_daily_pnl_migration.js
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  {
    label: 'daily_pnl_snapshots',
    sql: `CREATE TABLE IF NOT EXISTS daily_pnl_snapshots (
            id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            snapshot_date      DATE NOT NULL,
            placement_id       UUID NOT NULL,
            staff_id           UUID NOT NULL,
            client_id          UUID,
            branch_id          UUID,
            attendance_status  VARCHAR(20) NOT NULL,
            source             VARCHAR(20),
            client_status      VARCHAR(20),
            billable_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
            salary_cost        NUMERIC(12,2) NOT NULL DEFAULT 0,
            employer_statutory NUMERIC(12,2) NOT NULL DEFAULT 0,
            fee_amount         NUMERIC(12,2) NOT NULL DEFAULT 0,
            gst_amount         NUMERIC(12,2) NOT NULL DEFAULT 0,
            note               TEXT,
            computed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT daily_pnl_snapshots_day_uniq UNIQUE (snapshot_date, placement_id)
          )`,
  },
  { label: 'idx snapshots by client', sql: `CREATE INDEX IF NOT EXISTS idx_daily_pnl_client ON daily_pnl_snapshots (client_id, snapshot_date)` },
  { label: 'idx snapshots by staff', sql: `CREATE INDEX IF NOT EXISTS idx_daily_pnl_staff ON daily_pnl_snapshots (staff_id, snapshot_date)` },
  { label: 'idx snapshots by branch', sql: `CREATE INDEX IF NOT EXISTS idx_daily_pnl_branch ON daily_pnl_snapshots (branch_id, snapshot_date)` },
];

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const { rows: [who] } = await db.query('SELECT current_user AS u, current_database() AS d');
  console.log(`Migrating ${who.u}/${who.d}`);
  try {
    for (const s of STEPS) {
      await db.query(s.sql);
      console.log(`  ok  ${s.label}`);
    }
  } catch (e) {
    console.error('  FAILED', e.message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
})();
