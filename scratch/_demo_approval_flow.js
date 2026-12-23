/**
 * Demo data for the attendance-approval → invoice flow (2026-12-22): two client + staff pairs on the
 * server it runs against. Each pair walks the real APIs to the end:
 *
 *   staff-app days for November (Mon–Sat) and December up to today
 *   → November month card approved   (pair 1: by the client, as in the app; pair 2: by the RM on behalf)
 *   → the November invoice is made at once (DRAFT) → Finance approves it → Finance sends it
 *   → it shows in the client's GET /client/invoices (what the client app lists).
 *
 * December weeks: pair 1 has every finished week approved by the client; pair 2 has 30 Nov–6 Dec and
 * 7–13 Dec approved by the RM and leaves 14–20 Dec PENDING, so the RM can click Approve live.
 *
 * The client and staff sign up through the real OTP API (login with OTP 123456) and agree to their
 * Terms. Placement and the past attendance days are written directly, as the test fixture does.
 *
 *   BASE=http://localhost:3001/api/v1 DATABASE_URL=... node _demo_approval_flow.js            # create
 *   BASE=http://localhost:3001/api/v1 DATABASE_URL=... node _demo_approval_flow.js --cleanup  # remove
 */
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3001/api/v1';
const OTP = '123456';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Password@123'];
const RM_PHONE = '9800000002';
const FIN_PHONE = '9800000004';
const HQ = '00000000-0000-0000-0000-000000000001';

const PAIRS = [
  {
    n: 1,
    client: { phone: '9600000701', name: 'Sharma Family', address: 'B-12, Greater Kailash Part 1, New Delhi', pincode: '110048', lat: 28.5482, lng: 77.2380 },
    staff: { phone: '9600000801', name: 'Sunita Devi', series: 'UNSKILLED_CARE', salary: 15000, fee: 2000, shift: '09:00', gender: 'FEMALE', dob: '1988-04-12' },
    monthBy: 'CLIENT',
  },
  {
    n: 2,
    client: { phone: '9600000702', name: 'Verma Family', address: 'C-45, Vasant Vihar, New Delhi', pincode: '110057', lat: 28.5603, lng: 77.1617 },
    staff: { phone: '9600000802', name: 'Rekha Kumari', series: 'SKILLED_CARE', salary: 22000, fee: 3000, shift: '08:00', gender: 'FEMALE', dob: '1991-09-03' },
    monthBy: 'RM',
  },
];
const PHONES = PAIRS.flatMap((p) => [p.client.phone, p.staff.phone]);

