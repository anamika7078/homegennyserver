// QA-fix suite, part 2: one check per QA-report problem that the server can show
// (QA_FIX_PLAN.md WP0.3). Each check names its report row (R..) and work package.
// FAIL means the problem is still there; each phase turns its checks green.
//
// QA accounts only. QA_BASE picks the server (default: the Level 1 local copy).
// Checks that create data (bookings, check-ins) run on the local copy by default;
// on homegenny.com they run only with QA_WRITE=1, and they clean up after themselves.
const fs = require('fs');
const path = require('path');
const { req, otpLogin } = require('./_qafix_lib.js');

const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const LOCAL = /localhost|127\.0\.0\.1/.test(BASE);
const WRITE = LOCAL || process.env.QA_WRITE === '1';
const istDate = (addDays = 0) => new Date(Date.now() + 5.5 * 3600e3 + addDays * 86400e3).toISOString().slice(0, 10);

// QA accounts from the report's testing.
const QA = {
  emuFamily: '9600000101', // QA Emu Family (Geeta's family)
  hourlyFamily: '9600000601', // QA Hourly family
  rm: '9800000002', // RM Pooja (office, website only)
};

const results = [];
async function check(r, wp, name, fn, { writes = false } = {}) {
  if (writes && !WRITE) {
    results.push({ r, wp, name, result: 'SKIP', note: 'creates data: set QA_WRITE=1 to run on this server' });
    console.log(`SKIP ${r} [${wp}] ${name}`);
    return;
  }
  let pass = false;
  let note = '';
  try {
    const out = await fn();
    pass = !!out.pass;
    note = out.note || '';
  } catch (e) {
    note = 'error: ' + (e.message || String(e));
  }
  results.push({ r, wp, name, result: pass ? 'PASS' : 'FAIL', note: note.slice(0, 300) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${r} [${wp}] ${name}${note ? ' — ' + note.slice(0, 160) : ''}`);
}
const msgOf = (r) => {
  let m = r.raw?.message;
  if (m && typeof m === 'object') m = m.message ?? m;
  if (Array.isArray(m)) m = m.join('; ');
  return typeof m === 'string' ? m : JSON.stringify(m ?? r.raw ?? '').slice(0, 200);
};

(async () => {
  console.log(`QA-fix report checks against ${BASE} (writes ${WRITE ? 'on' : 'off'})\n`);
  const family = await otpLogin(QA.emuFamily);
  const hourly = await otpLogin(QA.hourlyFamily);
  const created = []; // staff requests to cancel at the end

  // ---------- P0 ----------
  await check('R43', 'WP0.2 / WP1.11', 'App version answer carries the feature switches and a real minimum', async () => {
    const r = await req('GET', '/app/version?platform=android&version=1');
    const ok = r.status === 200 && r.body && typeof r.body.features === 'object' && 'updateAvailable' in r.body;
    return { pass: ok, note: ok ? `status ${r.body.status}` : `got ${JSON.stringify(r.body).slice(0, 120)}` };
  });

  // ---------- P1 ----------
  await check('R10', 'WP1.8', 'One-time cook visit of 90 minutes is accepted', async () => {
    const r = await req('POST', '/client/staff-requests', {
      token: hourly,
      body: {
        address: '12 Test Road, Hauz Khas', lat: 28.5592, lng: 77.2066, language: 'Hindi', series: 'CK',
        visit_type: 'ONE_TIME', duration_min: 90, start_date: istDate(2), start_time: '18:00',
        requirements: { diet_type: 'veg', family_size: 2, meals_per_day: ['dinner'] },
        menu: { dishes: ['Dal tadka', 'Jeera rice'] }, notes: 'QA-fix suite R10',
      },
    });
    if (r.body?.id) created.push([hourly, r.body.id]);
    return { pass: r.status === 201, note: `${r.status} ${r.status === 201 ? '' : msgOf(r)}` };
  }, { writes: true });

  await check('R10', 'WP1.8', 'One-time visit without a length gets a plain message, not a field name', async () => {
    const r = await req('POST', '/client/staff-requests', {
      token: hourly,
      body: {
        address: '12 Test Road, Hauz Khas', lat: 28.5592, lng: 77.2066, series: 'CK', visit_type: 'ONE_TIME',
        start_date: istDate(2), start_time: '18:00', requirements: { diet_type: 'veg', family_size: 2, meals_per_day: ['dinner'] },
        menu: { dishes: ['Dal tadka'] },
      },
    });
    if (r.body?.id) created.push([hourly, r.body.id]);
    const m = msgOf(r);
    return { pass: r.status === 400 && !/duration_min|_/.test(m), note: `${r.status} "${m}"` };
  }, { writes: true });

  await check('R23', 'WP1.8', 'Caretaker booking with patient details only (care needs optional, D15)', async () => {
    const r = await req('POST', '/client/staff-requests', {
      token: hourly,
      body: {
        address: '12 Test Road, Hauz Khas', lat: 28.5592, lng: 77.2066, language: 'Hindi', series: 'UC',
        visit_type: 'REGULAR', placement_type: 'TEMPORARY', shift_hours: 2, start_date: istDate(2), start_time: '10:00',
        requirements: { patient_age: 80, patient_gender: 'FEMALE', mobility: 'ASSISTED' },
        care_needs: { patient: { name: 'QA Dadi', age: 80, gender: 'FEMALE', mobility: 'ASSISTED' } },
        notes: 'QA-fix suite R23',
      },
    });
    if (r.body?.id) created.push([hourly, r.body.id]);
    return { pass: r.status === 201, note: `${r.status} ${r.status === 201 ? '' : msgOf(r)}` };
  }, { writes: true });

  await check('R11', 'WP1.9', 'Replace staff answers without a server error', async () => {
    const r = await req('GET', '/client/replacements', { token: family });
    return { pass: r.status < 500, note: `${r.status}` };
  });

  await check('R11', 'WP1.9', 'RM sees families\' replacement requests', async () => {
    const rm = (await req('POST', '/auth/login', { body: { phone: QA.rm, password: 'hg' } })).body?.access_token;
    const r = await req('GET', '/rm/replacements', { token: rm });
    const fam = await req('GET', '/rm/replacements', { token: family });
    return { pass: r.status === 200 && Array.isArray(r.body?.items) && fam.status === 403, note: `rm ${r.status}, family ${fam.status}` };
  });

  await check('R42', 'WP1.12', 'Account deletion request route exists', async () => {
    const r = await req('GET', '/me/account-deletion', { token: hourly });
    return { pass: r.status === 200, note: `${r.status}` };
  });

  await check('R42', 'WP1.12', 'Family can ask for deletion and withdraw it again', async () => {
    const a = await req('POST', '/me/account-deletion', { token: hourly, body: { reason: 'QA-fix suite R42 (withdrawn at once)' } });
    const again = await req('POST', '/me/account-deletion', { token: hourly, body: {} });
    const c = await req('DELETE', '/me/account-deletion', { token: hourly });
    const same = a.body?.request?.id && a.body.request.id === again.body?.request?.id;
    const pass = a.status === 201 && a.body?.request?.status === 'PENDING' && same && c.status === 200 && c.body?.request?.status === 'CANCELLED';
    return { pass, note: `ask ${a.status} ${a.body?.request?.status}, again same=${!!same}, withdraw ${c.status} ${c.body?.request?.status}` };
  }, { writes: true });

  await check('R42', 'WP1.12', 'Website deletion form needs a valid OTP', async () => {
    const r = await req('POST', '/account-deletion/request', { body: { phone: QA.hourlyFamily, otp: '000000' } });
    return { pass: r.status === 400 || r.status === 401, note: `${r.status} "${msgOf(r)}"` };
  });

  await check('R12', 'WP1.10', 'Office login from the app is refused with a website message', async () => {
    const r = await req('POST', '/auth/login', { body: { phone: QA.rm, password: 'hg' }, headers: { 'X-HG-Client': 'mobile-app' } });
    const m = msgOf(r);
    return { pass: r.status === 403 && /website/i.test(m), note: `${r.status} "${m}"` };
  });

  await check('R12', 'WP1.10', 'Office login on the website still works', async () => {
    const r = await req('POST', '/auth/login', { body: { phone: QA.rm, password: 'hg' } });
    return { pass: r.status === 201 && !!(r.body?.access_token || r.body?.accessToken), note: `${r.status}` };
  });

  await check('R9', 'WP1.7', 'Agreements list accepts staff_id', async () => {
    const rm = (await req('POST', '/auth/login', { body: { phone: QA.rm, password: 'hg' } })).body?.access_token;
    const all = await req('GET', '/agreements', { token: rm });
    const rows = Array.isArray(all.body) ? all.body : [];
    const sid = rows.find((x) => x.staff_id)?.staff_id;
    if (!sid) return { pass: false, note: `no agreement to filter on (${all.status}, ${rows.length} rows)` };
    const one = await req('GET', `/agreements?staff_id=${sid}`, { token: rm });
    const got = Array.isArray(one.body) ? one.body : [];
    return { pass: one.status === 200 && got.length > 0 && got.every((x) => x.staff_id === sid) && got.length <= rows.length, note: `${rows.length} in branch, ${got.length} for one staff` };
  });

  // ---------- P3 ----------
  await check('R33', 'WP3.10', 'Server function list is not public', async () => {
    const res = await fetch(BASE.replace(/\/api\/v1\/?$/, '') + '/api/docs-json');
    return { pass: res.status === 404 || res.status === 401, note: `${res.status}` };
  });

  await check('R63', 'WP3.10', 'Malformed id gets 400, not a server error', async () => {
    const r = await req('GET', '/care/placements/not-a-uuid/plan', { token: family });
    return { pass: r.status === 400, note: `${r.status}` };
  });

  // ---------- clean up what this run created ----------
  for (const [token, id] of created) {
    const r = await req('POST', `/client/staff-requests/${id}/cancel`, { token, body: { reason: 'QA-fix suite clean-up' } });
    console.log(`  cleanup: cancelled request ${id.slice(0, 8)} -> ${r.status}`);
  }

  const n = (k) => results.filter((x) => x.result === k).length;
  console.log(`\nTOTAL ${results.length}  PASS ${n('PASS')}  FAIL ${n('FAIL')}  SKIP ${n('SKIP')}`);
  fs.writeFileSync(path.join(__dirname, '_qafix_report_results.json'), JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2));
})().catch((e) => {
  console.error('suite stopped:', e.message);
  process.exit(1);
});
