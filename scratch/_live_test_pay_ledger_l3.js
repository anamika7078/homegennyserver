/**
 * Live HTTP verification of L3 — the partial salary slip.
 *
 *  - the client's example: ₹15,000 a month, 1–30 June, a slip for 1–15 June comes to 15 days' pay
 *  - across two houses; only days actually attended count
 *  - the slip's figures equal the month-end payroll for the same days
 *  - it is a statement: nothing is written
 *  - printable, marked PARTIAL; RM scope; staff app
 *  - bad ranges refused
 *  - paying against it is an advance of earned wages: limited to what is earned,
 *    outside the cap and the one-open rule, recovered whole by the month-end payroll
 *
 * Uses June 2024. Builds and removes its own rows.
 *
 *   node scratch/_live_test_pay_ledger_l3.js
 */
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
const STAFF_PASSWORD = 'StaffLedger@2024';
let pass = 0, fail = 0;
const check = (l, ok, d) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${l}${!ok && d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 700) : ''}`); };
async function req(method, path, { token, body, raw } = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await fetch(BASE + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (res.status === 429 && attempt < 8) { await new Promise((r) => setTimeout(r, 6000 * (attempt + 1))); continue; }
    if (raw) return { status: res.status, text: await res.text() };
    let j = null; try { j = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: j && j.success === true && 'data' in j ? j.data : j };
  }
}
async function login(phone, passwords = PASSWORDS) {
  for (const password of passwords) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    const t = r.body?.access_token || r.body?.accessToken; if (t) return t;
  }
  throw new Error(`no login for ${phone}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.011;
