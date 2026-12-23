// WP4.4 — staff screens (server side). Local copy only, QA staff Rekha (9600000201).
//   node scratch/_live_test_wp44.js
const { req, msg, otpLogin } = require('./_qafix_lib');
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const PLACEMENT = '9c8ed895-ba64-4018-b0d8-486bcd8d0ad4';

(async () => {
  const rekha = await otpLogin('9600000201');

  let r = await req('GET', '/staff/attendance/history', { token: rekha });
  const h = r.body?.history ?? [];
  check('Attendance history names the house', h.length > 0 && h.every((x) => !x.placement_id || x.house), JSON.stringify(h[0] && { date: h[0].date, house: h[0].house }));

  r = await req('GET', '/staff/video-certification', { token: rekha });
  check('Video certification says how many were submitted', r.status === 200 && typeof r.body?.submitted === 'number', JSON.stringify({ submitted: r.body?.submitted, approved: r.body?.approved }));
  const rej = (r.body?.submissions ?? []).find((s) => s.reviewStatus === 'REJECTED');
  if (rej) check('A rejected video carries the trainer note field', 'reviewNote' in rej, JSON.stringify(rej));
  else console.log('  (no rejected video for this staff member; note field not checked)');

  r = await req('PUT', '/staff/care/daily-report', { token: rekha, body: { placement_id: PLACEMENT, fluid_intake_ml: -200 } });
  check('Negative water in the daily report is refused', r.status === 400 && /between 0 and 10,000/.test(msg(r)), `${r.status} ${msg(r)}`);
  r = await req('PUT', '/staff/care/daily-report', { token: rekha, body: { placement_id: PLACEMENT, fluid_intake_ml: 99999 } });
  check('Impossible water amount is refused', r.status === 400, `${r.status} ${msg(r)}`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