async function req(method, path, { token, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 8) { await sleep(8000 * (attempt + 1)); continue; }
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json?.data !== undefined && json?.success !== undefined ? json.data : json, raw: json };
  }
}
const msg = (r) => JSON.stringify(r.raw ?? {}).slice(0, 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const istDate = (off = 0) => new Date(Date.now() + 330 * 60_000 + off * 86_400_000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dow = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();
const mondayOf = (iso) => addDays(iso, -((dow(iso) + 6) % 7));
function must(r, what) {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${msg(r)}`);
  return r.body;
}
async function officeLogin(phone) {
  for (const password of PASSWORDS) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    if (r.body?.access_token) return r.body.access_token;
  }
  throw new Error(`login failed for ${phone}`);
}
async function otpLogin(phone, role, full_name) {
  must(await req('POST', '/auth/otp/send', { body: { phone } }), `otp send ${phone}`);
  const v = must(await req('POST', '/auth/otp/verify', { body: { phone, otp: OTP, role, full_name } }), `otp verify ${phone}`);
  if (v.consent_required?.length) {
    must(await req('POST', '/me/consents', { token: v.access_token, body: { accept: v.consent_required } }), `consent ${phone}`);
  }
  return v;
}

async function create(db) {
  const { rows: used } = await db.query(`SELECT phone, full_name FROM users WHERE phone = ANY($1)`, [PHONES]);
  if (used.length) throw new Error(`numbers already in use: ${JSON.stringify(used)} — run --cleanup first`);

  const rmToken = await officeLogin(RM_PHONE);
  const finToken = await officeLogin(FIN_PHONE);
  const { rows: [rm] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [RM_PHONE]);
  const today = istDate(0);
  const thisMonday = mondayOf(today);
  const out = [];

  for (const P of PAIRS) {
    console.log(`\n── Pair ${P.n}: ${P.client.name} + ${P.staff.name}`);
    // Client: OTP sign-up, Terms, profile through the app's own API.
    const cv = await otpLogin(P.client.phone, 'CLIENT', P.client.name);
    const clientToken = cv.access_token;
    must(await req('PATCH', '/client/profile', {
      token: clientToken,
      body: { full_name: P.client.name, address: P.client.address, city: 'Delhi NCR', state: 'Delhi', pincode: P.client.pincode, lat: P.client.lat, lng: P.client.lng },
    }), 'client profile');
    const { rows: [cust] } = await db.query(
      `SELECT c.id, c.user_id, c.unit_code, c.billing_cycle FROM finance_customers c JOIN users u ON u.id = c.user_id WHERE u.phone = $1`, [P.client.phone]);
    await db.query(`UPDATE finance_customers SET billing_cycle = 'MONTHLY', metadata = COALESCE(metadata, '{}')::jsonb || '{"demo": true}'::jsonb WHERE id = $1`, [cust.id]);
    console.log(`  client signed up, Terms agreed, profile filled (unit ${cust.unit_code})`);

    // Staff: OTP sign-up and Terms through the API; the S1–S5 journey is skipped for the demo.
    const sv = await otpLogin(P.staff.phone, 'STAFF', P.staff.name);
    const { rows: [staffUser] } = await db.query(`SELECT id FROM users WHERE phone = $1`, [P.staff.phone]);
    const { rows: [staff] } = await db.query(`SELECT id, staff_code FROM staff_applicants WHERE user_id = $1`, [staffUser.id]);
    await db.query(
      `UPDATE staff_applicants
          SET full_name = $2, series = $3, pipeline_stage = 'S5_DEPLOY', assigned_rm_id = $4, branch_id = $5,
              date_of_birth = $6, address = 'Malviya Nagar, New Delhi',
              metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                'gender', $7::text, 'city', 'Delhi NCR', 'area', 'South Delhi', 'pincode', '110017',
                'languages', jsonb_build_array('Hindi'), 'intake_completed_at', NOW(), 'staff_code_provisional', false, 'demo', true),
              updated_at = NOW()
        WHERE id = $1`,
      [staff.id, P.staff.name, P.staff.series, rm.id, HQ, P.staff.dob, P.staff.gender]);
    console.log(`  staff signed up, Terms agreed, set to Deployed (${staff.staff_code ?? 'no code'})`);

    // Placement with the client since late October.
    const { rows: [{ id: pid }] } = await db.query(
      `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, shift_start,
         staff_salary, management_fee, trial_start_date, trial_end_date, confirmed_at, metadata, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED'::placement_status, 'PERMANENT', 8, $5,
         $6, $7, '2026-10-20', '2026-10-27', '2026-10-27T06:00:00Z', '{"demo": true}', NOW())
       RETURNING id`,
      [staff.id, cust.id, HQ, rm.id, P.staff.shift, P.staff.salary, P.staff.fee]);

    // Staff-app days: November and December up to today, Mon–Sat; Sundays off.
    // Pair 2 has one leave day in November entered by HR.
    let nDays = 0;
    for (let d = '2026-11-01'; d <= today; d = addDays(d, 1)) {
      if (dow(d) === 0) continue;
      const leave = P.n === 2 && d === '2026-11-18';
      await db.query(
        `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, source, client_status, hours_worked, marked_by, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5::staff_attendance_status, $6, $7, $8, $9, NOW())`,
        [staff.id, pid, HQ, d, leave ? 'LEAVE' : 'PRESENT', leave ? 'HR' : 'STAFF_APP', leave ? 'NOT_REQUIRED' : 'PENDING',
          leave ? 0 : 8, leave ? rm.id : staffUser.id]);
      nDays++;
    }
    console.log(`  placement CONFIRMED, ${nDays} attendance days (1 Nov → ${today})`);

    // November month card.
    const card = must(await req('GET', '/client/attendance/cards?period=month&month=2026-11', { token: clientToken }), 'month card');
    const mc = card.cards?.find((c) => c.placement_id === pid) ?? card.cards?.[0];
    console.log(`  November card: ${mc?.approval?.status}, summary ${JSON.stringify(mc?.summary)}`);
    if (P.monthBy === 'CLIENT') {
      must(await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'month', month: '2026-11' } }), 'client approves November');
      console.log('  client approved November (as the app will)');
    } else {
      must(await req('POST', '/rm/attendance/periods/approve-on-behalf', { token: rmToken, body: { placement_id: pid, period: 'month', month: '2026-11', note: 'Client confirmed November attendance on the phone' } }), 'RM approves November');
      console.log('  RM approved November on behalf of the client');
    }

    // The invoice is made by the approval itself; Finance generates only if it did not appear.
    let inv = null;
    for (let i = 0; i < 10 && !inv; i++) {
      await sleep(1500);
      inv = (await db.query(`SELECT id, invoice_number, status, total_amount FROM client_invoices WHERE client_id = $1 AND period_month = 11 AND period_year = 2026 AND status <> 'CANCELLED'`, [cust.id])).rows[0];
    }
    const madeBy = inv ? 'the approval (automatic)' : 'Finance (generate)';
    if (!inv) {
      must(await req('POST', '/finance/invoices/consolidated/generate', { token: finToken, body: { customer_id: cust.id, month: 11, year: 2026 } }), 'generate');
      inv = (await db.query(`SELECT id, invoice_number, status, total_amount FROM client_invoices WHERE client_id = $1 AND period_month = 11 AND period_year = 2026 AND status <> 'CANCELLED'`, [cust.id])).rows[0];
    }
    console.log(`  invoice ${inv.invoice_number} ${inv.status} ₹${inv.total_amount} — made by ${madeBy}`);
    const before = must(await req('GET', '/client/invoices', { token: clientToken }), 'client invoices (before)');
    console.log(`  client app invoices while DRAFT: ${before.invoices?.length ?? 0}`);

    must(await req('POST', `/finance/invoices/${inv.id}/approve`, { token: finToken }), 'Finance approve');
    const sent = must(await req('POST', `/finance/invoices/${inv.id}/send`, { token: finToken }), 'Finance send');
    console.log(`  Finance approved and sent it (${sent.sent_to ?? sent.message})`);

    const after = must(await req('GET', '/client/invoices', { token: clientToken }), 'client invoices (after)');
    const shown = (after.invoices ?? []).find((i) => (i.invoice_number ?? i.invoiceNumber) === inv.invoice_number);
    console.log(`  client app invoices now: ${after.invoices?.length ?? 0} — ${shown ? `${inv.invoice_number} ${shown.status}` : 'NOT FOUND'}`);

    // December weeks that have ended.
    const weeks = [];
    for (let w = mondayOf('2026-12-01'); w < thisMonday; w = addDays(w, 7)) weeks.push(w);
    for (const w of weeks) {
      const leaveForLive = P.n === 2 && w === addDays(thisMonday, -7);
      if (leaveForLive) { console.log(`  week ${w} left PENDING for a live Approve`); continue; }
      const r = P.n === 1
        ? await req('POST', '/client/attendance/cards/approve', { token: clientToken, body: { placement_id: pid, period: 'week', from: w } })
        : await req('POST', '/rm/attendance/periods/approve-on-behalf', { token: rmToken, body: { placement_id: pid, period: 'week', from: w, note: 'Client confirmed the week on the phone' } });
      must(r, `week ${w}`);
      console.log(`  week ${w} approved by ${P.n === 1 ? 'the client' : 'the RM'}`);
    }
    const onb = (await req('GET', '/me/onboarding', { token: sv.access_token })).body;
    out.push({
      pair: P.n, client: P.client.name, client_phone: P.client.phone, staff: P.staff.name, staff_phone: P.staff.phone,
      invoice: inv.invoice_number, amount: inv.total_amount, client_sees: shown?.status ?? null, staff_next_step: onb?.next_step,
    });
  }
  console.log('\nDONE');
  console.table(out);
}

async function cleanup(db) {
  const q = (s, p) => db.query(s, p).catch((e) => console.log(`  ${e.message.slice(0, 140)}`));
  const { rows: custs } = await db.query(`SELECT c.id FROM finance_customers c JOIN users u ON u.id = c.user_id WHERE u.phone = ANY($1)`, [PHONES]);
  const cids = custs.map((c) => c.id);
  const { rows: pls } = await db.query(`SELECT id FROM placements WHERE client_id = ANY($1)`, [cids]);
  const pids = pls.map((p) => p.id);
  const { rows: invs } = await db.query(`SELECT id FROM client_invoices WHERE client_id = ANY($1)`, [cids]);
  const invIds = invs.map((i) => i.id);
  await q(`DELETE FROM attendance_period_approvals WHERE placement_id = ANY($1)`, [pids]);
  if (invIds.length) {
    await q(`UPDATE payroll_records SET client_invoice_id = NULL WHERE client_invoice_id = ANY($1)`, [invIds]);
    await q(`DELETE FROM invoice_items WHERE invoice_id = ANY($1)`, [invIds]);
    await q(`DELETE FROM client_invoices WHERE id = ANY($1)`, [invIds]);
  }
  await q(`DELETE FROM payroll_records WHERE placement_id = ANY($1)`, [pids]);
  await q(`DELETE FROM staff_daily_attendance WHERE placement_id = ANY($1)`, [pids]);
  await q(`DELETE FROM placements WHERE id = ANY($1)`, [pids]);
  await q(`DELETE FROM user_consents WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [PHONES]);
  await q(`DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [PHONES]);
  await q(`DELETE FROM finance_customer_branches WHERE customer_id = ANY($1)`, [cids]);
  await q(`DELETE FROM finance_customers WHERE id = ANY($1)`, [cids]);
  for (const t of ['user_sessions', 'login_audits']) await q(`DELETE FROM ${t} WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [PHONES]);
  await q(`DELETE FROM pipeline_events WHERE staff_id IN (SELECT id FROM staff_applicants WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1)))`, [PHONES]);
  await q(`DELETE FROM staff_applicants WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [PHONES]);
  await q(`DELETE FROM users WHERE phone = ANY($1)`, [PHONES]);
  const { rows: left } = await db.query(`SELECT phone FROM users WHERE phone = ANY($1)`, [PHONES]);
  console.log(left.length ? `still there: ${JSON.stringify(left)}` : 'demo data removed');
}

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    if (process.argv.includes('--cleanup')) await cleanup(db);
    else await create(db);
  } finally {
    await db.end();
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; });
