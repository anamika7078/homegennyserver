// QA-fix API suite (auth, roles, IDOR, validation, duplicates, timings), from the QA report's testing.
// Uses only QA accounts. Writes results to _qafix_api_results.json.
const fs = require('fs');
const path = require('path');
const { req, otpLogin, pwLogin } = require('./_qafix_lib.js');
const ROOT = (process.env.QA_BASE || 'http://localhost:3101/api/v1').replace(/\/api\/v1\/?$/, '');

const IDS = {
  geetaStaff: '96454857-20f7-4b68-8ac8-68ae688dd2da',
  geetaPlacement: 'ad236205-df59-4ff4-b5d2-c7a94ad5382c', // belongs to QA Emu Family
  emuClientCustomer: '8e9316e3-e417-45da-8240-cab80a153c0a',
  testFamilyCustomer: '84f545d2-99ab-447c-93a6-7931281b5aea',
  emuRequest: '2416508c-4ce0-47e4-8718-669fe39845ad', // SR-2026-0013, QA Emu Family
};
const results = [];
async function t(group, name, method, p, opts, expect) {
  const t0 = Date.now();
  let r;
  try { r = await req(method, p, opts); } catch (e) { r = { status: 'ERR', raw: String(e) }; }
  const ms = Date.now() - t0;
  const okExp = Array.isArray(expect) ? expect.includes(r.status) : (typeof expect === 'function' ? expect(r) : r.status === expect);
  const m = r.raw?.message;
  const message = typeof m === 'string' ? m : JSON.stringify(m ?? r.raw ?? '').slice(0, 160);
  results.push({ group, name, method, path: p, expect: Array.isArray(expect) ? expect.join('/') : String(expect), status: r.status, pass: !!okExp, ms, message: (message || '').slice(0, 200), body: JSON.stringify(r.body ?? '').slice(0, 300) });
  console.log(`${okExp ? 'PASS' : 'FAIL'} [${group}] ${name} -> ${r.status} (${ms} ms) ${okExp ? '' : (message || '').slice(0, 120)}`);
  return r;
}
async function raw(group, name, url, init, expectFn) {
  const t0 = Date.now();
  let status, text = '', headers = {};
  try { const res = await fetch(url, init); status = res.status; headers = Object.fromEntries(res.headers.entries()); text = await res.text(); } catch (e) { status = 'ERR'; text = String(e); }
  const ms = Date.now() - t0;
  const pass = expectFn({ status, text, headers });
  results.push({ group, name, method: init?.method || 'GET', path: url.replace(ROOT, ''), expect: 'see note', status, pass, ms, message: text.slice(0, 200), body: '' });
  console.log(`${pass ? 'PASS' : 'FAIL'} [${group}] ${name} -> ${status} (${ms} ms) ${pass ? '' : text.slice(0, 120)}`);
  return { status, text, headers };
}

