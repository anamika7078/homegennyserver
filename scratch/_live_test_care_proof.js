/**
 * Live HTTP test for CARE_PROOF_PLAN.md (care task proof). Grows one section
 * per phase; run them all with no argument, or one: `node ... C0`.
 *
 *   C0  migration in place; append-only care_files / care_task_events /
 *       care_settings_log (and the two deliberate ways around it); every task
 *       action leaves an audit event; care plan versions record the editor
 *       role; Admin care settings (read, validate, change, log, roles)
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
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 24, CURRENT_DATE, NOW(), NOW()) RETURNING id`,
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
      check('the 12 care.* settings are seeded', nSettings === 12, nSettings);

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
      const tasks = day.body?.tasks ?? [];
      check('today has the plan tasks', tasks.length === (canMiss ? 4 : 3), tasks.map((t) => t.title));
      const ev = async (where, params) => (await db.query(`SELECT * FROM care_task_events WHERE placement_id = $1 ${where} ORDER BY at`, [pid, ...params])).rows;
      const created = await ev(`AND event = 'CREATED'`, []);
      check('one CREATED event per task, by SYSTEM', created.length === tasks.length && created.every((e) => e.actor_role === 'SYSTEM'), created.length);
      if (canMiss) {
        const missed = await ev(`AND event = 'MISSED'`, []);
        check('the overdue dose turned MISSED with an event', missed.length === 1 && tasks.some((t) => t.status === 'MISSED'), missed);
      } else {
        console.log('  (skipped the missed-dose check: too close to midnight)');
      }
      // Reading the day again creates nothing new.
      await req('GET', `/care/placements/${pid}/day`, { token: clientT });
      check('reading the day again adds no events', (await ev(`AND event = 'CREATED'`, [])).length === created.length);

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
      check('Admin reads the 12 settings', g.status === 200 && (g.body?.settings ?? []).length === 12, { status: g.status, n: g.body?.settings?.length });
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
