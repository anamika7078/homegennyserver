/**
 * Six starter routines for the routine library (CARE_ROUTINES_PLAN.md R4, D8).
 *
 * They go in INACTIVE: families do not see them until a nurse or management
 * has checked them and an Admin switches each one on (Admin → Care routines).
 * A routine that already exists by name is left alone, so this is safe to run
 * again. No medicines (D5); only the activity types the app knows (D6).
 *
 *   node scratch/_seed_care_routines.js
 */
const { Client } = require('pg');
const { randomUUID } = require('crypto');
require('dotenv').config();

// The care plan's own shapes, as PUT plan stores them (times sorted, default ranges filled in).
const BP = (times) => ({ id: randomUUID(), type: 'BP', times: [...times].sort(), systolic_min: 90, systolic_max: 140, diastolic_min: 60, diastolic_max: 90 });
const V = (type, times, min, max) => ({ id: randomUUID(), type, times: [...times].sort(), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
const A = (type, title, times, duration_min, notes) => ({
  id: randomUUID(), type, title, times: [...new Set(times)].sort(), ...(duration_min ? { duration_min } : {}), ...(notes ? { notes } : {}),
});
const every2h = ['00:00', '02:00', '04:00', '06:00', '08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00', '22:00'];

const DRAFT = 'Starter routine by HomeGenny — to be checked by a nurse before it is switched on.';
const ROUTINES = [
  {
    name: 'Elderly basic care',
    suits: 'An elderly person who moves around with some help',
    items: {
      vitals: [BP(['09:00'])],
      activities: [
        A('BATH', 'Bath or sponge bath', ['08:00'], 30),
        A('OTHER', 'Water reminder', ['11:00', '15:00', '19:00']),
        A('WALK', 'Short walk', ['17:00'], 20),
        A('OTHER', 'Help to the toilet before sleep', ['21:30']),
      ],
      dos: 'Keep water within reach\nHelp him or her stand up slowly',
      donts: 'Do not leave the patient alone in the bathroom',
      night_checks: null,
    },
  },
  {
    name: 'Bed-ridden patient',
    suits: 'A patient who stays in bed most of the day',
    items: {
      vitals: [V('TEMP', ['09:00'], 97, 99.5), V('SPO2', ['09:00'], 94, 100)],
      activities: [
        A('POSITION_CHANGE', 'Turn in bed (change position)', every2h),
        A('BATH', 'Sponge bath', ['09:30'], 30),
        A('OTHER', 'Diaper change and hygiene check', ['01:00', '07:00', '13:00', '19:00']),
        A('OTHER', 'Check the skin for redness (back, hips, heels)', ['10:00']),
        A('OTHER', 'Mouth cleaning', ['08:30', '21:00']),
      ],
      dos: 'Keep the bed sheet dry and without folds\nGive water every two hours',
      donts: 'Do not drag the patient on the bed; lift with help',
      night_checks: true,
    },
  },
  {
    name: 'Diabetic elder',
    suits: 'An elderly person with diabetes',
    items: {
      vitals: [V('SUGAR_FASTING', ['07:30'], 70, 130), V('SUGAR_PP', ['14:30'], 70, 180), BP(['09:00'])],
      activities: [
        A('WALK', 'Evening walk', ['17:30'], 20),
        A('OTHER', 'Check the feet for cuts or swelling', ['20:00']),
      ],
      dos: 'Give meals on time\nKeep a sweet ready in case sugar goes low',
      donts: 'No sweets or sugary drinks unless sugar is low',
      night_checks: null,
    },
  },
  {
    name: 'Post-surgery recovery',
    suits: 'A patient at home after an operation',
    items: {
      vitals: [V('TEMP', ['08:00', '20:00'], 97, 99.5), BP(['08:00']), V('PULSE', ['08:00'], 60, 100)],
      activities: [
        A('OTHER', 'Check the wound dressing is dry and clean', ['09:00', '21:00']),
        A('PHYSIO', 'Exercises the doctor showed', ['11:00'], 20),
        A('WALK', 'Short walk with support', ['17:00'], 10),
      ],
      dos: 'Tell the family at once if the wound is red, wet or smells',
      donts: 'No lifting or bending without the doctor\'s OK',
      night_checks: null,
    },
  },
  {
    name: 'Dementia care',
    suits: 'A person with memory loss who needs watching',
    items: {
      vitals: [],
      activities: [
        A('OTHER', 'Remind and help with food and water', ['10:00', '16:00']),
        A('OTHER', 'Calm activity (music, photos, talking)', ['15:00'], 30),
        A('WALK', 'Walk together', ['17:00'], 20),
        A('OTHER', 'Check the doors are locked', ['21:00']),
      ],
      dos: 'Speak slowly and kindly\nKeep the same routine every day',
      donts: 'Do not argue or scold\nNever leave the person alone outside the house',
      night_checks: true,
    },
  },
  {
    name: 'Stroke recovery',
    suits: 'A patient recovering from a stroke',
    items: {
      vitals: [BP(['08:00', '20:00'])],
      activities: [
        A('EXERCISE', 'Arm and leg exercises (weak side)', ['10:00', '16:00'], 15),
        A('OTHER', 'Speech practice', ['12:00'], 15),
        A('POSITION_CHANGE', 'Change position', ['13:00', '22:00']),
        A('WALK', 'Walking practice with support', ['17:30'], 15),
      ],
      dos: 'Support the weak side when walking',
      donts: 'Do not pull the weak arm',
      night_checks: null,
    },
  },
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error('DATABASE_URL is not set'); process.exit(1); }
  const db = new Client({ connectionString: url, ssl: /sslmode=require/i.test(url) ? { rejectUnauthorized: false } : false });
  await db.connect();
  console.log(`Seeding routines on ${new URL(url).hostname}:${new URL(url).port || 5432}`);
  let added = 0;
  try {
    await db.query('BEGIN');
    for (const r of ROUTINES) {
      const { rows } = await db.query(`SELECT id FROM care_routines WHERE lower(name) = lower($1)`, [r.name]);
      if (rows.length) { console.log(`  skip  ${r.name} (already there)`); continue; }
      const { rows: [row] } = await db.query(
        `INSERT INTO care_routines (name, description, suits, items, active, version) VALUES ($1, $2, $3, $4::jsonb, false, 1) RETURNING id`,
        [r.name, DRAFT, r.suits, JSON.stringify(r.items)],
      );
      await db.query(
        `INSERT INTO care_routine_versions (routine_id, version, name, description, suits, items, active) VALUES ($1, 1, $2, $3, $4, $5::jsonb, false)`,
        [row.id, r.name, DRAFT, r.suits, JSON.stringify(r.items)],
      );
      console.log(`  ok    ${r.name} (inactive)`);
      added++;
    }
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    console.error(`FAILED, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
  console.log(`\n${added} added.`);
}

main();
