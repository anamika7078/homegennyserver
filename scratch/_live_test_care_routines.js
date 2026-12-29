/**
 * Live HTTP test for the care task list work — CARE_ROUTINES_PLAN.md (2026-12-29).
 *
 *   R1  one plan per home: a save reaches every caregiver; a newcomer gets the home's plan;
 *       prescriptions shared; an old-app save keeps what it does not send
 *   R2  Day/Night: every task has a section; each task goes to the caregiver on duty;
 *       uncovered tasks; UC + SC; relief takes over on check-in; no start time → warning
 *   R3  remarks on plan items (family + office write, caregiver reads)
 *   R4  routine library (admin), routine draft, applied routines
 *   R6  handover notes
 *   R7  home pin readiness
 *
 *   TEST_BASE=http://localhost:3101/api/v1 DATABASE_URL=... node scratch/_live_test_care_routines.js
 */
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const { createCustomer } = require('./_fixtures');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const RM_PHONE = '9800000002';
const ADMIN_PHONE = process.env.ADMIN_PHONE || '9800000001';
const HQ = '00000000-0000-0000-0000-000000000001';
const PW = 'hg';
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const want = (k) => !ONLY.length || ONLY.includes(k);

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 500) : ''}`); }
}

async function raw(method, path, { token, body, form } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}),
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
const ok2xx = (r) => r.status >= 200 && r.status < 300;

let logins = 0;
async function login(phone, password = PW) {
  // 5 logins a minute per IP: wait out the window before the 6th.
  if (logins && logins % 5 === 0) { console.log('  (waiting out the login rate limit…)'); await new Promise((r) => setTimeout(r, 61_000)); }
  logins++;
  for (let i = 0; i < 4; i++) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    const token = r.body?.access_token ?? r.body?.accessToken;
    if (token) return token;
    if (r.status !== 429) throw new Error(`login failed for ${phone}: ${r.status} ${msg(r)}`);
    await new Promise((res) => setTimeout(res, 61_000));
  }
  throw new Error(`login throttled for ${phone}`);
}

const ist = () => new Date(Date.now() + 330 * 60_000);
const nowMin = () => ist().getUTCHours() * 60 + ist().getUTCMinutes();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const made = { users: [], staff: [], placements: [], customers: [], routines: [] };
  const settingsBefore = (await db.query(`SELECT key, value FROM system_settings WHERE key IN ('care.day_starts','care.night_starts','care.route_by_duty')`)).rows;
  try {
    const { rows: [rm] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);
    const hash = await bcrypt.hash(PW, 10);
    const tag = String(Date.now()).slice(-6);
    let n = 0;

    async function staff(series, name) {
      n++;
      const phone = `82${tag}${String(n).padStart(2, '0')}`;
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
        [`ZR-${tag}-${n}`, series, name, phone, rm.id, HQ, u.id],
      );
      made.staff.push(s.id);
      return { userId: u.id, staffId: s.id, phone, name };
    }
    // Placed three days ago, so every task of today is theirs (nothing "before the placement").
    async function place(st, clientId, { start = null, hours = 12, basis = null, covers = null, ageDays = 3 } = {}) {
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, shift_start, rate_basis,
           covers_placement_id, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', $5, $6, $7, $8, CURRENT_DATE - $9::int, NOW() - make_interval(days => $9::int), NOW())
         RETURNING id`,
        [st.staffId, clientId, HQ, rm.id, hours, start, basis, covers, ageDays],
      );
      made.placements.push(p.id);
      return p.id;
    }
    async function home(label) {
      const c = await createCustomer(db, label);
      made.customers.push(c);
      // A home pin, for check-ins.
      await db.query(`UPDATE finance_customers SET lat = 28.6139, lng = 77.2090 WHERE id = $1`, [c.customerId]);
      return c;
    }
    const day = (token, pid) => req('GET', `/care/placements/${pid}/day`, { token });
    const times = (d) => (d.body?.tasks ?? []).map((t) => `${t.type}@${t.time}`).sort();
    const notesOf = async (userId, template) => (await db.query(`SELECT title, body FROM notifications WHERE user_id = $1 AND template = $2`, [userId, template])).rows;

    // ── homes ────────────────────────────────────────────────────────────────
    const A = await home('CrA'); // day nurse + night nurse
    const dayNurse = await staff('SKILLED_CARE', 'Asha Day Nurse');
    const nightNurse = await staff('SKILLED_CARE', 'Neha Night Nurse');
    const pDay = await place(dayNurse, A.customerId, { start: '08:00', hours: 12 });
    const pNight = await place(nightNurse, A.customerId, { start: '20:00', hours: 12 });

    const B = await home('CrB'); // one day-only nurse, 08:00–16:00
    const bNurse = await staff('SKILLED_CARE', 'Bina Day Only');
    const pB = await place(bNurse, B.customerId, { start: '08:00', hours: 8 });

    const D = await home('CrD'); // UC without a start time + SC at night
    const dUc = await staff('UNSKILLED_CARE', 'Uma Helper');
    const dSc = await staff('SKILLED_CARE', 'Sita Night Nurse');
    const pDUc = await place(dUc, D.customerId, { start: null, hours: 8 });
    const pDSc = await place(dSc, D.customerId, { start: '20:00', hours: 12 });

    const E = await home('CrE'); // 24-hour regular + relief
    const eReg = await staff('SKILLED_CARE', 'Rita Regular');
    const eRel = await staff('SKILLED_CARE', 'Rekha Relief');
    const pEReg = await place(eReg, E.customerId, { hours: 24, basis: 'PER_DUTY' });
    const pERel = await place(eRel, E.customerId, { hours: 24, basis: 'PER_DUTY', covers: pEReg });

    const F = await home('CrF'); // two nurses, no start times
    const f1 = await staff('SKILLED_CARE', 'Farah First');
    const f2 = await staff('SKILLED_CARE', 'Fiza Second');
    const pF1 = await place(f1, F.customerId, { start: null, hours: 8, ageDays: 5 });
    const pF2 = await place(f2, F.customerId, { start: null, hours: 8, ageDays: 3 });

    const G = await home('CrG'); // only an Unskilled Caretaker: no medicines
    const gUc = await staff('UNSKILLED_CARE', 'Gita Helper');
    const pG = await place(gUc, G.customerId, { start: '08:00', hours: 12 });

    // Day/Night boundaries at their defaults for this run.
    await db.query(`UPDATE system_settings SET value = '"08:00"'::jsonb WHERE key = 'care.day_starts'`);
    await db.query(`UPDATE system_settings SET value = '"20:00"'::jsonb WHERE key = 'care.night_starts'`);
    await db.query(`UPDATE system_settings SET value = 'true'::jsonb WHERE key = 'care.route_by_duty'`);

    const aT = await login(A.phone, A.password);
    const dayT = await login(dayNurse.phone);
    const nightT = await login(nightNurse.phone);
    const rmT = await login(RM_PHONE);

    const planA = {
      medications: [{ name: 'Metformin', dose: '500', unit: 'mg', times: ['09:00', '21:00'], food_relation: 'AFTER' }],
      vitals: [{ type: 'BP', times: ['08:30'] }],
      activities: [
        { type: 'WALK', title: 'Evening walk', times: ['17:30'], duration_min: 20 },
        { type: 'POSITION_CHANGE', title: 'Turn in bed', times: ['02:00'] },
      ],
      dos: 'Help him stand slowly',
    };

    if (want('R1') || want('R2')) {
      // ── R1: one plan per home ──────────────────────────────────────────────
      console.log('\nR1 — one plan per home');
      const sv = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: planA });
      check('family saves the plan from the day nurse\'s placement', ok2xx(sv) && sv.body?.plan?.version === 1, msg(sv));
      const gN = await req('GET', `/care/placements/${pNight}/plan`, { token: aT });
      const idsDay = (sv.body?.plan?.medications ?? []).map((m) => m.id).join();
      const idsNight = (gN.body?.plan?.medications ?? []).map((m) => m.id).join();
      check('the night nurse\'s placement has the same plan (same item ids)', !!idsDay && idsDay === idsNight, { idsDay, idsNight });
      check('plan response lists both caregivers of the home', (sv.body?.home?.caregivers ?? []).length === 2, sv.body?.home);
      const dutyLabels = (sv.body?.home?.caregivers ?? []).map((c) => c.duty).sort().join(' | ');
      check('…with their duty hours', dutyLabels === '08:00–20:00 | 20:00–08:00', dutyLabels);
      check('both nurses told about the plan', (await notesOf(dayNurse.userId, 'CARE_PLAN_UPDATED')).length === 1 && (await notesOf(nightNurse.userId, 'CARE_PLAN_UPDATED')).length === 1);
      check('family not told about its own save', (await notesOf(A.portalUserId, 'CARE_PLAN_UPDATED')).length === 0);

      const met = sv.body?.plan?.medications?.[0];
      check('plan items carry Day/Night slots', met?.slots?.find((x) => x.time === '09:00')?.section === 'DAY' && met?.slots?.find((x) => x.time === '21:00')?.section === 'NIGHT', met?.slots);
      check('plan says the section times', sv.body?.plan?.section_bounds?.day_starts === '08:00' && sv.body?.plan?.section_bounds?.night_starts === '20:00', sv.body?.plan?.section_bounds);

      // RM edits from the night placement: one version more everywhere, the family told once.
      const rmEdit = await req('PUT', `/care/placements/${pNight}/plan`, { token: rmT, body: { ...gN.body.plan, dos: 'Help him stand slowly. Use the walker.' } });
      check('RM edits from the night placement', ok2xx(rmEdit) && rmEdit.body?.plan?.version === 2, msg(rmEdit));
      const gD2 = await req('GET', `/care/placements/${pDay}/plan`, { token: aT });
      check('…and the day placement has it too', gD2.body?.plan?.dos === 'Help him stand slowly. Use the walker.' && gD2.body?.plan?.version === 2, gD2.body?.plan?.dos);
      check('family told once about the RM change', (await notesOf(A.portalUserId, 'CARE_PLAN_UPDATED')).length === 1);

      // A newcomer gets the home's plan.
      const extra = await staff('SKILLED_CARE', 'Kiran Newcomer');
      const pExtra = await place(extra, A.customerId, { start: '14:00', hours: 4, ageDays: 0 });
      const gX = await req('GET', `/care/placements/${pExtra}/plan`, { token: aT });
      check('a caregiver who joins later gets the home\'s plan', gX.body?.plan?.dos === 'Help him stand slowly. Use the walker.' && gX.body?.plan?.changes?.[0]?.text === 'Care plan of this home', gX.body?.plan);
      // Out again for the routing checks below.
      await db.query(`UPDATE placements SET status = 'EXITED', exit_date = CURRENT_DATE WHERE id = $1`, [pExtra]);

      // Prescription from one placement, saved back from the other.
      const form = new FormData();
      form.append('placement_id', pDay);
      form.append('kind', 'PRESCRIPTION');
      form.append('file', new Blob([PNG], { type: 'image/png' }), 'rx.png');
      const rx = await req('POST', '/care-files', { token: aT, form });
      check('family uploads a prescription on the day placement', ok2xx(rx) && !!rx.body?.id, msg(rx));
      const withRx = { ...gD2.body.plan, medications: gD2.body.plan.medications.map((m) => ({ ...m, prescription_file_id: rx.body?.id })) };
      const s3 = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: withRx });
      check('plan saved with the prescription', ok2xx(s3) && s3.body?.plan?.medications?.[0]?.prescription_file_id === rx.body?.id, msg(s3));
      const back = await req('PUT', `/care/placements/${pNight}/plan`, { token: aT, body: { ...s3.body.plan, donts: 'No sweets' } });
      check('saving from the other placement keeps the prescription (no "unknown file")', ok2xx(back) && back.body?.plan?.medications?.[0]?.prescription_file_id === rx.body?.id, msg(back));
      const rxNight = await raw('GET', `/care-files/${rx.body?.id}`, { token: nightT });
      check('the night nurse can open the prescription', rxNight.status === 200, rxNight.status);

      // ── R2: Day / Night ─────────────────────────────────────────────────────
      console.log('\nR2 — Day/Night and who does what');
      const dd = await day(dayT, pDay);
      const dn = await day(nightT, pNight);
      check('day nurse: only the day tasks', times(dd).join() === ['ACTIVITY@17:30', 'MEDICATION@09:00', 'VITAL@08:30'].sort().join(), times(dd));
      const nightTimes = times(dn).filter((t) => !t.startsWith('NIGHT_CHECK'));
      check('night nurse: only the night tasks', nightTimes.join() === ['ACTIVITY@02:00', 'MEDICATION@21:00'].sort().join(), times(dn));
      if (nowMin() < 22 * 60) check('night checks go to the night nurse', times(dn).includes('NIGHT_CHECK@22:00') && !times(dd).some((t) => t.startsWith('NIGHT_CHECK')), times(dn));
      check('every task has its section', (dd.body?.tasks ?? []).every((t) => t.section === 'DAY') && (dn.body?.tasks ?? []).every((t) => t.section === 'NIGHT'),
        [...(dd.body?.tasks ?? []), ...(dn.body?.tasks ?? [])].map((t) => `${t.time}:${t.section}`));
      check('day view counts per section', dd.body?.sections?.DAY?.total === 3 && dd.body?.sections?.NIGHT?.total === 0, dd.body?.sections);
      const { rows: secRows } = await db.query(`SELECT DISTINCT section FROM care_tasks WHERE placement_id = ANY($1::uuid[])`, [[pDay, pNight]]);
      check('section stored on the task rows', secRows.length && secRows.every((r) => r.section === 'DAY' || r.section === 'NIGHT'), secRows);

      const hd = await req('GET', `/care/placements/${pDay}/home-day`, { token: aT });
      check('family: whole-home day lists both nurses\' tasks with names',
        ok2xx(hd) && hd.body?.tasks?.some((t) => t.staff_name === 'Asha Day Nurse') && hd.body?.tasks?.some((t) => t.staff_name === 'Neha Night Nurse'), msg(hd) || hd.body?.tasks?.length);
      check('…nothing uncovered in this home', (hd.body?.uncovered ?? []).length === 0, hd.body?.uncovered);
      const hdS = await req('GET', `/care/placements/${pDay}/home-day`, { token: dayT });
      check('a caregiver cannot open the whole-home view', hdS.status === 400, hdS.status);
      const hdRm = await req('GET', `/care/placements/${pNight}/home-day`, { token: rmT });
      check('RM opens the whole-home view', ok2xx(hdRm) && (hdRm.body?.tasks ?? []).length === (hd.body?.tasks ?? []).length, msg(hdRm));

      // Moving a time to the other section by hand; the old app keeps it.
      const cur = (await req('GET', `/care/placements/${pDay}/plan`, { token: aT })).body.plan;
      const moved = { ...cur, activities: cur.activities.map((a) => (a.title === 'Evening walk' ? { ...a, sections: { '17:30': 'NIGHT' } } : a)) };
      const mv = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: moved });
      const walk = mv.body?.plan?.activities?.find((a) => a.title === 'Evening walk');
      check('family moves the 17:30 walk to Night', ok2xx(mv) && walk?.slots?.[0]?.section === 'NIGHT' && walk?.slots?.[0]?.set_by_hand === true, msg(mv) || walk);
      check('…the change is listed in words', (mv.body?.plan?.changes ?? []).some((c) => c.type === 'SECTION_CHANGED' && /17:30 → Night/.test(c.text)), mv.body?.plan?.changes);
      const dd2 = await day(dayT, pDay);
      const walkTask = (dd2.body?.tasks ?? []).find((t) => t.time === '17:30');
      check('…today\'s walk task now says Night (still the day nurse\'s: she is on duty then)', walkTask?.section === 'NIGHT', walkTask);
      const oldApp = { ...mv.body.plan, activities: mv.body.plan.activities.map(({ sections, slots, ...a }) => a), dos: 'Old app save' };
      const oa = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: oldApp });
      check('an old-app save (no sections) keeps the hand-set section', ok2xx(oa) && oa.body?.plan?.activities?.find((a) => a.title === 'Evening walk')?.sections?.['17:30'] === 'NIGHT', msg(oa) || oa.body?.plan?.activities);
      const bad = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: { ...oa.body.plan, activities: [{ type: 'WALK', title: 'x', times: ['10:00'], sections: { '11:00': 'NIGHT' } }] } });
      check('a section for a time the item does not have is refused', bad.status === 400 && /not one of its times/.test(msg(bad)), msg(bad));
      const bad2 = await req('PUT', `/care/placements/${pDay}/plan`, { token: aT, body: { ...oa.body.plan, activities: [{ type: 'WALK', title: 'x', times: ['10:00'], sections: { '10:00': 'EVENING' } }] } });
      check('…and a section that is not DAY/NIGHT', bad2.status === 400 && /DAY or NIGHT/.test(msg(bad2)), msg(bad2));

      // Home B: a day-only nurse is not given the 22:00 dose.
      const bT = await login(B.phone, B.password);
      const bNT = await login(bNurse.phone);
      const sB = await req('PUT', `/care/placements/${pB}/plan`, { token: bT, body: { medications: [{ name: 'Amlodipine', dose: '5 mg', times: ['09:00', '22:00'] }] } });
      check('home B plan saved', ok2xx(sB), msg(sB));
      const bd = await day(bNT, pB);
      check('day-only nurse (08–16) gets 09:00, not 22:00', times(bd).join() === 'MEDICATION@09:00', times(bd));
      const bc = await day(bT, pB);
      const unc = bc.body?.home?.uncovered ?? [];
      check('family sees 22:00 as "no caregiver on duty"', unc.length === 1 && unc[0].time === '22:00' && unc[0].reason === 'NO_CAREGIVER' && unc[0].section === 'NIGHT', unc);

      // Home D: UC (no start time) + SC at night.
      const dT = await login(D.phone, D.password);
      const sD = await req('PUT', `/care/placements/${pDUc}/plan`, { token: dT, body: {
        medications: [{ name: 'Thyronorm', dose: '50 mcg', times: ['07:00', '21:00'] }],
        activities: [{ type: 'WALK', title: 'Morning walk', times: ['10:00'] }],
      } });
      check('a home with an SC: the plan may carry medicines even when saved from the UC placement', ok2xx(sD), msg(sD));
      const dUcT = await login(dUc.phone);
      const dScT = await login(dSc.phone);
      const du = await day(dUcT, pDUc);
      const ds = await day(dScT, pDSc);
      check('UC (no start time) gets the walk only — never a medicine', times(du).join() === 'ACTIVITY@10:00', times(du));
      check('night SC gets the 21:00 and the 07:00 dose (07:00 is inside 20:00–08:00)', ['MEDICATION@07:00', 'MEDICATION@21:00'].every((t) => times(ds).includes(t)) && !times(ds).includes('ACTIVITY@10:00'), times(ds));

      // Home G: only a UC → medicines refused, as before.
      const gT = await login(G.phone, G.password);
      const sG = await req('PUT', `/care/placements/${pG}/plan`, { token: gT, body: { medications: [{ name: 'X', dose: '1', times: ['09:00'] }] } });
      check('a home with only an Unskilled Caretaker: medicines still refused', sG.status === 400 && /Unskilled Caretaker/.test(msg(sG)), msg(sG));

      // Home F: two nurses without start times → one gets everything, the family is warned.
      const fT = await login(F.phone, F.password);
      const sF = await req('PUT', `/care/placements/${pF1}/plan`, { token: fT, body: { vitals: [{ type: 'PULSE', times: ['10:00'] }], activities: [{ type: 'WALK', title: 'Walk', times: ['18:00'] }] } });
      check('home F plan saved', ok2xx(sF), msg(sF));
      check('family warned that the tasks cannot be split', (sF.body?.home?.warnings ?? []).some((w) => /no duty start time/.test(w)), sF.body?.home?.warnings);
      const hdF = await req('GET', `/care/placements/${pF1}/home-day`, { token: fT });
      const owners = [...new Set((hdF.body?.tasks ?? []).map((t) => t.staff_name))];
      check('…and every task goes to one of them (the first placed), never to both', owners.length === 1 && owners[0] === 'Farah First' && (hdF.body?.tasks ?? []).length === 2, owners);

      // Home E: relief takes over on check-in.
      const eT = await login(E.phone, E.password);
      const sE = await req('PUT', `/care/placements/${pEReg}/plan`, { token: eT, body: { activities: [{ type: 'WALK', title: 'Late walk', times: ['23:30'] }, { type: 'OTHER', title: 'Evening tea', times: ['23:00'] }] } });
      check('home E plan saved', ok2xx(sE), msg(sE));
      const eRegT = await login(eReg.phone);
      const eRelT = await login(eRel.phone);
      const er1 = await day(eRegT, pEReg);
      const el1 = await day(eRelT, pERel);
      check('the regular 24-hour nurse has the tasks', times(er1).includes('ACTIVITY@23:30'), times(er1));
      check('the relief has the plan but no tasks while not on duty', (el1.body?.tasks ?? []).length === 0 && !!(await req('GET', `/care/placements/${pERel}/plan`, { token: eRelT })).body?.plan, times(el1));
      const ci = await req('POST', '/staff/attendance/check-in', { token: eRelT, body: { placement_id: pERel, latitude: 28.6139, longitude: 77.2090 } });
      check('relief checks in', ok2xx(ci), msg(ci));
      const el2 = await day(eRelT, pERel);
      const er2 = await day(eRegT, pEReg);
      check('after check-in the open tasks are the relief\'s', ['ACTIVITY@23:00', 'ACTIVITY@23:30'].every((t) => times(el2).includes(t)), times(el2));
      check('…and gone from the regular\'s list', !times(er2).includes('ACTIVITY@23:30'), times(er2));
      const { rows: mvEv } = await db.query(`SELECT count(*)::int n FROM care_task_events WHERE placement_id = $1 AND event = 'MOVED' AND payload->>'reason' = 'RELIEF_ON_DUTY'`, [pERel]);
      check('the move is in the audit trail', mvEv[0].n >= 2, mvEv);
    }
  } finally {
    // Settings back as they were.
    for (const s of settingsBefore) await db.query(`UPDATE system_settings SET value = $2::jsonb WHERE key = $1`, [s.key, JSON.stringify(s.value)]).catch(() => {});
    const users = [...made.users];
    for (const c of made.customers) users.push(c.portalUserId);
    if (made.routines.length) {
      await db.query(`ALTER TABLE care_routine_versions DISABLE TRIGGER care_append_only_care_routine_versions`).catch(() => {});
      await db.query(`DELETE FROM care_routine_versions WHERE routine_id = ANY($1::uuid[])`, [made.routines]).catch(() => {});
      await db.query(`ALTER TABLE care_routine_versions ENABLE TRIGGER care_append_only_care_routine_versions`).catch(() => {});
      await db.query(`DELETE FROM care_routines WHERE id = ANY($1::uuid[])`, [made.routines]).catch(() => {});
    }
    for (const c of made.customers) {
      await db.query(`DELETE FROM care_item_remarks WHERE client_id = $1`, [c.customerId]).catch(() => {});
      await db.query(`DELETE FROM care_handovers WHERE client_id = $1`, [c.customerId]).catch(() => {});
      await db.query(`DELETE FROM food_profiles WHERE client_id = $1`, [c.customerId]).catch(() => {});
    }
    if (made.placements.length) {
      await db.query(`DELETE FROM shift_logs WHERE placement_id = ANY($1::uuid[])`, [made.placements]).catch((e) => console.log('  cleanup shifts:', e.message));
      await db.query(`DELETE FROM escalation_logs WHERE metadata->>'placement_id' = ANY($1::text[])`, [made.placements]).catch(() => {});
      await db.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [made.placements]).catch((e) => console.log('  cleanup placements:', e.message));
    }
    await db.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [users]).catch(() => {});
    await db.query(`UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id = ANY($1::uuid[])`, [made.staff]).catch(() => {});
    for (const u of made.users) {
      await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [u]).catch(() => {});
      await db.query(`DELETE FROM staff_location_pings WHERE user_id = $1`, [u]).catch(() => {});
      await db.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    for (const c of made.customers) await c.teardown().catch((e) => console.log('  cleanup customer:', e.message));
    await db.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
