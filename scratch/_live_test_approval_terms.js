/**
 * Live HTTP test: Terms consent + weekly/monthly attendance approval + the invoice gate (2026-12-22).
 *
 *   T&C   GET /legal/*, consent_required on OTP verify and /me/onboarding, POST /me/consents,
 *         the consent gate (switch), terms_version on a staff request, a new version asks again,
 *         Admin publish / consent log / settings.
 *   Cards GET /client/attendance/cards (week Mon–Sun, month), approve, disputed / not-ended refusals,
 *         RM view + approve on behalf, a changed day undoes the approval.
 *   Gate  the invoice waits for the month approval (monthly) or every week (weekly cycle).
 *
 * Writes its own client, staff, placement and attendance and removes them at the end; puts the two
 * switches back as they were and deletes any Terms version it published.
 *
 *   TEST_BASE=http://localhost:3121/api/v1 DATABASE_URL=... node scratch/_live_test_approval_terms.js
 */
const { Client } = require('pg');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Password@123'];
const RM_PHONE = '9800000002';
const ADMIN_PHONE = '9800000003';
const FIN_PHONE = '9800000004';
const HQ = '00000000-0000-0000-0000-000000000001';
const OTP = process.env.AUTH_MOCK_OTP || '123456';

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 400) : ''}`); }
}
async function req(method, path, { token, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 8) { await new Promise((r) => setTimeout(r, 8000 * (attempt + 1))); continue; }
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json?.data !== undefined && json?.success !== undefined ? json.data : json, raw: json };
  }
}
const errOf = (r) => r.raw?.error?.error ?? r.raw?.message?.error ?? r.raw?.error ?? r.body?.error;
const msg = (r) => String(r.raw?.message?.message ?? r.raw?.message ?? r.raw?.error?.message ?? '');
const blob = (r) => JSON.stringify(r.raw ?? {});
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret) {
  const { createHmac } = require('crypto');
  let bits = 0, value = 0; const out = [];
  for (const ch of String(secret).toUpperCase()) { const i = BASE32.indexOf(ch); if (i < 0) continue; value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; } }
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const d = createHmac('sha1', Buffer.from(out)).update(buf).digest(); const o = d[d.length - 1] & 0x0f;
  return String((((d[o] & 0x7f) << 24) | ((d[o + 1] & 0xff) << 16) | ((d[o + 2] & 0xff) << 8) | (d[o + 3] & 0xff)) % 1000000).padStart(6, '0');
}
let DBREF;
async function login(phone) {
  const saved = ((await DBREF.query(`SELECT metadata FROM users WHERE phone = $1`, [phone])).rows[0]?.metadata ?? {}).totp_secret;
  for (const password of PASSWORDS) {
    let r = await req('POST', '/auth/login', { body: { phone, password, ...(saved ? { totp: totp(saved) } : {}) } });
    // Admin without 2FA yet: the answer carries the secret — resubmit with a code from it.
    if (!r.body?.access_token && r.body?.totp_secret) {
      r = await req('POST', '/auth/login', { body: { phone, password, totp: totp(r.body.totp_secret) } });
    }
    if (r.body?.access_token) return r.body.access_token;
  }
  throw new Error(`login failed for ${phone}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const istDate = (off = 0) => new Date(Date.now() + 330 * 60_000 + off * 86_400_000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7));
