/**
 * Care task list: Day/Night, routines, remarks, handover (CARE_ROUTINES_PLAN.md, 2026-12-29).
 *
 *   care_tasks.section        DAY | NIGHT on every task (R2); old rows backfilled by the clock (08:00–20:00)
 *   care_routines             the routine library (R4) + care_routine_versions (append-only)
 *   care_item_remarks         remarks on care plan items by the family and the office (R3)
 *   care_handovers            a caregiver's note for the next one on duty (R6)
 *   system_settings           care.day_starts / care.night_starts / care.route_by_duty (only when missing)
 *
 * Additive only (IF NOT EXISTS / ON CONFLICT DO NOTHING). Re-runnable. Declared in
 * schema.prisma, so a `db push` has nothing to change. Never apply a prisma diff on the server.
 *
 *   node scratch/_care_routines_migration.js        (take a backup first on the server)
 */
const { Client } = require('pg');
require('dotenv').config();

const STEPS = [
  { label: 'care_tasks.section', sql: `ALTER TABLE care_tasks ADD COLUMN IF NOT EXISTS section VARCHAR(5)` },
  {
    label: 'care_tasks.section backfill (by the clock, 08:00–20:00 = DAY)',
    count: true,
    sql: `UPDATE care_tasks
             SET section = CASE WHEN source_type = 'NIGHT_CHECK' THEN 'NIGHT'
                                WHEN scheduled_time >= '08:00' AND scheduled_time < '20:00' THEN 'DAY'
                                ELSE 'NIGHT' END
           WHERE section IS NULL`,
  },
  {
    label: 'care_routines',
    sql: `CREATE TABLE IF NOT EXISTS care_routines (
            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            name        VARCHAR(120) NOT NULL,
            description TEXT,
            suits       VARCHAR(255),
            items       JSONB NOT NULL DEFAULT '{}'::jsonb,
            active      BOOLEAN NOT NULL DEFAULT false,
            version     INTEGER NOT NULL DEFAULT 1,
            created_by  UUID,
            updated_by  UUID,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )`,
  },
  {
    label: 'care_routine_versions',
    sql: `CREATE TABLE IF NOT EXISTS care_routine_versions (
            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            routine_id  UUID NOT NULL,
            version     INTEGER NOT NULL,
            name        VARCHAR(120) NOT NULL,
            description TEXT,
            suits       VARCHAR(255),
            items       JSONB NOT NULL DEFAULT '{}'::jsonb,
            active      BOOLEAN NOT NULL,
            changed_by  UUID,
            changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT care_routine_versions_routine_version_key UNIQUE (routine_id, version)
          )`,
  },
  {
    // care_append_only() comes from the care-proof migration (already on every database).
    label: 'care_routine_versions append-only trigger',
    sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'care_append_only_care_routine_versions') THEN
              CREATE TRIGGER care_append_only_care_routine_versions BEFORE UPDATE OR DELETE ON care_routine_versions
                FOR EACH ROW EXECUTE FUNCTION care_append_only();
            END IF;
          END $$`,
  },
  {
    label: 'care_item_remarks',
    sql: `CREATE TABLE IF NOT EXISTS care_item_remarks (
            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            client_id   UUID NOT NULL,
            item_type   VARCHAR(20) NOT NULL,
            item_id     VARCHAR(64) NOT NULL,
            text        VARCHAR(500) NOT NULL,
            author_id   UUID,
            author_role VARCHAR(20) NOT NULL,
            author_name VARCHAR(120),
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            deleted_at  TIMESTAMPTZ
          )`,
  },
  { label: 'care_item_remarks.read_by', sql: `ALTER TABLE care_item_remarks ADD COLUMN IF NOT EXISTS read_by JSONB NOT NULL DEFAULT '[]'::jsonb` },
  { label: 'idx care_item_remarks by item', sql: `CREATE INDEX IF NOT EXISTS idx_care_item_remarks_item ON care_item_remarks (client_id, item_type, item_id)` },
  {
    label: 'care_handovers',
    sql: `CREATE TABLE IF NOT EXISTS care_handovers (
            id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            client_id    UUID NOT NULL,
            placement_id UUID NOT NULL,
            staff_id     UUID NOT NULL,
            shift_date   DATE NOT NULL,
            section      VARCHAR(5) NOT NULL,
            text         VARCHAR(1000) NOT NULL,
            read_by      JSONB NOT NULL DEFAULT '[]'::jsonb,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )`,
  },
  { label: 'idx care_handovers by home', sql: `CREATE INDEX IF NOT EXISTS idx_care_handovers_client ON care_handovers (client_id, created_at DESC)` },
];

const SETTINGS = [
  ['care.day_starts', '08:00', 'Day section of the task list starts at (IST)'],
  ['care.night_starts', '20:00', 'Night section of the task list starts at (IST)'],
  ['care.route_by_duty', true, 'Give each task to the caregiver on duty at its time'],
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
      const r = await db.query(step.sql);
      console.log(`  ok  ${step.label}${step.count ? ` (${r.rowCount ?? 0} row(s))` : ''}`);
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
    console.log(`  ok  care.* settings (${added} added, ${SETTINGS.length - added} already there)`);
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
