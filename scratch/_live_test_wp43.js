// WP4.3 — family screens match reality (server side). Local copy only, QA data:
// Rekha (9600000201) is checked in at QA LiveIn Family (9600000602).
//   node scratch/_live_test_wp43.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');

const REKHA = '3c87c1b9-4677-4b04-adf1-aa4b69884fb3';
const LIVEIN = 'ff879d18-c520-47ee-8f45-240c01d31de3';
const PLACEMENT = '9c8ed895-ba64-4018-b0d8-486bcd8d0ad4';
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const psql = (sql) => execFileSync('C:/Program Files/PostgreSQL/17/bin/psql.exe',
  ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-tAc', sql], { env: { ...process.env, PGPASSWORD: 'qafix' } }).toString().trim();

(async () => {
  const since = psql('select now()');
  const rekha = await otpLogin('9600000201');
  const family = await otpLogin('9600000602');

  // 1. A point 1,270 km away two minutes after one at home is a GPS jump.
  const t0 = new Date(Date.now() - 5 * 60_000).toISOString();
  const t1 = new Date(Date.now() - 2 * 60_000).toISOString();
  let r = await req('POST', '/staff/attendance/location', { token: rekha, body: { points: [
    { latitude: 28.5593, longitude: 77.2067, accuracy: 12, battery: 55, recorded_at: t0 },
    { latitude: 40.0, longitude: 77.2, accuracy: 12, battery: 54, recorded_at: t1 },
  ] } });
  check('Impossible jump dropped, home point kept', r.status < 300 && r.body?.accepted === 1 && r.body?.dropped === 1, `${r.status} ${JSON.stringify(r.body)}`);

  r = await req('GET', `/client/staff/${REKHA}/location`, { token: family });
  check('Family map shows the phone battery', r.body?.last?.battery_pct === 55, `${r.status} ${JSON.stringify(r.body?.last)}`);
  check('Family map trail has no jump or Arctic point, and keeps the real ones', (r.body?.trail ?? []).length >= 1 && (r.body?.trail ?? []).every((p) => p.lat < 35 && p.lat > 6), `${(r.body?.trail ?? []).length} points`);

  // 2. A home pin outside India is not used, and the RM is told.
  const [lat, lng] = psql(`select lat || ',' || lng from finance_customers where id='${LIVEIN}'`).split(',');
  psql(`update finance_customers set lat=51.5, lng=-0.12 where id='${LIVEIN}'`);
  psql(`update placements set metadata = metadata - 'home_pin_flagged' where id='${PLACEMENT}'`);
  try {
    r = await req('GET', `/client/staff/${REKHA}/location`, { token: family });
    check('A London home pin is not used for distance', r.body?.home === null, JSON.stringify(r.body?.home));
    const rmNote = psql(`select body from notifications where template='HOME_PIN_INVALID' and created_at >= '${since}' order by created_at desc limit 1`);
    check('The RM is told to fix the home pin', /QA LiveIn Family/.test(rmNote), rmNote);
  } finally {
    psql(`update finance_customers set lat=${lat}, lng=${lng} where id='${LIVEIN}'`);
  }

  // 3. Attendance history says LATE for a late check-in.
  r = await req('GET', `/client/attendance/history?staff_id=${REKHA}`, { token: family });
  const hist = r.body?.history ?? [];
  const bad = hist.filter((h) => (h.status === 'LATE') !== (h.late_by_min != null && h.late_by_min > 15));
  check(`History marks late arrivals (${hist.filter((h) => h.status === 'LATE').length} late of ${hist.length})`, r.status === 200 && bad.length === 0, JSON.stringify(bad[0]));

  // 4. Care history uses the same score as the score table.
  const scored = psql(`select score_date::text || '=' || coalesce(round(score)::text,'') from care_daily_scores where placement_id='${PLACEMENT}' and score is not null order by score_date desc limit 1`);
  if (scored) {
    const [day, sc] = scored.split('=');
    r = await req('GET', `/care/placements/${PLACEMENT}/history?from=${day}&to=${day}`, { token: family });
    const d = (r.body?.days ?? [])[0];
    check(`History and Daily care agree on ${day} (${sc}%)`, d && String(d.adherence_pct) === sc, `${r.status} ${JSON.stringify(d)}`);
  } else console.log('  (no scored day for this placement; score check skipped)');

  // 5. The monthly report counts tasks and photos.
  const res = await fetch(`${BASE}/care/placements/${PLACEMENT}/report`, { headers: { Authorization: `Bearer ${family}` } });
  const file = path.join(os.tmpdir(), 'wp43_report.pdf');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const text = execFileSync('python', ['-c', 'import sys,pypdf;print("".join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', file]).toString();
  check('Monthly report has the task counts and photos', /Tasks this month/.test(text) && /Photos taken/.test(text) && /Flagged/.test(text), `${res.status}`);
  check('Monthly report names the service type in words', /Unskilled Caretaker|Skilled Caretaker/.test(text));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
