/**
 * Live HTTP test for HRMS P1, Organization + Employee Master 2.0 (HRMS_PLAN.md §7 P1).
 *
 *   [1]  xlsx / csv helper (unit, from dist)
 *   [2]  organisation: structural changes by HR wait for an Admin; designations direct; closing rules
 *   [3]  office employee: ID from the counter, EMPLOYEE login, validation, duplicates
 *   [4]  field category: refused without an override reason; with one, created and audited
 *   [5]  Aadhaar encrypted at rest; full for HR, masked for Finance and RM; nothing plain in audit
 *   [6]  changes write job history (effective date, reason); older screens still save; ID stays
 *   [7]  maker-checker: a second HR user approves; not your own
 *   [8]  family and nominees (shares cannot pass 100%)
 *   [9]  bank change with history; Finance verifies; field staff mirrored to the staff record
 *   [10] custom fields
 *   [11] EMPLOYEE signs in by OTP and sees /me/profile (masked) and /me/job-history
 *   [12] bulk upload: errors by row, nothing saved until clean; export masked by role and logged
 *   [13] status rules: Probation is paid, Suspended is not; exit makes the record read-only
 *   [14] backfill: a placed field staff member gets an employee record (series designation, RM manager)
 *
 *   TEST_BASE=http://localhost:3101/api/v1 DATABASE_URL=... node scratch/_live_test_hrms_p1.js
 */
const path = require('path');
const { Client } = require('pg');
const { createHmac } = require('crypto');
const bcrypt = require('bcryptjs');
const { createCustomer } = require('./_fixtures');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const HR_PHONE = '9800000008';
const FIN_PHONE = '9800000004';
const RM_PHONE = '9800000002';
const ADMIN_PHONE = process.env.ADMIN_PHONE || '9800000003';
const HQ = '00000000-0000-0000-0000-000000000001';
const PW = 'hg';
const STRONG = 'Hrms@P1test1';
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const want = (k) => !ONLY.length || ONLY.includes(String(k));