const tag = `ZA${Date.now() % 100000}`;

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  DBREF = db;
  const made = { staff: [], placements: [], customers: [], phones: [], docs: [] };
  const { rows: settingsBefore } = await db.query(
    `SELECT key, value FROM system_settings WHERE key IN ('legal.consent_gate_enabled','billing.period_approval_required')`);
  try {
    const [rmToken, adminToken, finToken] = [await login(RM_PHONE), await login(ADMIN_PHONE), await login(FIN_PHONE)];
    const { rows: [rm] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);

    // ══ Terms & Privacy ═══════════════════════════════════════════════════
    console.log('\nTerms & Privacy');
    const terms = await req('GET', '/legal/terms');
    check('GET /legal/terms is public: the client Terms, with text and html', terms.status === 200 && terms.body.type === 'CLIENT_TERMS' && /<h2>/.test(terms.body.body_html), terms.body?.type);
    const staffTerms = await req('GET', '/legal/staff-terms');
    check('GET /legal/staff-terms: the staff Terms (also /legal/terms?role=staff)', staffTerms.body?.type === 'STAFF_TERMS' && (await req('GET', '/legal/terms?role=staff')).body?.type === 'STAFF_TERMS');
    check('the two Terms are different texts', staffTerms.body?.body_md !== terms.body?.body_md);
    const privacy = await req('GET', '/legal/privacy');
    check('GET /legal/privacy is public', privacy.status === 200 && privacy.body.type === 'PRIVACY');
    check('unknown document → 400', (await req('GET', '/legal/cookies')).status === 400);
    const TV = terms.body.version;
    const PV = privacy.body.version;

    await req('PUT', '/admin/legal/settings', { token: adminToken, body: { consent_gate_enabled: false, period_approval_required: true } });

    const clientPhone = '7' + String(Date.now()).slice(-8) + '3';
    made.phones.push(clientPhone);
    await req('POST', '/auth/otp/send', { body: { phone: clientPhone } });
    const v = await req('POST', '/auth/otp/verify', { body: { phone: clientPhone, otp: OTP, role: 'CLIENT', full_name: `${tag} Home` } });
    const clientToken = v.body?.access_token;
    const cr = v.body?.consent_required ?? [];
    check('client sign-up answer lists the client Terms and Privacy', cr.length === 2 && cr.some((x) => x.type === 'CLIENT_TERMS' && x.version === TV) && !cr.some((x) => x.type === 'STAFF_TERMS'), cr);
    const staffPhone = '7' + String(Date.now()).slice(-8) + '4';
    made.phones.push(staffPhone);
    await req('POST', '/auth/otp/send', { body: { phone: staffPhone } });
    const sv = await req('POST', '/auth/otp/verify', { body: { phone: staffPhone, otp: OTP, role: 'STAFF', full_name: `${tag} Staffer` } });
    const scr = sv.body?.consent_required ?? [];
    check('staff sign-up answer lists the staff Terms and Privacy', scr.length === 2 && scr.some((x) => x.type === 'STAFF_TERMS') && !scr.some((x) => x.type === 'CLIENT_TERMS'), scr);
    const wrong = await req('POST', '/me/consents', { token: sv.body?.access_token, body: { accept: [{ type: 'CLIENT_TERMS', version: TV }] } });
    check('staff cannot accept the client Terms → 400', wrong.status === 400, wrong.status);
    const sok = await req('POST', '/me/consents', { token: sv.body?.access_token, body: { accept: scr } });
    check('staff agrees to their own → done', sok.status === 201 && sok.body.consent_required.length === 0, sok.body);
    const { rows: [cust] } = await db.query(
      `SELECT c.id, c.user_id FROM finance_customers c JOIN users u ON u.id = c.user_id WHERE u.phone = $1`, [clientPhone]);
    made.customers.push(cust.id);
    await db.query(`UPDATE finance_customers SET address = '22 Green Park', city = 'Delhi NCR', state = 'Delhi', pincode = '110016', lat = 28.5592, lng = 77.2066 WHERE id = $1`, [cust.id]);

    const ob = await req('GET', '/me/onboarding', { token: clientToken });
    check('/me/onboarding carries consent_required', Array.isArray(ob.body?.consent_required) && ob.body.consent_required.length === 2, ob.body);

    const reqBody = (extra = {}) => ({
      address: '22 Green Park, New Delhi', lat: 28.5592, lng: 77.2066, language: 'Hindi', gender_pref: 'ANY',
      series: 'UC', start_date: istDate(3), start_time: '08:00', requirements: { patient_age: 80, mobility: 'ASSISTED' }, ...extra,
    });
    // Switch off: the app in people's hands (no tick) still books.
    const r0 = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody() });
    check('switch OFF: a request without terms_version still goes through', r0.status === 201, { s: r0.status, m: msg(r0) });

    // Switch on.
    const on = await req('PUT', '/admin/legal/settings', { token: adminToken, body: { consent_gate_enabled: true } });
    check('Admin turns the consent gate on', on.status === 200 && on.body.consent_gate_enabled === true, on.body);
    const blocked = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody({ terms_version: TV }) });
    check('gate ON, not agreed: write refused 403 CONSENT_REQUIRED', blocked.status === 403 && /CONSENT_REQUIRED/.test(blob(blocked)), { s: blocked.status, b: blob(blocked) });
    check('reads still work while consent is pending', (await req('GET', '/client/staff-requests', { token: clientToken })).status === 200);
    const old = await req('POST', '/me/consents', { token: clientToken, body: { accept: [{ type: 'CLIENT_TERMS', version: TV - 1 }] } });
    check('accepting an old version → 400 OLD_VERSION', old.status === 400 && /OLD_VERSION/.test(blob(old)), blob(old));
    const ok = await req('POST', '/me/consents', { token: clientToken, body: { accept: [{ type: 'CLIENT_TERMS', version: TV }, { type: 'PRIVACY', version: PV }] } });
    check('I agree and continue → consent_required empty', ok.status === 201 && ok.body.consent_required.length === 0, ok.body);
    const again = await req('POST', '/me/consents', { token: clientToken, body: { accept: [{ type: 'CLIENT_TERMS', version: TV }] } });
    const { rows: [{ n: nSign }] } = await db.query(`SELECT count(*)::int AS n FROM user_consents WHERE user_id = $1 AND context = 'SIGNUP'`, [cust.user_id]);
    check('agreeing twice adds nothing (2 SIGNUP rows)', again.status === 201 && nSign === 2, nSign);

    const noTick = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody() });
    check('gate ON: request without terms_version → 400 TERMS_NOT_ACCEPTED', noTick.status === 400 && /TERMS_NOT_ACCEPTED/.test(blob(noTick)), blob(noTick));
    const ticked = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody({ terms_version: TV }) });
    check('request with the ticked version → 201', ticked.status === 201, { s: ticked.status, m: msg(ticked) });
    const { rows: rc } = await db.query(`SELECT staff_request_id FROM user_consents WHERE user_id = $1 AND context = 'STAFF_REQUEST'`, [cust.user_id]);
    check('the request consent is recorded with the request id', rc.length === 1 && rc[0].staff_request_id === ticked.body?.id, rc);

    // A new Terms version asks everyone again.
    const pub = await req('POST', '/admin/legal/documents', { token: adminToken, body: { type: 'CLIENT_TERMS', body_md: `## Test version ${tag}\n\nThis is a test version of the terms, long enough to publish.` } });
    check('Admin publishes client Terms v' + (TV + 1), pub.status === 201 && pub.body.version === TV + 1, pub.body);
    made.docs.push(TV + 1);
    const ob2 = await req('GET', '/me/onboarding', { token: clientToken });
    check('after a new version, consent_required asks for it', ob2.body?.consent_required?.some((x) => x.type === 'CLIENT_TERMS' && x.version === TV + 1), ob2.body?.consent_required);
    const blocked2 = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody({ terms_version: TV + 1 }) });
    check('…and writes are refused until they agree', blocked2.status === 403, blocked2.status);
    const re = await req('POST', '/me/consents', { token: clientToken, body: { accept: [{ type: 'CLIENT_TERMS', version: TV + 1 }] } });
    const { rows: [rec] } = await db.query(`SELECT context FROM user_consents WHERE user_id = $1 AND version = $2 AND doc_type = 'CLIENT_TERMS'`, [cust.user_id, TV + 1]);
    check('agreeing again is recorded as RECONSENT', re.status === 201 && rec?.context === 'RECONSENT', rec);
    const staleTick = await req('POST', '/client/staff-requests', { token: clientToken, body: reqBody({ terms_version: TV }) });
    check('a request ticking the old version → 400 with current_version', staleTick.status === 400 && /current_version/.test(blob(staleTick)), blob(staleTick));
    const log = await req('GET', `/admin/legal/consents?search=${clientPhone}`, { token: adminToken });
    check('Admin consent log shows the client', log.status === 200 && log.body.items.length >= 4 && log.body.items[0].user.phone === clientPhone, log.body?.items?.length);
    const docs = await req('GET', '/admin/legal/documents', { token: adminToken });
    check('Admin document list marks the current version', docs.body?.documents?.some((d) => d.type === 'CLIENT_TERMS' && d.version === TV + 1 && d.is_current));
    check('a client cannot publish', (await req('POST', '/admin/legal/documents', { token: clientToken, body: { type: 'CLIENT_TERMS', body_md: 'x'.repeat(60) } })).status === 403);
    await req('PUT', '/admin/legal/settings', { token: adminToken, body: { consent_gate_enabled: false } });

    // ══ Attendance cards ══════════════════════════════════════════════════
    console.log('\nWeek and month cards');
    const { rows: [{ id: staffId }] } = await db.query(
      `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address,
         pipeline_stage, assigned_rm_id, branch_id, metadata, updated_at)
       VALUES (gen_random_uuid(), $1, 'SKILLED_CARE', $2, '1990-01-01', $3, 'x', 'S5_DEPLOY', $4, $5, '{"gender":"FEMALE"}', NOW())
       RETURNING id`,
      [`${tag}-S`, `Anamika ${tag}`, '6' + String(Date.now()).slice(-9), rm.id, HQ]);
    made.staff.push(staffId);
    const { rows: [{ id: pid }] } = await db.query(
      `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours,
         trial_start_date, metadata, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED'::placement_status, 'PERMANENT', 8, '2026-10-01', '{}', NOW())
       RETURNING id`, [staffId, cust.id, HQ, rm.id]);
    made.placements.push(pid);
    const day = (date, status = 'PRESENT', source = 'STAFF_APP', cs = 'PENDING') => db.query(
      `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, source, client_status, hours_worked, marked_by, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5::staff_attendance_status, $6, $7, 8, $8, NOW()) RETURNING id`,
      [staffId, pid, HQ, date, status, source, cs, rm.id]);

    // Last finished week (Mon–Sun): Mon–Sat present from the app, Tue disputed, Sunday off.
    const W = mondayOf(istDate(-7));
    const ids = {};
    for (let i = 0; i < 6; i++) ids[i] = (await day(addDays(W, i), 'PRESENT', 'STAFF_APP', i === 1 ? 'DISPUTED' : 'PENDING')).rows[0].id;
    // This week: today.
    await day(istDate(0));
    // A whole past month (November 2026): Mon–Sat present, one HR absent day.
    const M = '2026-11';
    for (let d = 1; d <= 30; d++) {
      const iso = `${M}-${String(d).padStart(2, '0')}`;
      if (new Date(`${iso}T00:00:00Z`).getUTCDay() === 0) continue;
      await day(iso, d === 18 ? 'ABSENT' : 'PRESENT', d === 18 ? 'HR' : 'STAFF_APP', d === 18 ? 'NOT_REQUIRED' : 'PENDING');
    }

    const wk = await req('GET', `/client/attendance/cards?period=week&from=${addDays(W, 3)}`, { token: clientToken });
    const card = wk.body?.cards?.[0];
    check('week cards: period is Mon–Sun', wk.status === 200 && wk.body.period.from === W && wk.body.period.to === addDays(W, 6), wk.body?.period);
    check('one card, 7 days, Monday first', wk.body?.cards?.length === 1 && card.days.length === 7 && card.days[0].day_name === 'Monday' && card.days[0].day_short === 'M', card?.days?.[0]);
    check('days carry both the number and the name', card?.days?.[0]?.day_of_month === Number(W.slice(8, 10)) && card.days[6].day_name === 'Sunday');
    check('colours: present GREEN, disputed PURPLE, Sunday GREY', card?.days?.[0]?.color === 'GREEN' && card.days[1].color === 'PURPLE' && card.days[6].color === 'GREY', card?.days?.map((d) => d.color));
    check('card has the staff first name and label', card?.staff?.first_name === 'Anamika' && card.staff.series_label === 'Skilled Caretaker', card?.staff);
    check('disputed day → BLOCKED with a reason', card?.approval?.status === 'BLOCKED' && /RM review/.test(card.approval.blocked_reason), card?.approval);
    const wb = await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'week', from: W } });
    check('approving with a disputed day → 409 DAY_DISPUTED', wb.status === 409 && /DAY_DISPUTED/.test(blob(wb)), blob(wb));
    const res = await req('POST', `/rm/attendance/${ids[1]}/resolve`, { token: rmToken, body: { status: 'PRESENT', note: 'Checked with family, she came' } });
    check('RM resolves the dispute', res.status === 201, { s: res.status, m: msg(res) });
    const wk2 = await req('GET', `/client/attendance/cards?period=week&from=${W}`, { token: clientToken });
    check('…card now PENDING, can_approve', wk2.body?.cards?.[0]?.approval?.status === 'PENDING' && wk2.body.cards[0].approval.can_approve === true, wk2.body?.cards?.[0]?.approval);
    const pend = await req('GET', '/client/attendance/cards/pending', { token: clientToken });
    check('pending banner counts the week and the month', pend.status === 200 && pend.body.total >= 2 && pend.body.periods.some((p) => p.type === 'WEEK' && p.from === W), pend.body);
    const wa = await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'week', from: addDays(W, 2) } });
    check('client approves the week → APPROVED via APP', wa.status === 201 && wa.body.approval.status === 'APPROVED' && wa.body.approval.approved_via === 'APP', wa.body?.approval ?? blob(wa));
    const { rows: [{ n: stillPending }] } = await db.query(
      `SELECT count(*)::int AS n FROM staff_daily_attendance WHERE placement_id = $1 AND attendance_date BETWEEN $2 AND $3 AND client_status = 'PENDING'`, [pid, W, addDays(W, 6)]);
    check("the week's staff-app days are confirmed too", stillPending === 0, stillPending);
    const wa2 = await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'week', from: W } });
    check('approving again is harmless (same time)', wa2.status === 201 && wa2.body.approval.approved_at === wa.body.approval.approved_at);
    const cur = await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'week' , from: istDate(0) } });
    check('this week (not over) → 409 PERIOD_NOT_ENDED', cur.status === 409 && /PERIOD_NOT_ENDED/.test(blob(cur)), blob(cur));
    const curCards = await req('GET', `/client/attendance/cards?period=week&from=${istDate(0)}`, { token: clientToken });
    check('this week shows NOT_DUE', curCards.body?.cards?.[0]?.approval?.status === 'NOT_DUE', curCards.body?.cards?.[0]?.approval);
    const notMine = await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: '6f6b1b06-a037-4a79-95eb-291df7dedeb7', period: 'month', month: M } });
    check("another client's staff → 403", notMine.status === 403, notMine.status);

    const mo = await req('GET', `/client/attendance/cards?period=month&month=${M}`, { token: clientToken });
    const mc = mo.body?.cards?.[0];
    check('month card: 30 days, label November 2026', mo.body?.period?.label === 'November 2026' && mc?.days?.length === 30, mo.body?.period);
    check('month summary: 24 present, 1 absent, 5 Sundays none', mc?.summary?.present === 24 && mc.summary.absent === 1 && mc.summary.none === 5, mc?.summary);
    check('month PENDING', mc?.approval?.status === 'PENDING', mc?.approval);

    // ══ Invoice gate ══════════════════════════════════════════════════════
    console.log('\nInvoice gate');
    const g1 = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: 11, year: 2026 } });
    check('November invoice waits for the client approval', g1.status === 400 && /Waiting for the client to approve/.test(msg(g1)), { s: g1.status, m: msg(g1) });
    const short = await req('POST', '/rm/attendance/periods/approve-on-behalf', { token: rmToken, body: { placement_id: pid, period: 'month', month: M, note: 'ok' } });
    check('RM on behalf needs a note', short.status === 400, short.status);
    const rmc = await req('GET', `/rm/attendance/periods?period=month&month=${M}&client_id=${cust.id}`, { token: rmToken });
    check('RM sees the card with the client name', rmc.status === 200 && rmc.body.cards[0]?.client?.name === `${tag} Home` && rmc.body.counts.pending === 1, rmc.body?.counts);
    const rmA = await req('POST', '/rm/attendance/periods/approve-on-behalf', { token: rmToken, body: { placement_id: pid, period: 'month', month: M, note: 'Client confirmed on the phone' } });
    check('RM approves November for the client', rmA.status === 201 && rmA.body.approval.status === 'APPROVED' && rmA.body.approval.approved_via === 'RM_ON_BEHALF', rmA.body?.approval ?? blob(rmA));
    const { rows: nt } = await db.query(`SELECT template FROM notifications WHERE user_id = $1 AND template = 'ATTENDANCE_APPROVED_BY_RM'`, [cust.user_id]);
    check('the client is told the RM approved for them', nt.length === 1);
    await sleep(4000);
    const { rows: autoInv } = await db.query(`SELECT invoice_number, status FROM client_invoices WHERE client_id = $1 AND period_month = 11 AND period_year = 2026`, [cust.id]);
    check('approving the month made the November invoice at once (DRAFT for Finance)', autoInv.length === 1 && autoInv[0].status === 'DRAFT', autoInv);
    const g2 = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: 11, year: 2026 } });
    check('after approval the gate lets Finance through (no "Waiting for the client")', !/Waiting for the client/.test(msg(g2)), { s: g2.status, m: msg(g2) });
    console.log(`        (invoice step after the gate: ${g2.status} ${msg(g2).slice(0, 160) || 'issued'})`);

    // A changed day undoes the approval.
    await db.query(`UPDATE staff_daily_attendance SET status = 'PRESENT', updated_at = NOW() WHERE placement_id = $1 AND attendance_date = '2026-11-18'`, [pid]);
    const mo2 = await req('GET', `/client/attendance/cards?period=month&month=${M}`, { token: clientToken });
    check('a day changed after approval → PENDING again, changed_after_approval', mo2.body?.cards?.[0]?.approval?.status === 'PENDING' && mo2.body.cards[0].approval.changed_after_approval === true, mo2.body?.cards?.[0]?.approval);
    await db.query(`DELETE FROM payroll_records WHERE placement_id = $1 AND client_invoice_id IS NULL`, [pid]);
    const g3 = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: 11, year: 2026 } });
    const invoicedNov = (await db.query(`SELECT 1 FROM client_invoices WHERE client_id = $1 AND period_month = 11`, [cust.id])).rows.length > 0;
    check('…and the gate holds the invoice again (unless one was already issued)', invoicedNov || /Waiting for the client/.test(msg(g3)), { s: g3.status, m: msg(g3) });

    // Weekly cycle: every week of the period must be approved.
    await db.query(`UPDATE finance_customers SET billing_cycle = 'WEEKLY' WHERE id = $1`, [cust.id]);
    const wEnd = addDays(W, 6);
    const yr = Number(W.slice(0, 4)); const mn = Number(W.slice(5, 7));
    const sameMonth = W.slice(0, 7) === wEnd.slice(0, 7);
    if (sameMonth) {
      const gw = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: mn, year: yr, to_date: wEnd } });
      check('weekly cycle: an approved week passes the gate', !/Waiting for the client/.test(msg(gw)), { s: gw.status, m: msg(gw) });
      await db.query(`DELETE FROM payroll_records WHERE placement_id = $1 AND client_invoice_id IS NULL`, [pid]);
      await db.query(`DELETE FROM client_invoices WHERE client_id = $1 AND period_month = $2 AND status = 'DRAFT'`, [cust.id, mn]).catch(() => {});
      const earlier = addDays(W, -5);
      if (earlier.slice(0, 7) === W.slice(0, 7)) {
        await day(earlier);
        const gw2 = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: mn, year: yr, to_date: wEnd } });
        check('weekly cycle: a day in an unapproved week holds it', gw2.status === 400 && /Waiting for the client/.test(msg(gw2)) && /week/.test(msg(gw2)), { s: gw2.status, m: msg(gw2) });
      }
    } else console.log('        (weekly-cycle check skipped: last week spans two months)');

    // Switch off → no gate.
    await req('PUT', '/admin/legal/settings', { token: adminToken, body: { period_approval_required: false } });
    const g4 = await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: mn, year: yr, to_date: wEnd } });
    check('switch off: no approval gate', !/Waiting for the client/.test(msg(g4)), { s: g4.status, m: msg(g4) });
    await req('PUT', '/admin/legal/settings', { token: adminToken, body: { period_approval_required: true } });

    const notes = await req('POST', '/rm/attendance/periods/jobs/notes', { token: adminToken });
    check('Admin can run the 9 am notes job', notes.status === 201 && typeof notes.body.week === 'number', notes.body);
    const proofInv = (await db.query(`SELECT id FROM client_invoices WHERE client_id = $1 ORDER BY created_at LIMIT 1`, [cust.id])).rows[0];
    if (proofInv) {
      const proof = await req('GET', `/finance/invoices/${proofInv.id}`, { token: finToken });
      const pa = proof.body?.attendance_proof?.period_approvals;
      check('invoice detail shows the month approval (who, how)', proof.status === 200 && Array.isArray(pa) && pa.some((a) => a.period_type === 'MONTH' && a.via === 'RM_ON_BEHALF'), { s: proof.status, pa });
    }
  } finally {
    // ── Clean up ───────────────────────────────────────────────────────────
    const q = (s, p) => db.query(s, p).catch((e) => console.log(`  cleanup: ${e.message.slice(0, 120)}`));
    for (const s of settingsBefore) await q(`UPDATE system_settings SET value = $2 WHERE key = $1`, [s.key, JSON.stringify(s.value)]);
    if (made.docs.length) await q(`DELETE FROM legal_documents WHERE doc_type = 'CLIENT_TERMS' AND version = ANY($1::int[])`, [made.docs]);
    const pids = made.placements;
    await q(`DELETE FROM attendance_period_approvals WHERE placement_id = ANY($1)`, [pids]);
    const { rows: invs } = await db.query(`SELECT id FROM client_invoices WHERE client_id = ANY($1)`, [made.customers]).catch(() => ({ rows: [] }));
    const invIds = invs.map((i) => i.id);
    if (invIds.length) {
      await q(`UPDATE payroll_records SET client_invoice_id = NULL WHERE client_invoice_id = ANY($1)`, [invIds]);
      for (const t of ['invoice_items']) await q(`DELETE FROM ${t} WHERE invoice_id = ANY($1)`, [invIds]);
      await q(`DELETE FROM client_invoices WHERE id = ANY($1)`, [invIds]);
    }
    await q(`DELETE FROM payroll_records WHERE placement_id = ANY($1)`, [pids]);
    await q(`DELETE FROM staff_daily_attendance WHERE placement_id = ANY($1)`, [pids]);
    await q(`DELETE FROM placements WHERE id = ANY($1)`, [pids]);
    await q(`DELETE FROM staff_applicants s WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM pipeline_events e WHERE e.staff_id = s.id)`, [made.staff]);
    await q(`UPDATE staff_applicants SET deleted_at = NOW() WHERE id = ANY($1)`, [made.staff]);
    await q(`DELETE FROM staff_request_candidates WHERE request_id IN (SELECT id FROM staff_requests WHERE client_id = ANY($1))`, [made.customers]);
    await q(`DELETE FROM staff_requests WHERE client_id = ANY($1)`, [made.customers]);
    await q(`DELETE FROM user_consents WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [made.phones]);
    await q(`DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [made.phones]);
    await q(`DELETE FROM finance_customer_branches WHERE customer_id = ANY($1)`, [made.customers]);
    await q(`DELETE FROM finance_customers WHERE id = ANY($1)`, [made.customers]);
    for (const t of ['user_sessions', 'login_audits']) await q(`DELETE FROM ${t} WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [made.phones]);
    // The staff sign-up's own applicant row.
    await q(`DELETE FROM pipeline_events WHERE staff_id IN (SELECT id FROM staff_applicants WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1)))`, [made.phones]);
    await q(`DELETE FROM staff_applicants WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [made.phones]);
    await q(`DELETE FROM users WHERE phone = ANY($1)`, [made.phones]);
    await db.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exitCode = fail ? 1 : 0;
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
