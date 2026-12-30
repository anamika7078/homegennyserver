/**
 * HRMS P1, Organization + Employee Master 2.0 (HRMS_PLAN.md §7 P1, 2026-12-30).
 *
 *   Org:        legal_entities (1 row, from the finance.supplier_* settings), business_units,
 *               departments, designations (with the field series they stand for), grades,
 *               org_change_requests (structural changes wait for an Admin).
 *   Employees:  new nullable columns for BRD §3.1 (personal, employment, statutory, contract,
 *               custom fields), employee_categories.kind (FIELD | OFFICE),
 *               employee_job_history, employee_family_members, employee_bank_history,
 *               employee_change_requests (maker-checker), employee_custom_field_defs,
 *               employee_id_sequences, employee_export_logs.
 *   Seed:       one legal entity; departments and designations from what employees already
 *               carry; every employee linked to them; reporting manager = the staff member's RM;
 *               an "Office Staff" category; hrms.* settings (maker-checker OFF).
 *
 * Additive only (IF NOT EXISTS / ON CONFLICT DO NOTHING / UPDATE … WHERE … IS NULL).
 * Re-runnable. Declared in schema.prisma. Never apply a prisma diff on the server.
 *
 * The EMPLOYEE login role is a new value of the user_role enum, which only the type's
 * owner may ALTER: run with MIGRATION_DATABASE_URL set to the owner (locally postgres; on
 * the server hg_user owns it). Without it that one step is skipped with a warning.
 *
 *   node scratch/_hrms_p1_migration.js        (npm run migrate:hrms-p1; take a backup first on the server)
 */
const { Client } = require('pg');
require('dotenv').config();

