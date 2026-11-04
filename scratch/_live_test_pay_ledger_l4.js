/**
 * Live HTTP verification of L4 — the daily snapshot and the P&L.
 *
 *  - one row per placement per day; an active placement with nothing marked shows NOT_MARKED
 *  - a day adds one day's pay and fee; an absent day and a disputed day add nothing
 *  - per-duty: billable and fee follow the rates exactly
 *  - re-running is idempotent; a corrected day is corrected by running it again
 *  - a whole month's days add up to the approved invoice, and the check says so;
 *    a difference is shown, not hidden
 *  - margin = fee − management incentives − written-off advances; a client-funded
 *    incentive costs nothing
 *  - grouping by day, client, staff, branch; a BM sees their own branch only
 *  - the day-wise attendance view
 *
 * Uses June 2024. Builds and removes its own rows.
 *
 *   node scratch/_live_test_pay_ledger_l4.js
 */
const { Client } = require('pg');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
let pass = 0, fail = 0;
const check = (l, ok, d) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${l}${!ok && d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 800) : ''}`); };
async function req(method, path, { token, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await fetch(BASE + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (res.status === 429 && attempt < 8) { await new Promise((r) => setTimeout(r, 6000 * (attempt + 1))); continue; }
    let j = null; try { j = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: j && j.success === true && 'data' in j ? j.data : j };
  }
}
async function login(phone) {
  for (const password of PASSWORDS) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    const t = r.body?.access_token || r.body?.accessToken; if (t) return t;
  }
  throw new Error(`no login for ${phone}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) < tol;
