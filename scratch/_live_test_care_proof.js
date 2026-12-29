/**
 * Live HTTP test for CARE_PROOF_PLAN.md (care task proof). Grows one section
 * per phase; run them all with no argument, or one: `node ... C0`.
 *
 *   C0  migration in place; append-only care_files / care_task_events /
 *       care_settings_log (and the two deliberate ways around it); every task
 *       action leaves an audit event; care plan versions record the editor
 *       role; Admin care settings (read, validate, change, log, roles)
 *   C1  proof upload: JPEG ≤ 2 MB / MP4, tag, capture time vs server, window
 *       (backdating refused, late flagged), GPS vs home (far / none flagged),
 *       sha256 + device_meta stored, staff-only, IDOR; done takes the task's
 *       own proof and refuses another task's; plan change keeps a task with
 *       proof; RM prescription; date-wise gallery (client 90 days, RM any)
 *   C2  medicine calendar: DAILY / ALTERNATE / WEEKLY on the right days and
 *       validated; the RM edits the plan (new version, role RM, client told),
 *       the caretaker cannot; device tokens; the running server's minute cron
 *       marks a dose MISSED at +30 (not at +29) with flag + review, tells RM
 *       and client once; other types close with their window; reminders at T
 *       and every 5 min, push-only after the first, stopped by ack; due_soon;
 *       /rm/care/alerts. (Needs the dev server running: waits up to ~4 min.)
 *   C3  food chart: RM writes the household food profile (validation, version,
 *       role, family + staff told); red/amber chart; meal tasks from meal
 *       times (moved when the times change); allergy ack per day and version
 *       (409 on an old version); an older app's save keeps the new fields;
 *       proof gate for meals (flag off → PARTIAL_PROOF, on → 400, both photos
 *       → done); LATE; not-consumed needs a reason; allergy_required gates
 *       the profile save and meal done; cook placements get the chart too
 *   C4  night checks (automatic on a 24-hour duty, off/on per plan, none on a
 *       day shift, closed slots not created); check-in opens the patient
 *       check-in task once a day; skip goes to review; RM proof overrides
 *       (validation, one per type, rules and day view follow); review queue
 *       (filters, scope, another RM cannot see or act); approve / exception /
 *       escalate (notes, escalation + BM told, events, no double review)
 *   C5  completion score (D8: proven / closed - exceptions; partial never
 *       reviewed counts, partial pending does not; average over tasks);
 *       family / staff / RM reads, scope; client summary matches the day view
 *       and is sent once; 3 frozen days under 80 → one escalation per streak
 *       (only with proof_required on); exception re-scores on re-freeze;
 *       accountability (scope, 31 days); audit trail; weekly PDF; compliance
 *
 *   node scratch/_live_test_care_proof.js        (npm run test:proof)
 */
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const { createHmac } = require('crypto');
const { createCustomer } = require('./_fixtures');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const RM_PHONE = '9800000002';
const ADMIN_PHONE = '9800000003';
const HQ = '00000000-0000-0000-0000-000000000001';
const PW = 'hg';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
const ONLY = (process.argv[2] || '').toUpperCase();
const runs = (phase) => !ONLY || ONLY === phase;

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 400) : ''}`); }
}

async function raw(method, path, { token, body, form } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(form ? { body: form } : body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 6) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue; }
    return res;
  }
}
async function req(method, path, opts = {}) {
  const res = await raw(method, path, opts);
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json?.data !== undefined && json?.success !== undefined ? json.data : json, raw: json };
}
const msg = (r) => String(r.raw?.message?.message ?? r.raw?.message ?? '');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(e) {
  const s = String(e).toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of s) {
    const i = BASE32.indexOf(ch); if (i === -1) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const d = createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = d[d.length - 1] & 0x0f;
  const c = ((d[o] & 0x7f) << 24) | ((d[o + 1] & 0xff) << 16) | ((d[o + 2] & 0xff) << 8) | (d[o + 3] & 0xff);
  return String(c % 1000000).padStart(6, '0');
}
async function login(db, phone, passwords = PASSWORDS) {
  const secret = ((await db.query(`SELECT metadata FROM users WHERE phone = $1`, [phone])).rows[0]?.metadata ?? {}).totp_secret;
  for (const password of passwords) {
    const r = await req('POST', '/auth/login', { body: { phone, password, ...(secret ? { totp: totpCode(secret) } : {}) } });
    const t = r.body?.access_token ?? r.body?.accessToken;
    if (t) return t;
  }
  throw new Error(`Could not log in as ${phone}`);
}

const ist = () => new Date(Date.now() + 330 * 60_000);
const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const nowMin = () => ist().getUTCHours() * 60 + ist().getUTCMinutes();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7), Buffer.from([0xff, 0xd9])]);
const BIG_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2.1 * 1024 * 1024, 7)]);
/** A real (decodable) 16x16 JPEG, for the audit PDF. */
const REAL_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMooorE+aP/9k=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(500, 1)]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function upload(token, placementId, kind, buf, mime, name, extra = {}) {
  const form = new FormData();
  form.append('placement_id', placementId);
  form.append('kind', kind);
  for (const [k, v] of Object.entries(extra)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  form.append('file', new Blob([buf], { type: mime }), name);
  return req('POST', '/care-files', { token, form });
}

/** Expects `sql` to fail with the append-only error. */
async function refused(db, sql, params = []) {
  try { await db.query(sql, params); return false; } catch (e) { return /append-only/.test(e.message); }
}

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const made = { users: [], staff: [], placements: [], customers: [] };
  let settingsBefore = null;
  let adminT = null;
  try {
    const { rows: [rm] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);
    const hash = await bcrypt.hash(PW, 10);
    const tag = String(Date.now()).slice(-6);

    async function staffWithLogin(series, name, n) {
      const phone = `82${tag}${n}0`;
      const { rows: [u] } = await db.query(
        `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
         VALUES (gen_random_uuid(), 'STAFF', $1, $2, $3, true, $4, NOW()) RETURNING id`,
        [name, phone, hash, HQ],
      );
      made.users.push(u.id);
      const { rows: [s] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, pipeline_stage,
           assigned_rm_id, branch_id, user_id, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, '1990-01-01', $4, 'x', 'S5_DEPLOY', $5, $6, $7, NOW()) RETURNING id`,
        [`ZP-${tag}-${n}`, series, name, phone, rm.id, HQ, u.id],
      );
      made.staff.push(s.id);
      return { userId: u.id, staffId: s.id, phone };
    }
    async function place(staffId, clientId) {
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 24, CURRENT_DATE - 1, NOW() - interval '1 day', NOW()) RETURNING id`,
        [staffId, clientId, HQ, rm.id],
      );
      made.placements.push(p.id);
      return p.id;
    }

    const cust = await createCustomer(db, 'Prf');
    made.customers.push(cust);
    const sc = await staffWithLogin('SKILLED_CARE', 'Proof Nurse', 1);
    const pid = await place(sc.staffId, cust.customerId);

    const clientT = await login(db, cust.phone, [cust.password]);
    const scT = await login(db, sc.phone, [PW]);
    const rmT = await login(db, RM_PHONE);
    adminT = await login(db, ADMIN_PHONE);

    // ════════════════════════════════════════════════════════════════════════
    if (runs('C0')) {
      console.log('\nC0 · schema');
      const tables = (await db.query(
        `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
        [['care_task_events', 'care_proof_overrides', 'care_allergy_acks', 'care_daily_scores', 'device_tokens', 'care_settings_log']],
      )).rows.map((r) => r.table_name);
      check('the six new tables exist', tables.length === 6, tables);
      const cols = (await db.query(
        `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
          WHERE (table_name = 'care_files' AND column_name IN ('task_id','tag','captured_at','lat','lng','distance_m','device_meta','sha256'))
             OR (table_name = 'care_tasks' AND column_name IN ('window_start','window_end','flags','review_status','consumption','submitted_at'))
             OR (table_name = 'food_profiles' AND column_name IN ('texture','intolerances','food_med_interactions','restricted','no_known_allergies'))
             OR (table_name = 'care_plans' AND column_name = 'created_by_role')`,
      )).rows.length;
      check('the new columns exist (20)', cols === 20, cols);
      const nullable = (await db.query(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'care_tasks' AND column_name = 'plan_id'`)).rows[0]?.is_nullable;
      check('care_tasks.plan_id is nullable', nullable === 'YES', nullable);
      const nSettings = Number((await db.query(`SELECT count(*) FROM system_settings WHERE key LIKE 'care.%'`)).rows[0].count);
      check('the 15 care.* settings are seeded (12 + day/night/routing)', nSettings === 15, nSettings);

      console.log('\nC0 · audit events from the existing task actions');
      const m = nowMin();
      // Missed: due 90 min ago (grace is still 60 in C0). Done/skip: later today.
      const canMiss = m >= 95;
      const later = Math.min(m + 120, 23 * 60 + 50);
      const plan = await req('PUT', `/care/placements/${pid}/plan`, {
        token: clientT,
        body: {
          medications: [
            ...(canMiss ? [{ name: 'Metformin', dose: '500 mg', times: [hhmm(m - 90)] }] : []),
            { name: 'Amlodipine', dose: '5 mg', times: [hhmm(later)] },
            { name: 'Vitamin D3', dose: '1 capsule', times: [hhmm(later)] },
          ],
          activities: [{ type: 'WALK', title: 'Evening walk', times: [hhmm(later)] }],
        },
      });
      check('client saves the care plan', plan.status === 200, { status: plan.status, msg: msg(plan) });
      const v1 = (await db.query(`SELECT version, created_by_role FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [pid])).rows[0];
      check('the version records the editor role CLIENT', v1?.created_by_role === 'CLIENT', v1);

      const day = await req('GET', `/care/placements/${pid}/day`, { token: clientT });
      // Night checks (24-hour duty) depend on the clock; counted in C4.
      const tasks = (day.body?.tasks ?? []).filter((t) => t.type !== 'NIGHT_CHECK');
      check('today has the plan tasks', tasks.length === (canMiss ? 4 : 3), tasks.map((t) => t.title));
      const ev = async (where, params) => (await db.query(`SELECT * FROM care_task_events WHERE placement_id = $1 ${where} ORDER BY at`, [pid, ...params])).rows;
      const created = await ev(`AND event = 'CREATED' AND payload->>'source_type' <> 'NIGHT_CHECK'`, []);
      check('one CREATED event per task, by SYSTEM', created.length === tasks.length && created.every((e) => e.actor_role === 'SYSTEM'), created.length);
      if (canMiss) {
        const missed = await ev(`AND event = 'MISSED'`, []);
        check('the overdue dose turned MISSED with an event', missed.length === 1 && tasks.some((t) => t.status === 'MISSED'), missed);
      } else {
        console.log('  (skipped the missed-dose check: too close to midnight)');
      }
      // Reading the day again creates nothing new.
      await req('GET', `/care/placements/${pid}/day`, { token: clientT });
      check('reading the day again adds no events', (await ev(`AND event = 'CREATED' AND payload->>'source_type' <> 'NIGHT_CHECK'`, [])).length === created.length);

      const amlo = tasks.find((t) => t.title.startsWith('Amlodipine'));
      const walk = tasks.find((t) => t.title.startsWith('Evening walk'));
      const photo = await upload(scT, pid, 'PHOTO', PNG, 'image/png', 'p.png');
      check('staff uploads a photo', photo.status === 201 || photo.status === 200, { status: photo.status, msg: msg(photo) });
      const done = await req('POST', `/staff/care/tasks/${amlo?.id}/done`, { token: scT, body: { photo_file_ids: [photo.body?.id] } });
      check('staff marks a dose done', done.status === 200 || done.status === 201, { status: done.status, msg: msg(done) });
      const doneEv = await ev(`AND event = 'DONE' AND task_id = $2`, [amlo?.id]);
      check('DONE event carries the actor and the photo', doneEv.length === 1 && doneEv[0].actor_id === sc.userId && doneEv[0].actor_role === 'STAFF'
        && (doneEv[0].payload.photo_file_ids ?? []).includes(photo.body?.id), doneEv[0]);
      const sk = await req('POST', `/staff/care/tasks/${walk?.id}/skip`, { token: scT, body: { reason: 'Raining' } });
      check('staff skips the walk', sk.status === 200 || sk.status === 201, { status: sk.status, msg: msg(sk) });
      const skEv = await ev(`AND event = 'SKIPPED' AND task_id = $2`, [walk?.id]);
      check('SKIPPED event carries the reason', skEv.length === 1 && skEv[0].payload.reason === 'Raining', skEv[0]);
      const noReason = await req('POST', `/staff/care/tasks/${walk?.id}/skip`, { token: scT, body: {} });
      check('a refused skip writes no event', noReason.status === 400 && (await ev(`AND event = 'SKIPPED'`, [])).length === 1, noReason.status);

      // Plan change: the pending Vitamin D3 task is replaced by the new version's.
      const vit = tasks.find((t) => t.title.startsWith('Vitamin D3'));
      const plan2 = await req('PUT', `/care/placements/${pid}/plan`, {
        token: clientT,
        body: {
          medications: [
            ...(canMiss ? [{ name: 'Metformin', dose: '500 mg', times: [hhmm(m - 90)] }] : []),
            { name: 'Amlodipine', dose: '5 mg', times: [hhmm(later)] },
            { name: 'Vitamin D3', dose: '2 capsules', times: [hhmm(later)] },
          ],
          activities: [{ type: 'WALK', title: 'Evening walk', times: [hhmm(later)] }],
        },
      });
      check('client changes the plan', plan2.status === 200, { status: plan2.status, msg: msg(plan2) });
      const removed = await ev(`AND event = 'REMOVED' AND task_id = $2`, [vit?.id]);
      check('the replaced pending task has a REMOVED event (reason PLAN_CHANGED)', removed.length === 1 && removed[0].payload.reason === 'PLAN_CHANGED' && removed[0].actor_role === 'CLIENT', removed[0]);
      const stillThere = (await db.query(`SELECT count(*) FROM care_tasks WHERE id = $1`, [vit?.id])).rows[0].count;
      check('…and the task itself is gone, but its trail stays', stillThere === '0' && (await ev(`AND task_id = $2`, [vit?.id])).length >= 2);
      const doneKept = (await db.query(`SELECT status FROM care_tasks WHERE id = $1`, [amlo?.id])).rows[0]?.status;
      check('the done task survives the plan change', doneKept === 'DONE', doneKept);

      console.log('\nC0 · append-only');
      const anyEvent = (await ev('', []))[0];
      check('care_task_events refuses UPDATE', await refused(db, `UPDATE care_task_events SET event = 'X' WHERE id = $1`, [anyEvent.id]));
      check('care_task_events refuses DELETE', await refused(db, `DELETE FROM care_task_events WHERE id = $1`, [anyEvent.id]));
      check('care_files refuses UPDATE', await refused(db, `UPDATE care_files SET tag = 'X' WHERE id = $1`, [photo.body?.id]));
      check('care_files refuses DELETE', await refused(db, `DELETE FROM care_files WHERE id = $1`, [photo.body?.id]));
      await db.query('BEGIN');
      await db.query(`SET LOCAL homegenny.allow_purge = 'on'`);
      const purged = await db.query(`DELETE FROM care_task_events WHERE id = $1`, [anyEvent.id]);
      await db.query('ROLLBACK');
      check('allow_purge inside a transaction lets a cleanup script delete', purged.rowCount === 1);
      check('…and only inside that transaction', await refused(db, `DELETE FROM care_task_events WHERE id = $1`, [anyEvent.id]));

      console.log('\nC0 · Admin care settings');
      const g = await req('GET', '/admin/care-settings', { token: adminT });
      settingsBefore = Object.fromEntries((g.body?.settings ?? []).map((s) => [s.key, s.value]));
      check('Admin reads the 15 settings', g.status === 200 && (g.body?.settings ?? []).length === 15, { status: g.status, n: g.body?.settings?.length });
      check('both rollout flags start off', settingsBefore.proof_required === false && settingsBefore.allergy_required === false, settingsBefore);
      for (const [who, t] of [['RM', rmT], ['staff', scT], ['client', clientT]]) {
        const r = await req('GET', '/admin/care-settings', { token: t });
        const w = await req('PUT', '/admin/care-settings', { token: t, body: { proof_required: true } });
        check(`${who} can neither read nor change them (403)`, r.status === 403 && w.status === 403, [r.status, w.status]);
      }
      const bad = [
        [{}, 'empty body'],
        [{ foo: 1 }, 'unknown key'],
        [{ gps_radius_m: 10 }, 'radius below 50'],
        [{ missed_after_min: 'thirty' }, 'not a number'],
        [{ proof_required: 'yes' }, 'flag not boolean'],
        [{ client_summary_time: '25:00' }, 'bad time'],
        [{ windows: { MEDICATION: { before: 30, after: 30 } } }, 'windows missing task types'],
        [{ proof_rules: { ...settingsBefore.proof_rules, MEAL: { photos: ['SELFIE'] } } }, 'unknown proof tag'],
      ];
      for (const [body, label] of bad) {
        const r = await req('PUT', '/admin/care-settings', { token: adminT, body });
        check(`rejects ${label} (400)`, r.status === 400, { status: r.status, msg: msg(r) });
      }
      const logBefore = Number((await db.query(`SELECT count(*) FROM care_settings_log`)).rows[0].count);
      const ch = await req('PUT', '/admin/care-settings', { token: adminT, body: { gps_radius_m: 250, proof_required: true } });
      const after = Object.fromEntries((ch.body?.settings ?? []).map((s) => [s.key, s.value]));
      check('Admin changes two settings', ch.status === 200 && after.gps_radius_m === 250 && after.proof_required === true, { status: ch.status, msg: msg(ch) });
      const logRows = (await db.query(`SELECT l.*, u.phone FROM care_settings_log l LEFT JOIN users u ON u.id = l.changed_by ORDER BY changed_at DESC LIMIT 2`)).rows;
      check('two log rows, by the Admin, old → new', logRows.length === 2 && logRows.every((r) => r.phone === ADMIN_PHONE)
        && logRows.some((r) => r.key === 'care.gps_radius_m' && Number(r.old_value) === settingsBefore.gps_radius_m && Number(r.new_value) === 250), logRows);
      check('the history in the response shows the Admin name', (ch.body?.history ?? [])[0]?.changed_by?.name === 'Super Admin', ch.body?.history?.[0]);
      const same = await req('PUT', '/admin/care-settings', { token: adminT, body: { gps_radius_m: 250 } });
      const logNow = Number((await db.query(`SELECT count(*) FROM care_settings_log`)).rows[0].count);
      check('saving the same value again logs nothing', same.status === 200 && logNow === logBefore + 2, { logBefore, logNow });
      check('care_settings_log refuses UPDATE', await refused(db, `UPDATE care_settings_log SET key = 'x' WHERE id = $1`, [logRows[0].id]));
      const win = { ...settingsBefore.windows, MEAL: { before: 40, after: 50 } };
      const w2 = await req('PUT', '/admin/care-settings', { token: adminT, body: { windows: win } });
      check('Admin edits one task window', w2.status === 200 && (w2.body?.settings ?? []).find((s) => s.key === 'windows')?.value?.MEAL?.after === 50, { status: w2.status, msg: msg(w2) });
    }

    // ════════════════════════════════════════════════════════════════════════
    if (runs('C1')) {
      console.log('\nC1 · setup');
      const other = await createCustomer(db, 'PrX');
      made.customers.push(other);
      const sc2 = await staffWithLogin('SKILLED_CARE', 'Other Nurse', 2);
      const pid2 = await place(sc2.staffId, other.customerId);
      const HOME = { lat: 30.3165, lng: 78.0322 };
      const home = await req('PATCH', `/rm/clients/${cust.customerId}/home-location`, { token: rmT, body: HOME });
      check('RM sets the client home on the map', home.status === 200, { status: home.status, msg: msg(home) });

      const m = nowMin();
      const nowT = hhmm(m);
      const laterT = hhmm(Math.min(m + 150, 23 * 60 + 59));
      const canLater = m + 150 <= 23 * 60 + 59;
      const cur = await req('GET', `/care/placements/${pid}/plan`, { token: clientT });
      const planBody = {
        medications: [
          { name: 'Telmisartan', dose: '40 mg', times: [nowT] },
          { name: 'Atorvastatin', dose: '10 mg', times: [laterT] },
          { name: 'Pantoprazole', dose: '40 mg', times: [nowT] },
        ],
        vitals: [{ type: 'SUGAR_FASTING', times: [nowT] }],
        activities: [{ type: 'BATH', title: 'Sponge bath', times: [nowT] }, { type: 'WALK', title: 'Walk', times: [nowT], duration_min: 20 }],
      };
      const saved = await req('PUT', `/care/placements/${pid}/plan`, { token: clientT, body: planBody });
      check('client saves a plan with tasks due now', saved.status === 200, { status: saved.status, msg: msg(saved), had: !!cur.body });
      const day = (await req('GET', `/care/placements/${pid}/day`, { token: clientT })).body;
      const t = (title) => (day?.tasks ?? []).find((x) => x.title.startsWith(title) && x.status === 'PENDING');
      const telmi = t('Telmisartan');
      const panto = t('Pantoprazole');
      const ator = t('Atorvastatin');
      const sugar = t('Check Sugar');
      const bath = t('Sponge bath');
      const walk = t('Walk');
      check('tasks carry their proof window', telmi?.window_start && telmi?.window_end
        && Date.parse(telmi.window_end) - Date.parse(telmi.window_start) === 60 * 60_000, telmi);
      check('a BATH gets the ±60 window', bath && Date.parse(bath.window_end) - Date.parse(bath.window_start) === 120 * 60_000, bath);
      check('a walk gets start → start + its 20 min', walk && Date.parse(walk.window_end) - Date.parse(walk.window_start) === 20 * 60_000, walk);

      const nowIso = () => new Date().toISOString();
      const proof = (task, extra = {}, buf = JPEG, mime = 'image/jpeg', kind = 'PHOTO', token = scT, placement = pid) =>
        upload(token, placement, kind, buf, mime, kind === 'VIDEO' ? 'v.mp4' : 'p.jpg', {
          task_id: task?.id, tag: 'MEDICINE', captured_at: nowIso(), lat: HOME.lat + 0.0002, lng: HOME.lng, ...extra,
        });

      console.log('\nC1 · upload rules');
      const ok1 = await proof(telmi, { device_meta: { Make: 'TestPhone', DateTimeOriginal: '2026:12:09 08:00:00' } });
      check('a fresh JPEG at home is accepted', ok1.status === 201 || ok1.status === 200, { status: ok1.status, msg: msg(ok1) });
      check('…distance is a few metres, no flags', ok1.body?.distance_m < 50 && (ok1.body?.flags_added ?? []).length === 0, ok1.body);
      const row = (await db.query(`SELECT task_id, tag, sha256, device_meta, captured_at, uploaded_role FROM care_files WHERE id = $1`, [ok1.body?.id])).rows[0];
      check('stored with task, tag, sha256 and device_meta', row?.task_id === telmi?.id && row?.tag === 'MEDICINE' && /^[0-9a-f]{64}$/.test(row?.sha256 ?? '')
        && row?.device_meta?.Make === 'TestPhone' && row?.uploaded_role === 'STAFF', row);
      const big = await proof(telmi, {}, BIG_JPEG);
      check('a 2.1 MB photo is refused (400)', big.status === 400 && /2 MB/.test(msg(big)), { status: big.status, msg: msg(big) });
      const png = await proof(telmi, {}, PNG, 'image/png');
      check('a PNG is refused as proof (400)', png.status === 400 && /JPEG/.test(msg(png)), msg(png));
      const fake = await proof(telmi, {}, Buffer.from('not really a jpeg'), 'image/jpeg');
      check('a file that only claims to be JPEG is refused', fake.status === 400, msg(fake));
      const badTag = await proof(telmi, { tag: 'SELFIE' });
      check('an unknown tag is refused', badTag.status === 400 && /tag/.test(msg(badTag)), msg(badTag));
      const noTime = await proof(telmi, { captured_at: '' });
      check('captured_at is required', noTime.status === 400 && /captured_at/.test(msg(noTime)), msg(noTime));
      const old = await proof(telmi, { captured_at: new Date(Date.now() - 20 * 60_000).toISOString() });
      check('a photo taken 20 min ago is refused (clock check)', old.status === 400 && /date and time/.test(msg(old)), msg(old));
      const future = await proof(telmi, { captured_at: new Date(Date.now() + 20 * 60_000).toISOString() });
      check('…and one 20 min in the future', future.status === 400, msg(future));
      if (canLater) {
        const early = await proof(ator);
        check('a photo before the task window opens is refused (anti-backdating)', early.status === 400 && /before the task/.test(msg(early)), msg(early));
      } else {
        console.log('  (skipped the early-photo check: too close to midnight)');
      }
      const far = await proof(panto, { lat: HOME.lat + 0.01 });
      check('a photo 1 km from home is accepted…', far.status === 201 || far.status === 200, { status: far.status, msg: msg(far) });
      check('…and flags GPS_MISMATCH', (far.body?.flags_added ?? []).includes('GPS_MISMATCH') && far.body?.distance_m > 1000, far.body);
      const pantoRow = (await db.query(`SELECT flags, review_status FROM care_tasks WHERE id = $1`, [panto?.id])).rows[0];
      check('the task is flagged and waits for RM review', (pantoRow?.flags ?? []).includes('GPS_MISMATCH') && pantoRow?.review_status === 'PENDING', pantoRow);
      const flagEv = (await db.query(`SELECT * FROM care_task_events WHERE task_id = $1 AND event = 'FLAGGED'`, [panto?.id])).rows;
      check('a FLAGGED event records it', flagEv.length === 1 && flagEv[0].payload.distance_m > 1000, flagEv[0]);
      const noGps = await proof(sugar, { tag: 'READING', lat: '', lng: '' });
      check('a photo without GPS is accepted but flagged', (noGps.status === 201 || noGps.status === 200) && (noGps.body?.flags_added ?? []).includes('GPS_MISMATCH'), noGps.body ?? msg(noGps));
      const badGps = await proof(sugar, { tag: 'READING', lat: 123, lng: 500 });
      check('an impossible location is refused', badGps.status === 400, msg(badGps));
      const video = await proof(walk, { tag: 'MOBILITY' }, MP4, 'video/mp4', 'VIDEO');
      check('an MP4 is accepted as mobility proof', video.status === 201 || video.status === 200, { status: video.status, msg: msg(video) });
      const plainVideo = await upload(scT, pid, 'VIDEO', MP4, 'video/mp4', 'v.mp4');
      check('a VIDEO without task_id is refused', plainVideo.status === 400, msg(plainVideo));
      const plainPng = await upload(scT, pid, 'PHOTO', PNG, 'image/png', 'r.png');
      check('an ordinary photo (no task) still works as before', plainPng.status === 201 || plainPng.status === 200, msg(plainPng));

      console.log('\nC1 · who may upload');
      const asClient = await proof(telmi, {}, JPEG, 'image/jpeg', 'PHOTO', clientT);
      check('the client cannot upload proof (403)', asClient.status === 403, asClient.status);
      const asRm = await proof(telmi, {}, JPEG, 'image/jpeg', 'PHOTO', rmT);
      check('the RM cannot upload proof (403)', asRm.status === 403, asRm.status);
      const sc2T = await login(db, sc2.phone, [PW]);
      const cross = await proof(telmi, {}, JPEG, 'image/jpeg', 'PHOTO', sc2T);
      check("another client's caretaker cannot upload here (404)", cross.status === 404, cross.status);
      const otherClientT = await login(db, other.phone, [other.password]);
      const day2 = (await req('GET', `/care/placements/${pid2}/day`, { token: otherClientT })).body;
      const otherTask = (day2?.tasks ?? [])[0];
      const wrongPlacement = await proof({ id: telmi?.id }, {}, JPEG, 'image/jpeg', 'PHOTO', sc2T, pid2);
      check('a task of another placement is refused', wrongPlacement.status === 400 && /not a task of this placement/.test(msg(wrongPlacement)), { status: wrongPlacement.status, msg: msg(wrongPlacement), otherTask: !!otherTask });
      const rx = await upload(rmT, pid, 'PRESCRIPTION', PNG, 'image/png', 'rx.png');
      check('the RM can attach a prescription now (D1)', rx.status === 201 || rx.status === 200, { status: rx.status, msg: msg(rx) });

      console.log('\nC1 · done uses the proof');
      const d1 = await req('POST', `/staff/care/tasks/${telmi?.id}/done`, { token: scT, body: {} });
      check('done without listing files picks up the task’s own proof', (d1.status === 200 || d1.status === 201) && (d1.body?.photo_file_ids ?? []).includes(ok1.body?.id), d1.body ?? msg(d1));
      const doneAt = (await db.query(`SELECT submitted_at FROM care_tasks WHERE id = $1`, [telmi?.id])).rows[0]?.submitted_at;
      check('…and records the server time of submission', !!doneAt, doneAt);
      const late = await proof(telmi);
      check('no more proof once the task is done', late.status === 400 && /already done/.test(msg(late)), msg(late));
      const steal = await req('POST', `/staff/care/tasks/${bath?.id}/done`, { token: scT, body: { photo_file_ids: [far.body?.id] } });
      check("another task's proof cannot close this one", steal.status === 400 && /another task/.test(msg(steal)), { status: steal.status, msg: msg(steal) });
      const vdone = await req('POST', `/staff/care/tasks/${walk?.id}/done`, { token: scT, body: { photo_file_ids: [video.body?.id] } });
      check('a video closes the walk', vdone.status === 200 || vdone.status === 201, { status: vdone.status, msg: msg(vdone) });

      console.log('\nC1 · plan change keeps a task that has proof');
      const live = (await req('GET', `/care/placements/${pid}/plan`, { token: clientT })).body?.plan;
      const meds = (live?.medications ?? []).map((x) => (x.name === 'Pantoprazole' ? { ...x, dose: '20 mg' } : x));
      const ch = await req('PUT', `/care/placements/${pid}/plan`, { token: clientT, body: { medications: meds, vitals: live?.vitals, activities: live?.activities } });
      check('client lowers a dose', ch.status === 200, { status: ch.status, msg: msg(ch) });
      const kept = (await db.query(`SELECT id, title, plan_id FROM care_tasks WHERE id = $1`, [panto?.id])).rows[0];
      const activeId = (await db.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [pid])).rows[0]?.id;
      check('the pending task with proof keeps its id, moves to the new plan, new title', kept && kept.plan_id === activeId && /20 mg/.test(kept.title), kept);
      const movedEv = (await db.query(`SELECT * FROM care_task_events WHERE task_id = $1 AND event = 'MOVED'`, [panto?.id])).rows;
      check('…with a MOVED event', movedEv.length === 1, movedEv.length);
      const atorGone = canLater ? (await db.query(`SELECT count(*) FROM care_tasks WHERE id = $1`, [ator?.id])).rows[0].count : '0';
      check('a pending task without proof is still replaced', atorGone === '0', atorGone);

      console.log('\nC1 · gallery');
      const gc = await req('GET', `/care/placements/${pid}/gallery`, { token: clientT });
      const todayGroups = gc.body?.days?.[0]?.groups ?? [];
      check('the client sees today’s proof grouped by task', gc.status === 200 && todayGroups.some((g) => g.task?.id === telmi?.id && g.files.some((f) => f.id === ok1.body?.id)), { status: gc.status, msg: msg(gc) });
      const farFile = todayGroups.flatMap((g) => g.files).find((f) => f.id === far.body?.id);
      check('…with the far photo marked GPS mismatch', farFile?.gps_mismatch === true && farFile?.distance_m > 1000, farFile);
      check('…and ordinary photos in their own group', todayGroups.some((g) => g.task === null && g.files.some((f) => f.id === plainPng.body?.id)));
      check('…but not the RM’s prescription', !todayGroups.flatMap((g) => g.files).some((f) => f.id === rx.body?.id));
      const gr = await req('GET', `/care/placements/${pid}/gallery`, { token: rmT });
      check('the RM sees it too', gr.status === 200 && gr.body?.total === gc.body?.total, [gr.status, gr.body?.total, gc.body?.total]);
      const gs = await req('GET', `/care/placements/${pid}/gallery`, { token: scT });
      check('the caretaker does not get the gallery (403)', gs.status === 403, gs.status);
      const gx = await req('GET', `/care/placements/${pid}/gallery`, { token: otherClientT });
      check('another client cannot open it (404)', gx.status === 404, gx.status);
      // An old photo (inserts are allowed on the append-only table).
      const oldDate = new Date(Date.now() - 120 * 86_400_000);
      const oldDay = new Date(oldDate.getTime() + 330 * 60_000).toISOString().slice(0, 10);
      await db.query(
        `INSERT INTO care_files (placement_id, kind, storage_key, mime_type, size, uploaded_role, captured_at, created_at)
         VALUES ($1, 'PHOTO', 'care/test/old.jpg', 'image/jpeg', 10, 'STAFF', $2, $2)`,
        [pid, oldDate],
      );
      const gcOld = await req('GET', `/care/placements/${pid}/gallery?from=${oldDay}&to=${oldDay}`, { token: clientT });
      check('the client cannot go back 120 days (limited to 90)', gcOld.status === 200 && gcOld.body?.total === 0 && !!gcOld.body?.limited_from, gcOld.body);
      const grOld = await req('GET', `/care/placements/${pid}/gallery?from=${oldDay}&to=${oldDay}`, { token: rmT });
      check('the RM can', grOld.status === 200 && grOld.body?.total === 1, grOld.body);
      const tooLong = await req('GET', `/care/placements/${pid}/gallery?from=2026-01-01&to=2026-03-01`, { token: rmT });
      check('more than 31 days at once is refused', tooLong.status === 400, tooLong.status);
    }

    // ════════════════════════════════════════════════════════════════════════
    if (runs('C2')) {
      console.log('\nC2 · medicine frequency');
      const nurse = await staffWithLogin('SKILLED_CARE', 'Calendar Nurse', 5);
      // Its own home: since one plan per home (CARE_ROUTINES_PLAN R1) a second 24-hour
      // caregiver in the same home would share the plan and the first one gets the tasks.
      const ccust = await createCustomer(db, 'Cal');
      made.customers.push(ccust);
      const p2 = await place(nurse.staffId, ccust.customerId);
      const calT = await login(db, ccust.phone, [ccust.password]);
      const nurseT = await login(db, nurse.phone, [PW]);
      const todayIst = ist().toISOString().slice(0, 10);
      const dayOff = (n) => new Date(Date.parse(todayIst) + n * 86_400_000).toISOString().slice(0, 10);
      const isoToday = new Date(`${todayIst}T00:00:00Z`).getUTCDay() || 7;
      const otherDay = (isoToday % 7) + 1;
      const later = hhmm(Math.min(nowMin() + 120, 23 * 60 + 50));
      const med = (name, extra = {}) => ({ name, dose: '1 tablet', times: [later], ...extra });
      const bad1 = await req('PUT', `/care/placements/${p2}/plan`, { token: calT, body: { medications: [med('X', { frequency: 'WEEKLY' })] } });
      check('WEEKLY without days_of_week is refused', bad1.status === 400 && /days_of_week/.test(msg(bad1)), msg(bad1));
      const bad2 = await req('PUT', `/care/placements/${p2}/plan`, { token: calT, body: { medications: [med('X', { frequency: 'ALTERNATE' })] } });
      check('ALTERNATE without start_date is refused', bad2.status === 400 && /start_date/.test(msg(bad2)), msg(bad2));
      const bad3 = await req('PUT', `/care/placements/${p2}/plan`, { token: calT, body: { medications: [med('X', { frequency: 'MONTHLY' })] } });
      check('an unknown frequency is refused', bad3.status === 400, bad3.status);
      const bad4 = await req('PUT', `/care/placements/${p2}/plan`, { token: calT, body: { medications: [med('X', { frequency: 'WEEKLY', days_of_week: [0, 8] })] } });
      check('days outside 1–7 are refused', bad4.status === 400, bad4.status);
      const cal = await req('PUT', `/care/placements/${p2}/plan`, {
        token: calT,
        body: {
          medications: [
            med('Daily-A'),
            med('Weekly-today', { frequency: 'WEEKLY', days_of_week: [isoToday] }),
            med('Weekly-other', { frequency: 'weekly', days_of_week: String(otherDay) }),
            med('Alt-start-today', { frequency: 'ALTERNATE', start_date: todayIst }),
            med('Alt-start-yesterday', { frequency: 'ALTERNATE', start_date: dayOff(-1) }),
            med('Alt-start-2-days-ago', { frequency: 'ALTERNATE', start_date: dayOff(-2) }),
          ],
        },
      });
      check('client saves a plan with every frequency', cal.status === 200, { status: cal.status, msg: msg(cal) });
      const stored = cal.body?.plan?.medications ?? [];
      check('daily stores no frequency (old plans do not read as changed)', stored.find((m) => m.name === 'Daily-A') && !('frequency' in stored.find((m) => m.name === 'Daily-A')));
      check('weekly days are stored as numbers', JSON.stringify(stored.find((m) => m.name === 'Weekly-other')?.days_of_week) === JSON.stringify([otherDay]), stored.find((m) => m.name === 'Weekly-other'));
      const titles = ((await req('GET', `/care/placements/${p2}/day`, { token: calT })).body?.tasks ?? []).filter((t) => t.type !== 'NIGHT_CHECK').map((t) => t.title.split(' ')[0]);
      check("today's list: daily, weekly-today, alternate on even days only",
        JSON.stringify(titles.sort()) === JSON.stringify(['Alt-start-2-days-ago', 'Alt-start-today', 'Daily-A', 'Weekly-today']), titles);

      console.log('\nC2 · the RM edits the plan (D1)');
      const vBefore = cal.body?.plan?.version;
      const meds2 = stored.map((m) => (m.name === 'Daily-A' ? { ...m, frequency: 'ALTERNATE', start_date: todayIst } : m));
      const rmEdit = await req('PUT', `/care/placements/${p2}/plan`, { token: rmT, body: { medications: meds2 } });
      check('the RM saves the plan', rmEdit.status === 200, { status: rmEdit.status, msg: msg(rmEdit) });
      check('…as the next version, by role RM', rmEdit.body?.plan?.version === vBefore + 1 && rmEdit.body?.plan?.created_by_role === 'RM', rmEdit.body?.plan && { v: rmEdit.body.plan.version, role: rmEdit.body.plan.created_by_role });
      const vrow = rmEdit.body?.versions?.[0];
      check('the versions list names the editor', vrow?.created_by_role === 'RM' && !!vrow?.created_by_name, vrow);
      check('the change text says "every other day"', (rmEdit.body?.plan?.changes ?? []).some((c) => /every other day/.test(c.text)), rmEdit.body?.plan?.changes);
      const told = (await db.query(
        `SELECT user_id, title FROM notifications WHERE template = 'CARE_PLAN_UPDATED' AND payload->>'placement_id' = $1 AND payload->>'by_role' = 'RM'`, [p2],
      )).rows;
      check('the client and the caretaker are both told', told.some((n) => n.user_id === cust.portalUserId) && told.some((n) => n.user_id === nurse.userId), told);
      const staffEdit = await req('PUT', `/care/placements/${p2}/plan`, { token: nurseT, body: { medications: meds2 } });
      check('the caretaker cannot write the plan (400)', staffEdit.status === 400, staffEdit.status);
      const bmLike = await req('PUT', `/care/placements/${p2}/plan`, { token: adminT, body: { medications: meds2, dos: 'Admin note' } });
      check('Admin can too', bmLike.status === 200 && bmLike.body?.plan?.created_by_role === 'ADMIN', bmLike.body?.plan?.created_by_role);

      console.log('\nC2 · device tokens');
      const tok = `fcm-test-${tag}-${'x'.repeat(40)}`;
      const reg = await req('POST', '/me/device-token', { token: nurseT, body: { token: tok, platform: 'android', app_version: '2.0.0' } });
      check('the caretaker registers a token', (reg.status === 201 || reg.status === 200) && reg.body?.platform === 'ANDROID', { status: reg.status, body: reg.body, msg: msg(reg) });
      check('…and is told whether push is on', typeof reg.body?.push_enabled === 'boolean', reg.body);
      const shortTok = await req('POST', '/me/device-token', { token: nurseT, body: { token: 'abc' } });
      check('a junk token is refused', shortTok.status === 400, shortTok.status);
      const moved = await req('POST', '/me/device-token', { token: calT, body: { token: tok, platform: 'IOS' } });
      const owner = (await db.query(`SELECT user_id, platform, revoked_at FROM device_tokens WHERE token = $1`, [tok])).rows[0];
      check('the same install logging in as someone else moves the token', (moved.status === 201 || moved.status === 200) && owner?.user_id === cust.portalUserId && owner?.platform === 'IOS', owner);
      const unreg = await req('DELETE', '/me/device-token', { token: calT, body: { token: tok } });
      const after = (await db.query(`SELECT revoked_at FROM device_tokens WHERE token = $1`, [tok])).rows[0];
      check('logout revokes it', unreg.status === 200 && unreg.body?.removed === 1 && !!after?.revoked_at, { status: unreg.status, body: unreg.body });
      await db.query(`DELETE FROM device_tokens WHERE token = $1`, [tok]);
      const noAuth = await req('POST', '/me/device-token', { body: { token: tok } });
      check('not logged in → 401', noAuth.status === 401, noAuth.status);

      console.log('\nC2 · missed + reminders (the running server cron; up to ~4 min)');
      const planId = (await db.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [p2])).rows[0].id;
      /** IST date + HH:MM of `min` minutes ago (can be yesterday). */
      const agoSlot = (min) => {
        const d = new Date(Date.now() + 330 * 60_000 - min * 60_000);
        return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
      };
      async function insertTask(type, title, slot, extra = {}) {
        const { rows: [t] } = await db.query(
          `INSERT INTO care_tasks (placement_id, plan_id, task_date, source_type, source_id, title, scheduled_time, window_end)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [p2, planId, slot.date, type, `test-${type}-${Math.random().toString(36).slice(2, 10)}`, title, slot.time, extra.windowEnd ?? null],
        );
        return t.id;
      }
      async function waitFor(label, fn, ms = 80_000) {
        const t0 = Date.now();
        for (;;) {
          const v = await fn();
          if (v) return v;
          if (Date.now() - t0 > ms) return null;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      const at31 = await insertTask('MEDICATION', 'Test dose 31', agoSlot(31));
      const at25 = await insertTask('MEDICATION', 'Test dose 25', agoSlot(25) /* missed at +30: still open during the wait */);
      const actClosed = await insertTask('ACTIVITY', 'Test walk', agoSlot(40), { windowEnd: new Date(Date.now() - 5 * 60_000) });
      const vitClosed = await insertTask('VITAL', 'Test sugar', agoSlot(50), { windowEnd: new Date(Date.now() - 5 * 60_000) });
      const dueNow = await insertTask('MEDICATION', 'Test reminder dose', agoSlot(0));
      const soon = new Date(Date.now() + 330 * 60_000 + 10 * 60_000);
      const far = new Date(Date.now() + 330 * 60_000 + 40 * 60_000);
      const sameDay = (d) => d.toISOString().slice(0, 10) === todayIst;

      const m31 = await waitFor('missed', async () => {
        const r = (await db.query(`SELECT status, flags, review_status, notified_at FROM care_tasks WHERE id = $1`, [at31])).rows[0];
        return r?.status === 'MISSED' && r.notified_at ? r : null;
      });
      check('a dose 31 min late is MISSED by the cron and notified', !!m31, m31);
      check('…with the MISSED flag and an RM review pending', m31 && (m31.flags ?? []).includes('MISSED') && m31.review_status === 'PENDING', m31);
      const s25 = (await db.query(`SELECT status FROM care_tasks WHERE id = $1`, [at25])).rows[0];
      check('a dose 25-27 min late is still open (missed only after +30)', s25.status === 'PENDING', s25);
      const ev31 = (await db.query(`SELECT event, payload FROM care_task_events WHERE task_id = $1 ORDER BY at`, [at31])).rows;
      check('…with a MISSED event (grace 30)', ev31.some((e) => e.event === 'MISSED' && e.payload?.grace_min === 30), ev31);
      const n31 = (await db.query(`SELECT user_id FROM notifications WHERE template = 'CARE_DOSE_MISSED' AND payload->>'task_id' = $1`, [at31])).rows.map((r) => r.user_id);
      check('RM and client told exactly once each', n31.length === 2 && n31.includes(rm.id) && n31.includes(cust.portalUserId), n31);
      const act = (await db.query(`SELECT status FROM care_tasks WHERE id = $1`, [actClosed])).rows[0];
      const nAct = (await db.query(`SELECT user_id FROM notifications WHERE template = 'CARE_TASK_MISSED' AND payload->>'task_id' = $1`, [actClosed])).rows.map((r) => r.user_id);
      check('an activity is missed when its window closes; only the RM is told', act.status === 'MISSED' && nAct.length === 1 && nAct[0] === rm.id, { act, nAct });
      const nVit = (await db.query(`SELECT user_id FROM notifications WHERE template = 'CARE_TASK_MISSED' AND payload->>'task_id' = $1`, [vitClosed])).rows.map((r) => r.user_id);
      check('a missed vital tells the client too (alert_client)', nVit.length === 2 && nVit.includes(cust.portalUserId), nVit);

      const al = await req('GET', '/rm/care/alerts', { token: rmT });
      check('/rm/care/alerts lists the missed dose', al.status === 200 && (al.body?.items ?? []).some((i) => i.task_id === at31 && i.staff_name === 'Calendar Nurse'), { status: al.status, n: al.body?.count });
      check('…but not the missed activity', !(al.body?.items ?? []).some((i) => i.task_id === actClosed));
      const alC = await req('GET', '/rm/care/alerts', { token: calT });
      check('a client cannot open the alerts (403)', alC.status === 403, alC.status);

      const r1 = await waitFor('reminder 1', async () => {
        const r = (await db.query(`SELECT reminder_count, last_reminded_at FROM care_tasks WHERE id = $1`, [dueNow])).rows[0];
        return r?.reminder_count >= 1 ? r : null;
      });
      check('a dose due now is reminded by the cron', r1?.reminder_count === 1, r1);
      const inApp1 = Number((await db.query(`SELECT count(*) FROM notifications WHERE template = 'CARE_TASK_REMINDER' AND payload->>'task_id' = $1 AND user_id = $2`, [dueNow, nurse.userId])).rows[0].count);
      check('…the first reminder is an in-app notification to the caretaker', inApp1 === 1, inApp1);
      await db.query(`UPDATE care_tasks SET last_reminded_at = NOW() - interval '5 minutes' WHERE id = $1`, [dueNow]);
      const r2 = await waitFor('reminder 2', async () => {
        const r = (await db.query(`SELECT reminder_count FROM care_tasks WHERE id = $1`, [dueNow])).rows[0];
        return r?.reminder_count >= 2 ? r : null;
      });
      check('5 min later, a second reminder', r2?.reminder_count === 2, r2);
      const inApp2 = Number((await db.query(`SELECT count(*) FROM notifications WHERE template = 'CARE_TASK_REMINDER' AND payload->>'task_id' = $1`, [dueNow])).rows[0].count);
      check('…push only (no second in-app row)', inApp2 === 1, inApp2);
      const reminded = (await db.query(`SELECT payload FROM care_task_events WHERE task_id = $1 AND event = 'REMINDED' ORDER BY at`, [dueNow])).rows.map((r) => r.payload?.channel);
      check('…each with a REMINDED event', JSON.stringify(reminded) === JSON.stringify(['IN_APP+PUSH', 'PUSH']), reminded);

      const ackC = await req('POST', `/staff/care/tasks/${dueNow}/ack`, { token: calT });
      check('a client cannot ack (403)', ackC.status === 403, ackC.status);
      const ack = await req('POST', `/staff/care/tasks/${dueNow}/ack`, { token: nurseT });
      check('the caretaker acks the reminder', (ack.status === 201 || ack.status === 200) && !!ack.body?.acknowledged_at && ack.body?.reminder_count === 2, { status: ack.status, msg: msg(ack), b: ack.body });
      const ackEv = (await db.query(`SELECT count(*) FROM care_task_events WHERE task_id = $1 AND event = 'ACKED'`, [dueNow])).rows[0].count;
      check('…with an ACKED event', ackEv === '1', ackEv);
      const ackAgain = await req('POST', `/staff/care/tasks/${dueNow}/ack`, { token: nurseT });
      check('acking twice is harmless', (ackAgain.status === 201 || ackAgain.status === 200), ackAgain.status);
      const ackMissed = await req('POST', `/staff/care/tasks/${at31}/ack`, { token: nurseT });
      check('a missed task cannot be acked', ackMissed.status === 400, ackMissed.status);
      await db.query(`UPDATE care_tasks SET last_reminded_at = NOW() - interval '6 minutes' WHERE id = $1`, [dueNow]);
      await new Promise((r) => setTimeout(r, 65_000));
      const r3 = (await db.query(`SELECT reminder_count FROM care_tasks WHERE id = $1`, [dueNow])).rows[0];
      check('after the ack, no more reminders', r3.reminder_count === 2, r3);

      if (sameDay(soon) && sameDay(far)) {
        const tSoon = await insertTask('VITAL', 'Test soon', { date: todayIst, time: soon.toISOString().slice(11, 16) });
        const tFar = await insertTask('VITAL', 'Test later', { date: todayIst, time: far.toISOString().slice(11, 16) });
        const dd = (await req('GET', `/care/placements/${p2}/day`, { token: nurseT })).body?.tasks ?? [];
        check('due_soon is true 10 min before', dd.find((t) => t.id === tSoon)?.due_soon === true, dd.find((t) => t.id === tSoon));
        check('…and false 40 min before', dd.find((t) => t.id === tFar)?.due_soon === false);
      } else { console.log('  SKIP  due_soon (too close to midnight IST)'); }
    }

    // ════════════════════════════════════════════════════════════════════════
    if (runs('C3')) {
      console.log('\nC3 · the RM writes the food profile');
      // Earlier sections may leave proof_required on until the end; C3 starts with both flags off.
      const c3Start = (await req('GET', '/admin/care-settings', { token: adminT })).body;
      const c3Was = Object.fromEntries(['proof_required', 'allergy_required'].map((k) => [k, (c3Start?.settings ?? []).find((x) => x.key === k)?.value ?? false]));
      await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: false, allergy_required: false } });
      const fcust = await createCustomer(db, 'Fd');
      made.customers.push(fcust);
      const fclientT = await login(db, fcust.phone, [fcust.password]);
      const carer = await staffWithLogin('SKILLED_CARE', 'Food Nurse', 6);
      const cook = await staffWithLogin('COOK', 'Food Cook', 7);
      const p3 = await place(carer.staffId, fcust.customerId);
      const pc = await place(cook.staffId, fcust.customerId);
      const carerT = await login(db, carer.phone, [PW]);
      const cookT = await login(db, cook.phone, [PW]);
      const todayIst = ist().toISOString().slice(0, 10);
      const m = nowMin();
      const lunchAt = hhmm(Math.min(m + 180, 23 * 60 + 40));
      const dinnerAt = hhmm(Math.min(m + 200, 23 * 60 + 50));
      const fpPath = `/rm/care/clients/${fcust.customerId}/food-profile`;
      const base = {
        diet_type: 'VEG', allergies: ['Peanuts'], intolerances: ['Lactose'], food_med_interactions: ['No grapefruit (BP medicine)'],
        restricted: ['Sugar'], health_conditions: ['DIABETIC'], texture: 'SOFT', medical_diet_notes: 'Diabetic diet',
        meal_times: { LUNCH: lunchAt, DINNER: dinnerAt },
      };
      const both = await req('PUT', fpPath, { token: rmT, body: { ...base, no_known_allergies: true } });
      check('allergies and "no known allergies" together are refused', both.status === 400, msg(both));
      const badTex = await req('PUT', fpPath, { token: rmT, body: { ...base, texture: 'CRUNCHY' } });
      check('an unknown texture is refused', badTex.status === 400, badTex.status);
      const notMine = await req('PUT', fpPath, { token: fclientT, body: base });
      check('a client cannot use the RM route (403)', notMine.status === 403, notMine.status);
      const fp1 = await req('PUT', fpPath, { token: rmT, body: base });
      check('the RM saves the profile', fp1.status === 200 && fp1.body?.profile?.version === 1 && fp1.body?.profile?.updated_by_role === 'RM', { status: fp1.status, msg: msg(fp1), p: fp1.body?.profile });
      const red = (fp1.body?.food_chart?.red ?? []).map((r) => `${r.label}:${r.item}`);
      const amber = (fp1.body?.food_chart?.amber ?? []).map((r) => r.label);
      check('red: allergy, intolerance, medicine interaction', red.length === 3 && red.includes('Allergy:Peanuts'), red);
      check('amber: restricted + the diabetic clash words', amber.includes('Restricted') && amber.includes('Diabetic'), amber);
      check('allergies count as declared (with a time)', fp1.body?.food_chart?.allergies_declared === true && !!fp1.body?.profile?.allergies_declared_at);
      const toldFp = (await db.query(`SELECT user_id FROM notifications WHERE template = 'FOOD_PROFILE_UPDATED' AND payload->>'food_profile_id' = $1`, [fp1.body?.profile?.id])).rows.map((r) => r.user_id);
      check('family, caretaker and cook are told', [fcust.portalUserId, carer.userId, cook.userId].every((u) => toldFp.includes(u)), toldFp);

      console.log('\nC3 · meal tasks and the food chart for staff');
      const plan3 = await req('PUT', `/care/placements/${p3}/plan`, { token: fclientT, body: { activities: [{ type: 'WALK', times: [hhmm(Math.min(m + 150, 23 * 60 + 30))] }] } });
      check('the family writes a care plan', plan3.status === 200, msg(plan3));
      let day = (await req('GET', `/care/placements/${p3}/day`, { token: rmT })).body;
      const meals = (day?.tasks ?? []).filter((t) => t.type === 'MEAL');
      check('a meal task per meal time', meals.length === 2 && meals.some((t) => t.time === lunchAt && /^Lunch/.test(t.title)), meals.map((t) => `${t.time} ${t.title}`));
      check('…asking for before and after photos', JSON.stringify(meals[0]?.proof?.required) === JSON.stringify(['MEAL_BEFORE', 'MEAL_AFTER']), meals[0]?.proof);
      const pf = await req('GET', `/care/placements/${p3}/food-profile`, { token: carerT });
      check('the caretaker reads the food chart through the placement', pf.status === 200 && pf.body?.series === 'SKILLED_CARE' && pf.body?.allergy_ack_today === false, { status: pf.status, msg: msg(pf) });
      let mine = (await req('GET', '/staff/care/today', { token: carerT })).body?.placements?.find((x) => x.placement_id === p3);
      check("today's list carries the chart and asks for the ack", mine?.allergy_ack_required === true && (mine?.food_chart?.red ?? []).length === 3, mine && { a: mine.allergy_ack_required, fc: mine.food_chart });
      const oldAck = await req('POST', '/staff/care/allergy-ack', { token: carerT, body: { placement_id: p3, profile_version: 0 } });
      check('an old version cannot be acknowledged (409)', oldAck.status === 409, oldAck.status);
      const ack1 = await req('POST', '/staff/care/allergy-ack', { token: carerT, body: { placement_id: p3, profile_version: 1 } });
      check('the caretaker acknowledges v1', (ack1.status === 201 || ack1.status === 200) && ack1.body?.acknowledged === true, { status: ack1.status, msg: msg(ack1) });
      mine = (await req('GET', '/staff/care/today', { token: carerT })).body?.placements?.find((x) => x.placement_id === p3);
      check('…and is not asked again today', mine?.allergy_ack_required === false, mine?.allergy_ack_required);
      const cookDay = (await req('GET', '/staff/care/cook/today', { token: cookT })).body?.placements?.find((x) => x.placement_id === pc);
      check('the cook gets the same chart and ack request', cookDay?.allergy_ack_required === true && (cookDay?.food_chart?.amber ?? []).length === 2, cookDay && { a: cookDay.allergy_ack_required });
      const cookFp = await req('GET', `/care/placements/${pc}/food-profile`, { token: rmT });
      check('the cook placement reads as COOK', cookFp.body?.series === 'COOK', cookFp.body?.series);

      console.log('\nC3 · an older app saving the profile');
      const oldApp = await req('PUT', '/client/food-profile', { token: fclientT, body: { diet_type: 'VEG', allergies: ['Peanuts', 'Shrimp'], health_conditions: ['DIABETIC'], meal_times: { LUNCH: lunchAt, DINNER: dinnerAt } } });
      check('the family adds an allergy from an app that knows no new fields', oldApp.status === 200 && oldApp.body?.profile?.version === 2, { status: oldApp.status, msg: msg(oldApp) });
      check('…texture, intolerances, interactions, restricted, medical notes are kept',
        oldApp.body?.profile?.texture === 'SOFT' && oldApp.body?.profile?.intolerances?.[0] === 'Lactose' && oldApp.body?.profile?.restricted?.[0] === 'Sugar' && oldApp.body?.profile?.medical_diet_notes === 'Diabetic diet', oldApp.body?.profile);
      mine = (await req('GET', '/staff/care/today', { token: carerT })).body?.placements?.find((x) => x.placement_id === p3);
      check('the allergy change asks the caretaker to acknowledge again the same day', mine?.allergy_ack_required === true, mine?.allergy_ack_required);

      console.log('\nC3 · meal times move the meal tasks');
      const lunchTask = meals.find((t) => t.time === lunchAt);
      const newLunch = hhmm(Math.min(m + 190, 23 * 60 + 45));
      const moved = await req('PUT', fpPath, { token: rmT, body: { ...base, allergies: ['Peanuts', 'Shrimp'], meal_times: { LUNCH: newLunch, DINNER: dinnerAt } } });
      check('the RM moves lunch', moved.status === 200 && moved.body?.profile?.version === 3, { status: moved.status, msg: msg(moved) });
      day = (await req('GET', `/care/placements/${p3}/day`, { token: rmT })).body;
      const lunches = (day?.tasks ?? []).filter((t) => t.type === 'MEAL' && t.item_id === 'LUNCH');
      check('the old lunch task is replaced by one at the new time', lunches.length === 1 && lunches[0].time === newLunch, lunches.map((t) => t.time));
      const rem = (await db.query(`SELECT payload FROM care_task_events WHERE task_id = $1 AND event = 'REMOVED'`, [lunchTask?.id])).rows[0];
      check('…with a REMOVED event (food profile changed)', rem?.payload?.reason === 'FOOD_PROFILE_CHANGED', rem);
      await req('POST', '/staff/care/allergy-ack', { token: carerT, body: { placement_id: p3, profile_version: 3 } });

      console.log('\nC3 · meal proof, consumption, LATE');
      const planId3 = (await db.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [p3])).rows[0].id;
      const nowHm = ist().toISOString().slice(11, 16);
      async function mealTask(meal, extra = {}) {
        const { rows: [t] } = await db.query(
          `INSERT INTO care_tasks (placement_id, plan_id, task_date, source_type, source_id, title, scheduled_time, window_start, window_end)
           VALUES ($1, $2, $3, 'MEAL', $4, $5, $6, $7, $8) RETURNING id`,
          [p3, planId3, todayIst, meal, `${meal} test`, extra.time ?? nowHm, extra.ws ?? new Date(Date.now() - 45 * 60_000), extra.we ?? new Date(Date.now() + 45 * 60_000)],
        );
        return t.id;
      }
      const proofUp = (task, tg) => upload(carerT, p3, 'PHOTO', JPEG, 'image/jpeg', `${tg}.jpg`, { task_id: task, tag: tg, captured_at: new Date().toISOString() });
      const snack = await mealTask('SNACKS');
      const before = await proofUp(snack, 'MEAL_BEFORE');
      check('the before photo uploads', before.status === 201 || before.status === 200, { status: before.status, msg: msg(before) });
      const badCons = await req('POST', `/staff/care/tasks/${snack}/done`, { token: carerT, body: { consumption: 'HALF' } });
      check('an unknown consumption is refused', badCons.status === 400, badCons.status);
      const partial = await req('POST', `/staff/care/tasks/${snack}/done`, { token: carerT, body: { consumption: 'PARTIAL' } });
      check('flag off: done with only the before photo', (partial.status === 201 || partial.status === 200) && partial.body?.consumption === 'PARTIAL', { status: partial.status, msg: msg(partial) });
      check('…flagged PARTIAL_PROOF, missing MEAL_AFTER, sent to review', (partial.body?.flags ?? []).includes('PARTIAL_PROOF') && partial.body?.review_status === 'PENDING' && JSON.stringify(partial.body?.proof?.missing) === '["MEAL_AFTER"]', partial.body && { f: partial.body.flags, r: partial.body.review_status, p: partial.body.proof });
      const oldStyle = await mealTask('BREAKFAST');
      const plainDone = await req('POST', `/staff/care/tasks/${oldStyle}/done`, { token: carerT, body: {} });
      check('a tick with no proof at all (old app): PARTIAL_PROOF but not in review', (plainDone.body?.flags ?? []).includes('PARTIAL_PROOF') && plainDone.body?.review_status === 'NONE', plainDone.body && { f: plainDone.body.flags, r: plainDone.body.review_status });
      const lateT = await mealTask('DINNER', { time: hhmm(Math.max(m - 70, 0)), ws: new Date(Date.now() - 120 * 60_000), we: new Date(Date.now() - 60_000) });
      const lateDone = await req('POST', `/staff/care/tasks/${lateT}/done`, { token: carerT, body: {} });
      check('done after the window → LATE', (lateDone.body?.flags ?? []).includes('LATE'), lateDone.body?.flags);

      const noReason = await req('POST', `/staff/care/tasks/${lunches[0]?.id}/not-consumed`, { token: carerT, body: {} });
      check('not eaten needs a reason', noReason.status === 400, noReason.status);
      const otherNoNote = await req('POST', `/staff/care/tasks/${lunches[0]?.id}/not-consumed`, { token: carerT, body: { reason: 'OTHER' } });
      check('…and OTHER needs notes', otherNoNote.status === 400, otherNoNote.status);
      const walkTask = (day?.tasks ?? []).find((t) => t.type === 'ACTIVITY');
      const notMeal = await req('POST', `/staff/care/tasks/${walkTask?.id}/not-consumed`, { token: carerT, body: { reason: 'REFUSED' } });
      check('only a meal can be "not eaten"', notMeal.status === 400, notMeal.status);
      const refused = await req('POST', `/staff/care/tasks/${lunches[0]?.id}/not-consumed`, { token: carerT, body: { reason: 'refused', notes: 'Said he was full' } });
      check('REFUSED is saved: done, not consumed, no photos needed', (refused.status === 201 || refused.status === 200) && refused.body?.status === 'DONE' && refused.body?.consumption === 'NOT_CONSUMED' && refused.body?.not_consumed_reason === 'REFUSED' && !(refused.body?.flags ?? []).includes('PARTIAL_PROOF'), refused.body && { s: refused.body.status, c: refused.body.consumption, f: refused.body.flags });
      const toldNc = (await db.query(`SELECT user_id FROM notifications WHERE template = 'CARE_MEAL_NOT_CONSUMED' AND payload->>'task_id' = $1`, [lunches[0]?.id])).rows.map((r) => r.user_id);
      check('…and the family is told', toldNc.length === 1 && toldNc[0] === fcust.portalUserId, toldNc);

      console.log('\nC3 · the two flags on');
      try {
        const on = await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: true, allergy_required: true } });
        check('Admin switches both flags on', on.status === 200, { status: on.status, msg: msg(on) });
        const noAllergy = await req('PUT', '/client/food-profile', { token: fclientT, body: { diet_type: 'VEG', allergies: [] } });
        check('allergy_required: a profile without allergies or "none" is refused', noAllergy.status === 400 && /allerg/i.test(msg(noAllergy)), msg(noAllergy));
        const nka = await req('PUT', fpPath, { token: rmT, body: { ...base, allergies: [], no_known_allergies: true, meal_times: { LUNCH: newLunch, DINNER: dinnerAt } } });
        check('…"No known allergies" is accepted (v4)', nka.status === 200 && nka.body?.profile?.version === 4 && nka.body?.food_chart?.allergies_declared === true, { status: nka.status, msg: msg(nka) });
        const gateT = await mealTask('SNACKS', { time: hhmm(Math.max(m - 1, 0)) });
        const noAck = await req('POST', `/staff/care/tasks/${gateT}/done`, { token: carerT, body: {} });
        check('meal done without acknowledging v4 today → 400', noAck.status === 400 && /acknowledge/i.test(msg(noAck)), msg(noAck));
        await req('POST', '/staff/care/allergy-ack', { token: carerT, body: { placement_id: p3, profile_version: 4 } });
        const noProof = await req('POST', `/staff/care/tasks/${gateT}/done`, { token: carerT, body: {} });
        check('proof_required: no photos → 400 naming both', noProof.status === 400 && /meal before/.test(msg(noProof)) && /meal after/.test(msg(noProof)), msg(noProof));
        await proofUp(gateT, 'MEAL_BEFORE');
        const half = await req('POST', `/staff/care/tasks/${gateT}/done`, { token: carerT, body: {} });
        check('…one photo → still 400, naming the after photo', half.status === 400 && /meal after/.test(msg(half)) && !/meal before/.test(msg(half)), msg(half));
        await proofUp(gateT, 'MEAL_AFTER');
        const full = await req('POST', `/staff/care/tasks/${gateT}/done`, { token: carerT, body: { consumption: 'FULL' } });
        check('…both photos → done, no PARTIAL_PROOF', (full.status === 201 || full.status === 200) && !(full.body?.flags ?? []).includes('PARTIAL_PROOF') && full.body?.proof?.missing?.length === 0, { status: full.status, msg: msg(full), f: full.body?.flags });
        const cookNoAck = await req('POST', '/staff/care/cook/meals', { token: cookT, body: { placement_id: pc, meal: 'LUNCH', dishes: ['Dal'] } });
        check("the cook can't log a meal without acknowledging today's chart", cookNoAck.status === 400 && /acknowledge/i.test(msg(cookNoAck)), { status: cookNoAck.status, msg: msg(cookNoAck) });
        await req('POST', '/staff/care/allergy-ack', { token: cookT, body: { placement_id: pc, profile_version: 4 } });
        const cookOk = await req('POST', '/staff/care/cook/meals', { token: cookT, body: { placement_id: pc, meal: 'LUNCH', dishes: ['Dal'] } });
        check('…after the ack, the meal is logged', cookOk.status === 201 || cookOk.status === 200, { status: cookOk.status, msg: msg(cookOk) });
      } finally {
        const back = await req('PUT', '/admin/care-settings', { token: adminT, body: c3Was });
        check('both flags put back', back.status === 200, back.status);
      }
    }

    // ════════════════════════════════════════════════════════════════════════
    if (runs('C4')) {
      // C1 leaves proof_required on until the end; C4 tests the flag-off path.
      await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: false, allergy_required: false } });
      console.log('\nC4 · night checks');
      const rcust = await createCustomer(db, 'Rv');
      made.customers.push(rcust);
      const rclientT = await login(db, rcust.phone, [rcust.password]);
      const nurse4 = await staffWithLogin('SKILLED_CARE', 'Review Nurse', 8);
      const day4 = await staffWithLogin('SKILLED_CARE', 'Day Nurse', 9);
      const p4 = await place(nurse4.staffId, rcust.customerId); // 24-hour
      const pDay = await place(day4.staffId, rcust.customerId);
      await db.query(`UPDATE placements SET shift_hours = 8, shift_start = '09:00' WHERE id = $1`, [pDay]);
      const nurse4T = await login(db, nurse4.phone, [PW]);
      const todayIst = ist().toISOString().slice(0, 10);
      const m = nowMin();
      const later = hhmm(Math.min(m + 150, 23 * 60 + 30));
      const planBody = { medications: [{ name: 'Telma', dose: '40 mg', times: [later] }], activities: [{ type: 'WALK', times: [later] }] };
      const badNight = await req('PUT', `/care/placements/${p4}/plan`, { token: rclientT, body: { ...planBody, night_checks: 'sometimes' } });
      check('night_checks must be true, false or AUTO', badNight.status === 400, badNight.status);
      const pl4 = await req('PUT', `/care/placements/${p4}/plan`, { token: rclientT, body: planBody });
      check('the family writes the plan', pl4.status === 200 && pl4.body?.plan?.night_checks === null, { status: pl4.status, msg: msg(pl4) });
      const openSlots = ['00:00', '02:00', '04:00', '06:00', '22:00'].filter((t) => new Date(`${todayIst}T${t}:00+05:30`).getTime() + 15 * 60_000 > Date.now());
      let tasks4 = (await req('GET', `/care/placements/${p4}/day`, { token: rmT })).body?.tasks ?? [];
      const nights = () => tasks4.filter((t) => t.type === 'NIGHT_CHECK').map((t) => t.time).sort();
      check('24-hour duty: night checks for the slots still open today', JSON.stringify(nights()) === JSON.stringify(openSlots), { got: nights(), want: openSlots });
      check('…asking for a NIGHT photo', JSON.stringify(tasks4.find((t) => t.type === 'NIGHT_CHECK')?.proof?.required) === '["NIGHT"]');
      await req('PUT', `/care/placements/${pDay}/plan`, { token: rclientT, body: planBody });
      const dayTasks = (await req('GET', `/care/placements/${pDay}/day`, { token: rmT })).body?.tasks ?? [];
      check('a 09:00 8-hour shift gets none', !dayTasks.some((t) => t.type === 'NIGHT_CHECK'), dayTasks.map((t) => t.type));
      // The day nurse leaves again: with her in the home, day tasks are hers (one plan per
      // home, routed by duty hours — CARE_ROUTINES_PLAN D2); the rest of C4 is about one 24-hour nurse.
      await db.query(`UPDATE placements SET status = 'EXITED', exit_date = CURRENT_DATE WHERE id = $1`, [pDay]);
      const live4 = (await req('GET', `/care/placements/${p4}/plan`, { token: rmT })).body?.plan;
      const off = await req('PUT', `/care/placements/${p4}/plan`, { token: rmT, body: { medications: live4.medications, activities: live4.activities, night_checks: false } });
      check('the RM switches night checks off', off.status === 200 && off.body?.plan?.night_checks === false && (off.body?.plan?.changes ?? []).some((c) => /Night checks: automatic → off/.test(c.text)), off.body?.plan?.changes);
      tasks4 = (await req('GET', `/care/placements/${p4}/day`, { token: rmT })).body?.tasks ?? [];
      check('…and the open night checks go', nights().length === 0, nights());
      const keep = await req('PUT', `/care/placements/${p4}/plan`, { token: rclientT, body: { ...planBody, medications: live4.medications, activities: live4.activities, dos: 'Keep water near the bed' } });
      check('a later save that does not send night_checks keeps it off', keep.status === 200 && keep.body?.plan?.night_checks === false, keep.body?.plan?.night_checks);
      const auto = await req('PUT', `/care/placements/${p4}/plan`, { token: rmT, body: { medications: live4.medications, activities: live4.activities, dos: 'Keep water near the bed', night_checks: 'AUTO' } });
      tasks4 = (await req('GET', `/care/placements/${p4}/day`, { token: rmT })).body?.tasks ?? [];
      check('back to automatic: they return', auto.status === 200 && JSON.stringify(nights()) === JSON.stringify(openSlots), nights());

      console.log('\nC4 · patient check-in task');
      const ci = await req('POST', '/staff/attendance/check-in', { token: nurse4T, body: { placement_id: p4, latitude: 28.6, longitude: 77.2 } });
      check('check-in returns the patient check-in task', (ci.status === 201 || ci.status === 200) && !!ci.body?.patient_checkin_task_id, { status: ci.status, msg: msg(ci), b: ci.body });
      const pct = (await db.query(`SELECT source_type, scheduled_time, window_start, window_end FROM care_tasks WHERE id = $1`, [ci.body?.patient_checkin_task_id])).rows[0];
      check('…due now, window 0 / +30', pct?.source_type === 'PATIENT_CHECKIN' && Math.abs(new Date(pct.window_end) - new Date(pct.window_start) - 30 * 60_000) < 1000, pct);
      await req('POST', '/staff/attendance/check-out', { token: nurse4T, body: { latitude: 28.6, longitude: 77.2 } });
      const ci2 = await req('POST', '/staff/attendance/check-in', { token: nurse4T, body: { placement_id: p4, latitude: 28.6, longitude: 77.2 } });
      const nPct = Number((await db.query(`SELECT count(*) FROM care_tasks WHERE placement_id = $1 AND source_type = 'PATIENT_CHECKIN' AND task_date = $2`, [p4, todayIst])).rows[0].count);
      check('checking in again the same day does not add another', (ci2.status === 201 || ci2.status === 200) && nPct === 1, { status: ci2.status, nPct });
      await req('POST', '/staff/attendance/check-out', { token: nurse4T, body: { latitude: 28.6, longitude: 77.2 } });

      console.log('\nC4 · proof overrides');
      const ovPath = `/rm/care/placements/${p4}/proof-overrides`;
      const ovBadType = await req('POST', ovPath, { token: rmT, body: { task_type: 'DANCE', extra_photos: 1, note: 'x' } });
      const ovNoNote = await req('POST', ovPath, { token: rmT, body: { task_type: 'MEDICATION', extra_photos: 1 } });
      const ovTooMany = await req('POST', ovPath, { token: rmT, body: { task_type: 'MEDICATION', extra_photos: 5, note: 'x' } });
      check('override: bad type, no note, more than 3 → 400', ovBadType.status === 400 && ovNoNote.status === 400 && ovTooMany.status === 400, [ovBadType.status, ovNoNote.status, ovTooMany.status]);
      const ovClient = await req('POST', ovPath, { token: rclientT, body: { task_type: 'MEDICATION', extra_photos: 1, note: 'x' } });
      check('a client cannot set one (403)', ovClient.status === 403, ovClient.status);
      await req('POST', ovPath, { token: rmT, body: { task_type: 'MEDICATION', extra_photos: 2, note: 'first try' } });
      const ov = await req('POST', ovPath, { token: rmT, body: { task_type: 'MEDICATION', extra_photos: 1, note: 'Many tablets: strip and tablets in hand' } });
      check('the RM asks for one more medicine photo', (ov.status === 201 || ov.status === 200) && JSON.stringify(ov.body?.rules?.MEDICATION?.photos) === '["MEDICINE","MEDICINE"]', ov.body?.rules?.MEDICATION);
      check('…replacing the earlier one (one active per type)', (ov.body?.items ?? []).filter((o) => o.active).length === 1 && (ov.body?.items ?? []).length === 2, ov.body?.items);
      tasks4 = (await req('GET', `/care/placements/${p4}/day`, { token: nurse4T })).body?.tasks ?? [];
      check("the caretaker's task shows the stricter rule", JSON.stringify(tasks4.find((t) => t.type === 'MEDICATION')?.proof?.required) === '["MEDICINE","MEDICINE"]', tasks4.find((t) => t.type === 'MEDICATION')?.proof);

      console.log('\nC4 · tasks reach the review queue');
      const planId4 = (await db.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [p4])).rows[0].id;
      const slotAgo = (min) => { const d = new Date(Date.now() + 330 * 60_000 - min * 60_000); return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) }; };
      async function task4(type, title, slot, we) {
        const { rows: [t] } = await db.query(
          `INSERT INTO care_tasks (placement_id, plan_id, task_date, source_type, source_id, title, scheduled_time, window_start, window_end)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [p4, planId4, slot.date, type, `t4-${Math.random().toString(36).slice(2, 9)}`, title, slot.time, new Date(Date.now() - 30 * 60_000), we ?? new Date(Date.now() + 30 * 60_000)],
        );
        return t.id;
      }
      const partialT = await task4('MEDICATION', 'Review dose', slotAgo(0));
      await upload(nurse4T, p4, 'PHOTO', JPEG, 'image/jpeg', 'm.jpg', { task_id: partialT, tag: 'MEDICINE', captured_at: new Date().toISOString() });
      const pd = await req('POST', `/staff/care/tasks/${partialT}/done`, { token: nurse4T, body: {} });
      check('one medicine photo where the override asks two → PARTIAL_PROOF, in review', (pd.body?.flags ?? []).includes('PARTIAL_PROOF') && pd.body?.review_status === 'PENDING', pd.body && { f: pd.body.flags, r: pd.body.review_status, msg: msg(pd) });
      const skipT = tasks4.find((t) => t.type === 'ACTIVITY');
      const sk = await req('POST', `/staff/care/tasks/${skipT?.id}/skip`, { token: nurse4T, body: { reason: 'Rain, patient tired' } });
      check('a skip goes to review (D6)', sk.body?.review_status === 'PENDING', sk.body?.review_status);
      const missT = await task4('MEDICATION', 'Review missed dose', slotAgo(45), new Date(Date.now() - 15 * 60_000));
      await req('GET', `/care/placements/${p4}/day`, { token: rmT });
      const openT = await task4('VITAL', 'Review open vital', slotAgo(0));

      const q = await req('GET', '/rm/care/review', { token: rmT });
      const ids = (q.body?.items ?? []).map((i) => i.task.id);
      check('the queue has the partial, the skip and the missed task', q.status === 200 && [partialT, skipT?.id, missT].every((x) => ids.includes(x)), { status: q.status, msg: msg(q), n: ids.length });
      check('…not the open one', !ids.includes(openT));
      const pi = (q.body?.items ?? []).find((i) => i.task.id === partialT);
      check('…with photos, flags and what is missing', pi?.files?.length === 1 && pi.files[0].tag === 'MEDICINE' && JSON.stringify(pi.proof.missing) === '["MEDICINE"]' && pi.staff?.name === 'Review Nurse', pi && { files: pi.files, proof: pi.proof });
      check('…and the rules table', !!q.body?.rules?.MEDICATION && !!q.body?.windows?.MEDICATION);
      const qMed = await req('GET', '/rm/care/review?type=MEDICATION', { token: rmT });
      check('type filter: medicines only', (qMed.body?.items ?? []).every((i) => i.task.type === 'MEDICATION') && !(qMed.body?.items ?? []).some((i) => i.task.id === skipT?.id));
      const qBad = await req('GET', '/rm/care/review?status=MAYBE', { token: rmT });
      check('a bad status filter → 400', qBad.status === 400, qBad.status);
      const qClient = await req('GET', '/rm/care/review', { token: rclientT });
      check('a client cannot open the queue (403)', qClient.status === 403, qClient.status);

      // Another RM, with no placement here.
      const { rows: [rm2] } = await db.query(
        `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
         VALUES (gen_random_uuid(), 'RM', 'Other RM', $1, $2, true, $3, NOW()) RETURNING id`,
        [`84${tag}10`, hash, HQ],
      );
      made.users.push(rm2.id);
      const rm2T = await login(db, `84${tag}10`, [PW]);
      const q2 = await req('GET', '/rm/care/review', { token: rm2T });
      check("another RM does not see this household's tasks", q2.status === 200 && !(q2.body?.items ?? []).some((i) => i.placement_id === p4), (q2.body?.items ?? []).length);
      const act2 = await req('POST', `/rm/care/tasks/${partialT}/review`, { token: rm2T, body: { action: 'APPROVE' } });
      check('…and cannot review them (403)', act2.status === 403, act2.status);

      console.log('\nC4 · decisions');
      const badAct = await req('POST', `/rm/care/tasks/${partialT}/review`, { token: rmT, body: { action: 'IGNORE' } });
      check('an unknown action → 400', badAct.status === 400, badAct.status);
      const ap = await req('POST', `/rm/care/tasks/${partialT}/review`, { token: rmT, body: { action: 'APPROVE' } });
      check('approve (no note needed)', (ap.status === 201 || ap.status === 200) && ap.body?.review_status === 'APPROVED', { status: ap.status, msg: msg(ap) });
      const ap2 = await req('POST', `/rm/care/tasks/${partialT}/review`, { token: rmT, body: { action: 'EXCEPTION', note: 'x' } });
      check('…and cannot be reviewed again', ap2.status === 400, ap2.status);
      const exNo = await req('POST', `/rm/care/tasks/${skipT?.id}/review`, { token: rmT, body: { action: 'EXCEPTION' } });
      check('exception without a note → 400', exNo.status === 400 && /note/i.test(msg(exNo)), msg(exNo));
      const ex = await req('POST', `/rm/care/tasks/${skipT?.id}/review`, { token: rmT, body: { action: 'EXCEPTION', note: 'Heavy rain, walk not possible' } });
      check('exception with a note', (ex.status === 201 || ex.status === 200) && ex.body?.review_status === 'EXCEPTION', { status: ex.status, msg: msg(ex) });
      const escNo = await req('POST', `/rm/care/tasks/${missT}/review`, { token: rmT, body: { action: 'ESCALATE' } });
      check('escalate without a note → 400', escNo.status === 400, escNo.status);
      const esc = await req('POST', `/rm/care/tasks/${missT}/review`, { token: rmT, body: { action: 'ESCALATE', note: 'Second missed dose this week' } });
      check('escalate with a note', (esc.status === 201 || esc.status === 200) && esc.body?.review_status === 'ESCALATED', { status: esc.status, msg: msg(esc) });
      const escRow = (await db.query(`SELECT severity, title FROM escalation_logs WHERE metadata->>'care_task_id' = $1`, [missT])).rows;
      check('…creates an escalation', escRow.length === 1 && escRow[0].severity === 'HIGH', escRow);
      const escN = Number((await db.query(`SELECT count(*) FROM notifications WHERE template = 'CARE_TASK_ESCALATED' AND payload->>'task_id' = $1`, [missT])).rows[0].count);
      check('…and tells the BM (or Admin when the branch has none)', escN >= 1, escN);
      const esc2 = await req('POST', `/rm/care/tasks/${missT}/review`, { token: rmT, body: { action: 'ESCALATE', note: 'again' } });
      check('cannot escalate twice', esc2.status === 400, esc2.status);
      const after = await req('POST', `/rm/care/tasks/${missT}/review`, { token: rmT, body: { action: 'APPROVE', note: 'Spoke to the family; doctor informed' } });
      check('an escalated task can still be closed', after.body?.review_status === 'APPROVED', after.body);
      const openRev = await req('POST', `/rm/care/tasks/${openT}/review`, { token: rmT, body: { action: 'APPROVE' } });
      check('an open task is not reviewable', openRev.status === 400, openRev.status);
      const evs = (await db.query(`SELECT task_id, event FROM care_task_events WHERE task_id = ANY($1::uuid[]) AND event IN ('REVIEWED','ESCALATED')`, [[partialT, skipT?.id, missT]])).rows;
      check('every decision is in the audit trail (4 REVIEWED + 1 ESCALATED)', evs.filter((e) => e.event === 'REVIEWED').length === 4 && evs.filter((e) => e.event === 'ESCALATED').length === 1, evs);
      const qAppr = await req('GET', '/rm/care/review?status=APPROVED', { token: rmT });
      check('the APPROVED filter shows them with who decided', (qAppr.body?.items ?? []).some((i) => i.task.id === partialT && i.review.by), (qAppr.body?.items ?? []).length);

      const rmOv = (await req('GET', ovPath, { token: rmT })).body?.items?.find((o) => o.active);
      const del = await req('DELETE', `${ovPath}/${rmOv?.id}`, { token: rmT });
      check('the RM switches the override off (kept, inactive)', del.status === 200 && (del.body?.items ?? []).every((o) => !o.active) && JSON.stringify(del.body?.rules?.MEDICATION?.photos) === '["MEDICINE"]', del.body);
    }
    if (runs('C5')) {
      console.log('\nC5 · completion score (D8)');
      await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: false, allergy_required: false } });
      const scust = await createCustomer(db, 'Sc');
      made.customers.push(scust);
      const sclientT = await login(db, scust.phone, [scust.password]);
      const nurse5 = await staffWithLogin('SKILLED_CARE', 'Score Nurse', 11);
      const p5 = await place(nurse5.staffId, scust.customerId);
      const nurse5T = await login(db, nurse5.phone, [PW]);
      const pl5 = await req('PUT', `/care/placements/${p5}/plan`, { token: sclientT, body: { medications: [{ name: 'Telma', dose: '40 mg', times: ['23:50'] }], activities: [], night_checks: false } });
      check('the family writes a plan', pl5.status === 200, { status: pl5.status, msg: msg(pl5) });
      const planId5 = (await db.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [p5])).rows[0].id;
      const today5 = ist().toISOString().slice(0, 10);
      const dOff = (n) => new Date(Date.parse(`${today5}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
      let seq = 0;
      async function past(date, status, { flags = [], review = 'NONE', time } = {}) {
        seq++;
        const { rows: [t] } = await db.query(
          `INSERT INTO care_tasks (placement_id, plan_id, task_date, source_type, source_id, title, scheduled_time, status, flags, review_status, done_at)
           VALUES ($1, $2, $3, 'MEDICATION', $4, $5, $6, $7, $8::jsonb, $9, $10) RETURNING id`,
          [p5, planId5, date, `s5-${seq}`, `Score task ${seq}`, time ?? `${String(8 + (seq % 12)).padStart(2, '0')}:00`, status, JSON.stringify(flags), review,
            status === 'DONE' ? new Date(`${date}T10:00:00+05:30`) : null],
        );
        return t.id;
      }
      // Day A: 8 scheduled, 6 proven (one PARTIAL_PROOF never reviewed counts), 1 exception, 1 missed → 6/7.
      const dA = dOff(-1);
      for (let i = 0; i < 5; i++) await past(dA, 'DONE');
      const partialA = await past(dA, 'DONE', { flags: ['PARTIAL_PROOF'] });
      await past(dA, 'SKIPPED', { review: 'EXCEPTION' });
      const missedA = await past(dA, 'MISSED', { flags: ['MISSED'], review: 'PENDING' });
      // Day B: a partial still waiting for review is not proven → 1/2.
      const dB = dOff(-2);
      await past(dB, 'DONE');
      await past(dB, 'DONE', { flags: ['PARTIAL_PROOF'], review: 'PENDING' });
      const sA = await req('GET', `/care/placements/${p5}/score?from=${dA}&to=${dA}`, { token: sclientT });
      const a = sA.body?.days?.[0];
      check('8 scheduled, 6 proven, 1 exception → 85.71', sA.status === 200 && a?.scheduled === 8 && a?.done_with_proof === 6 && a?.excepted === 1 && a?.missed === 1 && a?.score === 85.71, { status: sA.status, msg: msg(sA), a });
      const sB = await req('GET', `/care/placements/${p5}/score?from=${dB}&to=${dB}`, { token: rmT });
      check('a partial waiting for review is not proven (50)', sB.body?.days?.[0]?.score === 50, sB.body?.days?.[0]);
      const sRange = await req('GET', `/care/placements/${p5}/score?from=${dB}&to=${dA}`, { token: rmT });
      check('the average is over tasks, not days (7/9 → 77.78)', sRange.body?.average === 77.78, sRange.body?.average);
      const sBad = await req('GET', `/care/placements/${p5}/score?from=${dA}&to=${dB}`, { token: rmT });
      check('from after to → 400', sBad.status === 400, sBad.status);
      const sOther = await req('GET', `/care/placements/${p5}/score`, { token: clientT });
      check("another family cannot read this score", sOther.status === 403 || sOther.status === 404, sOther.status);
      const mine = await req('GET', `/staff/care/score?from=${dB}&to=${dA}`, { token: nurse5T });
      const mineP = (mine.body?.placements ?? []).find((x) => x.placement_id === p5);
      check('the caretaker sees their own score', mine.status === 200 && mineP?.average === 77.78 && mineP?.client_name, { status: mine.status, msg: msg(mine), mineP });

      console.log('\nC5 · client summary');
      const sum = await req('GET', `/care/placements/${p5}/summary?date=${dA}`, { token: sclientT });
      const dayA = await req('GET', `/care/placements/${p5}/day?date=${dA}`, { token: sclientT });
      check('summary matches the day view', sum.status === 200 && sum.body?.total === dayA.body?.summary?.total && sum.body?.done === dayA.body?.summary?.done && sum.body?.missed === 1 && sum.body?.skipped === 1 && sum.body?.score === 85.71, { s: sum.body && { t: sum.body.total, d: sum.body.done, m: sum.body.missed, sc: sum.body.score }, day: dayA.body?.summary, msg: msg(sum) });
      check('…listing the missed and the flagged task', (sum.body?.missed_tasks ?? []).some((t) => t.id === missedA) && (sum.body?.flagged_tasks ?? []).some((t) => t.id === partialA), sum.body && { m: sum.body.missed_tasks, f: sum.body.flagged_tasks });
      const run1 = await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'summary', date: dA } });
      const run2 = await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'summary', date: dA } });
      const sumN = (await db.query(`SELECT title, body, payload FROM notifications WHERE user_id = $1 AND template = 'CARE_DAILY_SUMMARY' AND payload->>'date' = $2`, [scust.portalUserId, dA])).rows;
      check('the family gets the daily summary once', run1.status === 201 && run2.status === 201 && sumN.length === 1 && /6\/8 done/.test(sumN[0]?.body) && /85\.71%/.test(sumN[0]?.body), { r: [run1.status, run2.status, msg(run1)], sumN });
      const runBad = await req('POST', '/admin/care-scores/run', { token: rmT, body: { job: 'summary' } });
      const runJob = await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'dance' } });
      check('score jobs: Admin only, known jobs only', runBad.status === 403 && runJob.status === 400, [runBad.status, runJob.status]);

      console.log('\nC5 · 3 days under 80 → one escalation');
      await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: true } });
      for (const n of [-5, -4, -3]) { await past(dOff(n), 'DONE'); await past(dOff(n), 'MISSED', { flags: ['MISSED'], review: 'PENDING' }); }
      const esc = async () => (await db.query(`SELECT id, title, description FROM escalation_logs WHERE metadata->>'placement_id' = $1 AND metadata->>'kind' = 'CARE_SCORE_STREAK'`, [p5])).rows;
      const fz1 = await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dOff(-5) } });
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dOff(-4) } });
      check('two low days: no escalation yet', fz1.status === 201 && (await esc()).length === 0, { s: fz1.status, msg: msg(fz1), e: await esc() });
      const frozen = (await db.query(`SELECT score_date, score, frozen FROM care_daily_scores WHERE placement_id = $1 ORDER BY score_date`, [p5])).rows;
      check('frozen rows hold the score', frozen.length === 2 && frozen.every((r) => r.frozen && Number(r.score) === 50), frozen);
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dOff(-3) } });
      const e3 = await esc();
      check('the third low day raises exactly one escalation', e3.length === 1 && /3 days/.test(e3[0]?.title), e3);
      const rmLow = (await db.query(`SELECT body FROM notifications WHERE template = 'CARE_SCORE_LOW' AND payload->>'placement_id' = $1`, [p5])).rows;
      check('…and the RM is told', rmLow.length === 1, rmLow);
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dOff(-3) } });
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dB } });
      check('the same streak does not raise another (re-run, 4th low day)', (await esc()).length === 1, (await esc()).length);
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dA } });
      const fA = (await db.query(`SELECT score FROM care_daily_scores WHERE placement_id = $1 AND score_date = $2`, [p5, dA])).rows[0];
      check('a frozen day reads back from the table', Number(fA?.score) === 85.71 && (await req('GET', `/care/placements/${p5}/score?from=${dA}&to=${dA}`, { token: rmT })).body?.days?.[0]?.frozen === true, fA);
      await req('PUT', '/admin/care-settings', { token: adminT, body: { proof_required: false } });

      console.log('\nC5 · accountability and audit trail');
      const rv = await req('POST', `/rm/care/tasks/${missedA}/review`, { token: rmT, body: { action: 'EXCEPTION', note: 'Hospital visit, family confirmed' } });
      check('the RM marks the missed dose an exception', rv.status === 201 || rv.status === 200, { s: rv.status, msg: msg(rv) });
      const sA2 = await req('GET', `/care/placements/${p5}/score?from=${dA}&to=${dA}`, { token: rmT });
      check('…which leaves it out: 6/6 → 100 (frozen rows follow the next freeze)', sA2.body?.days?.[0]?.frozen === true || sA2.body?.days?.[0]?.score === 100, sA2.body?.days?.[0]);
      await req('POST', '/admin/care-scores/run', { token: adminT, body: { job: 'freeze', date: dA } });
      check('re-freezing picks up the decision (100)', Number((await db.query(`SELECT score FROM care_daily_scores WHERE placement_id = $1 AND score_date = $2`, [p5, dA])).rows[0]?.score) === 100);
      const acc = await req('GET', `/rm/care/staff/${nurse5.staffId}/accountability?from=${dOff(-6)}&to=${today5}`, { token: rmT });
      const accRow = (acc.body?.flagged ?? []).find((f) => f.task_id === missedA);
      check('accountability: per-household days, decisions and who decided', acc.status === 200 && (acc.body?.placements ?? []).some((x) => x.placement_id === p5 && x.days.length >= 6) && accRow?.review?.status === 'EXCEPTION' && accRow?.review?.by && acc.body?.decisions?.exception >= 2, { s: acc.status, msg: msg(acc), accRow, d: acc.body?.decisions });
      const { rows: [rm3] } = await db.query(
        `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
         VALUES (gen_random_uuid(), 'RM', 'Third RM', $1, $2, true, $3, NOW()) RETURNING id`,
        [`84${tag}11`, hash, HQ],
      );
      made.users.push(rm3.id);
      const rm3T = await login(db, `84${tag}11`, [PW]);
      const acc3 = await req('GET', `/rm/care/staff/${nurse5.staffId}/accountability`, { token: rm3T });
      const accLong = await req('GET', `/rm/care/staff/${nurse5.staffId}/accountability?from=${dOff(-40)}&to=${today5}`, { token: rmT });
      check('another RM → 403; more than 31 days → 400', acc3.status === 403 && accLong.status === 400, [acc3.status, accLong.status]);
      const aud = await req('GET', `/care/placements/${p5}/audit?from=${dA}&to=${today5}`, { token: rmT });
      const revEv = (aud.body?.items ?? []).find((e) => e.event === 'REVIEWED' && e.task.id === missedA);
      check('audit trail: the decision with who and when', aud.status === 200 && revEv?.actor?.role === 'RM' && revEv?.actor?.name && revEv?.payload?.note && revEv?.task?.title, { s: aud.status, msg: msg(aud), revEv });
      const audLong = await req('GET', `/care/placements/${p5}/audit?from=${dOff(-40)}&to=${today5}`, { token: rmT });
      check('audit: more than 31 days → 400', audLong.status === 400, audLong.status);

      console.log('\nC5 · weekly audit PDF');
      const ph = await upload(nurse5T, p5, 'PHOTO', REAL_JPEG, 'image/jpeg', 'proof.jpg');
      const phRow = (await db.query(`SELECT storage_key, size FROM care_files WHERE id = $1`, [ph.body?.id])).rows[0];
      // Pin the stored photo to a day-A task (care_files is append-only: a new row, same object).
      await db.query(`INSERT INTO care_files (placement_id, kind, storage_key, mime_type, size, task_id, tag, uploaded_role) VALUES ($1, 'PHOTO', $2, 'image/jpeg', $3, $4, 'MEDICINE', 'STAFF')`, [p5, phRow?.storage_key, phRow?.size, partialA]);
      const pdf = await raw('GET', `/care/placements/${p5}/audit-report?week=${dA}`, { token: sclientT });
      const buf = Buffer.from(await pdf.arrayBuffer());
      if (process.env.SAVE_PDF) require('fs').writeFileSync(process.env.SAVE_PDF, buf);
      const pages = (buf.toString('latin1').match(/\/Type \/Page[^s]/g) ?? []).length;
      check('one cover page + 7 day pages (no blank pages)', pages === 8, pages);
      check('...with the proof photo embedded', /\/Subtype \/Image/.test(buf.toString('latin1')), buf.length);
      check('the family downloads the week as a PDF', pdf.status === 200 && /application\/pdf/.test(pdf.headers.get('content-type') ?? '') && buf.slice(0, 5).toString() === '%PDF-' && buf.length > 2000, { s: pdf.status, ct: pdf.headers.get('content-type'), n: buf.length });
      const pdfW = await raw('GET', `/care/placements/${p5}/audit-report?week=2026-W01`, { token: rmT });
      check('…an ISO week works too', pdfW.status === 200, pdfW.status);
      const pdfBad = await req('GET', `/care/placements/${p5}/audit-report?week=soon`, { token: rmT });
      const pdfOther = await req('GET', `/care/placements/${p5}/audit-report`, { token: clientT });
      check("bad week → 400; another family's PDF → refused", pdfBad.status === 400 && (pdfOther.status === 403 || pdfOther.status === 404), [pdfBad.status, pdfOther.status]);

      console.log('\nC5 · compliance');
      const comp = await req('GET', '/rm/care/compliance', { token: rmT });
      const cRow = (comp.body?.items ?? []).find((r) => r.placement_id === p5);
      check('compliance rows carry score_today and score_7d', comp.status === 200 && cRow && 'score_today' in cRow.care && cRow.care.score_7d !== undefined, cRow?.care);
    }
  } finally {
    // Put the settings back as they were (the log keeps the trail).
    if (settingsBefore && adminT) {
      const back = await req('PUT', '/admin/care-settings', {
        token: adminT,
        body: { gps_radius_m: settingsBefore.gps_radius_m, proof_required: settingsBefore.proof_required, windows: settingsBefore.windows },
      });
      check('settings restored', back.status === 200, back.status);
    }
    const users = [...made.users];
    for (const c of made.customers) users.push(c.portalUserId);
    if (made.placements.length) {
      await db.query(`DELETE FROM escalation_logs WHERE metadata->>'placement_id' = ANY($1::text[])`, [made.placements]).catch(() => {});
      await db.query(`DELETE FROM deployments WHERE placement_id = ANY($1::uuid[])`, [made.placements]).catch(() => {});
      // C4 checks in: the shift and the attendance it marks.
      await db.query(`DELETE FROM staff_daily_attendance WHERE placement_id = ANY($1::uuid[])`, [made.placements]).catch(() => {});
      await db.query(`DELETE FROM shift_logs WHERE placement_id = ANY($1::uuid[])`, [made.placements]).catch(() => {});
      const del = await db.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [made.placements]).catch((e) => ({ error: e.message }));
      check('deleting the placement cascades through the append-only tables', !del.error, del.error);
      const left = Number((await db.query(`SELECT (SELECT count(*) FROM care_task_events WHERE placement_id = ANY($1::uuid[])) + (SELECT count(*) FROM care_files WHERE placement_id = ANY($1::uuid[])) AS n`, [made.placements])).rows[0].n);
      check('…leaving no events or files behind', left === 0, left);
    }
    for (const c of made.customers) await db.query(`DELETE FROM food_profiles WHERE client_id = $1`, [c.customerId]).catch(() => {});
    await db.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[]) OR (template LIKE 'CARE_%' AND payload->>'placement_id' = ANY($2::text[]))`, [users, made.placements]).catch(() => {});
    await db.query(`UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id = ANY($1::uuid[])`, [made.staff]).catch(() => {});
    for (const u of made.users) {
      await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [u]).catch(() => {});
      await db.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    for (const c of made.customers) await c.teardown().catch((e) => console.log('  cleanup customer:', e.message));
    await db.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