const TS = `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
const EFFECTIVE = `effective_from DATE NOT NULL DEFAULT CURRENT_DATE, effective_to DATE`;

const STEPS = [
  // ── organisation ─────────────────────────────────────────────────────────
  {
    label: 'legal_entities',
    sql: `CREATE TABLE IF NOT EXISTS legal_entities (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            code VARCHAR(30) NOT NULL UNIQUE,
            name VARCHAR(200) NOT NULL,
            pan VARCHAR(20), gstin VARCHAR(20), address TEXT, state VARCHAR(100),
            is_active BOOLEAN NOT NULL DEFAULT true, ${EFFECTIVE}, ${TS})`,
  },
  {
    label: 'business_units',
    sql: `CREATE TABLE IF NOT EXISTS business_units (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            legal_entity_id UUID NOT NULL REFERENCES legal_entities(id),
            code VARCHAR(30) NOT NULL UNIQUE,
            name VARCHAR(200) NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT true, ${EFFECTIVE}, ${TS})`,
  },
  {
    label: 'grades',
    sql: `CREATE TABLE IF NOT EXISTS grades (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            code VARCHAR(30) NOT NULL UNIQUE,
            name VARCHAR(120) NOT NULL,
            level INTEGER NOT NULL DEFAULT 0,
            is_active BOOLEAN NOT NULL DEFAULT true, ${EFFECTIVE}, ${TS})`,
  },
  {
    label: 'departments',
    sql: `CREATE TABLE IF NOT EXISTS departments (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            legal_entity_id UUID REFERENCES legal_entities(id),
            business_unit_id UUID REFERENCES business_units(id),
            parent_id UUID REFERENCES departments(id),
            code VARCHAR(30) NOT NULL UNIQUE,
            name VARCHAR(150) NOT NULL,
            head_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            is_field BOOLEAN NOT NULL DEFAULT false,
            is_active BOOLEAN NOT NULL DEFAULT true, ${EFFECTIVE}, ${TS})`,
  },
  {
    label: 'designations',
    sql: `CREATE TABLE IF NOT EXISTS designations (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            code VARCHAR(30) NOT NULL UNIQUE,
            name VARCHAR(150) NOT NULL,
            department_id UUID REFERENCES departments(id),
            grade_id UUID REFERENCES grades(id),
            staff_series VARCHAR(30),
            is_active BOOLEAN NOT NULL DEFAULT true, ${EFFECTIVE}, ${TS})`,
  },
  {
    label: 'designations: one designation per field series',
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS designations_staff_series_uniq ON designations (staff_series) WHERE staff_series IS NOT NULL`,
  },
  {
    label: 'org_change_requests',
    sql: `CREATE TABLE IF NOT EXISTS org_change_requests (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            entity_type VARCHAR(30) NOT NULL,
            action VARCHAR(10) NOT NULL,
            target_id UUID,
            payload JSONB NOT NULL DEFAULT '{}'::jsonb,
            status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
            reason TEXT,
            requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
            decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
            decided_at TIMESTAMPTZ, decision_note TEXT, ${TS})`,
  },
  { label: 'idx_org_change_requests_status', sql: `CREATE INDEX IF NOT EXISTS idx_org_change_requests_status ON org_change_requests (status, created_at DESC)` },

  // ── employee categories: field or office ────────────────────────────────
  { label: 'employee_categories.kind', sql: `ALTER TABLE employee_categories ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'FIELD'` },

  // ── employees: BRD §3.1 ─────────────────────────────────────────────────
  ...[
    ['personal_email', 'VARCHAR(200)'],
    ['permanent_address', 'JSONB'],
    ['emergency_contacts', `JSONB NOT NULL DEFAULT '[]'::jsonb`],
    ['legal_entity_id', 'UUID REFERENCES legal_entities(id)'],
    ['business_unit_id', 'UUID REFERENCES business_units(id)'],
    ['department_id', 'UUID REFERENCES departments(id)'],
    ['designation_id', 'UUID REFERENCES designations(id)'],
    ['grade_id', 'UUID REFERENCES grades(id)'],
    ['work_arrangement', 'VARCHAR(20)'],
    ['reporting_manager_id', 'UUID REFERENCES users(id) ON DELETE SET NULL'],
    ['functional_manager_id', 'UUID REFERENCES users(id) ON DELETE SET NULL'],
    ['hrbp_id', 'UUID REFERENCES users(id) ON DELETE SET NULL'],
    ['probation_months', 'INTEGER'],
    ['probation_end_date', 'DATE'],
    ['confirmation_date', 'DATE'],
    ['notice_period_days', 'INTEGER'],
    ['contract_type', 'VARCHAR(30)'],
    ['contract_start', 'DATE'],
    ['contract_end', 'DATE'],
    ['contract_document_id', 'UUID'],
    ['pan_number', 'VARCHAR(20)'],
    ['aadhaar_enc', 'TEXT'],
    ['aadhaar_last4', 'VARCHAR(4)'],
    ['aadhaar_hash', 'VARCHAR(64)'],
    ['uan', 'VARCHAR(20)'],
    ['esic_number', 'VARCHAR(20)'],
    ['pt_applicable', 'BOOLEAN'],
    ['custom_fields', `JSONB NOT NULL DEFAULT '{}'::jsonb`],
    ['exit_date', 'DATE'],
    ['created_by', 'UUID'],
  ].map(([col, type]) => ({ label: `employees.${col}`, sql: `ALTER TABLE employees ADD COLUMN IF NOT EXISTS ${col} ${type}` })),
  { label: 'idx_employees_reporting_manager', sql: `CREATE INDEX IF NOT EXISTS idx_employees_reporting_manager ON employees (reporting_manager_id)` },
  { label: 'idx_employees_department', sql: `CREATE INDEX IF NOT EXISTS idx_employees_department ON employees (department_id)` },
  { label: 'idx_employees_aadhaar_hash', sql: `CREATE INDEX IF NOT EXISTS idx_employees_aadhaar_hash ON employees (aadhaar_hash)` },
  { label: 'idx_employees_pan', sql: `CREATE INDEX IF NOT EXISTS idx_employees_pan ON employees (pan_number)` },

  {
    label: 'employee_job_history',
    sql: `CREATE TABLE IF NOT EXISTS employee_job_history (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
            field VARCHAR(40) NOT NULL,
            old_value TEXT, new_value TEXT,
            old_ref_id UUID, new_ref_id UUID,
            effective_from DATE NOT NULL,
            reason TEXT,
            source VARCHAR(20) NOT NULL DEFAULT 'WEB',
            changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  },
  { label: 'idx_employee_job_history', sql: `CREATE INDEX IF NOT EXISTS idx_employee_job_history ON employee_job_history (employee_id, effective_from DESC, created_at DESC)` },
  {
    label: 'employee_family_members',
    sql: `CREATE TABLE IF NOT EXISTS employee_family_members (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
            name VARCHAR(200) NOT NULL,
            relation VARCHAR(20) NOT NULL,
            date_of_birth DATE, gender VARCHAR(20), mobile VARCHAR(20),
            is_dependent BOOLEAN NOT NULL DEFAULT false,
            is_nominee BOOLEAN NOT NULL DEFAULT false,
            nominee_share_pct NUMERIC(5,2),
            insurance_eligible BOOLEAN NOT NULL DEFAULT false,
            ${TS})`,
  },
  { label: 'idx_employee_family_members', sql: `CREATE INDEX IF NOT EXISTS idx_employee_family_members ON employee_family_members (employee_id)` },
  {
    label: 'employee_bank_history',
    sql: `CREATE TABLE IF NOT EXISTS employee_bank_history (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
            account_holder_name VARCHAR(200) NOT NULL,
            account_number VARCHAR(40) NOT NULL,
            ifsc VARCHAR(20) NOT NULL,
            bank_name VARCHAR(160),
            is_current BOOLEAN NOT NULL DEFAULT true,
            effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
            proof_document_id UUID,
            reason TEXT,
            verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
            verified_at TIMESTAMPTZ,
            changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  },
  { label: 'idx_employee_bank_history', sql: `CREATE INDEX IF NOT EXISTS idx_employee_bank_history ON employee_bank_history (employee_id, created_at DESC)` },
  {
    label: 'employee_change_requests',
    sql: `CREATE TABLE IF NOT EXISTS employee_change_requests (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            employee_id UUID REFERENCES employees(id) ON DELETE CASCADE,
            action VARCHAR(10) NOT NULL,
            payload JSONB NOT NULL DEFAULT '{}'::jsonb,
            before JSONB,
            status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
            reason TEXT,
            requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
            decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
            decided_at TIMESTAMPTZ, decision_note TEXT,
            result_employee_id UUID,
            ${TS})`,
  },
  { label: 'idx_employee_change_requests', sql: `CREATE INDEX IF NOT EXISTS idx_employee_change_requests ON employee_change_requests (status, created_at DESC)` },
  {
    label: 'employee_custom_field_defs',
    sql: `CREATE TABLE IF NOT EXISTS employee_custom_field_defs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            key VARCHAR(50) NOT NULL UNIQUE,
            label VARCHAR(120) NOT NULL,
            type VARCHAR(10) NOT NULL,
            options JSONB NOT NULL DEFAULT '[]'::jsonb,
            required BOOLEAN NOT NULL DEFAULT false,
            applies_to VARCHAR(10) NOT NULL DEFAULT 'ALL',
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_active BOOLEAN NOT NULL DEFAULT true,
            created_by UUID, ${TS})`,
  },
  {
    label: 'employee_id_sequences',
    sql: `CREATE TABLE IF NOT EXISTS employee_id_sequences (
            prefix VARCHAR(20) PRIMARY KEY,
            next_value INTEGER NOT NULL DEFAULT 1,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  },
  {
    label: 'employee_export_logs',
    sql: `CREATE TABLE IF NOT EXISTS employee_export_logs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            exported_by UUID REFERENCES users(id) ON DELETE SET NULL,
            role VARCHAR(20),
            filters JSONB NOT NULL DEFAULT '{}'::jsonb,
            row_count INTEGER NOT NULL DEFAULT 0,
            masked BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  },

  // ── seed ─────────────────────────────────────────────────────────────────
  {
    label: 'seed: the legal entity (from finance.supplier_*)',
    count: true,
    sql: `INSERT INTO legal_entities (code, name, pan, gstin, address, state)
          SELECT 'HG', COALESCE((SELECT value #>> '{}' FROM system_settings WHERE key = 'finance.supplier_legal_name'), 'HomeGenny'),
                 (SELECT value #>> '{}' FROM system_settings WHERE key = 'finance.supplier_pan'),
                 (SELECT value #>> '{}' FROM system_settings WHERE key = 'finance.supplier_gstin'),
                 (SELECT value #>> '{}' FROM system_settings WHERE key = 'finance.supplier_address'),
                 (SELECT value #>> '{}' FROM system_settings WHERE key = 'finance.supplier_state')
           WHERE NOT EXISTS (SELECT 1 FROM legal_entities)`,
  },
  {
    label: 'seed: departments already in use',
    count: true,
    sql: `INSERT INTO departments (legal_entity_id, code, name, is_field)
          SELECT (SELECT id FROM legal_entities ORDER BY created_at LIMIT 1),
                 UPPER(LEFT(REGEXP_REPLACE(d.name, '[^A-Za-z0-9]+', '_', 'g'), 30)), d.name, true
            FROM (SELECT DISTINCT TRIM(department) AS name FROM employees WHERE deleted_at IS NULL AND TRIM(department) <> ''
                  UNION SELECT unnest(ARRAY['Care Services','Domestic Services','Kitchen Services','Driving'])) d
          ON CONFLICT (code) DO NOTHING`,
  },
  {
    label: 'seed: one designation per field series',
    count: true,
    sql: `INSERT INTO designations (code, name, staff_series, department_id)
          SELECT s.code, s.name, s.series, (SELECT id FROM departments WHERE name = s.dept LIMIT 1)
            FROM (VALUES ('MAID','Maid','MAID','Domestic Services'),
                         ('UNSKILLED_CARE','Unskilled Caretaker','UNSKILLED_CARE','Care Services'),
                         ('SKILLED_CARE','Skilled Caretaker','SKILLED_CARE','Care Services'),
                         ('DRIVER','Driver','DRIVER','Driving'),
                         ('COOK','Cook','COOK','Kitchen Services')) AS s(code, name, series, dept)
          ON CONFLICT (code) DO NOTHING`,
  },
  {
    label: 'seed: other designations already in use',
    count: true,
    sql: `INSERT INTO designations (code, name)
          SELECT UPPER(LEFT(REGEXP_REPLACE(d.name, '[^A-Za-z0-9]+', '_', 'g'), 30)), d.name
            FROM (SELECT DISTINCT TRIM(designation) AS name FROM employees WHERE deleted_at IS NULL AND TRIM(designation) <> '') d
           WHERE NOT EXISTS (SELECT 1 FROM designations x WHERE LOWER(x.name) = LOWER(d.name))
          ON CONFLICT (code) DO NOTHING`,
  },
  {
    label: 'seed: "Office Staff" category',
    count: true,
    sql: `INSERT INTO employee_categories (id, name, kind, created_at, updated_at)
          VALUES (gen_random_uuid(), 'Office Staff', 'OFFICE', NOW(), NOW())
          ON CONFLICT (name) DO NOTHING`,
  },
  {
    label: 'link employees: legal entity',
    count: true,
    sql: `UPDATE employees SET legal_entity_id = (SELECT id FROM legal_entities ORDER BY created_at LIMIT 1)
           WHERE legal_entity_id IS NULL`,
  },
  {
    label: 'link employees: department',
    count: true,
    sql: `UPDATE employees e SET department_id = d.id FROM departments d
           WHERE e.department_id IS NULL AND LOWER(TRIM(e.department)) = LOWER(d.name)`,
  },
  {
    label: 'link employees: designation (field staff by their series)',
    count: true,
    sql: `UPDATE employees e SET designation_id = d.id
            FROM staff_applicants sa, designations d
           WHERE e.designation_id IS NULL AND sa.id = e.staff_applicant_id AND d.staff_series = sa.series::text`,
  },
  {
    label: 'link employees: designation (by name)',
    count: true,
    sql: `UPDATE employees e SET designation_id = d.id FROM designations d
           WHERE e.designation_id IS NULL AND LOWER(TRIM(e.designation)) = LOWER(d.name)`,
  },
  {
    label: 'link employees: reporting manager = their RM',
    count: true,
    sql: `UPDATE employees e SET reporting_manager_id = sa.assigned_rm_id
            FROM staff_applicants sa
           WHERE e.reporting_manager_id IS NULL AND sa.id = e.staff_applicant_id AND sa.assigned_rm_id IS NOT NULL`,
  },
  {
    label: 'link employees: work arrangement FIELD for pipeline staff',
    count: true,
    sql: `UPDATE employees SET work_arrangement = 'FIELD' WHERE work_arrangement IS NULL AND staff_applicant_id IS NOT NULL`,
  },
];