let seq = 0;
const uniqPhone = () => `92${String(Date.now()).slice(-7)}${seq++ % 10}`;
const jun = (d) => `2024-06-${String(d).padStart(2, '0')}`;
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const made = { customers: [], staff: [], placements: [], branches: [] };
  try {
    const finance = await login('9800000004');
    const rm = await login('9800000002');
    const { rows: [rmUser] } = await db.query(`SELECT id FROM users WHERE phone = '9800000002'`);
    const branches = (await db.query(`SELECT id FROM branches ORDER BY created_at LIMIT 2`)).rows;
    const branchId = branches[0].id;

    const customer = async (name, code) => {
      const { rows: [c] } = await db.query(
        `INSERT INTO finance_customers (id, customer_name, unit_code, unit_name, address, city, state, bill_no_prefix, status, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'x', 'x', 'New Delhi', 'Delhi', $3, 'ACTIVE', now(), now()) RETURNING id`,
        [name, code, code.replace('-', '')]);
      made.customers.push(c.id); return c.id;
    };
    const C1 = await customer('PnL Home One', 'PNLT-A');
    const C2 = await customer('PnL Home Two', 'PNLT-B');
    const staff = async (code, name) => {
      const { rows: [s] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, mobile, date_of_birth, address, branch_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'MAID', $2, $3, '1995-01-01', 'x', $4, now(), now()) RETURNING id`,
        [code, name, uniqPhone(), branchId]);
      made.staff.push(s.id); return s.id;
    };
    const monthly = async (staffId, clientId, salary, fee) => {
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, staff_salary, management_fee,
                                 confirmed_at, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, $5, $6, '2024-06-01', '2024-06-01', now(), now()) RETURNING id`,
        [staffId, clientId, branchId, rmUser.id, salary, fee]);
      made.placements.push(p.id); return p.id;
    };
    const perDuty = async (staffId, clientId, rate, billing) => {
      const { rows: [p] } = await db.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, rate_basis, duty_rate, duty_billing_rate,
                                 esic_applicable, pf_applicable, confirmed_at, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 24, 'PER_DUTY', $5, $6, false, false, '2024-06-01', '2024-06-01', now(), now()) RETURNING id`,
        [staffId, clientId, branchId, rmUser.id, rate, billing]);
      made.placements.push(p.id); return p.id;
    };
    const mark = (staffId, placementId, d, status = 'PRESENT', clientStatus = 'NOT_REQUIRED') => db.query(
      `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, hours_worked, marked_by, source, client_status, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5, 8, $6, 'RM', $7, now(), now())`,
      [staffId, placementId, branchId, jun(d), status, rmUser.id, clientStatus]);
    const snap = async (placementId, d) => (await db.query(
      `SELECT * FROM daily_pnl_snapshots WHERE placement_id = $1 AND snapshot_date = $2::date`, [placementId, jun(d)])).rows[0];
    const run = (from, to, token = finance) => req('POST', '/finance/pnl/snapshots/run', { token, body: { from, to } });

    // ── Asha: monthly, ₹15,000 + ₹3,000 fee, 30 days in June ────────────
    const A = await staff('PNL001', 'Asha Pnl');
    const PA = await monthly(A, C1, 15000, 3000);
    for (const d of range(1, 5)) await mark(A, PA, d);
    await mark(A, PA, 6, 'ABSENT');
    await mark(A, PA, 7, 'PRESENT', 'DISPUTED');
    await mark(A, PA, 8);
    // day 9: not marked
    let r = await run(jun(1), jun(9), rm);
    check('an RM cannot run it (403)', r.status === 403, r.status);
    r = await run(jun(9), jun(1));
    check('from after to is refused', r.status === 400, r.body);
    r = await run('2024-01-01', '2024-12-31');
    check('at most three months at a time', r.status === 400, r.body);
    r = await run(jun(1), jun(9));
    check('built for 1–9 June', ok2xx(r) && r.body?.days?.length === 9, r.body?.problems ?? r.body);

    let s = await snap(PA, 1);
    check('a present day adds a day\'s pay: 15000/30 = 500', near(s?.salary_cost, 500), s?.salary_cost);
    check('…and a day\'s fee: 3000/30 = 100', near(s?.fee_amount, 100), s?.fee_amount);
    check('…marked PRESENT, with its source', s?.attendance_status === 'PRESENT' && s?.source === 'RM', s?.attendance_status);
    check('…employer statutory on it (ESIC 3.25% + PF 12% of 500 = 76.25)', near(s?.employer_statutory, 76.25, 0.6), s?.employer_statutory);
    check('…billable = pay + statutory + fee', near(s?.billable_amount, Number(s?.salary_cost) + Number(s?.employer_statutory) + Number(s?.fee_amount), 0.02), s?.billable_amount);
    s = await snap(PA, 6);
    check('an absent day adds nothing', s?.attendance_status === 'ABSENT' && near(s?.salary_cost, 0) && near(s?.fee_amount, 0), s);
    s = await snap(PA, 7);
    check('a disputed day adds nothing, and is flagged', s?.client_status === 'DISPUTED' && near(s?.salary_cost, 0) && near(s?.fee_amount, 0), s);
    s = await snap(PA, 9);
    check('an active placement with nothing marked shows NOT_MARKED', s?.attendance_status === 'NOT_MARKED' && near(s?.fee_amount, 0), s);

    // ── idempotent; corrections ─────────────────────────────────────────
    const count = async () => (await db.query(`SELECT COUNT(*)::int AS n FROM daily_pnl_snapshots WHERE placement_id = $1`, [PA])).rows[0].n;
    const n1 = await count();
    await run(jun(1), jun(9));
    check('running it again adds no rows', (await count()) === n1, n1);
    await db.query(`UPDATE staff_daily_attendance SET client_status = 'APPROVED' WHERE placement_id = $1 AND attendance_date = $2::date`, [PA, jun(7)]);
    await run(jun(7), jun(7));
    s = await snap(PA, 7);
    check('a resolved day, run again, now counts', near(s?.fee_amount, 100) && s?.client_status === 'APPROVED', s?.fee_amount);

    // ── per-duty ────────────────────────────────────────────────────────
    const B = await staff('PNL002', 'Bina Pnl');
    const PB = await perDuty(B, C2, 500, 700);
    for (const d of range(1, 4)) await mark(B, PB, d);
    await mark(B, PB, 5, 'HALF_DAY');
    await run(jun(1), jun(5));
    s = await snap(PB, 2);
    check('per-duty: billable 700, pay 500, fee 200', near(s?.billable_amount, 700) && near(s?.salary_cost, 500) && near(s?.fee_amount, 200), s);
    s = await snap(PB, 5);
    check('per-duty half day: half of each', near(s?.billable_amount, 350) && near(s?.salary_cost, 250) && near(s?.fee_amount, 100), s);

    // ── the statement ───────────────────────────────────────────────────
    const stmt = (q, token = finance) => req('GET', `/finance/pnl?from=${jun(1)}&to=${jun(9)}&${q}`, { token });
    r = await stmt('group=client');
    const one = r.body?.groups?.find((g) => g.key === C1);
    const two = r.body?.groups?.find((g) => g.key === C2);
    check('by client: house one fee = 7 days × 100 (1–5, 7, 8)', ok2xx(r) && near(one?.fee, 700), one);
    check('…names the client and counts the days', one?.label === 'PnL Home One' && one?.present === 7 && one?.absent === 1 && one?.not_marked === 1, one);
    check('…house two fee: 4.5 duties × 200 = 900', near(two?.fee, 900), two);
    r = await stmt(`group=day&client_id=${C1}`);
    check('by day: one group per day, in order', r.body?.groups?.[0]?.key === jun(1) && r.body?.groups?.length === 9, r.body?.groups?.map((g) => g.key));
    r = await stmt(`group=staff&client_id=${C1}`);
    check('by staff: names them', r.body?.groups?.[0]?.label === 'Asha Pnl (PNL001)', r.body?.groups?.[0]);
    r = await stmt(`group=branch&staff_id=${A}`);
    check('by branch', r.body?.groups?.length === 1 && r.body?.groups?.[0]?.key === branchId, r.body?.groups);
    r = await stmt('group=nonsense');
    check('an unknown grouping is refused', r.status === 400, r.body);
    r = await stmt('group=client', rm);
    check('an RM cannot read the P&L (403)', r.status === 403, r.status);

    // ── costs: management incentives and write-offs ─────────────────────
    const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const { rows: [inc] } = await db.query(
      `INSERT INTO pay_adjustments (staff_id, placement_id, amount, kind, status, reason, funded_by, created_at)
       VALUES ($1, $2, 250, 'INCENTIVE', 'PENDING', 'Pnl management', 'MANAGEMENT', $3::date + TIME '12:00' - INTERVAL '5 hours 30 minutes') RETURNING id`,
      [A, PA, jun(2)]);
    await db.query(
      `INSERT INTO pay_adjustments (staff_id, placement_id, amount, kind, status, reason, funded_by, created_at)
       VALUES ($1, $2, 90, 'INCENTIVE', 'PENDING', 'Pnl client', 'CLIENT', $3::date + TIME '12:00' - INTERVAL '5 hours 30 minutes')`,
      [A, PA, jun(2)]);
    await db.query(
      `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, closed_at)
       VALUES ($1, 400, 'ADVANCE_RECOVERY', 'WRITTEN_OFF', 'Pnl written off', $2::date + TIME '12:00' - INTERVAL '5 hours 30 minutes')`,
      [B, jun(3)]);
    await db.query(
      `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, funded_by, created_at)
       VALUES ($1, 60, 'INCENTIVE', 'CANCELLED', 'Pnl cancelled', 'MANAGEMENT', $2::date + TIME '12:00' - INTERVAL '5 hours 30 minutes')`,
      [A, jun(2)]);
    r = await stmt(`group=day&client_id=${C1}`);
    const day2 = r.body?.groups?.find((g) => g.key === jun(2));
    check('the management incentive lands on its day; margin = fee − 250', near(day2?.incentives, 250) && near(day2?.margin, 100 - 250), day2);
    check('a client-funded or cancelled incentive is not a cost', near(r.body?.totals?.incentives, 250), r.body?.totals);
    r = await stmt(`group=staff&staff_id=${B}`);
    check('a written-off advance lands on the staff member; margin falls by it', near(r.body?.groups?.[0]?.written_off, 400) && near(r.body?.totals?.margin, 900 - 400), r.body?.totals);
    r = await stmt(`group=client&staff_id=${B}`);
    check('tied to no client: in the totals, as unallocated', near(r.body?.totals?.written_off, 400) && near(r.body?.totals?.unallocated_costs, 400) && near(r.body?.totals?.margin, 500), r.body?.totals);
    await db.query(`DELETE FROM pay_adjustments WHERE id = $1 OR (staff_id = $2 AND reason = 'Pnl client')`, [inc.id, A]);

    // ── a month adds up to its invoice ──────────────────────────────────
    for (const d of range(10, 30)) await mark(A, PA, d);
    r = await run(jun(1), jun(30));
    check('all of June built', ok2xx(r) && r.body?.problems?.length === 0, r.body?.problems);
    r = await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: C1, month: 6, year: 2024 } });
    const inv = r.body?.invoice;
    check('June invoiced', r.status === 201 && inv?.id, r.body);
    r = await req('POST', `/finance/invoices/${inv.id}/approve`, { token: finance });
    check('approved', ok2xx(r), r.body);
    const { rows: [billed] } = await db.query(`SELECT management_fee::float AS fee, staff_salary_component::float AS salary, esic_employer::float AS esic, pf_employer::float AS pf FROM client_invoices WHERE id = $1`, [inv.id]);
    const { rows: [days] } = await db.query(
      `SELECT SUM(fee_amount)::float AS fee, SUM(salary_cost)::float AS salary, SUM(employer_statutory)::float AS statutory
         FROM daily_pnl_snapshots WHERE placement_id = $1 AND snapshot_date BETWEEN '2024-06-01' AND '2024-06-30'`, [PA]);
    check('the days\' fee adds up to the invoice\'s, exactly', near(days.fee, billed.fee), { days, billed });
    check('the days\' pay adds up to the invoice\'s', near(days.salary, billed.salary), { days, billed });
    check('the days\' statutory adds up to the invoice\'s', near(days.statutory, billed.esic + billed.pf), { days, billed });
    r = await req('GET', `/finance/pnl?from=${jun(1)}&to=${jun(30)}&group=client&client_id=${C1}`, { token: finance });
    const rec = r.body?.reconciliation?.find((x) => x.client_id === C1);
    check('the check says it matches', rec?.matches === true && near(rec?.difference, 0), rec);
    check('…naming the invoice', rec?.invoices === inv.invoice_number, rec);
    await db.query(`UPDATE daily_pnl_snapshots SET fee_amount = fee_amount + 50 WHERE placement_id = $1 AND snapshot_date = $2::date`, [PA, jun(1)]);
    r = await req('GET', `/finance/pnl?from=${jun(1)}&to=${jun(30)}&group=client&client_id=${C1}`, { token: finance });
    const off = r.body?.reconciliation?.find((x) => x.client_id === C1);
    check('a difference is shown, not hidden', off?.matches === false && near(off?.difference, 50), off);
    r = await req('GET', `/finance/pnl?from=${jun(1)}&to=${jun(15)}&group=client&client_id=${C1}`, { token: finance });
    check('part of a month is not compared', (r.body?.reconciliation ?? []).length === 0, r.body?.reconciliation);

    // ── the day view ────────────────────────────────────────────────────
    r = await req('GET', `/finance/pnl/attendance?date=${jun(6)}&client_id=${C1}`, { token: finance });
    check('the day view: who, where, how marked', ok2xx(r) && r.body?.items?.[0]?.staff_name === 'Asha Pnl' && r.body?.items?.[0]?.attendance_status === 'ABSENT' && r.body?.items?.[0]?.client_name === 'PnL Home One', r.body?.items?.[0]);

    // ── a BM is held to their branch ────────────────────────────────────
    const bmUser = (await db.query(`SELECT phone, branch_id FROM users WHERE role = 'BM' AND is_active AND branch_id IS NOT NULL LIMIT 1`)).rows[0];
    if (bmUser) {
      const bm = await login(bmUser.phone);
      const asked = branches.find((b) => b.id !== bmUser.branch_id)?.id ?? branchId;
      r = await req('GET', `/finance/pnl?from=${jun(1)}&to=${jun(30)}&group=branch&branch_id=${asked}`, { token: bm });
      check('a BM sees only their own branch, whatever is asked', ok2xx(r) && (r.body?.groups ?? []).every((g) => g.key === bmUser.branch_id), r.body?.groups);
    } else {
      console.log('  (no BM with a branch in this database: branch scope not exercised)');
    }
  } catch (e) {
    fail++; console.error('  ERROR', e.stack || e.message);
  } finally {
    const invs = (await db.query(`SELECT id FROM client_invoices WHERE client_id = ANY($1::uuid[])`, [made.customers])).rows;
    for (const { id } of invs) {
      await db.query(`UPDATE payroll_records SET client_invoice_id = NULL WHERE client_invoice_id = $1`, [id]);
      await db.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [id]);
      await db.query(`DELETE FROM client_invoices WHERE id = $1`, [id]);
    }
    await db.query(`DELETE FROM daily_pnl_snapshots WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM pay_adjustments WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records_voided WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM staff_daily_attendance WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [made.placements]);
    await db.query(`DELETE FROM staff_applicants WHERE id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM finance_customers WHERE id = ANY($1::uuid[])`, [made.customers]);
    await db.query(`DELETE FROM daily_pnl_snapshots WHERE snapshot_date BETWEEN '2024-06-01' AND '2024-06-30'`);
    await db.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
