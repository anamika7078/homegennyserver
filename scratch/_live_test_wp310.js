// WP3.10: sessions and server hygiene. Run against a backend started with SWAGGER_ENABLED=false.
const { req, msg, pwLogin } = require('./_qafix_lib');
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const ROOT = BASE.replace(/\/api\/v1$/, '');
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
async function appLogin(phone) {
  const h = { 'X-HG-Client': 'mobile-app', 'User-Agent': 'Dart/3.5 (dart:io)' };
  await req('POST', '/auth/otp/send', { body: { phone }, headers: h });
  const r = await req('POST', '/auth/otp/verify', { body: { phone, otp: '123456' }, headers: h });
  return r.body?.access_token ?? r.body?.accessToken;
}
(async () => {
  let r = await fetch(`${ROOT}/api/docs`); check('/api/docs is off', r.status === 404, String(r.status));
  r = await fetch(`${ROOT}/api/docs-json`); check('/api/docs-json is off', r.status === 404, String(r.status));
  r = await fetch(`${BASE}/health`, { headers: { Origin: 'https://evil.example' } });
  check('CORS: a foreign site gets no allow-origin', !r.headers.get('access-control-allow-origin'), String(r.headers.get('access-control-allow-origin')));
  r = await fetch(`${BASE}/health`, { headers: { Origin: 'https://homegenny.com' } });
  check('CORS: homegenny.com is allowed', r.headers.get('access-control-allow-origin') === 'https://homegenny.com', String(r.headers.get('access-control-allow-origin')));
  const rm = await pwLogin('9800000002');
  r = await req('GET', '/care/placements/not-a-uuid/plan', { token: rm });
  check('a malformed id → 400, not 500', r.status === 400, `${r.status} ${msg(r)}`);
  const first = await appLogin('9600000501');
  r = await req('GET', '/staff/dashboard', { token: first });
  check('first phone session works', r.status === 200, String(r.status));
  const second = await appLogin('9600000501');
  r = await req('GET', '/staff/dashboard', { token: first });
  check('after a login on another phone, the first phone is signed out', r.status === 401, `${r.status} ${msg(r)}`);
  r = await req('GET', '/staff/dashboard', { token: second });
  check('the new phone works', r.status === 200, String(r.status));
  const web1 = await pwLogin('9800000002');
  r = await req('GET', '/rm/dashboard', { token: rm });
  check('a website login does not end another website session', r.status === 200, String(r.status));
  void web1;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
