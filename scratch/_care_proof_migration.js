/**
 * Care task proof (C0 of CARE_PROOF_PLAN.md): additive, safe to re-run.
 *
 *   care_files        + task_id, tag, captured_at, lat, lng, distance_m,
 *                       device_meta, sha256; kind VIDEO; append-only
 *   care_tasks        plan_id nullable; source_type MEAL / PATIENT_CHECKIN /
 *                       NIGHT_CHECK; window, reminder, meal, flag and review columns
 *   care_plans        + created_by_role
 *   food_profiles     + texture, intolerances, food_med_interactions, restricted,
 *                       medical_diet_notes, no_known_allergies,
 *                       allergies_declared_at, updated_by_role
 *   care_task_events  append-only audit of every task action
 *   care_proof_overrides, care_allergy_acks, care_daily_scores,
 *   device_tokens, care_settings_log
 *   system_settings   care.* defaults (only inserted when missing)
 *
 * Append-only means a trigger refuses UPDATE and DELETE. Two ways around it,
 * both deliberate: deleting the whole placement (the FK cascade runs at trigger
 * depth > 1), and `SET LOCAL homegenny.allow_purge = 'on'` inside a transaction,
 * for data-removal scripts and test cleanup.
 *
 *   node scratch/_care_proof_migration.js        (npm run migrate:care-proof)
 */
const { Client } = require('pg');
require('dotenv').config();

const SETTINGS = [
  ['care.proof_required', false, 'Staff cannot mark a care task done without its proof photos (switch on when the new staff app is live)'],
  ['care.allergy_required', false, 'Clients must declare allergies, and staff must acknowledge them each day before marking a meal done'],
  ['care.missed_after_min', 30, 'Minutes after its time before a medicine dose counts as missed'],
  ['care.reminder_every_min', 5, 'Minutes between repeated medicine reminders until the staff acknowledges'],
  ['care.gps_radius_m', 200, 'A proof photo taken farther than this from the client home is flagged'],
  ['care.clock_skew_max_min', 5, 'A proof photo whose capture time differs from server time by more than this is rejected'],
  ['care.windows', {
    MEDICATION: { before: 30, after: 30 },
    MEAL: { before: 45, after: 45 },
    BATH: { before: 60, after: 60 },
    ACTIVITY: { before: 0, after: 30 },
    VITAL: { before: 20, after: 20 },
    PATIENT_CHECKIN: { before: 0, after: 30 },
    NIGHT_CHECK: { before: 15, after: 15 },
  }, 'Allowed time window per task type, in minutes before and after the scheduled time'],
  ['care.proof_rules', {
    MEDICATION: { photos: ['MEDICINE'], alert_client: true },
    MEAL: { photos: ['MEAL_BEFORE', 'MEAL_AFTER'], alert_client: false },
    BATH: { photos: ['SETUP'], alert_client: false },
    ACTIVITY: { photos: ['MOBILITY', 'MOBILITY'], video_instead: true, alert_client: false },
    VITAL: { photos: ['READING'], alert_client: true },
    PATIENT_CHECKIN: { photos: ['PATIENT'], alert_client: false },
    NIGHT_CHECK: { photos: ['NIGHT'], alert_client: true },
  }, 'Proof each task type needs, and whether the client is told when it is missed'],
  ['care.score_escalate_below', 80, 'A daily completion score below this counts towards an escalation'],
  ['care.score_escalate_days', 3, 'Consecutive low-score days that escalate to the RM'],
  ['care.client_summary_time', '21:00', 'IST time the client gets the daily care summary'],
  ['care.client_gallery_days', 90, 'How many days of proof photos the client can browse'],
];

