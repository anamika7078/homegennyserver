// WP4.6 — a check-in made with no signal reaches the server later with its
// own time and a "sent late" mark for the RM. Local copy only, QA staff Geeta
// (9600000501, not checked in today). Checks her out again at the end.
//   node scratch/_live_test_wp46.js
const { execFileSync } = require('child_process');
const { req, msg, otpLogin } = require('./_qafix_lib');
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const psql = (sql) => execFileSync('C:/Program Files/PostgreSQL/17/bin/psql.exe',
  ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-tAc', sql], { env: { ...process.env, PGPASSWORD: 'qafix' } }).toString().trim();
const home = { latitude: 28.5592, longitude: 77.2066 };

(async () => {
  const since = psql('select now()');
  const geeta = await otpLogin('9600000501');

  let r = await req('POST', '/staff/attendance/check-in', { token: geeta, body: { ...home, recorded_at: new Date(Date.now() + 10 * 60_000).toISOString() } });
  check('A phone clock 10 min ahead is refused', r.status === 400 && /clock is ahead/.test(msg(r)), `${r.status} ${msg(r)}`);

  r = await req('POST', '/staff/attendance/check-in', { token: geeta, body: { ...home, recorded_at: new Date(Date.now() - 13 * 3600e3).toISOString() } });
  check('An offline check-in 13 hours old is refused', r.status === 400 && /too old/.test(msg(r)), `${r.status} ${msg(r)}`);

  const madeAt = new Date(Date.now() - 30 * 60_000);
  r = await req('POST', '/staff/attendance/check-in', { token: geeta, body: { ...home, recorded_at: madeAt.toISOString() } });
  check('An offline check-in from 30 min ago is taken', r.status < 300, `${r.status} ${msg(r)}`);
  check('It keeps the time it was made', Math.abs(Date.parse(r.body?.timestamp) - madeAt.getTime()) < 2000, `${r.body?.timestamp} vs ${madeAt.toISOString()}`);
  check('It waits for the RM, marked as sent late', r.body?.review === 'PENDING' && r.body?.hold_reason === 'LATE_SYNC', `${r.body?.review} ${r.body?.hold_reason}`);
  check('The staff member is told plainly', /without signal/.test(r.body?.review_message ?? ''), r.body?.review_message);

  const note = psql(`select body from notifications where template='STAFF_CHECKIN_LATE_SYNC' and created_at >= '${since}' order by created_at desc limit 1`);
  check('The RM is told it was sent late', /with no signal; it reached us at/.test(note), note);

  const visit = psql(`select metadata->'visits'->0->>'in_hold' || ' ' || coalesce(metadata->'visits'->0->>'in_synced_at','') from shift_logs where id='${r.body?.attendanceId}'`);
  check('The shift records the late sync', /^LATE_SYNC \d{4}-/.test(visit), visit);

  r = await req('POST', '/staff/attendance/check-out', { token: geeta, body: home });
  console.log(`  (checked Geeta out again: ${r.status})`);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