let pass = 0, fail = 0;
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 500) : ''}`); }
}
async function raw(method, p, { token, body, form } = {}) {
  for (let a = 0; ; a++) {
    const res = await fetch(BASE + p, {
      method,
      headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && a < 6) { await new Promise((r) => setTimeout(r, 5000 * (a + 1))); continue; }
    return res;
  }
}
async function req(method, p, opts = {}) {
  const res = await raw(method, p, opts);
  let json = null;
  try { json = await res.json(); } catch { /* binary */ }
  return { status: res.status, body: json?.data !== undefined && json?.success !== undefined ? json.data : json, raw: json };
}
const msg = (r) => String(r.raw?.message?.message ?? r.raw?.message ?? '');
const code = (r) => String(r.raw?.message?.error ?? '');
const ok2xx = (r) => r.status >= 200 && r.status < 300;

let logins = 0;
async function pace() { if (logins && logins % 5 === 0) { console.log('  (waiting out the login rate limit…)'); await new Promise((r) => setTimeout(r, 61_000)); } logins++; }
async function login(phone, password = PW) {
  await pace();
  for (let i = 0; i < 4; i++) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    if (r.body?.access_token) return r.body.access_token;
    if (r.status !== 429) throw new Error(`login ${phone}: ${r.status} ${msg(r)}`);
    await new Promise((x) => setTimeout(x, 61_000));
  }
  throw new Error(`login throttled ${phone}`);
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret) {
  let bits = 0, v = 0; const out = [];
  for (const ch of String(secret).toUpperCase().replace(/=+$/, '')) { const i = B32.indexOf(ch); if (i < 0) continue; v = (v << 5) | i; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 0xff); bits -= 8; } }
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = createHmac('sha1', Buffer.from(out)).update(b).digest(); const o = d[d.length - 1] & 15;
  return String((((d[o] & 127) << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) % 1e6).padStart(6, '0');
}
async function loginAdmin(db) {
  await pace();
  const s = ((await db.query(`SELECT metadata FROM users WHERE phone = $1`, [ADMIN_PHONE])).rows[0]?.metadata ?? {}).totp_secret;
  const r = await req('POST', '/auth/login', { body: { phone: ADMIN_PHONE, password: process.env.ADMIN_PASSWORD || PW, ...(s ? { totp: totp(s) } : {}) } });
  if (!r.body?.access_token) throw new Error(`admin login ${r.status} ${msg(r)}`);
  return r.body.access_token;
}

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const started = new Date();
  const tag = String(Date.now()).slice(-6);
  const made = { users: [], employees: [], designations: [], departments: [], grades: [], requests: [], defs: [], staff: [], placements: [], customers: [], batches: [] };
  const SET_KEYS = ['hrms.employee_maker_checker', 'hrms.employee_id_format'];
  const settingsBefore = (await db.query(`SELECT key, value FROM system_settings WHERE key = ANY($1)`, [SET_KEYS])).rows;
  const x = require(path.join(__dirname, '..', 'dist', 'common', 'xlsx', 'xlsx.js'));
  let n = 0;
  const mobile = () => `7${tag}${String(++n).padStart(3, '0')}`;

  try {
    // ── [1] xlsx helper ────────────────────────────────────────────────────
    if (want(1)) {
      console.log('\n[1] xlsx / csv helper');
      const buf = x.writeXlsx([{ name: 'S', rows: [['a', 'b', 'c'], ['Ünïcode & <x>', 42, null], [null, '', 'z']] }, { name: 'T', rows: [['other']] }]);
      check('writes a zip with the xlsx parts', buf.slice(0, 2).toString() === 'PK');
      const back = x.readXlsx(buf);
      check('reads back text, numbers and blanks', back[1][0] === 'Ünïcode & <x>' && back[1][1] === '42' && back[2][2] === 'z' && (back[2][0] ?? '') === '', back);
      check('reads only the first sheet', back.length === 3 && back[0].join() === 'a,b,c');
      const csv = x.readCsv('h1,h2\r\n"a, quoted ""x""",2\r\n');
      check('csv with quotes and commas', csv[1][0] === 'a, quoted "x"' && csv[1][1] === '2', csv);
      check('Excel date serials and DD/MM/YYYY', x.cellDate('45658') === '2025-01-01' && x.cellDate('05/03/2024') === '2024-03-05' && x.cellDate('nope') === null);
    }

    // ── fixtures ───────────────────────────────────────────────────────────
    const hash = await bcrypt.hash(STRONG, 10);
    const { rows: [hr2] } = await db.query(
      `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at) VALUES (gen_random_uuid(), 'HR', 'P1 Second HR', $1, $2, true, $3, NOW()) RETURNING id, phone`,
      [`83${tag}91`, hash, HQ]);
    made.users.push(hr2.id);
    const { rows: [rmU] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);
    const { rows: [hrU] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [HR_PHONE]);
    const hrT = await login(HR_PHONE);
    const hr2T = await login(hr2.phone, STRONG);
    const adminT = await loginAdmin(db);
    const finT = await login(FIN_PHONE);
    const rmT = await login(RM_PHONE);
    const ref = (await req('GET', '/hrms/reference', { token: hrT })).body;
    const office = ref.categories.find((c) => c.kind === 'OFFICE');
    const fieldCat = ref.categories.find((c) => c.kind === 'FIELD');
    const st = (await req('GET', '/org/structure', { token: hrT })).body;
    const dept1 = st.departments.find((d) => d.isActive);

    // ── [2] organisation ───────────────────────────────────────────────────
    let deptA, desigA, desigB;
    if (want(2) || true) {
      console.log('\n[2] Organisation');
      check('RM can read the structure', (await req('GET', '/org/structure', { token: rmT })).status === 200);
      check('RM cannot change it (403)', (await req('POST', '/org/designations', { token: rmT, body: { code: 'X_RM', name: 'Nope' } })).status === 403);
      const noReason = await req('POST', '/org/departments', { token: hrT, body: { code: `P1D${tag}`, name: `P1 Dept ${tag}` } });
      check('HR: a department needs a reason (it goes to an Admin)', noReason.status === 400, { s: noReason.status, m: msg(noReason) });
      const hrReq = await req('POST', '/org/departments', { token: hrT, body: { code: `P1D${tag}`, name: `P1 Dept ${tag}`, reason: 'New back-office team' } });
      check('HR: the department is a pending request, not created yet', hrReq.body?.pending_approval === true && !(await db.query(`SELECT 1 FROM departments WHERE code = $1`, [`P1D${tag}`])).rows.length, hrReq.body);
      made.requests.push(hrReq.body?.request?.id);
      check('HR cannot approve (403)', (await req('POST', `/org/change-requests/${hrReq.body?.request?.id}/approve`, { token: hrT, body: {} })).status === 403);
      const rejNoNote = await req('POST', `/org/change-requests/${hrReq.body?.request?.id}/reject`, { token: adminT, body: {} });
      check('Admin: a rejection needs a note', rejNoNote.status === 400);
      const appr = await req('POST', `/org/change-requests/${hrReq.body?.request?.id}/approve`, { token: adminT, body: { note: 'ok' } });
      deptA = appr.body?.item;
      check('Admin approves: the department exists now', ok2xx(appr) && deptA?.code === `P1D${tag}`, { s: appr.status, m: msg(appr) });
      if (deptA) made.departments.push(deptA.id);
      const again = await req('POST', `/org/change-requests/${hrReq.body?.request?.id}/approve`, { token: adminT, body: {} });
      check('a decided request cannot be decided again', again.status === 400);
      const aud = (await db.query(`SELECT 1 FROM audit_logs WHERE event = 'ORG_CHANGE' AND entity_id = $1`, [deptA?.id])).rows.length;
      check('the applied change is audited', aud === 1, aud);
      const adminGrade = await req('POST', '/org/grades', { token: adminT, body: { code: `P1G${tag}`, name: 'P1 Grade', level: 3 } });
      check('Admin: a grade applies at once', adminGrade.body?.pending_approval === false && adminGrade.body?.item?.level === 3, adminGrade.body);
      if (adminGrade.body?.item) made.grades.push(adminGrade.body.item.id);
      const d1 = await req('POST', '/org/designations', { token: hrT, body: { code: `P1X${tag}`, name: `P1 Executive ${tag}`, department_id: deptA?.id } });
      desigA = d1.body?.item;
      check('HR: a designation applies at once (not structural)', d1.body?.pending_approval === false && !!desigA, d1.body);
      if (desigA) made.designations.push(desigA.id);
      const d2 = await req('POST', '/org/designations', { token: hrT, body: { code: `P1Y${tag}`, name: `P1 Officer ${tag}` } });
      desigB = d2.body?.item; if (desigB) made.designations.push(desigB.id);
      const dup = await req('POST', '/org/designations', { token: hrT, body: { code: `P1X${tag}`, name: 'Dup' } });
      check('a used code is refused (409)', dup.status === 409);
      const series = await req('POST', '/org/designations', { token: hrT, body: { code: `P1S${tag}`, name: 'Second maid', staff_series: 'MAID' } });
      check('one designation per field series (409)', series.status === 409, { s: series.status, m: msg(series) });
      const busy = await req('POST', `/org/departments/${dept1.id}/close`, { token: adminT, body: {} });
      check('a department with active employees cannot close', busy.status === 400 && /active employee/.test(msg(busy)), msg(busy));
    }

    // ── [3] office employee ────────────────────────────────────────────────
    const base = () => ({
      fullName: `P1 Office ${tag}`, mobile: mobile(), dateOfBirth: '1991-05-12', gender: 'Female', address: '7 Test Lane', city: 'Delhi', state: 'Delhi', pincode: '110017',
      joiningDate: '2026-12-01', categoryId: office.id, branchId: HQ, departmentId: deptA.id, designationId: desigA.id, employmentType: 'Permanent', salary: 40000,
      reportingManagerId: hrU.id, emergencyContacts: [{ name: 'Kin One', relation: 'Sister', mobile: '9811122233' }],
    });
    let off1;
    {
      console.log('\n[3] Office employee');
      const seqBefore = (await db.query(`SELECT next_value FROM employee_id_sequences WHERE prefix = 'HG-OFF-'`)).rows[0]?.next_value ?? null;
      const body = { ...base(), panNumber: `AB${String(tag).slice(-3)}CD1234E`.slice(0, 0) || `P${String.fromCharCode(65 + (Number(tag) % 26))}QRS${String(tag).slice(-4)}T`, aadhaarNumber: `2${tag}${'98765'}`.slice(0, 12) };
      const c = await req('POST', '/employees', { token: hrT, body });
      off1 = c.body?.employee;
      check('HR creates an office employee', ok2xx(c) && !!off1?.id, { s: c.status, m: msg(c) });
      if (off1) made.employees.push(off1.id);
      check('ID comes from the office counter (HG-OFF-…)', /^HG-OFF-\d{4}$/.test(off1?.employeeId ?? ''), off1?.employeeId);
      check('…and the counter moved on', seqBefore === null || Number((await db.query(`SELECT next_value FROM employee_id_sequences WHERE prefix = 'HG-OFF-'`)).rows[0].next_value) === Number(seqBefore) + 1);
      const u = (await db.query(`SELECT u.role, u.metadata FROM users u JOIN employees e ON e.user_id = u.id WHERE e.id = $1`, [off1?.id])).rows[0];
      check('an EMPLOYEE login was made (OTP only, no password)', u?.role === 'EMPLOYEE' && u?.metadata?.otp_only === true, u);
      if (u) made.users.push((await db.query(`SELECT user_id FROM employees WHERE id = $1`, [off1.id])).rows[0].user_id);
      check('department / designation text kept filled (old screens, invoices)', off1?.department === deptA.name && off1?.designation === desigA.name, { d: off1?.department, g: off1?.designation });
      check('reporting manager linked', off1?.reportingManagerId === hrU.id && off1?.reportingManagerUser?.fullName);
      const h = (await req('GET', `/employees/${off1?.id}/job-history`, { token: hrT })).body ?? [];
      check('a "joined" history row is written', h.some((r) => r.field === 'joined'), h.map((r) => r.field));
      const miss = await req('POST', '/employees', { token: hrT, body: { ...base(), departmentId: undefined } });
      check('a missing department is refused', miss.status === 400 && /departmentId/.test(msg(miss)), msg(miss));
      const pin = await req('POST', '/employees', { token: hrT, body: { ...base(), pincode: '12' } });
      check('a bad pincode is refused', pin.status === 400 && /pincode/.test(msg(pin)));
      const kid = await req('POST', '/employees', { token: hrT, body: { ...base(), dateOfBirth: '2015-01-01' } });
      check('an under-18 date of birth is refused', kid.status === 400 && /18/.test(msg(kid)));
      const dupM = await req('POST', '/employees', { token: hrT, body: { ...base(), mobile: off1?.mobile } });
      check('a duplicate mobile is refused (409)', dupM.status === 409, { s: dupM.status, m: msg(dupM) });
      const dupP = await req('POST', '/employees', { token: hrT, body: { ...base(), panNumber: body.panNumber } });
      check('a duplicate PAN is refused (409)', dupP.status === 409 && /PAN/.test(msg(dupP)), msg(dupP));
      const dupA = await req('POST', '/employees', { token: hrT, body: { ...base(), aadhaarNumber: body.aadhaarNumber } });
      check('a duplicate Aadhaar is refused (409)', dupA.status === 409 && /Aadhaar/.test(msg(dupA)), msg(dupA));
      const pending = (await req('GET', '/hrms/backfill-field-staff', { token: hrT })).body;
      check('the field-staff backfill preview answers', typeof pending?.count === 'number', pending);
      off1.__pan = body.panNumber; off1.__aadhaar = body.aadhaarNumber;
    }

    // ── [4] field category direct create ───────────────────────────────────
    {
      console.log('\n[4] Field category');
      const noOv = await req('POST', '/employees', { token: hrT, body: { ...base(), categoryId: fieldCat.id } });
      check('refused without an override reason', noOv.status === 400 && code(noOv) === 'FIELD_NEEDS_PIPELINE', { s: noOv.status, c: code(noOv) });
      const ov = await req('POST', '/employees', { token: hrT, body: { ...base(), categoryId: fieldCat.id, overrideReason: 'Agency transfer, pipeline docs on paper' } });
      const fe = ov.body?.employee;
      check('created with an override reason', ok2xx(ov) && /^HG-FLD-\d{4}$/.test(fe?.employeeId ?? ''), { s: ov.status, id: fe?.employeeId, m: msg(ov) });
      if (fe) { made.employees.push(fe.id); const uid = (await db.query(`SELECT user_id FROM employees WHERE id = $1`, [fe.id])).rows[0]?.user_id; if (uid) made.users.push(uid); }
      const a = (await db.query(`SELECT metadata FROM audit_logs WHERE event = 'EMPLOYEE_DIRECT_CREATE_OVERRIDE' AND entity_id = $1`, [fe?.id])).rows[0];
      check('…and the override is audited with the reason', /Agency transfer/.test(a?.metadata?.reason ?? ''), a);
      const sr = await req('POST', '/employees', { token: hrT, body: { ...base(), staffApplicantId: '00000000-0000-0000-0000-000000000000' } });
      check('a pipeline candidate still goes through onboarding, not here', sr.status >= 400);
    }

    // ── [5] Aadhaar at rest and on screen ──────────────────────────────────
    {
      console.log('\n[5] Aadhaar encrypted, masked by role');
      const row = (await db.query(`SELECT aadhaar_enc, aadhaar_last4, aadhaar_hash, row_to_json(e)::text AS j FROM employees e WHERE id = $1`, [off1.id])).rows[0];
      check('stored encrypted (v1:…), last 4 and hash beside it', row.aadhaar_enc?.startsWith('v1:') && row.aadhaar_last4 === off1.__aadhaar.slice(-4) && row.aadhaar_hash?.length === 64);
      check('the plain number is nowhere in the employee row', !row.j.includes(off1.__aadhaar));
      const asHr = (await req('GET', `/employees/${off1.id}/profile`, { token: hrT })).body;
      check('HR sees the full Aadhaar and PAN', asHr?.statutory?.aadhaar_number === off1.__aadhaar && asHr?.statutory?.pan_number === off1.__pan, asHr?.statutory);
      const asFin = (await req('GET', `/employees/${off1.id}/profile`, { token: finT })).body;
      check('Finance sees Aadhaar masked (PAN in full)', /^XXXX-XXXX-\d{4}$/.test(asFin?.statutory?.aadhaar_number ?? '') && asFin?.statutory?.pan_number === off1.__pan, asFin?.statutory);
      const asRm = (await req('GET', `/employees/${off1.id}/profile`, { token: rmT })).body;
      check('RM sees both masked', /^XXXX/.test(asRm?.statutory?.aadhaar_number ?? '') && /^XXXXXX/.test(asRm?.statutory?.pan_number ?? ''), asRm?.statutory);
      const leak = (await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE created_at >= $1 AND (before::text LIKE $2 OR after::text LIKE $2 OR metadata::text LIKE $2)`, [started, `%${off1.__aadhaar}%`])).rows[0].n;
      check('no audit row holds the plain Aadhaar', leak === 0, leak);
    }

    // ── [6] changes, history, older screens ────────────────────────────────
    {
      console.log('\n[6] Job history');
      const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      const mv = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { designationId: desigB.id, gradeId: made.grades[0], effectiveFrom: '2026-12-15', reason: 'Promoted to officer' } });
      check('a designation + grade change saves', ok2xx(mv) && mv.body?.changed?.includes('designationId'), { s: mv.status, m: msg(mv) });
      const h = (await req('GET', `/employees/${off1.id}/job-history`, { token: hrT })).body ?? [];
      const dh = h.find((r) => r.field === 'designation');
      check('history: old → new by name, effective date, reason, who', dh?.oldValue === desigA.name && dh?.newValue === desigB.name && dh?.effectiveFrom?.startsWith('2026-12-15') && dh?.reason === 'Promoted to officer' && dh?.changed_by_name, dh);
      check('…and a grade row', h.some((r) => r.field === 'grade' && r.newValue === 'P1 Grade'));
      const sal = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { salary: 45000 } });
      check('a salary change without a reason is refused', sal.status === 400 && /reason/.test(msg(sal)));
      const fut = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { salary: 45000, reason: 'Future raise', effectiveFrom: '2099-01-01' } });
      check('a future effective date is refused', fut.status === 400 && /future/.test(msg(fut)));
      const raise = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { salary: 45000, reason: 'Annual revision' } });
      check('with a reason it saves', ok2xx(raise));
      const legacy = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { department: dept1.name, fullName: `P1 Office Renamed ${tag}` } });
      const after = (await db.query(`SELECT employee_id, department_id, department, full_name FROM employees WHERE id = $1`, [off1.id])).rows[0];
      check('an older screen sending the department by name still saves', ok2xx(legacy) && after.department_id === dept1.id && after.department === dept1.name, { s: legacy.status, m: msg(legacy) });
      check('the employee ID does not change with the name', after.employee_id === off1.employeeId && after.full_name.includes('Renamed'), after);
      const unknown = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { department: 'No Such Dept' } });
      check('an unknown department name is refused with a hint', unknown.status === 400 && /Organisation/.test(msg(unknown)));
      const conf = await req('PATCH', `/employees/${off1.id}/status`, { token: hrT, body: { status: 'Confirmed', reason: 'Probation done' } });
      check('status → Confirmed (with a reason) is history too', ok2xx(conf) && (await db.query(`SELECT 1 FROM employee_job_history WHERE employee_id = $1 AND field = 'status' AND new_value = 'Confirmed'`, [off1.id])).rows.length === 1);
      const bad = await req('PATCH', `/employees/${off1.id}/status`, { token: hrT, body: { status: 'Exited' } });
      check('Exited is not a status change (exit flow)', bad.status === 400);
      void today;
    }

    // ── [7] maker-checker ──────────────────────────────────────────────────
    {
      console.log('\n[7] Maker-checker');
      const noR = await req('PUT', '/hrms/settings', { token: hrT, body: { employee_maker_checker: true } });
      check('a settings change needs a reason', noR.status === 400);
      const on = await req('PUT', '/hrms/settings', { token: hrT, body: { employee_maker_checker: true, reason: 'P1 live test' } });
      check('HR switches maker-checker on', on.body?.employee_maker_checker === true);
      const upd = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { noticePeriodDays: 60, reason: 'Policy for officers' } });
      check('a change now waits for approval', upd.body?.pending_approval === true, upd.body);
      check('…and the record is not changed yet', (await db.query(`SELECT notice_period_days FROM employees WHERE id = $1`, [off1.id])).rows[0].notice_period_days !== 60);
      const rid = upd.body?.request?.id;
      const own = await req('POST', `/hrms/employee-change-requests/${rid}/approve`, { token: hrT, body: {} });
      check('the maker cannot approve their own entry (403)', own.status === 403);
      const ok = await req('POST', `/hrms/employee-change-requests/${rid}/approve`, { token: hr2T, body: { note: 'checked' } });
      check('a second HR user approves: it applies', ok2xx(ok) && (await db.query(`SELECT notice_period_days FROM employees WHERE id = $1`, [off1.id])).rows[0].notice_period_days === 60, { s: ok.status, m: msg(ok) });
      const aud = (await db.query(`SELECT metadata FROM audit_logs WHERE event = 'EMPLOYEE_UPDATED' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [off1.id])).rows[0];
      check('the audit row names both maker and checker', aud?.metadata?.requested_by === hrU.id && aud?.metadata?.approved_by === hr2.id, aud?.metadata);
      const cr = await req('POST', '/employees', { token: hrT, body: { ...base(), fullName: `P1 Pending ${tag}` } });
      check('a new employee also waits', cr.body?.pending_approval === true);
      const rej = await req('POST', `/hrms/employee-change-requests/${cr.body?.request?.id}/reject`, { token: hr2T, body: {} });
      check('a rejection needs a note', rej.status === 400);
      const rej2 = await req('POST', `/hrms/employee-change-requests/${cr.body?.request?.id}/reject`, { token: hr2T, body: { note: 'Duplicate of an earlier entry' } });
      check('rejected: nobody created', ok2xx(rej2) && !(await db.query(`SELECT 1 FROM employees WHERE full_name = $1`, [`P1 Pending ${tag}`])).rows.length);
      await req('PUT', '/hrms/settings', { token: hrT, body: { employee_maker_checker: false, reason: 'P1 live test done' } });
    }

    // ── [8] family ─────────────────────────────────────────────────────────
    {
      console.log('\n[8] Family and nominees');
      const a = await req('POST', `/employees/${off1.id}/family`, { token: hrT, body: { name: 'Ravi', relation: 'SPOUSE', nomineeSharePct: 60, isDependent: true, insuranceEligible: true } });
      check('add a spouse as 60% nominee', ok2xx(a) && a.body?.isNominee === true, msg(a));
      const b = await req('POST', `/employees/${off1.id}/family`, { token: hrT, body: { name: 'Mira', relation: 'CHILD', nomineeSharePct: 50 } });
      check('shares cannot pass 100%', b.status === 400 && /100/.test(msg(b)));
      const b2 = await req('POST', `/employees/${off1.id}/family`, { token: hrT, body: { name: 'Mira', relation: 'CHILD', nomineeSharePct: 40 } });
      check('60 + 40 is fine', ok2xx(b2));
      const bad = await req('POST', `/employees/${off1.id}/family`, { token: hrT, body: { name: 'X', relation: 'COUSIN' } });
      check('an unknown relation is refused', bad.status === 400);
      const up = await req('PUT', `/employees/${off1.id}/family/${a.body?.id}`, { token: hrT, body: { nomineeSharePct: 50 } });
      check('update a share', ok2xx(up) && Number(up.body?.nomineeSharePct) === 50);
      const del = await req('DELETE', `/employees/${off1.id}/family/${b2.body?.id}`, { token: hrT });
      check('remove a member', ok2xx(del) && (await db.query(`SELECT COUNT(*)::int n FROM employee_family_members WHERE employee_id = $1`, [off1.id])).rows[0].n === 1);
      check('RM cannot change family (403)', (await req('POST', `/employees/${off1.id}/family`, { token: rmT, body: { name: 'Y', relation: 'OTHER' } })).status === 403);
    }

    // ── [9] bank ───────────────────────────────────────────────────────────
    {
      console.log('\n[9] Bank account with history');
      const nr = await req('POST', `/employees/${off1.id}/bank`, { token: hrT, body: { accountHolderName: 'P1', accountNumber: '123456789012', ifsc: 'HDFC0001234' } });
      check('a bank change needs a reason', nr.status === 400);
      const bi = await req('POST', `/employees/${off1.id}/bank`, { token: hrT, body: { accountHolderName: 'P1', accountNumber: '123456789012', ifsc: 'BAD', reason: 'Salary account' } });
      check('a bad IFSC is refused', bi.status === 400 && /ifsc/.test(msg(bi)));
      const b1 = await req('POST', `/employees/${off1.id}/bank`, { token: hrT, body: { accountHolderName: 'P1 Office', accountNumber: '123456789012', ifsc: 'HDFC0001234', bankName: 'HDFC', reason: 'Salary account' } });
      const b2 = await req('POST', `/employees/${off1.id}/bank`, { token: hrT, body: { accountHolderName: 'P1 Office', accountNumber: '998877665544', ifsc: 'ICIC0004321', reason: 'Moved bank, letter seen' } });
      const hist = (await req('GET', `/employees/${off1.id}/bank`, { token: hrT })).body;
      check('the newest account is current, the old one kept', ok2xx(b1) && ok2xx(b2) && hist?.current?.account_number === '998877665544' && hist?.history?.length === 2 && hist.history.filter((h) => h.isCurrent).length === 1, hist);
      const rmBank = await req('GET', `/employees/${off1.id}/bank`, { token: rmT });
      check('RM cannot read bank details (403)', rmBank.status === 403);
      const v = await req('POST', `/employees/${off1.id}/bank/${b2.body?.id}/verify`, { token: finT });
      check('Finance verifies it', ok2xx(v) && !!v.body?.verifiedAt, msg(v));
      check('HR cannot verify (403)', (await req('POST', `/employees/${off1.id}/bank/${b1.body?.id}/verify`, { token: hrT })).status === 403);
      const a = (await db.query(`SELECT after FROM audit_logs WHERE event = 'EMPLOYEE_BANK_CHANGE' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [off1.id])).rows[0];
      check('the audit row has the account masked', a && !JSON.stringify(a).includes('998877665544'), a);
    }

    // ── [10] custom fields ─────────────────────────────────────────────────
    {
      console.log('\n[10] Custom fields');
      const d = await req('POST', '/hrms/custom-fields', { token: hrT, body: { key: `shirt_${tag}`, label: 'Shirt size', type: 'select', options: ['S', 'M', 'L'], appliesTo: 'OFFICE' } });
      check('HR adds a select field', ok2xx(d), msg(d));
      if (d.body?.id) made.defs.push(d.body.id);
      const bad = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { customFields: { [`shirt_${tag}`]: 'XXL' } } });
      check('a value not in the options is refused', bad.status === 400 && /Shirt size/.test(msg(bad)));
      const good = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { customFields: { [`shirt_${tag}`]: 'M' } } });
      check('a valid value is stored', ok2xx(good) && (await db.query(`SELECT custom_fields FROM employees WHERE id = $1`, [off1.id])).rows[0].custom_fields[`shirt_${tag}`] === 'M');
      const unk = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { customFields: { nope_field: 'x' } } });
      check('an unknown field is refused', unk.status === 400);
      await req('PUT', `/hrms/custom-fields/${d.body?.id}`, { token: hrT, body: { isActive: false } });
    }

    // ── [11] EMPLOYEE self-service ─────────────────────────────────────────
    {
      console.log('\n[11] EMPLOYEE signs in by OTP');
      const empMobile = (await db.query(`SELECT mobile FROM employees WHERE id = $1`, [off1.id])).rows[0].mobile;
      const s = await req('POST', '/auth/otp/send', { body: { phone: empMobile } });
      check('OTP login is offered to the EMPLOYEE role', s.body?.is_registered === true && s.body?.use_password_login === false, s.body);
      const v = await req('POST', '/auth/otp/verify', { body: { phone: empMobile, otp: '123456' } });
      const et = v.body?.access_token;
      check('the employee signs in', !!et, { s: v.status, m: msg(v) });
      const me = await req('GET', '/me/profile', { token: et });
      check('/me/profile is their own record', me.body?.id === off1.id && me.body?.employeeId === off1.employeeId, { s: me.status, m: msg(me) });
      check('their Aadhaar, PAN and bank are masked', /^XXXX/.test(me.body?.statutory?.aadhaar_number ?? '') && /^XXXXXX/.test(me.body?.statutory?.pan_number ?? '') && /^X+\d{4}$/.test(me.body?.bank?.account_number ?? ''), { s: me.body?.statutory, b: me.body?.bank });
      check('HR-only parts are left out', me.body && !('custom_field_defs' in me.body) && !('pending_change_requests' in me.body));
      const mh = await req('GET', '/me/job-history', { token: et });
      check('/me/job-history lists their changes, without who made them', ok2xx(mh) && mh.body.length > 0 && !('changedBy' in mh.body[0]));
      check('an employee cannot read someone else (403)', (await req('GET', `/employees/${off1.id}/profile`, { token: et })).status === 403);
      const none = await req('GET', '/me/profile', { token: rmT });
      check('a login with no employee record gets 404', none.status === 404);
    }

    // ── [12] bulk upload and export ───────────────────────────────────────
    {
      console.log('\n[12] Bulk upload and export');
      const tpl = await raw('GET', '/hrms/employees/import-template', { token: hrT });
      const tbuf = Buffer.from(await tpl.arrayBuffer());
      const head = x.readXlsx(tbuf)[0];
      check('the template downloads with the header row', tpl.status === 200 && head[0] === 'full_name' && head.includes('designation'), head?.slice(0, 4));
      const hdr = head.filter((h) => !h.startsWith('cf_'));
      const row = (o) => hdr.map((h) => o[h] ?? '');
      const good = { full_name: `P1 Bulk A ${tag}`, mobile: mobile(), date_of_birth: '12/03/1990', gender: 'Male', address: '1 Bulk St', city: 'Pune', state: 'Maharashtra', pincode: '411001', joining_date: '2026-12-10', category: office.name, branch: ref.branches.find((b) => b.id === HQ)?.name ?? ref.branches[0].name, department: deptA.code, designation: desigA.name, employment_type: 'Permanent' };
      const good2 = { ...good, full_name: `P1 Bulk B ${tag}`, mobile: mobile() };
      const badRow = { ...good, full_name: `P1 Bulk C ${tag}`, mobile: good.mobile, category: fieldCat.name, date_of_birth: 'soon' };
      const mk = (rows) => { const f = new FormData(); f.append('file', new Blob([x.writeXlsx([{ name: 'Employees', rows: [hdr, ...rows.map(row)] }])]), 'emp.xlsx'); return f; };
      const chk = await req('POST', '/hrms/employees/import?mode=check', { token: hrT, form: mk([good, good2, badRow]) });
      const r3 = chk.body?.rows?.find((r) => r.row === 4);
      check('check lists errors by row', chk.body?.total === 3 && chk.body?.errors === 1 && r3?.errors.some((e) => /field category/.test(e)) && r3?.errors.some((e) => /same as row 2/.test(e)) && r3?.errors.some((e) => /date_of_birth/.test(e)), chk.body?.rows);
      const refused = await req('POST', '/hrms/employees/import?mode=commit', { token: hrT, form: mk([good, good2, badRow]) });
      check('commit refuses while any row has an error; nothing saved', refused.body?.committed === false && !(await db.query(`SELECT 1 FROM employees WHERE full_name = $1`, [good.full_name])).rows.length, refused.body?.message);
      const ok = await req('POST', '/hrms/employees/import?mode=commit', { token: hrT, form: mk([good, good2]) });
      check('a clean file creates every row', ok.body?.committed === true && ok.body?.created === 2, ok.body);
      for (const r of ok.body?.results ?? []) {
        const e = (await db.query(`SELECT id, user_id FROM employees WHERE employee_id = $1`, [r.employee_id])).rows[0];
        if (e) { made.employees.push(e.id); if (e.user_id) made.users.push(e.user_id); }
      }
      const csvForm = new FormData(); csvForm.append('file', new Blob([x.writeCsv([hdr, row({ ...good, mobile: mobile(), full_name: 'P1 CSV' })])]), 'emp.csv');
      const csv = await req('POST', '/hrms/employees/import?mode=check', { token: hrT, form: csvForm });
      check('a CSV file is read too', csv.body?.total === 1, csv.body);
      const ex = await raw('GET', '/hrms/employees/export?status=working&kind=OFFICE', { token: finT });
      const exRows = x.readXlsx(Buffer.from(await ex.arrayBuffer()));
      const mine = exRows.find((r) => r[0] === off1.employeeId);
      const ai = exRows[0].indexOf('aadhaar'); const bi = exRows[0].indexOf('bank_account'); const pi = exRows[0].indexOf('pan');
      check('Finance exports: Aadhaar masked, PAN and bank in full', ex.status === 200 && /^XXXX-XXXX-\d{4}$/.test(mine?.[ai] ?? '') && mine?.[pi] === off1.__pan && mine?.[bi] === '998877665544', mine && { a: mine[ai], p: mine[pi], b: mine[bi] });
      const rmEx = await raw('GET', '/hrms/employees/export', { token: rmT });
      check('RM cannot export (403)', rmEx.status === 403);
      const log = (await db.query(`SELECT masked, row_count FROM employee_export_logs WHERE exported_by = (SELECT id FROM users WHERE phone = $1) AND created_at >= $2 ORDER BY created_at DESC LIMIT 1`, [FIN_PHONE, started])).rows[0];
      check('the export is logged (rows, masked)', log?.masked === true && log?.row_count > 0, log);
    }

    // ── [13] status rules ──────────────────────────────────────────────────
    {
      console.log('\n[13] Status rules and exit');
      const M = 3, Y = 2031;
      const existing = Number((await db.query(`SELECT COUNT(*) FROM payroll_processing_batches WHERE month = $1 AND year = $2`, [M, Y])).rows[0].count);
      if (existing) console.log('  (skip payroll part: a batch for 3/2031 exists)');
      else {
        const off2 = made.employees[made.employees.length - 1];
        await db.query(`UPDATE employees SET status = 'Probation' WHERE id = $1`, [off1.id]);
        await db.query(`UPDATE employees SET status = 'Suspended' WHERE id = $1`, [off2]);
        for (const id of [off1.id, off2]) await db.query(`INSERT INTO attendance (id, employee_id, date, status, created_at, updated_at) VALUES (gen_random_uuid(), $1, '2031-03-03', 'Present', NOW(), NOW())`, [id]);
        const b = await req('POST', '/enterprise-payroll/process-batch', { token: hrT, body: { month: M, year: Y } });
        if (b.body?.id) made.batches.push(b.body.id);
        const rows = b.body?.id ? (await db.query(`SELECT employee_id FROM payroll_details WHERE batch_id = $1`, [b.body.id])).rows.map((r) => r.employee_id) : [];
        check('a Probation employee is in the payroll batch', rows.includes(off1.id), { s: b.status, m: msg(b), rows: rows.length });
        check('a Suspended employee is not', !rows.includes(off2));
        await db.query(`DELETE FROM attendance WHERE date = '2031-03-03' AND employee_id = ANY($1::uuid[])`, [[off1.id, off2]]);
        await db.query(`UPDATE employees SET status = 'Confirmed' WHERE id = $1`, [off1.id]);
      }
      const ex = await req('POST', `/employees/${off1.id}/exit`, { token: hrT, body: { channel: 'OFFLINE', reason: 'Moved city', exitDate: '2026-12-29' } });
      const e = (await db.query(`SELECT status, exit_date::text FROM employees WHERE id = $1`, [off1.id])).rows[0];
      check('exit: status Exited with the date', ok2xx(ex) && e.status === 'Exited' && e.exit_date === '2026-12-29', { e, m: msg(ex) });
      check('…and a history row', (await db.query(`SELECT 1 FROM employee_job_history WHERE employee_id = $1 AND field = 'status' AND new_value = 'Exited'`, [off1.id])).rows.length === 1);
      const after = await req('PUT', `/employees/${off1.id}`, { token: hrT, body: { salary: 1, reason: 'after exit' } });
      check('an exited record is read-only', after.status === 400 && /exited/.test(msg(after)));
    }

    // ── [14] backfill ──────────────────────────────────────────────────────
    {
      console.log('\n[14] Backfill of placed field staff');
      const { rows: [su] } = await db.query(`INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at) VALUES (gen_random_uuid(), 'STAFF', 'P1 Field Cook', $1, $2, true, $3, NOW()) RETURNING id, phone`, [`82${tag}77`, hash, HQ]);
      made.users.push(su.id);
      const { rows: [s] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, pipeline_stage, assigned_rm_id, branch_id, user_id, metadata, updated_at)
         VALUES (gen_random_uuid(), $1, 'COOK', 'P1 Field Cook', '1988-02-02', $2, '9 Kitchen Rd', 'S5_DEPLOY', $3, $4, $5, '{"gender":"FEMALE","city":"Delhi","pincode":"110001"}'::jsonb, NOW()) RETURNING id`,
        [`ZP1B-${tag}`, su.phone, rmU.id, HQ, su.id]);
      made.staff.push(s.id);
      const cust = await createCustomer(db, 'P1Bf'); made.customers.push(cust);
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, staff_salary, management_fee, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, 15000, 2000, '2026-11-20', NOW(), NOW()) RETURNING id`, [s.id, cust.customerId, HQ, rmU.id]);
      made.placements.push(p.id);
      const pv = await req('GET', '/hrms/backfill-field-staff', { token: hrT });
      check('the preview lists the placed cook', pv.body?.items?.some((c) => c.id === s.id), pv.body?.count);
      const run = await req('POST', '/hrms/backfill-field-staff', { token: hrT, body: { staff_ids: [s.id] } });
      check('backfill creates the record', run.body?.created === 1, run.body);
      const e = (await db.query(
        `SELECT e.id, e.employee_id, e.designation, d.staff_series, e.reporting_manager_id, e.work_arrangement, e.department, e.salary::numeric, e.staff_applicant_id
           FROM employees e LEFT JOIN designations d ON d.id = e.designation_id WHERE e.staff_applicant_id = $1`, [s.id])).rows[0];
      if (e) made.employees.push(e.id);
      check('designation from the series (Cook), department filled, FIELD, field ID', e?.staff_series === 'COOK' && e?.designation === 'Cook' && e?.department === 'Kitchen Services' && e?.work_arrangement === 'FIELD' && /^HG-FLD-/.test(e?.employee_id ?? ''), e);
      check('reporting manager = their RM', e?.reporting_manager_id === rmU.id);
      check('salary from the placement (record only)', Number(e?.salary) === 15000, e?.salary);
      const again = await req('GET', '/hrms/backfill-field-staff', { token: hrT });
      check('no longer pending', !again.body?.items?.some((c) => c.id === s.id));
      const bk = await req('POST', `/employees/${e?.id}/bank`, { token: hrT, body: { accountHolderName: 'P1 Field Cook', accountNumber: '556677889900', ifsc: 'SBIN0001111', reason: 'Staff gave passbook' } });
      const sb = (await db.query(`SELECT account_number, is_verified FROM staff_bank_accounts WHERE staff_id = $1`, [s.id])).rows[0];
      check('a field employee\'s bank change reaches the staff record payroll reads', ok2xx(bk) && sb?.account_number === '556677889900' && sb?.is_verified === false, sb);
      const ss = await req('PUT', `/employees/${e?.id}`, { token: hrT, body: { aadhaarNumber: '123412341234', reason: 'x' } });
      check('a field employee\'s Aadhaar stays with the pipeline record', ss.status === 400 && /pipeline/.test(msg(ss)));
    }
  } catch (e) {
    fail++;
    console.log(`  FAIL  run stopped: ${e.stack || e.message}`);
  } finally {
    for (const b of made.batches) {
      await db.query(`DELETE FROM payroll_details WHERE batch_id = $1`, [b]).catch(() => {});
      await db.query(`DELETE FROM payroll_approval_workflows WHERE batch_id = $1`, [b]).catch(() => {});
      await db.query(`DELETE FROM payroll_processing_batches WHERE id = $1`, [b]).catch(() => {});
    }
    await db.query(`DELETE FROM system_settings WHERE key = ANY($1)`, [SET_KEYS]).catch(() => {});
    for (const s of settingsBefore) await db.query(`INSERT INTO system_settings (id, key, value, updated_at) VALUES (gen_random_uuid(), $1, $2::jsonb, NOW())`, [s.key, JSON.stringify(s.value)]).catch(() => {});
    await db.query(`DELETE FROM employee_change_requests WHERE created_at >= $1`, [started]).catch(() => {});
    if (made.employees.length) {
      await db.query(`DELETE FROM attendance WHERE employee_id = ANY($1::uuid[])`, [made.employees]).catch(() => {});
      await db.query(`DELETE FROM employees WHERE id = ANY($1::uuid[])`, [made.employees]).catch((e) => console.log('  cleanup employees:', e.message));
    }
    for (const p of made.placements) {
      await db.query(`DELETE FROM staff_daily_attendance WHERE placement_id = $1`, [p]).catch(() => {});
      await db.query(`DELETE FROM placements WHERE id = $1`, [p]).catch((e) => console.log('  cleanup placement:', e.message));
    }
    for (const s of made.staff) {
      await db.query(`DELETE FROM staff_bank_accounts WHERE staff_id = $1`, [s]).catch(() => {});
      await db.query(`DELETE FROM pipeline_events WHERE staff_id = $1`, [s]).catch(() => {});
      await db.query(`UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id = $1`, [s]).catch(() => {});
    }
    for (const c of made.customers) await c.teardown().catch(() => {});
    await db.query(`DELETE FROM employee_custom_field_defs WHERE id = ANY($1::uuid[])`, [made.defs]).catch(() => {});
    await db.query(`UPDATE designations SET grade_id = NULL WHERE grade_id = ANY($1::uuid[])`, [made.grades]).catch(() => {});
    await db.query(`DELETE FROM designations WHERE id = ANY($1::uuid[])`, [made.designations]).catch((e) => console.log('  cleanup designations:', e.message));
    await db.query(`DELETE FROM departments WHERE id = ANY($1::uuid[])`, [made.departments]).catch((e) => console.log('  cleanup departments:', e.message));
    await db.query(`DELETE FROM grades WHERE id = ANY($1::uuid[])`, [made.grades]).catch((e) => console.log('  cleanup grades:', e.message));
    await db.query(`DELETE FROM org_change_requests WHERE created_at >= $1`, [started]).catch(() => {});
    await db.query(`DELETE FROM employee_export_logs WHERE created_at >= $1`, [started]).catch(() => {});
    await db.query(`DELETE FROM audit_logs WHERE created_at >= $1 AND (event LIKE 'EMPLOYEE_%' OR event LIKE 'ORG_%' OR event = 'HRMS_SETTINGS_CHANGE' OR entity_id = ANY($2::uuid[]))`, [started, made.employees]).catch(() => {});
    await db.query(`DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM login_audits WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    for (const u of made.users) {
      await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [u]).catch(() => {});
      await db.query(`DELETE FROM users WHERE id = $1`, [u]).catch((e) => console.log('  cleanup user:', e.message));
    }
    await db.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
