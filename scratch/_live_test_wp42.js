// WP4.2 — booking checks the server repeats (the app checks first).
// Local copy only, QA family 9600000601. Requests made here are cancelled at the end.
//   node scratch/_live_test_wp42.js
const { req, msg, otpLogin } = require('./_qafix_lib');
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const ist = (d) => new Date(Date.now() + 330 * 60_000 + d * 86400e3).toISOString().slice(0, 10);
const base = { start_date: ist(2), start_time: '18:00', address: '12 Test Lane, New Delhi 110001', gender_pref: 'ANY', headcount: 1 };
const care = { patient_age: 70, mobility: 'WALKING', conditions: [] };

(async () => {
  const fam = await otpLogin('9600000601');
  const made = [];

  let r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'CK', visit_type: 'REGULAR', placement_type: 'PERMANENT', shift_hours: 3,
    requirements: { diet_type: 'VEG', family_size: 999, meals_per_day: ['DINNER'] } } });
  check('999 people for a cook is refused', r.status === 400 && /up to 30/.test(msg(r)), `${r.status} ${msg(r)}`);

  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'PERMANENT', shift_hours: 3,
    requirements: { ...care, patient_age: 130 } } });
  check('Patient age 130 is refused', r.status === 400 && /between 0 and 120/.test(msg(r)), `${r.status} ${msg(r)}`);

  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'PERMANENT', shift_hours: 3,
    requirements: care, care_needs: { activities: [{ type: 'WALK', title: 'Morning walk', times: ['08:00'] }] } } });
  check('08:00 walk on a 6–9 pm booking is refused', r.status === 400 && /outside the staff's hours \(18:00–21:00\)/.test(msg(r)), `${r.status} ${msg(r)}`);

  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'PERMANENT', shift_hours: 3,
    requirements: care, care_needs: { activities: [{ type: 'WALK', title: 'Evening walk', times: ['19:30'] }] } } });
  check('19:30 walk inside the shift is accepted', r.status < 300, `${r.status} ${msg(r)}`);
  if (r.body?.id) made.push(r.body.id);

  // The app on phones today has no end date field, so the server still takes it (the new app always sends one).
  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'TEMPORARY', shift_hours: 3, requirements: care } });
  check('Hourly staff without an end date still works for the old app', r.status < 300, `${r.status} ${msg(r)}`);
  if (r.body?.id) made.push(r.body.id);

  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'TEMPORARY', shift_hours: 3, end_date: ist(1), requirements: care } });
  check('End date before start is refused', r.status === 400 && /before the start/.test(msg(r)), `${r.status} ${msg(r)}`);

  r = await req('POST', '/client/staff-requests', { token: fam, body: { ...base, series: 'UC', visit_type: 'REGULAR', placement_type: 'TEMPORARY', shift_hours: 3, end_date: ist(30), requirements: { ...care, allergies: ['Penicillin'] } } });
  const reqH = r.body;
  check('Hourly staff with an end date is accepted and keeps it', r.status < 300 && reqH?.requirements?.end_date === ist(30), `${r.status} ${JSON.stringify(reqH?.requirements)}`);
  check('Allergies travel with a care request', (reqH?.requirements?.allergies ?? []).includes('Penicillin'));
  if (reqH?.id) made.push(reqH.id);

  for (const id of made) await req('POST', `/client/staff-requests/${id}/cancel`, { token: fam, body: { reason: 'WP4.2 test clean-up' } });
  console.log(`  (cancelled ${made.length} test request(s))`);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
