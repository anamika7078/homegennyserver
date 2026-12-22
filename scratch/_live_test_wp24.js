// WP2.4 live check: impossible readings refused (no alert), plan ranges and medicine dates,
// and care entries only while checked in. Local copy only.
//   node scratch/_live_test_wp24.js <spo2TaskId> <tempTaskId>
// QA: Nurse Sunita 9600000203 (placement 907d753d…), RM 9800000002.
// Needs app.features.care_needs_checkin = true and checkin_selfie = false on the server under test.
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');
const [SPO2, TEMP] = process.argv.slice(2);
const PID = '907d753d-2fea-480e-9db3-a948489547d4';
const HOME = { latitude: 28.5592, longitude: 77.2066 };
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const list = (x) => (Array.isArray(x.body) ? x.body : x.body?.items ?? x.body?.notifications ?? []);

(async () => {
  const staff = await otpLogin('9600000203');
  const rm = await pwLogin('9800000002');
  const done = (id, value) => req('POST', `/staff/care/tasks/${id}/done`, { token: staff, body: { value } });

  // Off duty: nothing can be recorded.
  await req('POST', '/staff/attendance/check-out', { token: staff, body: HOME });
  let r = await done(SPO2, { value: 97 });
  check('off duty: reading refused', r.status === 400 && /Check in at the house first/.test(msg(r)), `${r.status} ${msg(r)}`);
  r = await req('POST', '/staff/care/meals', { token: staff, body: { placement_id: PID, meal: 'LUNCH', dishes: ['Dal'] } });
  console.log('  (meal log off duty:', r.status, msg(r).slice(0, 90), ')');

  // On duty.
  r = await req('POST', '/staff/attendance/check-in', { token: staff, body: HOME });
  check('check in at the house', r.status === 201, msg(r).slice(0, 80));

  const before = (await req('GET', '/notifications/in-app?limit=50', { token: rm })).body;
  r = await done(SPO2, { value: 150 });
  check('SpO2 150 % refused', r.status === 400 && /between 50 and 100 %/.test(msg(r)), msg(r));
  r = await done(TEMP, { value: 38 });
  check('temperature 38 refused, °F/°C explained', r.status === 400 && /86 and 113 °F/.test(msg(r)) && /°C/.test(msg(r)), msg(r));
  r = await done(TEMP, { value: 120 });
  check('temperature 120 °F refused', r.status === 400, msg(r));
  const after = (await req('GET', '/notifications/in-app?limit=50', { token: rm })).body;
  const fresh = list({ body: after }).filter((n) => !list({ body: before }).some((b) => b.id === n.id));
  check('no alarm for refused readings', !fresh.some((n) => /vital|reading|SpO2|Temperature/i.test(`${n.title} ${n.body}`)), fresh.map((n) => n.title).join(' | '));

  r = await done(SPO2, { value: 97 });
  check('normal SpO2 97 % saved', r.status === 201 && r.body?.status === 'DONE', `${r.status} ${msg(r).slice(0, 120)}`);
  r = await done(TEMP, { value: 98.4 });
  check('normal temperature 98.4 °F saved', r.status === 201 && r.body?.status === 'DONE', `${r.status} ${msg(r).slice(0, 120)}`);

  // Plan limits (refused before anything is saved).
  r = await req('PUT', `/care/placements/${PID}/plan`, { token: rm, body: { vitals: [{ type: 'SPO2', times: ['08:00'], min: 40, max: 100 }] } });
  check('plan SpO2 range 40–100 refused', r.status === 400 && /within 50–100/.test(msg(r)), msg(r));
  r = await req('PUT', `/care/placements/${PID}/plan`, { token: rm, body: { vitals: [{ type: 'BP', times: ['08:00'], systolic_min: 90, systolic_max: 300 }] } });
  check('plan BP range up to 300 refused', r.status === 400 && /Blood pressure safe range/.test(msg(r)), msg(r));
  r = await req('PUT', `/care/placements/${PID}/plan`, {
    token: rm,
    body: { medications: [{ name: 'Testamol', dose: '1', route: 'ORAL', food_relation: 'ANY', times: ['08:00'], start_date: '2026-12-25', end_date: '2026-12-20' }] },
  });
  check('medicine ending before it starts: readable message', r.status === 400 && /Testamol: the last day \(2026-12-20\) is before the first day \(2026-12-25\)/.test(msg(r)), msg(r));

  // Back off duty.
  await req('POST', '/staff/attendance/check-out', { token: staff, body: HOME });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
