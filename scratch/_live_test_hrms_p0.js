/**
 * Live HTTP test for HRMS P0, Security foundation (HRMS_PLAN.md §7 P0, 2026-12-30).
 *
 *   [1] masking helper (unit, from dist)
 *   [2] Aadhaar masked for RM, full for HR + SENSITIVE_VIEW logged once; masked input never saved
 *   [3] Admin users list: no hashes / metadata; update ignores passwordHash + metadata
 *   [4] security policy: Admin only, validation, ADMIN locked, RM refused, audited, history
 *   [5] 2FA made mandatory for FINANCE: QR setup, code, re-setup refused once on, Admin reset (audited)
 *   [6] short session for HR: sessMax in the token, refresh wall, access-token wall
 *   [7] login history (Admin, filters) + my login history
 *   [8] eKYC uses the Aadhaar on file when the screen only has the mask
 *   [9] HR / RM marking refuses a DISPUTED day and a day on an approved invoice
 *  [10] enterprise payroll batch skips field staff (paid through their placement)
 *
 * Own fixtures, cleans up after itself, restores the security settings.
 *
 *   TEST_BASE=http://localhost:3101/api/v1 DATABASE_URL=... node scratch/_live_test_hrms_p0.js
 */
const path = require('path');
const { Client } = require('pg');
const { createHmac } = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createCustomer } = require('./_fixtures');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const RM_PHONE = '9800000002';
const ADMIN_PHONE = process.env.ADMIN_PHONE || '9800000003';
const HQ = '00000000-0000-0000-0000-000000000001';
const PW = 'hg';
const STRONG_PW = 'Hrms@P0test1';
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const want = (k) => !ONLY.length || ONLY.includes(String(k));

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 500) : ''}`); }
}

async function raw(method, p, { token, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 6) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue; }
    return res;
  }
}
async function req(method, p, opts = {}) {
  const res = await raw(method, p, opts);
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json?.data !== undefined && json?.success !== undefined ? json.data : json, raw: json };
}
const msg = (r) => String(r.raw?.message?.message ?? r.raw?.message ?? '');
const errCode = (r) => String(r.raw?.message?.error ?? r.raw?.error ?? '');
const ok2xx = (r) => r.status >= 200 && r.status < 300;

let logins = 0;
async function pace() {
  if (logins && logins % 5 === 0) { console.log('  (waiting out the login rate limit…)'); await new Promise((r) => setTimeout(r, 61_000)); }
  logins++;
}
/** Raw login: returns the response body (token, or a 2FA step). */
async function loginRaw(phone, password, totp) {
  await pace();
  for (let i = 0; i < 4; i++) {
    const r = await req('POST', '/auth/login', { body: { phone, password, ...(totp ? { totp } : {}) } });
    if (r.status !== 429) return r;
    await new Promise((res) => setTimeout(res, 61_000));
  }
  throw new Error(`login throttled for ${phone}`);
}
async function login(phone, password = PW) {
  const r = await loginRaw(phone, password);
  const token = r.body?.access_token;
  if (!token) throw new Error(`login failed for ${phone}: ${r.status} ${msg(r)} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totpCode(secret) {
  const str = String(secret).toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of str) { const i = BASE32.indexOf(ch); if (i === -1) continue; value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; } }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const d = createHmac('sha1', Buffer.from(out)).update(buf).digest();
  const o = d[d.length - 1] & 0x0f;
  return String((((d[o] & 0x7f) << 24) | ((d[o + 1] & 0xff) << 16) | ((d[o + 2] & 0xff) << 8) | (d[o + 3] & 0xff)) % 1000000).padStart(6, '0');
}
async function loginAdmin(db) {
  const secret = ((await db.query(`SELECT metadata FROM users WHERE phone = $1`, [ADMIN_PHONE])).rows[0]?.metadata ?? {}).totp_secret;
  const r = await loginRaw(ADMIN_PHONE, process.env.ADMIN_PASSWORD || PW, secret ? totpCode(secret) : undefined);
  if (!r.body?.access_token) throw new Error(`admin login failed: ${r.status} ${msg(r)}`);
  return r.body.access_token;
}