const appendOnly = (table) => [
  {
    label: `${table} append-only trigger`,
    sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'care_append_only_${table}') THEN
              CREATE TRIGGER care_append_only_${table} BEFORE UPDATE OR DELETE ON ${table}
                FOR EACH ROW EXECUTE FUNCTION care_append_only();
            END IF;
          END $$`,
  },
];

const STEPS = [
  {
    label: 'function care_append_only()',
    sql: `CREATE OR REPLACE FUNCTION care_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
            IF current_setting('homegenny.allow_purge', true) = 'on' THEN
              RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
            END IF;
            RAISE EXCEPTION '% is append-only: rows cannot be changed or deleted.', TG_TABLE_NAME;
          END $$`,
  },

  // ── care_files ──────────────────────────────────────────────────────────
  {
    label: 'care_files proof columns',
    sql: `ALTER TABLE care_files
            ADD COLUMN IF NOT EXISTS task_id      UUID,
            ADD COLUMN IF NOT EXISTS tag          VARCHAR(20),
            ADD COLUMN IF NOT EXISTS captured_at  TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS lat          NUMERIC(9,6),
            ADD COLUMN IF NOT EXISTS lng          NUMERIC(9,6),
            ADD COLUMN IF NOT EXISTS distance_m   INT,
            ADD COLUMN IF NOT EXISTS device_meta  JSONB NOT NULL DEFAULT '{}',
            ADD COLUMN IF NOT EXISTS sha256       CHAR(64)`,
  },
  { label: 'care_files kind + VIDEO', sql: `ALTER TABLE care_files DROP CONSTRAINT IF EXISTS care_files_kind_check` },
  {
    label: 'care_files kind check',
    sql: `ALTER TABLE care_files ADD CONSTRAINT care_files_kind_check
            CHECK (kind IN ('PHOTO','PRESCRIPTION','VOICE','VIDEO'))`,
  },
  { label: 'idx care_files by task', sql: `CREATE INDEX IF NOT EXISTS idx_care_files_task ON care_files (task_id) WHERE task_id IS NOT NULL` },
  { label: 'idx care_files by day', sql: `CREATE INDEX IF NOT EXISTS idx_care_files_placement_created ON care_files (placement_id, created_at DESC)` },
  ...appendOnly('care_files'),

  // ── care_tasks ──────────────────────────────────────────────────────────
  { label: 'care_tasks plan_id nullable', sql: `ALTER TABLE care_tasks ALTER COLUMN plan_id DROP NOT NULL` },
  { label: 'care_tasks source types', sql: `ALTER TABLE care_tasks DROP CONSTRAINT IF EXISTS care_tasks_source_type_check` },
  {
    label: 'care_tasks source type check',
    sql: `ALTER TABLE care_tasks ADD CONSTRAINT care_tasks_source_type_check
            CHECK (source_type IN ('MEDICATION','VITAL','ACTIVITY','MEAL','PATIENT_CHECKIN','NIGHT_CHECK'))`,
  },
  {
    label: 'care_tasks proof columns',
    sql: `ALTER TABLE care_tasks
            ADD COLUMN IF NOT EXISTS window_start         TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS window_end           TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS acknowledged_at      TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS reminder_count       INT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS last_reminded_at     TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS consumption          VARCHAR(20),
            ADD COLUMN IF NOT EXISTS not_consumed_reason  VARCHAR(20),
            ADD COLUMN IF NOT EXISTS flags                JSONB NOT NULL DEFAULT '[]',
            ADD COLUMN IF NOT EXISTS review_status        VARCHAR(20) NOT NULL DEFAULT 'NONE',
            ADD COLUMN IF NOT EXISTS reviewed_by          UUID,
            ADD COLUMN IF NOT EXISTS reviewed_at          TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS review_note          TEXT,
            ADD COLUMN IF NOT EXISTS submitted_at         TIMESTAMPTZ`,
  },
  { label: 'care_tasks review check', sql: `ALTER TABLE care_tasks DROP CONSTRAINT IF EXISTS care_tasks_review_status_check` },
  {
    label: 'care_tasks review status check',
    sql: `ALTER TABLE care_tasks ADD CONSTRAINT care_tasks_review_status_check
            CHECK (review_status IN ('NONE','PENDING','APPROVED','REJECTED','ESCALATED','EXCEPTION'))`,
  },
  { label: 'idx care_tasks due', sql: `CREATE INDEX IF NOT EXISTS idx_care_tasks_status_window ON care_tasks (status, window_end)` },
  { label: 'idx care_tasks review', sql: `CREATE INDEX IF NOT EXISTS idx_care_tasks_review ON care_tasks (review_status) WHERE review_status = 'PENDING'` },

  // ── care_plans / food_profiles ──────────────────────────────────────────
  { label: 'care_plans created_by_role', sql: `ALTER TABLE care_plans ADD COLUMN IF NOT EXISTS created_by_role VARCHAR(20)` },
  {
    label: 'food_profiles new fields',
    sql: `ALTER TABLE food_profiles
            ADD COLUMN IF NOT EXISTS texture                VARCHAR(10),
            ADD COLUMN IF NOT EXISTS intolerances           JSONB NOT NULL DEFAULT '[]',
            ADD COLUMN IF NOT EXISTS food_med_interactions  JSONB NOT NULL DEFAULT '[]',
            ADD COLUMN IF NOT EXISTS restricted             JSONB NOT NULL DEFAULT '[]',
            ADD COLUMN IF NOT EXISTS medical_diet_notes     TEXT,
            ADD COLUMN IF NOT EXISTS no_known_allergies     BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS allergies_declared_at  TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS updated_by_role        VARCHAR(20)`,
  },

  // ── care_task_events ────────────────────────────────────────────────────
  {
    label: 'care_task_events',
    sql: `CREATE TABLE IF NOT EXISTS care_task_events (
            id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            task_id       UUID NOT NULL,
            placement_id  UUID NOT NULL REFERENCES placements(id) ON DELETE CASCADE,
            event         VARCHAR(20) NOT NULL,
            actor_id      UUID,
            actor_role    VARCHAR(20),
            payload       JSONB NOT NULL DEFAULT '{}',
            at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )`,
  },
  { label: 'idx care_task_events by task', sql: `CREATE INDEX IF NOT EXISTS idx_care_task_events_task ON care_task_events (task_id, at)` },
  { label: 'idx care_task_events by placement', sql: `CREATE INDEX IF NOT EXISTS idx_care_task_events_placement ON care_task_events (placement_id, at DESC)` },
  ...appendOnly('care_task_events'),

  // ── care_proof_overrides ────────────────────────────────────────────────
  {
    label: 'care_proof_overrides',
    sql: `CREATE TABLE IF NOT EXISTS care_proof_overrides (
            id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            placement_id  UUID NOT NULL REFERENCES placements(id) ON DELETE CASCADE,
            task_type     VARCHAR(20) NOT NULL,
            extra_photos  INT NOT NULL DEFAULT 1 CHECK (extra_photos BETWEEN 1 AND 5),
            note          TEXT,
            active        BOOLEAN NOT NULL DEFAULT TRUE,
            created_by    UUID,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )`,
  },
  { label: 'idx care_proof_overrides', sql: `CREATE INDEX IF NOT EXISTS idx_care_proof_overrides_placement ON care_proof_overrides (placement_id) WHERE active` },

  // ── care_allergy_acks ───────────────────────────────────────────────────
  {
    label: 'care_allergy_acks',
    sql: `CREATE TABLE IF NOT EXISTS care_allergy_acks (
            id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            placement_id     UUID NOT NULL REFERENCES placements(id) ON DELETE CASCADE,
            staff_id         UUID NOT NULL,
            ack_date         DATE NOT NULL,
            profile_version  INT NOT NULL,
            acked_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT care_allergy_acks_uniq UNIQUE (placement_id, staff_id, ack_date, profile_version)
          )`,
  },

  // ── care_daily_scores ───────────────────────────────────────────────────
  {
    label: 'care_daily_scores',
    sql: `CREATE TABLE IF NOT EXISTS care_daily_scores (
            id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            placement_id     UUID NOT NULL REFERENCES placements(id) ON DELETE CASCADE,
            staff_id         UUID NOT NULL,
            score_date       DATE NOT NULL,
            scheduled        INT NOT NULL DEFAULT 0,
            done_with_proof  INT NOT NULL DEFAULT 0,
            missed           INT NOT NULL DEFAULT 0,
            skipped          INT NOT NULL DEFAULT 0,
            excepted         INT NOT NULL DEFAULT 0,
            flagged          INT NOT NULL DEFAULT 0,
            score            NUMERIC(5,2),
            frozen           BOOLEAN NOT NULL DEFAULT FALSE,
            escalated_at     TIMESTAMPTZ,
            updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT care_daily_scores_uniq UNIQUE (placement_id, staff_id, score_date)
          )`,
  },
  { label: 'idx care_daily_scores by staff', sql: `CREATE INDEX IF NOT EXISTS idx_care_daily_scores_staff ON care_daily_scores (staff_id, score_date DESC)` },

  // ── device_tokens ───────────────────────────────────────────────────────
  {
    label: 'device_tokens',
    sql: `CREATE TABLE IF NOT EXISTS device_tokens (
            id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id       UUID NOT NULL,
            token         TEXT NOT NULL,
            platform      VARCHAR(10),
            app_version   VARCHAR(30),
            last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at    TIMESTAMPTZ,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT device_tokens_token_key UNIQUE (token)
          )`,
  },
  { label: 'idx device_tokens by user', sql: `CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens (user_id) WHERE revoked_at IS NULL` },

  // ── care_settings_log ───────────────────────────────────────────────────
  {
    label: 'care_settings_log',
    sql: `CREATE TABLE IF NOT EXISTS care_settings_log (
            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            key         VARCHAR(100) NOT NULL,
            old_value   JSONB,
            new_value   JSONB NOT NULL,
            changed_by  UUID,
            changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )`,
  },
  ...appendOnly('care_settings_log'),
  { label: 'idx care_settings_log', sql: `CREATE INDEX IF NOT EXISTS idx_care_settings_log_at ON care_settings_log (changed_at DESC)` },
];

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  // SSL only for hosted databases that require it. The dev server runs
  // postgres in a sibling container without SSL.
  const needsSsl = /render\.com|dpg-|sslmode=require/i.test(url);
  const db = new Client({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : false });
  await db.connect();
  console.log(`Migrating ${new URL(url).hostname}/${new URL(url).pathname.slice(1)}`);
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
  console.log(`  ok  care.* settings (${added} added, ${SETTINGS.length - added} already there)`);
  await db.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
