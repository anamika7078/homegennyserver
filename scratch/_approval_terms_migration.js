/**
 * Terms consent + weekly/monthly attendance approval (2026-12-22).
 *
 *   legal_documents               Client Terms / Staff Terms / Privacy, versioned (seeds version 1 of each)
 *   user_consents                 one row per "I agree and continue"
 *   attendance_period_approvals   the client's approval of a staff member's week / month
 *   system_settings               legal.consent_gate_enabled = false (on when the app ships the screen)
 *                                 billing.period_approval_required = true (the invoice waits for approval)
 *
 * Additive and re-runnable: CREATE ... IF NOT EXISTS, seeds only when missing.
 * Declared in schema.prisma, so a `db push` has nothing to change.
 *
 *   node scratch/_approval_terms_migration.js
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config();

const read = (f) => fs.readFileSync(path.join(__dirname, 'legal', f), 'utf8');

const STEPS = [
  {
    label: 'legal_documents',
    sql: `CREATE TABLE IF NOT EXISTS legal_documents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            doc_type VARCHAR(20) NOT NULL,
            version INT NOT NULL,
            title VARCHAR(200) NOT NULL,
            body_md TEXT NOT NULL,
            published_by UUID,
            published_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
            CONSTRAINT legal_documents_doc_type_version_key UNIQUE (doc_type, version))`,
  },
  {
    label: 'user_consents',
    sql: `CREATE TABLE IF NOT EXISTS user_consents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id UUID NOT NULL,
            doc_type VARCHAR(20) NOT NULL,
            version INT NOT NULL,
            context VARCHAR(20) NOT NULL,
            staff_request_id UUID,
            ip VARCHAR(64),
            user_agent VARCHAR(300),
            accepted_at TIMESTAMPTZ(6) NOT NULL DEFAULT now())`,
  },
  {
    label: 'user_consents index',
    sql: `CREATE INDEX IF NOT EXISTS user_consents_user_id_doc_type_idx ON user_consents (user_id, doc_type)`,
  },
  {
    label: 'attendance_period_approvals',
    sql: `CREATE TABLE IF NOT EXISTS attendance_period_approvals (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            placement_id UUID NOT NULL,
            client_id UUID NOT NULL,
            staff_id UUID NOT NULL,
            period_type VARCHAR(10) NOT NULL,
            period_from DATE NOT NULL,
            period_to DATE NOT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'APPROVED',
            via VARCHAR(20) NOT NULL,
            approved_by UUID,
            approved_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
            note TEXT,
            counts JSONB,
            days_hash VARCHAR(64) NOT NULL,
            CONSTRAINT attendance_period_approvals_placement_id_period_type_period_from_key
              UNIQUE (placement_id, period_type, period_from))`,
  },
  {
    label: 'attendance_period_approvals index',
    sql: `CREATE INDEX IF NOT EXISTS attendance_period_approvals_client_id_period_type_period_from_idx
            ON attendance_period_approvals (client_id, period_type, period_from)`,
  },
  {
    label: 'seed Client Terms v1',
    sql: `INSERT INTO legal_documents (doc_type, version, title, body_md)
          SELECT 'CLIENT_TERMS', 1, 'Terms & Conditions for Clients', $1
           WHERE NOT EXISTS (SELECT 1 FROM legal_documents WHERE doc_type = 'CLIENT_TERMS')`,
    params: [read('client_terms_v1.md')],
  },
  {
    label: 'seed Staff Terms v1',
    sql: `INSERT INTO legal_documents (doc_type, version, title, body_md)
          SELECT 'STAFF_TERMS', 1, 'Terms & Conditions for Staff', $1
           WHERE NOT EXISTS (SELECT 1 FROM legal_documents WHERE doc_type = 'STAFF_TERMS')`,
    params: [read('staff_terms_v1.md')],
  },
  {
    // The first build had one Terms for everyone (2026-12-22); it is replaced by the two above.
    label: 'retire the shared Terms (kept only if someone agreed to it)',
    sql: `DELETE FROM legal_documents d WHERE d.doc_type = 'TERMS'
            AND NOT EXISTS (SELECT 1 FROM user_consents c WHERE c.doc_type = 'TERMS')`,
  },
  {
    label: 'seed Privacy v1',
    sql: `INSERT INTO legal_documents (doc_type, version, title, body_md)
          SELECT 'PRIVACY', 1, 'Privacy Policy', $1
           WHERE NOT EXISTS (SELECT 1 FROM legal_documents WHERE doc_type = 'PRIVACY')`,
    params: [read('privacy_v1.md')],
  },
  {
    label: 'setting legal.consent_gate_enabled',
    sql: `INSERT INTO system_settings (id, key, value, description, updated_at)
          VALUES (gen_random_uuid(), 'legal.consent_gate_enabled', 'false'::jsonb,
                  'Refuse app writes until the user agrees to the current Terms/Privacy (turn on when the app has the screen)', now())
          ON CONFLICT (key) DO NOTHING`,
  },
  {
    label: 'setting billing.period_approval_required',
    sql: `INSERT INTO system_settings (id, key, value, description, updated_at)
          VALUES (gen_random_uuid(), 'billing.period_approval_required', 'true'::jsonb,
                  'An invoice waits until the client (or the RM for them) approves the month (weekly/fortnightly: every week)', now())
          ON CONFLICT (key) DO NOTHING`,
  },
];

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set — aborting without touching anything.');
    process.exit(1);
  }
  console.log(`Target: ${new URL(url).hostname}:${new URL(url).port} as ${new URL(url).username}\n`);
  const needsSsl = /render\.com|dpg-|sslmode=require/i.test(url);
  const c = new Client({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : false });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const step of STEPS) {
      const r = await c.query(step.sql, step.params ?? []);
      console.log(`  ok    ${step.label}${r.command === 'INSERT' ? ` (${r.rowCount} row(s))` : ''}`);
    }
    await c.query('COMMIT');
    const { rows } = await c.query(`SELECT doc_type, max(version) AS v FROM legal_documents GROUP BY doc_type ORDER BY 1`);
    console.log('\nCurrent:', rows.map((r) => `${r.doc_type} v${r.v}`).join(', '));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('FAILED, rolled back:', e.message);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}
main();