(async () => {
  // ---------- 1. No token ----------
  const protectedGets = ['/staff/profile', '/client/notifications', '/rm/staff-requests', '/agreements', '/placements', '/employees', '/payroll', '/finance-customers', `/care/placements/${IDS.geetaPlacement}/plan`, '/trainer/video-certifications', '/admin/users', '/staff/bank-account', '/documents', '/audit'];
  for (const p of protectedGets) await t('1 Auth', `No token GET ${p}`, 'GET', p, {}, [401, 404]);
  await t('1 Auth', 'Garbage token', 'GET', '/staff/profile', { token: 'abc.def.ghi' }, 401);
  // forged token: valid header/payload shape, wrong signature
  const fake = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ sub: IDS.geetaStaff, role: 'ADMIN', exp: 9999999999 })).toString('base64url') + '.c2lnbmF0dXJl';
  await t('1 Auth', 'Forged JWT (role ADMIN, bad signature)', 'GET', '/admin/users', { token: fake }, 401);
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ sub: IDS.geetaStaff, role: 'ADMIN', exp: 9999999999 })).toString('base64url') + '.';
  await t('1 Auth', 'alg=none JWT', 'GET', '/admin/users', { token: none }, 401);

  // ---------- 2. OTP abuse ----------
  await t('2 OTP', 'OTP send invalid phone "123"', 'POST', '/auth/otp/send', { body: { phone: '123' } }, [400, 422]);
  await t('2 OTP', 'OTP send letters', 'POST', '/auth/otp/send', { body: { phone: 'abcdefghij' } }, [400, 422]);
  await t('2 OTP', 'OTP send empty body', 'POST', '/auth/otp/send', { body: {} }, [400, 422]);
  await req('POST', '/auth/otp/send', { body: { phone: '9600000598' } });
  let lastWrong;
  for (let i = 1; i <= 6; i++) lastWrong = await t('2 OTP', `Wrong OTP attempt ${i} (9600000598)`, 'POST', '/auth/otp/verify', { body: { phone: '9600000598', otp: '000000' } }, [400, 401, 429]);
  await t('2 OTP', 'Correct OTP after 6 wrong attempts should be locked', 'POST', '/auth/otp/verify', { body: { phone: '9600000598', otp: '123456' } }, [400, 401, 429, 403]);
  await t('2 OTP', 'Office password login wrong password', 'POST', '/auth/login', { body: { phone: '9800000002', password: 'wrong' } }, [400, 401]);

  // ---------- logins ----------
  const staffNurse = await otpLogin('9600000203');
  const staffGeeta = await otpLogin('9600000501');
  const clientTF = await otpLogin('9600000101'); // QA Test Family
  const clientEmu = await otpLogin('9600000601'); // QA Emu Family
  const rm = await pwLogin('9800000002');

  // ---------- 3. Role checks ----------
  const staffForbidden = ['/rm/staff-requests', '/trainer/video-certifications', '/employees', '/payroll', '/admin/users', '/rm/care/alerts', '/finance-customers', '/audit', '/muster-rolls', '/rm/attendance/pending'];
  for (const p of staffForbidden) await t('3 Roles', `Staff token GET ${p}`, 'GET', p, { token: staffNurse }, [403, 404]);
  for (const p of ['/staff/profile', '/staff/bank-account', '/rm/staff-requests', '/employees', '/payroll']) await t('3 Roles', `Client token GET ${p}`, 'GET', p, { token: clientTF }, [403, 404]);
  await t('3 Roles', 'Client token POST RM shortlist', 'POST', `/rm/staff-requests/${IDS.emuRequest}/shortlist`, { token: clientTF, body: { staff_ids: [IDS.geetaStaff] } }, [403, 404]);
  await t('3 Roles', 'Staff token PUT trainer video review', 'PUT', '/trainer/video-certifications/00000000-0000-0000-0000-000000000000/review', { token: staffNurse, body: { status: 'APPROVED' } }, [403, 404]);
  await t('3 Roles', 'Staff token POST pipeline advance (self-promote)', 'POST', `/rm/pipeline/${IDS.geetaStaff}/advance`, { token: staffGeeta, body: { to_stage: 'S5_DEPLOY' } }, [403, 404]);

  // ---------- 4. IDOR (other family / other staff) ----------
  const base = `/care/placements/${IDS.geetaPlacement}`;
  for (const sub of ['plan', 'day', 'history', 'gallery', 'score', 'summary', 'audit', 'menu', 'meals', 'instructions', 'report']) {
    await t('4 IDOR', `Other family (QA Test Family) GET ${sub} of QA Emu Family placement`, 'GET', `${base}/${sub}`, { token: clientTF }, [403, 404]);
  }
  await t('4 IDOR', 'Other staff (Nurse) GET Geeta placement plan', 'GET', `${base}/plan`, { token: staffNurse }, [403, 404]);
  await t('4 IDOR', 'Other family PUT care plan on QA Emu Family placement', 'PUT', `${base}/plan`, { token: clientTF, body: { notes: 'IDOR test - should be refused' } }, [400, 403, 404]);
  await t('4 IDOR', 'Other family POST instruction to Geeta', 'POST', `${base}/instructions`, { token: clientTF, body: { text: 'IDOR test - should be refused', recurrence: 'ONCE' } }, [400, 403, 404]);
  await t('4 IDOR', 'Other family GET staff request SR-2026-0013', 'GET', `/client/staff-requests/${IDS.emuRequest}`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Other family select staff on SR-2026-0013', 'POST', `/client/staff-requests/${IDS.emuRequest}/select`, { token: clientTF, body: { staff_id: IDS.geetaStaff } }, [400, 403, 404]);
  const ag = await t('4 IDOR', 'Client GET /agreements?staffId=Geeta', 'GET', `/agreements?staffId=${IDS.geetaStaff}`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Staff Nurse GET /agreements (all)', 'GET', '/agreements', { token: staffNurse }, (r) => r.status === 403 || (Array.isArray(r.body?.agreements) ? r.body.agreements.length === 0 : Array.isArray(r.body) ? r.body.length === 0 : r.status >= 400));
  await t('4 IDOR', 'Staff Nurse GET /agreements?staffId=Geeta', 'GET', `/agreements?staffId=${IDS.geetaStaff}`, { token: staffNurse }, (r) => r.status === 403 || (Array.isArray(r.body?.agreements) ? r.body.agreements.length === 0 : r.status >= 400));
  await t('4 IDOR', 'Client GET /staff/:id of Geeta (admin route)', 'GET', `/staff/${IDS.geetaStaff}`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Client GET /placements/:id of other family', 'GET', `/placements/${IDS.geetaPlacement}`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Client GET /sow?client of other family', 'GET', `/sow?clientId=${IDS.emuClientCustomer}`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Other family GET Geeta profile', 'GET', `/client/staff/${IDS.geetaStaff}/profile`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Other family GET Geeta LIVE LOCATION', 'GET', `/client/staff/${IDS.geetaStaff}/location`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Other family GET Geeta photo', 'GET', `/client/staff/${IDS.geetaStaff}/photo`, { token: clientTF }, [403, 404]);
  await t('4 IDOR', 'Staff Nurse GET Geeta partial slip (finance route)', 'GET', `/finance/staff/${IDS.geetaStaff}/partial-slip`, { token: staffNurse }, [403, 404]);
  await t('4 IDOR', 'Staff Nurse GET Geeta ledger (finance route)', 'GET', `/finance/staff/${IDS.geetaStaff}/ledger`, { token: staffNurse }, [403, 404]);
  await t('4 IDOR', 'Staff GET /finance/advances (all advances)', 'GET', '/finance/advances', { token: staffNurse }, [403, 404]);
  await t('4 IDOR', 'Staff GET /loan/advance/list', 'GET', '/loan/advance/list', { token: staffNurse }, [403, 404]);
  await t('4 IDOR', 'Staff approve own advance (finance route)', 'POST', '/finance/advances/00000000-0000-0000-0000-000000000000/approve', { token: staffNurse, body: {} }, [403, 404]);
  await t('4 IDOR', 'Staff Nurse check-in to Geeta placement (not hers)', 'POST', '/staff/attendance/check-in', { token: staffNurse, body: { latitude: 28.5592, longitude: 77.2066, placement_id: IDS.geetaPlacement } }, [400, 403, 404]);

  // ---------- 5. Validation ----------
  await t('5 Validation', 'Advance negative amount', 'POST', '/me/advances', { token: staffNurse, body: { amount: -5000, reason: 'neg test', instalments: 1 } }, [400, 404, 422]);
  await t('5 Validation', 'Advance string amount', 'POST', '/me/advances', { token: staffNurse, body: { amount: 'abc', reason: 'x', instalments: 1 } }, [400, 404, 422]);
  await t('5 Validation', 'Bank account bad IFSC', 'PUT', '/staff/bank-account', { token: staffNurse, body: { account_holder: 'X', account_number: '1', bank_name: 'X', ifsc: 'BAD' } }, [400, 422]);
  await t('5 Validation', 'Check-in lat 999 / lng 999', 'POST', '/staff/attendance/check-in', { token: staffNurse, body: { latitude: 999, longitude: 999 } }, [400, 422]);
  await t('5 Validation', 'Check-in lat as string', 'POST', '/staff/attendance/check-in', { token: staffNurse, body: { latitude: 'north', longitude: 'east' } }, [400, 422]);
  await t('5 Validation', 'Client profile email invalid', 'PATCH', '/client/profile', { token: clientTF, body: { email: 'not-an-email' } }, [400, 404, 422]);
  await t('5 Validation', 'Staff request with no body', 'POST', '/client/staff-requests', { token: clientTF, body: {} }, [400, 422]);
  await t('5 Validation', 'Care plan medicine end before start (server)', 'PUT', `/care/placements/${IDS.geetaPlacement}/plan`, { token: clientEmu, body: { medications: [{ name: 'X', times: ['08:00'], start_date: '2026-12-21', end_date: '2026-12-01' }] } }, [400, 422]);
  await t('5 Validation', 'SQL-ish text in instruction (stored as text, no 500)', 'POST', `${base}/instructions`, { token: clientEmu, body: { text: "QA API test '); DROP TABLE users;--", recurrence: 'ONCE' } }, (r) => r.status !== 500);

  // ---------- 6. Duplicates / state ----------
  const ci1 = await t('6 State', 'Geeta check-in #1 at home (no selfie sent)', 'POST', '/staff/attendance/check-in', { token: staffGeeta, body: { latitude: 28.5592, longitude: 77.2066 } }, [200, 201]);
  await t('6 State', 'Geeta check-in #2 while open (should refuse)', 'POST', '/staff/attendance/check-in', { token: staffGeeta, body: { latitude: 28.5592, longitude: 77.2066 } }, [400, 409]);
  await t('6 State', 'Geeta check-out #1', 'POST', '/staff/attendance/check-out', { token: staffGeeta, body: { latitude: 28.5592, longitude: 77.2066 } }, [200, 201]);
  await t('6 State', 'Geeta check-out #2 with no open shift (should refuse)', 'POST', '/staff/attendance/check-out', { token: staffGeeta, body: { latitude: 28.5592, longitude: 77.2066 } }, [400, 404, 409]);
  await t('6 State', 'Old token after new login (single session)', 'GET', '/staff/profile', { token: staffNurse }, (r) => true);
  const nurse2 = await otpLogin('9600000203');
  await t('6 State', 'First token of Nurse after a second login is rejected', 'GET', '/staff/profile', { token: staffNurse }, 401);

  // ---------- 7. Missing tables / 500s ----------
  await t('7 Errors', 'Client replacement request', 'POST', '/client/replacements', { token: clientTF, body: { reason: 'QA API test' } }, (r) => r.status !== 500);
  await t('7 Errors', 'Client replacement status', 'GET', '/client/replacements', { token: clientTF }, (r) => r.status !== 500);
  await t('7 Errors', 'Non-existent UUID placement plan', 'GET', '/care/placements/00000000-0000-0000-0000-000000000000/plan', { token: clientTF }, [403, 404]);
  await t('7 Errors', 'Malformed UUID placement plan', 'GET', '/care/placements/not-a-uuid/plan', { token: clientTF }, [400, 403, 404]);

  // ---------- 8. Unauthenticated infra endpoints ----------
  for (const p of ['/api/queues', '/api/system-health', '/api/privacy', '/api/rm-portal', '/api/finance', '/api/compliance', '/api/pf', '/api/v1/health', '/api/v1/monitoring', '/api/v1/meta/series', '/api/docs', '/api/docs-json', '/api/v1/app/version', '/.env', '/api/.env', '/.git/config']) {
    await raw('8 Exposure', `Unauthenticated GET ${p}`, ROOT + p, {}, ({ status, text }) => status === 401 || status === 403 || status === 404 || (p.includes('health') || p.includes('app/version') || p.includes('meta')) ? true : !/password|secret|DATABASE_URL|stack|queue/i.test(text));
  }
  const h = await raw('8 Exposure', 'Security headers on API', ROOT + '/api/v1/health', {}, ({ headers }) => !!headers['strict-transport-security'] && !!headers['x-content-type-options']);
  results[results.length - 1].message = JSON.stringify({ hsts: h.headers['strict-transport-security'], xcto: h.headers['x-content-type-options'], xfo: h.headers['x-frame-options'], server: h.headers['server'], poweredBy: h.headers['x-powered-by'] });
  const c = await raw('8 Exposure', 'CORS from evil origin', ROOT + '/api/v1/health', { headers: { Origin: 'https://evil.example' } }, ({ headers }) => headers['access-control-allow-origin'] !== '*' && headers['access-control-allow-origin'] !== 'https://evil.example');
  results[results.length - 1].message = 'ACAO=' + c.headers['access-control-allow-origin'] + ' ACAC=' + c.headers['access-control-allow-credentials'];

  // ---------- 9. Timings of main app calls ----------
  for (const [label, p, tok] of [['Staff profile', '/staff/profile', nurse2], ['Staff placements', '/staff/placements', nurse2], ['Staff care today', '/staff/care/today', nurse2], ['Staff notifications', '/staff/notifications', nurse2], ['Staff attendance history', '/staff/attendance/history', nurse2], ['Client snapshot', '/client/snapshot', clientTF], ['Client notifications', '/client/notifications', clientTF], ['Client staff requests', '/client/staff-requests', clientTF], ['RM staff requests', '/rm/staff-requests', rm]]) {
    await t('9 Speed', label, 'GET', p, { token: tok }, (r) => r.status >= 200 && r.status < 300);
  }

  fs.writeFileSync(path.join(__dirname, '_qafix_api_results.json'), JSON.stringify(results, null, 2));
  const fails = results.filter((r) => !r.pass);
  console.log(`\nTOTAL ${results.length}  PASS ${results.length - fails.length}  FAIL ${fails.length}`);
})();
