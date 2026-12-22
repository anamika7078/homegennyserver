// Small HTTP helpers for the QA-fix suites (QA accounts only, OTP 123456).
const fs = require('fs');
const path = require('path');
// QA_BASE picks the server: the Level 1 local copy by default, homegenny.com when set.
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const STATE = path.join(__dirname, '_qafix_state.json');
const OTP = '123456';

async function req(method, p, { token, body, headers } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(headers || {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 8) { console.log('  (rate limited, waiting 15s)'); await new Promise((r) => setTimeout(r, 15000)); continue; }
    let json = null; try { json = await res.json(); } catch {}
    const data = json && typeof json === 'object' && 'success' in json && 'data' in json ? json.data : json;
    return { status: res.status, body: data, raw: json };
  }
}
const msg = (r) => { const m = r.raw?.message; return typeof m === 'string' ? m : (m?.message ?? JSON.stringify(r.raw)?.slice(0, 300)); };
const ok = (r) => r.status >= 200 && r.status < 300;
function must(label, r) {
  if (!ok(r)) { console.log(`✗ ${label}: ${r.status} ${msg(r)}`); throw new Error(label); }
  console.log(`✓ ${label}`);
  return r.body;
}
async function otpLogin(phone, role) {
  must(`otp send ${phone}`, await req('POST', '/auth/otp/send', { body: { phone } }));
  const r = await req('POST', '/auth/otp/verify', { body: { phone, otp: OTP, ...(role ? { role } : {}) } });
  const b = must(`otp verify ${phone}`, r);
  return b.access_token ?? b.accessToken;
}
async function pwLogin(phone, password = 'hg') {
  const r = await req('POST', '/auth/login', { body: { phone, password } });
  const b = must(`login ${phone}`, r);
  return b.access_token ?? b.accessToken;
}
const readState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {});
const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
module.exports = { req, msg, ok, must, otpLogin, pwLogin, readState, writeState };