const SETTINGS = [
  ['hrms.employee_maker_checker', false, 'When ON, a new employee or a change to one waits for a second HR user to approve it (HRMS-009).'],
  ['hrms.employee_id_format', { FIELD: 'HG-FLD-', OFFICE: 'HG-OFF-', pad: 4 }, 'Employee ID prefix per kind of category, and the number of digits. Numbers are never reused.'],
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set — aborting without touching anything.');
    process.exit(1);
  }
  const needsSsl = (u) => /render\.com|dpg-|sslmode=require/i.test(u);
  const db = new Client({ connectionString: url, ssl: needsSsl(url) ? { rejectUnauthorized: false } : false });
  await db.connect();
  console.log(`Migrating ${new URL(url).hostname}:${new URL(url).port || 5432}/${new URL(url).pathname.slice(1)}`);
  try {
    await db.query('BEGIN');
    for (const step of STEPS) {
      const r = await db.query(step.sql);
      console.log(`  ok  ${step.label}${step.count ? ` (${r.rowCount ?? 0} row(s))` : ''}`);
    }
    let added = 0;
    for (const [key, value, description] of SETTINGS) {
      const r = await db.query(
        `INSERT INTO system_settings (id, key, value, description, updated_at)
         VALUES (gen_random_uuid(), $1, $2::jsonb, $3, NOW())
         ON CONFLICT (key) DO NOTHING`,
        [key, JSON.stringify(value), description],
      );
      added += r.rowCount;
    }
    console.log(`  ok  hrms.* settings (${added} added, ${SETTINGS.length - added} already there)`);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
    await db.end();
    return;
  }
  await db.end();

  // The enum value: its own connection, as the type's owner, outside the transaction.
  const ownerUrl = process.env.MIGRATION_DATABASE_URL || url;
  const owner = new Client({ connectionString: ownerUrl, ssl: needsSsl(ownerUrl) ? { rejectUnauthorized: false } : false });
  await owner.connect();
  try {
    await owner.query(`ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'EMPLOYEE'`);
    console.log('  ok  user_role + EMPLOYEE');
  } catch (e) {
    console.error(`  !!  user_role + EMPLOYEE not added (${e.message}). Run again with MIGRATION_DATABASE_URL set to the type's owner.`);
    process.exitCode = 1;
  } finally {
    await owner.end();
  }
  console.log('\nDone.');
}

main();
