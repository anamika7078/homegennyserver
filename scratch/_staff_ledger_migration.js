/**
 * The field-staff pay ledger (L0, STAFF_LEDGER_PLAN.md). Additive and re-runnable.
 *
 *   pay_adjustments   grows from arrears-only into every rupee outside the base
 *                     salary: INCENTIVE, ADVANCE and ADVANCE_RECOVERY join
 *                     ARREARS and ABSORBED.
 *                       INCENTIVE         PENDING → APPLIED | CANCELLED
 *                       ADVANCE           PENDING → APPROVED → PAID | REJECTED | CANCELLED | WRITTEN_OFF
 *                       ADVANCE_RECOVERY  PENDING → APPLIED | WRITTEN_OFF, parent_id = its advance
 *   payroll_records   incentive, advance_recovery and their notes, shown on the
 *                     slip as their own lines, the way arrears already is
 *
 *   node scratch/_staff_ledger_migration.js
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  {
    label: 'pay_adjustments.kind CHECK',
    sql: `ALTER TABLE pay_adjustments DROP CONSTRAINT IF EXISTS pay_adjustments_kind_check;
          ALTER TABLE pay_adjustments ADD CONSTRAINT pay_adjustments_kind_check
            CHECK (kind IN ('ARREARS','ABSORBED','INCENTIVE','ADVANCE','ADVANCE_RECOVERY'))`,
  },
  {
    label: 'pay_adjustments.status CHECK',
    sql: `ALTER TABLE pay_adjustments DROP CONSTRAINT IF EXISTS pay_adjustments_status_check;
          ALTER TABLE pay_adjustments ADD CONSTRAINT pay_adjustments_status_check
            CHECK (status IN ('PENDING','APPROVED','PAID','APPLIED','RECORDED','CANCELLED','REJECTED','WRITTEN_OFF'))`,
  },
  { label: 'pay_adjustments.funded_by', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS funded_by VARCHAR(20)` },
  {
    label: 'pay_adjustments.funded_by CHECK',
    sql: `ALTER TABLE pay_adjustments DROP CONSTRAINT IF EXISTS pay_adjustments_funded_by_check;
          ALTER TABLE pay_adjustments ADD CONSTRAINT pay_adjustments_funded_by_check
            CHECK (funded_by IS NULL OR funded_by IN ('MANAGEMENT','CLIENT'))`,
  },
  { label: 'pay_adjustments.target_month', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS target_month INT` },
  { label: 'pay_adjustments.target_year', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS target_year INT` },
  { label: 'pay_adjustments.approved_by', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS approved_by UUID` },
  { label: 'pay_adjustments.approved_at', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ` },
  { label: 'pay_adjustments.paid_by', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS paid_by UUID` },
  { label: 'pay_adjustments.paid_at', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ` },
  { label: 'pay_adjustments.payout_mode', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS payout_mode VARCHAR(20)` },
  { label: 'pay_adjustments.payout_ref', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS payout_ref VARCHAR(100)` },
  { label: 'pay_adjustments.instalments', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS instalments INT` },
  { label: 'pay_adjustments.parent_id', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS parent_id UUID` },
  { label: 'pay_adjustments.closed_by', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS closed_by UUID` },
  { label: 'pay_adjustments.closed_at', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ` },
  { label: 'pay_adjustments.close_reason', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS close_reason TEXT` },
  { label: 'idx ledger entries by parent', sql: `CREATE INDEX IF NOT EXISTS idx_pay_adjustments_parent ON pay_adjustments (parent_id)` },
  { label: 'idx ledger entries by kind', sql: `CREATE INDEX IF NOT EXISTS idx_pay_adjustments_kind ON pay_adjustments (kind, status)` },
  { label: 'payroll_records.incentive', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS incentive NUMERIC(12,2) NOT NULL DEFAULT 0` },
  { label: 'payroll_records.incentive_note', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS incentive_note TEXT` },
  { label: 'payroll_records.advance_recovery', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS advance_recovery NUMERIC(12,2) NOT NULL DEFAULT 0` },
  { label: 'payroll_records.advance_recovery_note', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS advance_recovery_note TEXT` },
  // Kept apart from gross_salary and esic_*: those two feed the client's bill
  // and the month-to-date ESIC true-up, and a management incentive must touch neither.
  { label: 'payroll_records.incentive_client', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS incentive_client NUMERIC(12,2) NOT NULL DEFAULT 0` },
  { label: 'payroll_records.incentive_esic_employee', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS incentive_esic_employee NUMERIC(12,2) NOT NULL DEFAULT 0` },
  { label: 'payroll_records.incentive_esic_employer', sql: `ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS incentive_esic_employer NUMERIC(12,2) NOT NULL DEFAULT 0` },
  // Earned wages paid early are recovered whole: the legal cap on deductions is about loans.
  { label: 'pay_adjustments.cap_exempt', sql: `ALTER TABLE pay_adjustments ADD COLUMN IF NOT EXISTS cap_exempt BOOLEAN NOT NULL DEFAULT false` },
  // Part of the open advance taken from the final settlement instead of a salary.
  { label: 'exit_settlements.advance_recovered', sql: `ALTER TABLE exit_settlements ADD COLUMN IF NOT EXISTS advance_recovered NUMERIC(12,2) NOT NULL DEFAULT 0` },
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
    const { rows } = await db.query(`SELECT kind, status, COUNT(*)::int AS n FROM pay_adjustments GROUP BY 1, 2 ORDER BY 1, 2`);
    console.log('\nLedger entries:', rows);
  } catch (e) {
    console.error('  FAILED', e.message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
})();