let seq = 0;
const uniqPhone = () => `91${String(Date.now()).slice(-7)}${seq++ % 10}`;

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const made = { customers: [], staff: [], placements: [], users: [] };
  try {
    const finance = await login('9800000004');
    const rm = await login('9800000002');
    const { rows: [rmUser] } = await db.query(`SELECT id FROM users WHERE phone = '9800000002'`);
    const otherRm = (await db.query(`SELECT id FROM users WHERE role = 'RM' AND id <> $1 LIMIT 1`, [rmUser.id])).rows[0];
    const branchId = (await db.query(`SELECT id FROM branches LIMIT 1`)).rows[0].id;

    const customer = async (name, code) => {
      const { rows: [c] } = await db.query(
        `INSERT INTO finance_customers (id, customer_name, unit_code, unit_name, address, city, state, bill_no_prefix, status, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'x', 'x', 'New Delhi', 'Delhi', $3, 'ACTIVE', now(), now()) RETURNING id`,
        [name, code, code.replace('-', '')]);
      made.customers.push(c.id); return c.id;
    };
    const C1 = await customer('Partial Home One', 'PART-A');
    const C2 = await customer('Partial Home Two', 'PART-B');
    const hash = await bcrypt.hash(STAFF_PASSWORD, 10);
    const phone = uniqPhone();
    const { rows: [u] } = await db.query(
      `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, updated_at)
       VALUES (gen_random_uuid(), 'STAFF', 'Asha Partial', $1, $2, true, now()) RETURNING id`, [phone, hash]);
    made.users.push(u.id);
    const staff = async (code, name, userId) => {
      const { rows: [s] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, mobile, date_of_birth, address, branch_id, user_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'MAID', $2, $3, '1995-01-01', 'x', $4, $5, now(), now()) RETURNING id`,
        [code, name, uniqPhone(), branchId, userId ?? null]);
      made.staff.push(s.id); return s.id;
    };
    const place = async (staffId, clientId, salary, rmId = rmUser.id) => {
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, staff_salary, management_fee,
                                 confirmed_at, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, $5, 1000, '2024-06-01', '2024-06-01', now(), now()) RETURNING id`,
        [staffId, clientId, branchId, rmId, salary]);
      made.placements.push(p.id); return p.id;
    };
    const days = async (staffId, placementId, list, status = 'PRESENT') => {
      for (const d of list) {
        await db.query(
          `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, hours_worked, marked_by, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5, 8, $6, now(), now())`,
          [staffId, placementId, branchId, `2024-06-${String(d).padStart(2, '0')}`, status, rmUser.id]);
      }
    };
    const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

    // ── the client's own example ────────────────────────────────────────
    const A = await staff('PRT001', 'Asha Partial', u.id);
    const P1 = await place(A, C1, 15000);
    await days(A, P1, range(1, 30));
    const slipUrl = (sid, from, to) => `/finance/staff/${sid}/partial-slip?from=${from}&to=${to}`;
    const before = (await db.query(`SELECT COUNT(*)::int AS n FROM payroll_records WHERE staff_id = $1`, [A])).rows[0].n;
    let r = await req('GET', slipUrl(A, '2024-06-01', '2024-06-15'), { token: finance });
    const s = r.body;
    check('₹15,000 a month, slip for 1–15 June: 15 of 30 days = ₹7,500', ok2xx(r) && near(s?.gross_salary, 7500), s);
    check('…marked partial, with its dates', s?.partial === true && s?.from === '2024-06-01' && s?.to === '2024-06-15', s?.period_label);
    check('…one line, naming the house and the days', s?.lines?.length === 1 && s.lines[0].client_name === 'Partial Home One' && s.lines[0].worked === '15 of 30 days', s?.lines);
    check('…net = earned − ESIC − PF', near(s?.net_salary, s?.gross_salary - s?.esic_employee - s?.pf_employee), s);
    const after = (await db.query(`SELECT COUNT(*)::int AS n FROM payroll_records WHERE staff_id = $1`, [A])).rows[0].n;
    check('a statement: no payroll row written', before === after && after === 0, after);

    // ── only days attended count ────────────────────────────────────────
    const B = await staff('PRT002', 'Bina Partial');
    const PB = await place(B, C1, 15000);
    await days(B, PB, range(1, 10));
    await days(B, PB, [11, 12], 'ABSENT');
    await days(B, PB, [13], 'HALF_DAY');
    r = await req('GET', slipUrl(B, '2024-06-01', '2024-06-15'), { token: finance });
    // A monthly placement's payroll does not pay a half day (billable_days =
    // present + overtime). The slip has to agree with the payroll, whatever it does.
    check('10 present + 1 half day + 2 absent in 1–15: as payroll counts it, 10 days\' pay', near(r.body?.gross_salary, 5000), r.body?.lines);

    // ── two houses ──────────────────────────────────────────────────────
    const P2 = await place(A, C2, 10000);
    await days(A, P2, range(1, 15));
    r = await req('GET', slipUrl(A, '2024-06-01', '2024-06-15'), { token: finance });
    check('two houses, two lines: 7,500 + 5,000', r.body?.lines?.length === 2 && near(r.body?.gross_salary, 12500), r.body?.lines);
    const twoHouses = r.body;

    // ── bad ranges ──────────────────────────────────────────────────────
    r = await req('GET', slipUrl(A, '2024-06-15', '2024-06-01'), { token: finance });
    check('from after to is refused', r.status === 400, r.body);
    r = await req('GET', slipUrl(A, '2024-05-20', '2024-06-10'), { token: finance });
    check('across two months is refused', r.status === 400 && /one month/.test(JSON.stringify(r.body)), r.body);
    r = await req('GET', slipUrl(A, '2099-01-01', '2099-01-10'), { token: finance });
    check('days not yet worked are refused', r.status === 400, r.body);
    r = await req('GET', slipUrl(A, 'nonsense', '2024-06-10'), { token: finance });
    check('a bad date is refused', r.status === 400, r.body);

    // ── print ───────────────────────────────────────────────────────────
    r = await req('GET', `/finance/staff/${A}/partial-slip/print?from=2024-06-01&to=2024-06-15`, { token: finance, raw: true });
    check('printable, marked PARTIAL, with the name and both houses',
      r.status === 200 && /PARTIAL/.test(r.text) && /Asha Partial/.test(r.text) && /Partial Home One/.test(r.text) && /Partial Home Two/.test(r.text) && /@page/.test(r.text), r.status);

    // ── who can see it ──────────────────────────────────────────────────
    r = await req('GET', slipUrl(A, '2024-06-01', '2024-06-15'), { token: rm });
    check('the RM sees their own staff', ok2xx(r), r.status);
    if (otherRm) {
      const O = await staff('PRT009', 'Other Partial');
      await place(O, C1, 9000, otherRm.id);
      r = await req('GET', slipUrl(O, '2024-06-01', '2024-06-15'), { token: rm });
      check('…and no one else\'s (403)', r.status === 403, r.status);
    }
    const staffToken = await login(phone, [STAFF_PASSWORD]);
    r = await req('GET', '/me/partial-slip?from=2024-06-01&to=2024-06-15', { token: staffToken });
    check('staff app: the same figures', ok2xx(r) && near(r.body?.net_salary, twoHouses.net_salary), r.body);
    r = await req('GET', '/me/partial-slip/print?from=2024-06-01&to=2024-06-15', { token: staffToken, raw: true });
    check('staff app: printable too', r.status === 200 && /PARTIAL/.test(r.text), r.status);
    r = await req('GET', slipUrl(B, '2024-06-01', '2024-06-15'), { token: staffToken });
    check('staff cannot read the Finance route (403)', r.status === 403, r.status);

    // ── paying against it ───────────────────────────────────────────────
    const earned = (body) => req('POST', '/finance/advances', { token: finance, body: { staff_id: A, earned_from: '2024-06-01', earned_to: '2024-06-15', ...body } });
    r = await earned({ amount: twoHouses.net_salary + 1 });
    check('more than is earned is refused', r.status === 400 && /earned/.test(JSON.stringify(r.body)), r.body);
    r = await earned({ amount: 9000 });
    const adv = r.body?.id;
    check('₹9,000 of earned wages requested: over the 50% cap would not matter, it is earned', ok2xx(r) && r.body?.earned_wages === true, r.body);
    await req('POST', `/finance/advances/${adv}/approve`, { token: finance });
    r = await req('POST', `/finance/advances/${adv}/pay`, { token: finance, body: { mode: 'UPI', reference: 'UPI998877' } });
    check('paid', ok2xx(r), r.body);
    const rec = (await db.query(`SELECT target_month, target_year, cap_exempt, amount::float AS amount FROM pay_adjustments WHERE parent_id = $1`, [adv])).rows;
    check('one recovery, on June, whole, outside the cap', rec.length === 1 && rec[0].target_month === 6 && rec[0].target_year === 2024 && rec[0].cap_exempt === true && near(rec[0].amount, 9000), rec);
    r = await req('GET', slipUrl(A, '2024-06-01', '2024-06-15'), { token: finance });
    check('the slip shows it paid early, less to pay now', near(r.body?.already_paid_early, 9000) && near(r.body?.payable_now, twoHouses.net_salary - 9000), r.body);
    r = await earned({ amount: twoHouses.net_salary - 9000 + 1 });
    check('a second payment cannot pass what is earned', r.status === 400, r.body);
    r = await req('POST', '/finance/advances', { token: finance, body: { staff_id: A, amount: 1000, reason: 'A real advance' } });
    check('earned wages do not block an ordinary advance', ok2xx(r) && r.body?.status === 'PENDING', r.body);
    await req('POST', `/finance/advances/${r.body?.id}/cancel`, { token: finance, body: { reason: 'Only testing' } });

    // ── the slip equals the month-end figure for the same days ──────────
    const P1Days = (await db.query(`DELETE FROM staff_daily_attendance WHERE placement_id = $1 AND attendance_date > '2024-06-15'`, [P1])).rowCount;
    check('(fixture: house one trimmed to 1–15)', P1Days === 15);
    r = await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: C1, month: 6, year: 2024 } });
    check('house one invoiced for June', r.status === 201, r.body);
    const row = (await db.query(`SELECT * FROM payroll_records WHERE placement_id = $1`, [P1])).rows[0];
    check('payroll gross = the slip\'s line for that house', near(row.gross_salary, twoHouses.lines[0].gross), { row: row.gross_salary, slip: twoHouses.lines[0] });
    check('payroll ESIC and PF = the slip\'s', near(row.esic_employee, twoHouses.lines[0].esic) && near(row.pf_employee, twoHouses.lines[0].pf), { esic: row.esic_employee, pf: row.pf_employee, slip: twoHouses.lines[0] });
    check('earned wages recovered whole, not capped at 50%: as far as this row goes', near(row.advance_recovery, Math.min(9000, Number(row.net_salary) + Number(row.advance_recovery))), row.advance_recovery);
  } catch (e) {
    fail++; console.error('  ERROR', e.stack || e.message);
  } finally {
    const invs = (await db.query(`SELECT id FROM client_invoices WHERE client_id = ANY($1::uuid[])`, [made.customers])).rows;
    for (const { id } of invs) {
      await db.query(`UPDATE payroll_records SET client_invoice_id = NULL WHERE client_invoice_id = $1`, [id]);
      await db.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [id]);
      await db.query(`DELETE FROM client_invoices WHERE id = $1`, [id]);
    }
    await db.query(`DELETE FROM pay_adjustments WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records_voided WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM staff_daily_attendance WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [made.placements]);
    await db.query(`DELETE FROM staff_applicants WHERE id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM user_sessions WHERE user_id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [made.users]).catch(() => {});
    await db.query(`DELETE FROM finance_customers WHERE id = ANY($1::uuid[])`, [made.customers]);
    await db.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