const decode = (t) => JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString());
const aadhaarOf = (o) => o?.aadhaar_number ?? o?.aadhaarNumber;

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const startedAt = new Date();
  const made = { users: [], staff: null, employee: null, placement: null, customer: null, invoice: null, batches: [] };
  const SEC_KEYS = ['security.mandatory_2fa_roles', 'security.short_session_roles', 'security.short_session_hours', 'security.sensitive_full_access'];
  const settingsBefore = (await db.query(`SELECT key, value FROM system_settings WHERE key = ANY($1)`, [SEC_KEYS])).rows;
  let adminId = null;

  try {
    // ── [1] unit checks on the masking helper ──────────────────────────────
    if (want(1)) {
      console.log('\n[1] Masking helper');
      const s = require(path.join(__dirname, '..', 'dist', 'modules', 'security', 'sensitive-data.js'));
      check('Aadhaar → XXXX-XXXX-7777', s.maskAadhaar('9999 8888 7777') === 'XXXX-XXXX-7777');
      check('PAN → XXXXXX234F', s.maskPan('abcde1234f') === 'XXXXXX234F');
      check('account → X…7890', s.maskAccount('001234567890') === 'XXXXXXXX7890');
      const input = {
        aadhaar_number: '999988887777', pan: 'ABCDE1234F', accountNumber: '001234567890',
        passwordHash: 'h', metadata: { totp_secret: 'S', keep: 1 },
        supplier: { pan: 'AAACH1234K', gstin: '07AAACH1234K1Z5' },
        pan_flag: 'yes', note: { pan: 'not-a-pan' }, when: new Date(0),
        rows: [{ aadhaarNumber: '111122223333' }],
      };
      const none = s.maskResponse(input, new Set());
      check('all three masked for a role with no access', none.value.aadhaar_number === 'XXXX-XXXX-7777' && none.value.pan === 'XXXXXX234F' && none.value.accountNumber === 'XXXXXXXX7890', none.value);
      check('nested arrays masked too', none.value.rows[0].aadhaarNumber === 'XXXX-XXXX-3333');
      check('password hash and TOTP secret always removed', !('passwordHash' in none.value) && !('totp_secret' in none.value.metadata) && none.value.metadata.keep === 1);
      check('company PAN under supplier is never masked', none.value.supplier.pan === 'AAACH1234K');
      check('a "pan" key that is not a PAN is left alone', none.value.note.pan === 'not-a-pan');
      check('Dates pass through untouched', none.value.when instanceof Date);
      check('masked count is 4, revealed 0', none.maskedCount === 4 && none.revealedCount === 0, none);
      const all = s.maskResponse(input, new Set(['aadhaar', 'pan', 'bank_account']));
      check('full access: values kept, categories reported', all.value.aadhaar_number === '999988887777' && all.revealed.length === 3 && !('passwordHash' in all.value));
      const body = { aadhaar_number: 'XXXX-XXXX-7777', pan: 'ABCDE1234F', nested: { account_number: '••••7890' }, full_name: 'X' };
      s.stripMaskedInput(body);
      check('masked input dropped, real input kept', !('aadhaar_number' in body) && body.pan === 'ABCDE1234F' && !('account_number' in body.nested) && body.full_name === 'X', body);
    }

    // ── fixtures ───────────────────────────────────────────────────────────
    const { rows: [rm] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);
    const { rows: [admin] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [ADMIN_PHONE]);
    adminId = admin.id;
    const hash = await bcrypt.hash(STRONG_PW, 10);
    const tag = String(Date.now()).slice(-6);
    async function user(role, name, n) {
      const phone = `83${tag}${String(n).padStart(2, '0')}`;
      const { rows: [u] } = await db.query(
        `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, true, $5, NOW()) RETURNING id`,
        [role, name, phone, hash, HQ],
      );
      made.users.push(u.id);
      return { id: u.id, phone };
    }
    const hr = await user('HR', 'P0 Test HR', 1);
    const fin = await user('FINANCE', 'P0 Test Finance', 2);
    const stUser = await user('STAFF', 'P0 Test Staff', 3);
    const { rows: [st] } = await db.query(
      `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, pipeline_stage,
         assigned_rm_id, branch_id, user_id, aadhaar_number, updated_at)
       VALUES (gen_random_uuid(), $1, 'UNSKILLED_CARE', 'P0 Test Staff', '1990-01-01', $2, 'x', 'S5_DEPLOY', $3, $4, $5, '999988887777', NOW())
       RETURNING id`,
      [`ZP0-${tag}`, stUser.phone, rm.id, HQ, stUser.id],
    );
    made.staff = st.id;
    made.customer = await createCustomer(db, 'P0Sec');
    const { rows: [pl] } = await db.query(
      `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours,
         staff_salary, management_fee, trial_start_date, confirmed_at, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, 18000, 2000, CURRENT_DATE - 30, NOW(), NOW(), NOW())
       RETURNING id`,
      [st.id, made.customer.customerId, HQ, rm.id],
    );
    made.placement = pl.id;
    const cat = await db.query(`SELECT id FROM employee_categories LIMIT 1`);
    const { rows: [emp] } = await db.query(
      `INSERT INTO employees
         (id, employee_id, staff_applicant_id, full_name, mobile, date_of_birth, gender,
          address, city, state, pincode, emergency_contact, joining_date, branch_id,
          department, designation, category_id, employment_type, salary, status, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, 'P0 Test Staff', $3, '1990-01-01', 'Female',
               'x', 'Delhi', 'Delhi', '110001', '{}'::jsonb, CURRENT_DATE - 30, $4,
               'Home', 'Caretaker', $5, 'Full Time', 18000, 'Active', now(), now())
       RETURNING id`,
      [`ZP0E${tag}`, st.id, stUser.phone, HQ, cat.rows[0].id],
    );
    made.employee = emp.id;

    const adminT = await loginAdmin(db);
    const rmT = (await login(RM_PHONE)).access_token;
    const hrLogin = await login(hr.phone, STRONG_PW);
    let hrT = hrLogin.access_token;

    // ── [2] masking on a real endpoint ─────────────────────────────────────
    if (want(2)) {
      console.log('\n[2] Aadhaar masked for RM, full for HR, view logged, mask never saved');
      const asRm = await req('GET', `/staff/${st.id}`, { token: rmT });
      check('RM sees the staff record', ok2xx(asRm), asRm.status);
      check('RM sees Aadhaar masked XXXX-XXXX-7777', aadhaarOf(asRm.body) === 'XXXX-XXXX-7777', aadhaarOf(asRm.body));
      const viewsBefore = Number((await db.query(`SELECT COUNT(*) FROM audit_logs WHERE actor_id = $1 AND event = 'SENSITIVE_VIEW'`, [hr.id])).rows[0].count);
      const asHr = await req('GET', `/staff/${st.id}`, { token: hrT });
      check('HR sees the full Aadhaar', aadhaarOf(asHr.body) === '999988887777', aadhaarOf(asHr.body));
      await new Promise((r) => setTimeout(r, 400));
      const v1 = (await db.query(`SELECT metadata FROM audit_logs WHERE actor_id = $1 AND event = 'SENSITIVE_VIEW' ORDER BY created_at DESC`, [hr.id])).rows;
      check('the full view is logged as SENSITIVE_VIEW', v1.length === viewsBefore + 1 && (v1[0]?.metadata?.categories ?? []).includes('aadhaar'), v1[0]);
      check('the log names the route, not the number', !JSON.stringify(v1[0]).includes('999988887777') && /staff/.test(v1[0]?.metadata?.route ?? ''), v1[0]);
      await req('GET', `/staff/${st.id}`, { token: hrT });
      await new Promise((r) => setTimeout(r, 400));
      const v2 = Number((await db.query(`SELECT COUNT(*) FROM audit_logs WHERE actor_id = $1 AND event = 'SENSITIVE_VIEW'`, [hr.id])).rows[0].count);
      check('a repeat view within 10 minutes is not logged again', v2 === viewsBefore + 1, v2);
      const rmViews = Number((await db.query(`SELECT COUNT(*) FROM audit_logs WHERE actor_id = $1 AND event = 'SENSITIVE_VIEW' AND created_at >= $2`, [rm.id, startedAt])).rows[0].count);
      check('a masked view is not logged', rmViews === 0, rmViews);
      // "Complete S1" is where an RM form saves Aadhaar. Without the input strip
      // the mask would be refused ("must be 12 digits") or, worse, saved.
      const s1User = await user('STAFF', 'P0 Test S1', 4);
      const { rows: [s1] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, pipeline_stage,
           assigned_rm_id, branch_id, user_id, aadhaar_number, emergency_contact_name, emergency_contact_mobile, metadata, updated_at)
         VALUES (gen_random_uuid(), $1, 'UNSKILLED_CARE', 'P0 Test S1', '1990-01-01', $2, 'P0 address', 'S1_INTAKE', $3, $4, $5,
                 '555566667777', 'Kin', '9811111111', '{"gender":"FEMALE","city":"Delhi","pincode":"110001"}'::jsonb, NOW())
         RETURNING id`,
        [`ZP1-${tag}`, s1User.phone, rm.id, HQ, s1User.id],
      );
      made.extraStaff = s1.id;
      const ci = await req('POST', `/rm/staff/${s1.id}/complete-intake`, { token: rmT, body: { aadhaar_number: 'XXXX-XXXX-7777' } });
      const after = (await db.query(`SELECT aadhaar_number, pipeline_stage FROM staff_applicants WHERE id = $1`, [s1.id])).rows[0];
      check('"Complete S1" with the mask echoed back succeeds', ok2xx(ci), { s: ci.status, m: msg(ci) });
      check('…and the real Aadhaar on file is unchanged', after.aadhaar_number === '555566667777', after);
    }

    // ── [3] Admin users list ───────────────────────────────────────────────
    if (want(3)) {
      console.log('\n[3] Admin users: no secrets out, no secrets in');
      const list = await req('GET', '/admin/users', { token: adminT });
      const rows = Array.isArray(list.body) ? list.body : list.body?.data ?? [];
      const me = rows.find((u) => u.id === hr.id);
      const ad = rows.find((u) => u.id === adminId);
      check('list loads', ok2xx(list) && rows.length > 0, list.status);
      check('no password hash, refresh hash or metadata in any row', rows.every((u) => !('passwordHash' in u) && !('refreshTokenHash' in u) && !('metadata' in u)), Object.keys(me ?? {}));
      check('two_factor_enabled is shown (Admin on, HR off)', ad?.two_factor_enabled === true && me?.two_factor_enabled === false, { ad: ad?.two_factor_enabled, me: me?.two_factor_enabled });
      const beforeRow = (await db.query(`SELECT password_hash, metadata FROM users WHERE id = $1`, [hr.id])).rows[0];
      const up = await req('PUT', `/admin/users/update/${hr.id}`, { token: adminT, body: { fullName: 'P0 Test HR Renamed', passwordHash: 'evil', metadata: { totp_secret: 'EVIL' }, refreshTokenHash: 'x' } });
      const afterRow = (await db.query(`SELECT full_name, password_hash, metadata FROM users WHERE id = $1`, [hr.id])).rows[0];
      check('update applies an allowed field', ok2xx(up) && afterRow.full_name === 'P0 Test HR Renamed', { s: up.status, m: msg(up), n: afterRow.full_name });
      check('…and ignores passwordHash and metadata in the body', afterRow.password_hash === beforeRow.password_hash && JSON.stringify(afterRow.metadata) === JSON.stringify(beforeRow.metadata));
      check('update response carries no hash', !JSON.stringify(up.body ?? {}).includes('password'), up.body);
    }

    // ── [4] security policy ────────────────────────────────────────────────
    if (want(4) || want(5) || want(6)) {
      console.log('\n[4] Security policy');
      const denied = await req('GET', '/security/policy', { token: hrT });
      check('HR cannot read the policy (403)', denied.status === 403, denied.status);
      const g = await req('GET', '/security/policy', { token: adminT });
      check('defaults: 2FA and short session for ADMIN only, 8 h', JSON.stringify(g.body?.policy?.mandatory_2fa_roles) === '["ADMIN"]' && g.body?.policy?.short_session_hours === 8, g.body?.policy);
      check('RM, STAFF, CLIENT are not offered for 2FA', !['RM', 'STAFF', 'CLIENT'].some((r) => g.body?.two_fa_eligible_roles?.includes(r)), g.body?.two_fa_eligible_roles);
      const noReason = await req('PUT', '/security/policy', { token: adminT, body: { mandatory_2fa_roles: ['FINANCE'] } });
      check('a change without a reason is refused (400)', noReason.status === 400, noReason.status);
      const rmTwoFa = await req('PUT', '/security/policy', { token: adminT, body: { mandatory_2fa_roles: ['RM'], reason: 'test RM 2fa' } });
      check('2FA for RM is refused: the app has no 2FA step (400)', rmTwoFa.status === 400 && /RM/.test(msg(rmTwoFa)), { s: rmTwoFa.status, m: msg(rmTwoFa) });
      const badHours = await req('PUT', '/security/policy', { token: adminT, body: { short_session_hours: 30, reason: 'test bad hours' } });
      check('session hours above 24 are refused (400)', badHours.status === 400, badHours.status);
      const dropAdmin = await req('PUT', '/security/policy', { token: adminT, body: { mandatory_2fa_roles: [], sensitive_full_access: { aadhaar: [], pan: [], bank_account: [] }, reason: 'try to drop admin' } });
      check('ADMIN cannot be taken out of 2FA or full access', dropAdmin.body?.policy?.mandatory_2fa_roles?.includes('ADMIN') && dropAdmin.body?.policy?.sensitive_full_access?.aadhaar?.includes('ADMIN'), dropAdmin.body?.policy);
      // put full access back to the defaults for the rest of the run
      const put = await req('PUT', '/security/policy', {
        token: adminT,
        body: {
          mandatory_2fa_roles: ['FINANCE'], short_session_roles: ['HR'], short_session_hours: 1,
          sensitive_full_access: { aadhaar: ['HR'], pan: ['HR', 'FINANCE'], bank_account: ['HR', 'FINANCE'] },
          reason: 'HRMS P0 live test',
        },
      });
      check('Admin saves 2FA for FINANCE + 1-hour sessions for HR', ok2xx(put) && put.body?.policy?.mandatory_2fa_roles?.join() === 'ADMIN,FINANCE' && put.body?.policy?.short_session_roles?.join() === 'ADMIN,HR', { s: put.status, p: put.body?.policy, m: msg(put) });
      const rows = (await db.query(`SELECT before, after, metadata FROM audit_logs WHERE event = 'SECURITY_POLICY_CHANGE' AND actor_id = $1 AND created_at >= $2 ORDER BY created_at DESC`, [adminId, startedAt])).rows;
      const last = rows[0];
      check('the change is audited with old and new values and the reason', last?.metadata?.reason === 'HRMS P0 live test' && JSON.stringify(last?.before?.mandatory_2fa_roles) === '["ADMIN"]' && last?.after?.mandatory_2fa_roles?.includes('FINANCE'), last);
      const hist = await req('GET', '/security/policy/history?limit=5', { token: adminT });
      check('history lists the change', (hist.body?.items ?? []).some((h) => h.metadata?.reason === 'HRMS P0 live test'), hist.status);
    }

    // ── [5] 2FA for FINANCE ────────────────────────────────────────────────
    if (want(5)) {
      console.log('\n[5] FINANCE must now use an authenticator app');
      const first = await loginRaw(fin.phone, STRONG_PW);
      const label = decodeURIComponent(first.body?.otpauth_url ?? '');
      check('first login asks for QR setup, no token', first.body?.requires_totp_setup === true && !first.body?.access_token, first.body);
      check('the QR is labelled with the role', label.includes('HomeGenny FINANCE:'), label);
      const secret = first.body?.totp_secret;
      check('the setup secret reaches the screen (not masked or stripped)', typeof secret === 'string' && secret.length >= 16);
      const withCode = await loginRaw(fin.phone, STRONG_PW, totpCode(secret));
      check('login with the 6-digit code gives a token', !!withCode.body?.access_token, { s: withCode.status, m: msg(withCode) });
      const meta = (await db.query(`SELECT metadata FROM users WHERE id = $1`, [fin.id])).rows[0].metadata;
      check('2FA is now confirmed on the account', meta.totp_enabled === true);
      const resetSetup = await req('POST', '/auth/2fa/reset-setup', { body: { phone: fin.phone, password: STRONG_PW } });
      check('password alone can no longer replace a confirmed authenticator (403)', resetSetup.status === 403, { s: resetSetup.status, m: msg(resetSetup) });
      const noCode = await loginRaw(fin.phone, STRONG_PW);
      check('a later login without the code is asked for it', noCode.body?.requires_2fa === true && !noCode.body?.access_token, noCode.body);
      const r0 = await req('POST', `/security/users/${fin.id}/reset-2fa`, { token: adminT, body: {} });
      check('Admin reset without a reason is refused (400)', r0.status === 400, r0.status);
      const nonAdmin = await req('POST', `/security/users/${fin.id}/reset-2fa`, { token: hrT, body: { reason: 'not allowed' } });
      check('HR cannot reset 2FA (403)', nonAdmin.status === 403, nonAdmin.status);
      const r1 = await req('POST', `/security/users/${fin.id}/reset-2fa`, { token: adminT, body: { reason: 'Phone lost (P0 test)' } });
      check('Admin resets 2FA with a reason', ok2xx(r1) && r1.body?.had_two_factor === true, r1.body);
      const au = (await db.query(`SELECT metadata FROM audit_logs WHERE event = 'TWO_FA_RESET' AND entity_id = $1`, [fin.id])).rows;
      check('the reset is audited with the reason', au.some((a) => a.metadata?.reason === 'Phone lost (P0 test)'), au);
      const again = await loginRaw(fin.phone, STRONG_PW);
      check('after the reset the next login shows a new QR', again.body?.requires_totp_setup === true && again.body?.totp_secret && again.body.totp_secret !== secret, again.body);
    }

    // ── [6] short session for HR ───────────────────────────────────────────
    if (want(6)) {
      console.log('\n[6] HR signs in for 1 hour only');
      const l = await login(hr.phone, STRONG_PW);
      hrT = l.access_token;
      const p = decode(hrT);
      check('the token carries sessMax = 3600', p.sessMax === 3600, p);
      check('the token lives 1 hour', p.exp - p.iat === 3600, p.exp - p.iat);
      const refreshP = decode(l.refresh_token);
      check('the refresh token also lives 1 hour', refreshP.exp - refreshP.iat === 3600, refreshP.exp - refreshP.iat);
      const sess = (await db.query(`SELECT expires_at FROM user_sessions WHERE id = $1`, [p.sid])).rows[0];
      const hrs = (new Date(sess.expires_at).getTime() - Date.now()) / 3600000;
      check('the session row ends in about an hour', hrs > 0.9 && hrs < 1.1, hrs);
      await db.query(`UPDATE users SET last_login_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [hr.id]);
      const ref = await req('POST', '/auth/refresh', { body: { userId: hr.id, refresh_token: l.refresh_token } });
      check('refresh after the hour is refused', ref.status === 403 && /1-hour/.test(msg(ref)), { s: ref.status, m: msg(ref) });
      if (process.env.JWT_SECRET) {
        const old = jwt.sign({ sub: hr.id, phone: hr.phone, role: 'HR', branchId: HQ, sid: p.sid, loginAt: Math.floor(Date.now() / 1000) - 7200, sessMax: 3600 }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const r = await req('GET', '/security/my-login-history', { token: old });
        check('an access token older than the wall is refused (401)', r.status === 401, r.status);
      } else console.log('  (skip access-token wall: JWT_SECRET not in env)');
      const ended = await req('GET', '/security/my-login-history', { token: hrT });
      check('the refused refresh also ended that session (401)', ended.status === 401, ended.status);
      await db.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [hr.id]);
      hrT = (await login(hr.phone, STRONG_PW)).access_token;
      const fresh = await req('GET', '/security/my-login-history', { token: hrT });
      check('a new sign-in inside the hour works', ok2xx(fresh), fresh.status);
      const nonShort = decode(rmT);
      check('RM (not a short-session role) has no sessMax', nonShort.sessMax === undefined, nonShort);
    }

    // ── [7] login history ──────────────────────────────────────────────────
    if (want(7)) {
      console.log('\n[7] Login history');
      const bad = await loginRaw(hr.phone, 'Wrong@Password1');
      check('a wrong password is refused', bad.status === 401, bad.status);
      await new Promise((r) => setTimeout(r, 300));
      const all = await req('GET', `/security/login-history?q=${hr.phone}&limit=50`, { token: adminT });
      const items = all.body?.items ?? [];
      check('Admin sees this user\'s sign-ins and the failed attempt', items.some((i) => i.success) && items.some((i) => !i.success) && items.every((i) => i.user?.phone === hr.phone), items.slice(0, 3));
      check('rows name the user and role', items[0]?.user?.full_name && items[0]?.user?.role === 'HR', items[0]?.user);
      const failed = await req('GET', '/security/login-history?role=HR&success=false&limit=50', { token: adminT });
      check('filters by role and result', (failed.body?.items ?? []).length > 0 && failed.body.items.every((i) => i.success === false && i.user?.role === 'HR'), failed.body?.items?.slice(0, 2));
      const fromTo = await req('GET', '/security/login-history?from=2001-01-01&to=2001-01-02', { token: adminT });
      check('a date range with nothing in it is empty', fromTo.body?.total === 0, fromTo.body?.total);
      const hrDenied = await req('GET', '/security/login-history', { token: hrT });
      check('HR cannot read everyone\'s history (403)', hrDenied.status === 403, hrDenied.status);
      const mine = await req('GET', '/security/my-login-history', { token: hrT });
      const dbCount = Number((await db.query(`SELECT COUNT(*) FROM login_audits WHERE user_id = $1`, [hr.id])).rows[0].count);
      check('my history shows only my own rows', ok2xx(mine) && mine.body?.items?.length === Math.min(dbCount, 20), { got: mine.body?.items?.length, dbCount });
    }

    // ── [8] eKYC with the Aadhaar on file ──────────────────────────────────
    if (want(8)) {
      console.log('\n[8] eKYC uses the Aadhaar on file');
      const a = await req('POST', '/verification/aadhaar/generate-otp', { token: rmT, body: { staff_id: st.id } });
      check('staff_id alone sends the OTP for the number on file', ok2xx(a) && /^MOCK-7777-/.test(a.body?.reference_id ?? ''), { s: a.status, b: a.body, m: msg(a) });
      const b = await req('POST', '/verification/aadhaar/generate-otp', { token: rmT, body: { aadhaar_number: 'XXXX-XXXX-7777', staff_id: st.id } });
      check('the mask plus staff_id also uses the number on file', ok2xx(b) && /^MOCK-7777-/.test(b.body?.reference_id ?? ''), b.body);
      const c = await req('POST', '/verification/aadhaar/generate-otp', { token: rmT, body: { aadhaar_number: '123412341234', staff_id: st.id } });
      check('a freshly typed number wins', /^MOCK-1234-/.test(c.body?.reference_id ?? ''), c.body);
      const d = await req('POST', '/verification/aadhaar/generate-otp', { token: rmT, body: {} });
      check('neither number nor staff → 400', d.status === 400, d.status);
      const v = await req('POST', '/verification/aadhaar/verify-otp', { token: rmT, body: { reference_id: a.body?.reference_id, otp: '123456', staff_id: st.id } });
      check('verify with staff_id only records the last 4 of the number on file', ok2xx(v) && v.body?.aadhaar_number_last4 === '7777', { s: v.status, b: v.body, m: msg(v) });
    }

    // ── [9] HR / RM marking guard ──────────────────────────────────────────
    if (want(9)) {
      console.log('\n[9] Marking refuses a disputed day and an invoiced day');
      const D1 = '2030-06-10'; // disputed by the client
      const D2 = '2030-07-10'; // on an approved invoice
      const D3 = '2030-08-05'; // open
      await db.query(
        `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, marked_by, source, client_status, client_action_at, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4::date, 'PRESENT', $6, 'STAFF_APP', 'DISPUTED', NOW(), NOW(), NOW()),
                (gen_random_uuid(), $1, $2, $3, $5::date, 'PRESENT', $6, 'STAFF_APP', 'APPROVED', NOW(), NOW(), NOW())`,
        [st.id, pl.id, HQ, D1, D2, stUser.id],
      );
      const { rows: [inv] } = await db.query(
        `INSERT INTO client_invoices (id, client_id, invoice_number, period_month, period_year, period_from, period_to,
           staff_salary_component, management_fee, gst_amount, total_amount, due_date, status, approved_at, approved_by, created_at)
         VALUES (gen_random_uuid(), $1, $2, 7, 2030, '2030-07-01', '2030-07-31', 18000, 2000, 0, 20000, '2030-08-15', 'APPROVED', NOW(), $3, NOW())
         RETURNING id`,
        [made.customer.customerId, `P0TEST-${tag}`, adminId],
      );
      made.invoice = inv.id;

      const hr1 = await req('POST', '/attendance/mark', { token: hrT, body: { employeeId: emp.id, date: D1, status: 'Absent', placementId: pl.id } });
      check('HR cannot mark over a client dispute', hr1.status === 400 && errCode(hr1) === 'DAY_DISPUTED', { s: hr1.status, e: errCode(hr1), m: msg(hr1) });
      const still = (await db.query(`SELECT client_status, status FROM staff_daily_attendance WHERE staff_id = $1 AND attendance_date = $2`, [st.id, D1])).rows[0];
      check('…and the dispute is still there', still?.client_status === 'DISPUTED' && still?.status === 'PRESENT', still);
      const hrRow = (await db.query(`SELECT COUNT(*) FROM attendance WHERE employee_id = $1 AND date = $2`, [emp.id, D1])).rows[0].count;
      check('…and HR\'s own ledger was not written either', Number(hrRow) === 0, hrRow);
      const rm1 = await req('PUT', '/rm/attendance', { token: rmT, body: { staff_id: st.id, date: D1, status: 'ABSENT', placement_id: pl.id } });
      check('RM direct marking is refused on a disputed day too', rm1.status === 400 && errCode(rm1) === 'DAY_DISPUTED', { s: rm1.status, e: errCode(rm1), m: msg(rm1) });
      const rmClear = await req('PUT', '/rm/attendance', { token: rmT, body: { staff_id: st.id, date: D1, placement_id: pl.id } });
      check('…and so is clearing it', rmClear.status === 400 && errCode(rmClear) === 'DAY_DISPUTED', { s: rmClear.status, m: msg(rmClear) });
      const rm2 = await req('PUT', '/rm/attendance', { token: rmT, body: { staff_id: st.id, date: D2, status: 'ABSENT', placement_id: pl.id } });
      check('a day on an approved invoice cannot be changed', rm2.status === 400 && errCode(rm2) === 'DAY_INVOICED' && msg(rm2).includes(`P0TEST-${tag}`), { s: rm2.status, e: errCode(rm2), m: msg(rm2) });
      const hr2 = await req('POST', '/attendance/mark', { token: hrT, body: { employeeId: emp.id, date: D2, status: 'Absent', placementId: pl.id } });
      check('…by HR either', hr2.status === 400 && errCode(hr2) === 'DAY_INVOICED', { s: hr2.status, e: errCode(hr2) });
      const hr3 = await req('POST', '/attendance/mark', { token: hrT, body: { employeeId: emp.id, date: D3, status: 'Present', placementId: pl.id } });
      check('an open day is still marked normally by HR', ok2xx(hr3), { s: hr3.status, m: msg(hr3) });
      const d3 = (await db.query(`SELECT source, client_status FROM staff_daily_attendance WHERE staff_id = $1 AND attendance_date = $2`, [st.id, D3])).rows[0];
      check('…as an HR day, as before', d3?.source === 'HR' && d3?.client_status === 'NOT_REQUIRED', d3);
      await db.query(`UPDATE client_invoices SET status = 'CANCELLED' WHERE id = $1`, [inv.id]);
      const rm3 = await req('PUT', '/rm/attendance', { token: rmT, body: { staff_id: st.id, date: D2, status: 'PRESENT', placement_id: pl.id } });
      check('once the invoice is cancelled the day opens again', ok2xx(rm3), { s: rm3.status, m: msg(rm3) });
    }

    // ── [10] enterprise payroll skips field staff ──────────────────────────
    if (want(10)) {
      console.log('\n[10] Enterprise payroll batch skips field staff');
      const M = 1, Y = 2031;
      const existing = (await db.query(`SELECT COUNT(*) FROM payroll_processing_batches WHERE month = $1 AND year = $2`, [M, Y])).rows[0].count;
      if (Number(existing) > 0) {
        console.log(`  (skip: a batch for ${M}/${Y} already exists here)`);
      } else {
        await db.query(
          `INSERT INTO attendance (id, employee_id, date, status, notes, marked_by, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, '2031-01-05', 'Present', '[auto: field check-in]', NULL, NOW(), NOW())`,
          [emp.id],
        );
        const b = await req('POST', '/enterprise-payroll/process-batch', { token: hrT, body: { month: M, year: Y } });
        if (b.body?.id) made.batches.push(b.body.id);
        const sk = (b.body?.skipped ?? []).find((s) => s.employeeId === emp.id);
        check('the batch runs', ok2xx(b), { s: b.status, m: msg(b) });
        check('the field staff member is skipped with the reason', /Field staff/.test(sk?.reason ?? ''), sk);
        const detail = b.body?.id ? (await db.query(`SELECT COUNT(*) FROM payroll_details WHERE batch_id = $1 AND employee_id = $2`, [b.body.id, emp.id])).rows[0].count : '?';
        check('…and gets no second salary row', Number(detail) === 0, detail);
      }
    }
  } catch (e) {
    fail++;
    console.log(`  FAIL  run stopped: ${e.message}`);
  } finally {
    // security settings back as they were
    await db.query(`DELETE FROM system_settings WHERE key = ANY($1)`, [SEC_KEYS]).catch(() => {});
    for (const s of settingsBefore) {
      await db.query(`INSERT INTO system_settings (id, key, value, updated_at) VALUES (gen_random_uuid(), $1, $2::jsonb, NOW())`, [s.key, JSON.stringify(s.value)]).catch(() => {});
    }
    for (const b of made.batches) {
      await db.query(`DELETE FROM payroll_details WHERE batch_id = $1`, [b]).catch(() => {});
      await db.query(`DELETE FROM payroll_approval_workflows WHERE batch_id = $1`, [b]).catch(() => {});
      await db.query(`DELETE FROM payroll_processing_batches WHERE id = $1`, [b]).catch((e) => console.log('  cleanup batch:', e.message));
    }
    if (made.employee) {
      await db.query(`DELETE FROM attendance WHERE employee_id = $1`, [made.employee]).catch(() => {});
      await db.query(`DELETE FROM employees WHERE id = $1`, [made.employee]).catch((e) => console.log('  cleanup employee:', e.message));
    }
    if (made.invoice) await db.query(`DELETE FROM client_invoices WHERE id = $1`, [made.invoice]).catch((e) => console.log('  cleanup invoice:', e.message));
    if (made.placement) {
      await db.query(`DELETE FROM staff_daily_attendance WHERE placement_id = $1`, [made.placement]).catch(() => {});
      await db.query(`DELETE FROM payroll_records WHERE placement_id = $1`, [made.placement]).catch(() => {});
      await db.query(`DELETE FROM placements WHERE id = $1`, [made.placement]).catch((e) => console.log('  cleanup placement:', e.message));
    }
    if (made.extraStaff) {
      await db.query(`DELETE FROM pipeline_events WHERE staff_id = $1`, [made.extraStaff]).catch(() => {});
      await db.query(`UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id = $1`, [made.extraStaff]).catch(() => {});
    }
    if (made.staff) {
      await db.query(`DELETE FROM verification_tracks WHERE staff_id = $1`, [made.staff]).catch(() => {});
      await db.query(`DELETE FROM staff_daily_attendance WHERE staff_id = $1`, [made.staff]).catch(() => {});
      await db.query(`UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id = $1`, [made.staff]).catch(() => {});
    }
    // this run's audit rows (fixtures + the Admin's policy changes / resets)
    await db.query(`DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(
      `DELETE FROM audit_logs WHERE created_at >= $1 AND (event IN ('SECURITY_POLICY_CHANGE') OR (event = 'TWO_FA_RESET' AND entity_id = ANY($2::uuid[])) OR entity_id = ANY($2::uuid[]))`,
      [startedAt, made.users],
    ).catch(() => {});
    await db.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM login_audits WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    for (const u of made.users) {
      await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [u]).catch(() => {});
      await db.query(`DELETE FROM users WHERE id = $1`, [u]).catch((e) => console.log('  cleanup user:', e.message));
    }
    if (made.customer) await made.customer.teardown().catch((e) => console.log('  cleanup customer:', e.message));
    await db.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
