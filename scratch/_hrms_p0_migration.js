/**
 * HRMS P0, Security foundation (HRMS_PLAN.md §7 P0, 2026-12-30).
 *
 *   audit_logs       + event VARCHAR(60); action becomes nullable, so a row can
 *                      name a free event (SENSITIVE_VIEW, SECURITY_POLICY_CHANGE,
 *                      TWO_FA_RESET…) without a new AuditAction enum value, which
 *                      only the postgres owner may ALTER. Two read indexes.
 *   system_settings  security.* defaults (only when missing). The defaults keep
 *                      today's behaviour: 2FA and the 8-hour session for ADMIN only.
 *
 * Additive only (IF NOT EXISTS / ON CONFLICT DO NOTHING). Re-runnable. Declared in
 * schema.prisma. audit_logs is owned by the app user, so DATABASE_URL is enough.
 * Never apply a prisma diff on the server.
 *
 *   node scratch/_hrms_p0_migration.js        (npm run migrate:hrms-p0; take a backup first on the server)
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  { label: 'audit_logs.event', sql: `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS event VARCHAR(60)` },
  { label: 'audit_logs.action nullable', sql: `ALTER TABLE audit_logs ALTER COLUMN action DROP NOT NULL` },
  {
    label: 'idx_audit_logs_event_created',
    sql: `CREATE INDEX IF NOT EXISTS idx_audit_logs_event_created ON audit_logs (event, created_at DESC)`,
  },
  {
    label: 'idx_audit_logs_entity_created',
    sql: `CREATE INDEX IF NOT EXISTS idx_audit_logs_entity_created ON audit_logs (entity_type, entity_id, created_at DESC)`,
  },
];

const SETTINGS = [
  ['security.mandatory_2fa_roles', ['ADMIN'], 'Roles that must use an authenticator app (TOTP) at web login. ADMIN is always included.'],
  ['security.short_session_roles', ['ADMIN'], 'Roles whose sign-in lasts a fixed number of hours with no 7-day refresh. ADMIN is always included.'],
  ['security.short_session_hours', 8, 'Length of a short session, in hours (1–24).'],
  [
    'security.sensitive_full_access',
    { aadhaar: ['ADMIN', 'HR'], pan: ['ADMIN', 'HR', 'FINANCE'], bank_account: ['ADMIN', 'HR', 'FINANCE'] },
    'Roles that see Aadhaar / PAN / bank account numbers in full. Everyone else sees them masked. Every full view is logged.',
  ],
];

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set — aborting without touching anything.');
    process.exit(1);
  }
  const needsSsl = /render\.com|dpg-|sslmode=require/i.test(url);
  const db = new Client({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : false });
  await db.connect();
  console.log(`Migrating ${new URL(url).hostname}:${new URL(url).port || 5432}/${new URL(url).pathname.slice(1)}`);
  try {
    await db.query('BEGIN');
    for (const step of STEPS) {
      await db.query(step.sql);
      console.log(`  ok  ${step.label}`);
    }
    let added = 0;
    for (const [key, value, description] of SETTINGS) {
      // system_settings.id and updated_at have no database default (Prisma fills them).
      const r = await db.query(
        `INSERT INTO system_settings (id, key, value, description, updated_at)
         VALUES (gen_random_uuid(), $1, $2::jsonb, $3, NOW())
         ON CONFLICT (key) DO NOTHING`,
        [key, JSON.stringify(value), description],
      );
      added += r.rowCount;
    }
    console.log(`  ok  security.* settings (${added} added, ${SETTINGS.length - added} already there)`);
    await db.query('COMMIT');
    console.log('\nDone.');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main();
