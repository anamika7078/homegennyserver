// WP2.1 live check: check-in / check-out rules (QA accounts only, local copy by default).
//   node scratch/_live_test_wp21.js <selfie.jpg>
// Needs app.features.checkin_selfie = true on the server under test.
const fs = require('fs');
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const SELFIE = fs.readFileSync(process.argv[2]);
const HOME = { lat: 28.5592, lng: 77.2066 };
const FAR = { lat: 28.7041, lng: 77.1025 }; // about 19 km away

let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };

async function multipart(path, token, fields, withSelfie = true) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, String(v));
  if (withSelfie) fd.append('selfie', new Blob([SELFIE], { type: 'image/jpeg' }), 'selfie.jpg');
  const res = await fetch(BASE + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, body: json?.data ?? json, raw: json };
}

(async () => {
  const geeta = await otpLogin('9600000501');
  const sunita = await otpLogin('9600000203');
  const rm = await pwLogin('9800000002');

  // Start clean: close any open shift.
  for (const t of [geeta, sunita]) await req('POST', '/staff/attendance/check-out', { token: t, body: { latitude: HOME.lat, longitude: HOME.lng } });

  // 1. Text coordinates are refused.
  let r = await req('POST', '/staff/attendance/check-in', { token: geeta, body: { latitude: 'north', longitude: 'east' } });
  check('text coordinates → 400', r.status === 400, msg(r));
  // 2. No selfie is refused.
  r = await req('POST', '/staff/attendance/check-in', { token: geeta, body: { latitude: FAR.lat, longitude: FAR.lng } });
  check('no selfie → 400', r.status === 400, msg(r));
  // 3. A wrong selfie file type is refused.
  {
    const fd = new FormData();
    fd.append('latitude', String(FAR.lat)); fd.append('longitude', String(FAR.lng));
    fd.append('selfie', new Blob([Buffer.from('not a photo')], { type: 'text/plain' }), 'x.txt');
    const res = await fetch(BASE + '/staff/attendance/check-in', { method: 'POST', headers: { Authorization: `Bearer ${geeta}` }, body: fd });
    check('non-photo selfie → 400', res.status === 400, String(res.status));
  }

  // 4. Far check-in → PENDING, RM alerted, not billable.
  const before = await req('GET', '/notifications/in-app?limit=50', { token: rm });
  r = await multipart('/staff/attendance/check-in', geeta, { latitude: FAR.lat, longitude: FAR.lng });
  check('far check-in accepted', r.status === 201 || r.status === 200, msg(r));
  const far = r.body;
  check('far check-in is PENDING', far?.review === 'PENDING' && far?.hold_reason === 'FAR', `${far?.review} ${far?.hold_reason}`);
  check('honest message', /km from home.*RM will review/.test(far?.review_message ?? ''), far?.review_message);
  const held = await req('GET', '/rm/shifts?status=HELD', { token: rm });
  const row = (held.body ?? []).find((x) => x.id === far?.attendanceId);
  check('RM HELD list has it', !!row, `${(held.body ?? []).length} rows`);
  check('row has client, distance and selfie', row && row.client_name && row.check_in_distance_m > 10000 && row.selfie_in_url && row.reviewable, JSON.stringify(row && { c: row.client_name, d: row.check_in_distance_m, s: row.selfie_in_url }));
  if (row?.selfie_in_url) {
    const img = await fetch(BASE.replace('/api/v1', '') + row.selfie_in_url, { headers: { Authorization: `Bearer ${rm}` } });
    check('RM can open the selfie', img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/'), `${img.status} ${img.headers.get('content-type')}`);
  }
  const pend = await req('GET', '/rm/shifts?status=PENDING', { token: rm });
  check('RM PENDING list has it', (pend.body ?? []).some((x) => x.id === far?.attendanceId));
  const after = await req('GET', '/notifications/in-app?limit=50', { token: rm });
  const list = (x) => (Array.isArray(x.body) ? x.body : x.body?.items ?? x.body?.notifications ?? []);
  const newOnes = list(after).filter((n) => !list(before).some((b) => b.id === n.id));
  check('RM alerted (far)', newOnes.some((n) => /away from home/i.test(n.title)), newOnes.map((n) => n.title).join(' | '));

  // 5. Reject needs a note; approve works once.
  r = await req('PATCH', `/rm/shifts/${far.attendanceId}/review`, { token: rm, body: { action: 'REJECTED' } });
  check('reject without a note → 400', r.status === 400, msg(r));
  r = await req('PATCH', `/rm/shifts/${far.attendanceId}/review`, { token: rm, body: { action: 'APPROVED' } });
  check('RM approves', r.status === 200, msg(r));
  r = await req('PATCH', `/rm/shifts/${far.attendanceId}/review`, { token: rm, body: { action: 'REJECTED', notes: 'second click' } });
  check('second review → 409', r.status === 409, msg(r));

  // 6. Far check-out of the approved shift → back to PENDING + RM alert.
  r = await multipart('/staff/attendance/check-out', geeta, { latitude: FAR.lat, longitude: FAR.lng }, false);
  check('far check-out → PENDING', r.body?.review === 'PENDING' && r.body?.hold_reason === 'FAR', `${r.status} ${r.body?.review}`);

  // 7. Check in again without location → PENDING (no location) + RM alert; then reject with a note.
  r = await multipart('/staff/attendance/check-in', geeta, {});
  check('no-location check-in → PENDING', r.body?.review === 'PENDING' && r.body?.hold_reason === 'NO_LOCATION', `${r.status} ${msg(r)} ${r.body?.review} ${r.body?.hold_reason}`);
  check('no-location message', /location could not be read/.test(r.body?.review_message ?? ''), r.body?.review_message);
  const after2 = await req('GET', '/notifications/in-app?limit=50', { token: rm });
  check('RM alerted (no location)', list(after2).some((n) => /without location/i.test(n.title)));
  await req('POST', '/staff/attendance/check-out', { token: geeta, body: { latitude: HOME.lat, longitude: HOME.lng } });
  r = await req('PATCH', `/rm/shifts/${far.attendanceId}/review`, { token: rm, body: { action: 'REJECTED', notes: 'Checked in from 19 km away' } });
  check('RM rejects with a note', r.status === 200, msg(r));
  const gnote = await req('GET', '/staff/notifications', { token: geeta });
  check('staff told of the rejection', list(gnote).some((n) => /Shift rejected/.test(n.title) && /19 km/.test(n.body ?? n.message ?? '')), list(gnote).slice(0, 3).map((n) => n.title).join(' | '));

  // 8. A normal check-in at the house is approved at once.
  r = await multipart('/staff/attendance/check-in', sunita, { latitude: HOME.lat, longitude: HOME.lng });
  check('at-home check-in APPROVED', r.body?.review === 'APPROVED' && r.body?.hold_reason === null, `${r.status} ${msg(r)} ${r.body?.review}`);
  r = await multipart('/staff/attendance/check-out', sunita, { latitude: HOME.lat, longitude: HOME.lng }, false);
  check('at-home check-out stays APPROVED', r.body?.review === 'APPROVED', `${r.status} ${r.body?.review}`);

  // 8b. WP2.2: check in again at the same house = a second visit; the patient photo is not asked again.
  r = await multipart('/staff/attendance/check-in', sunita, { latitude: HOME.lat, longitude: HOME.lng });
  check('second visit of the day', r.body?.visit_number >= 2 && r.body?.ask_patient_photo === false && r.body?.patient_checkin_task_id === null, `visit ${r.body?.visit_number} ask ${r.body?.ask_patient_photo}`);
  const sunShift = r.body?.attendanceId;
  r = await multipart('/staff/attendance/check-out', sunita, { latitude: HOME.lat, longitude: HOME.lng }, false);
  check('check-out lists the visits', Array.isArray(r.body?.visits) && r.body.visits.length >= 2 && r.body.visits.every((v) => v.out), JSON.stringify(r.body?.visits)?.slice(0, 200));
  const hist = await req('GET', '/staff/attendance/history', { token: sunita });
  const today = (hist.body?.history ?? []).find((h) => h.visits?.length >= 2);
  const sum = today ? Math.round(today.visits.reduce((t, v) => t + (Date.parse(v.check_out) - Date.parse(v.check_in)), 0) / 60_000) : null;
  check('history: worked minutes = the visits added up', today && today.worked_minutes === sum, JSON.stringify(today && { v: today.visits.length, w: today.worked_minutes, sum }));
  if (process.env.PSQL) {
    // The report's case (R3): 20:44–20:50 and 22:00–22:53 → 59 minutes, not 2 h 09 m.
    const { execFileSync } = require('child_process');
    const visits = JSON.stringify([{ in: '2026-12-22T20:44:00+05:30', out: '2026-12-22T20:50:00+05:30' }, { in: '2026-12-22T22:00:00+05:30', out: '2026-12-22T22:53:00+05:30' }]);
    const sql = `update shift_logs set status='PENDING', check_in_at='2026-12-22T20:44:00+05:30', check_out_at='2026-12-22T22:53:00+05:30', metadata = metadata || jsonb_build_object('visits', '${visits}'::jsonb) where id='${sunShift}'`;
    execFileSync(process.env.PSQL, ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-c', sql], { env: { ...process.env, PGPASSWORD: 'qafix' } });
    r = await req('PATCH', `/rm/shifts/${sunShift}/review`, { token: rm, body: { action: 'APPROVED' } });
    check('RM approves the R3 day', r.status === 200, msg(r));
    const out = execFileSync(process.env.PSQL, ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-tAc', `select hours_worked from staff_daily_attendance a join shift_logs s on s.staff_id=a.staff_id and s.placement_id=a.placement_id and s.shift_date=a.attendance_date where s.id='${sunShift}'`], { env: { ...process.env, PGPASSWORD: 'qafix' } }).toString().trim();
    check('R3 day billed 1.0 h (59 min), not 2.1 h', out === '1.0' || out === '1', out);
  }

  // 9. Family cannot use the RM list.
  const fam = await otpLogin('9600000101').catch(() => null);
  if (fam) { r = await req('GET', '/rm/shifts?status=HELD', { token: fam }); check('family on RM list → 403', r.status === 403, String(r.status)); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
