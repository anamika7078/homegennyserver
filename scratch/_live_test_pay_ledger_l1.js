/**
 * Live HTTP verification of L1 — incentives on the field-staff pay ledger.
 *
 *  - who can add one, and what is refused
 *  - it waits for payroll, then rides on the row as its own columns: gross_salary
 *    and esic_* do not move, the net does, ESIC is charged on it for a covered staff member
 *  - a management incentive never reaches the client's invoice; a client-funded
 *    one is its own taxable line, and the invoice still adds up
 *  - the client copy keeps "duties × rate" intact; the salary slip names the incentive
 *  - added while a row can still take it: applied at once; cancel takes it off again
 *  - voiding the invoice returns it to waiting; re-invoicing lays it on again
 *  - released salary: a new one waits for the next row; an applied one cannot be cancelled
 *  - the ESIC filing counts it; the ESIC setting turns it off
 *
 * Uses June 2024 and July 2024. Builds and removes its own rows.
 *
 *   node scratch/_live_test_pay_ledger_l1.js
 */
const { Client } = require('pg');
require('dotenv').config();

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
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
async function login(phone) {
  for (const password of PASSWORDS) {
    const r = await req('POST', '/auth/login', { body: { phone, password } });
    const t = r.body?.access_token || r.body?.accessToken; if (t) return t;
  }
  throw new Error(`no login for ${phone}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.011;

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const made = { customers: [], staff: [], placements: [] };
  const started = new Date();
  try {
    const finance = await login('9800000004');
    const rm = await login('9800000002');
    const { rows: [rmUser] } = await db.query(`SELECT id FROM users WHERE phone = '9800000002'`);
    const branchId = (await db.query(`SELECT id FROM branches LIMIT 1`)).rows[0].id;

    const { rows: [c] } = await db.query(
      `INSERT INTO finance_customers (id, customer_name, unit_code, unit_name, address, city, state, bill_no_prefix, status, created_at, updated_at)
       VALUES (gen_random_uuid(), 'Ledger Home', 'LEDG-A', 'x', 'x', 'New Delhi', 'Delhi', 'LEDGA', 'ACTIVE', now(), now()) RETURNING id`);
    made.customers.push(c.id);
    const { rows: [s] } = await db.query(
      `INSERT INTO staff_applicants (id, staff_code, series, full_name, mobile, date_of_birth, address, branch_id, created_at, updated_at)
       VALUES (gen_random_uuid(), 'LED001', 'MAID', 'Asha Ledger', $1, '1995-01-01', 'x', $2, now(), now()) RETURNING id`,
      [`909${String(Date.now()).slice(-7)}`, branchId]);
    made.staff.push(s.id);
    const { rows: [p] } = await db.query(
      `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, staff_salary, management_fee,
                               confirmed_at, trial_start_date, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, 15000, 1500, '2024-06-01', '2024-06-01', now(), now()) RETURNING id`,
      [s.id, c.id, branchId, rmUser.id]);
    made.placements.push(p.id);
    const days = async (month, a, b) => {
      for (let d = a; d <= b; d++) {
        await db.query(
          `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, hours_worked, marked_by, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4::date, 'PRESENT', 8, $5, now(), now())`,
          [s.id, p.id, branchId, `2024-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`, rmUser.id]);
      }
    };
    await days(6, 1, 15);
    const row = async () => (await db.query(`SELECT * FROM payroll_records WHERE staff_id = $1 AND period_month = 6 ORDER BY created_at DESC LIMIT 1`, [s.id])).rows[0];
    const statusOf = async (id) => (await db.query(`SELECT status, applied_payroll_id FROM pay_adjustments WHERE id = $1`, [id])).rows[0];
    const add = (body, token = finance) => req('POST', '/finance/incentives', { token, body: { staff_id: s.id, target_month: 6, target_year: 2024, ...body } });

    // ── what is refused ─────────────────────────────────────────────────
    let r = await add({ amount: 100, reason: 'nope' }, rm);
    check('an RM cannot add an incentive (403)', r.status === 403, r.status);
    r = await add({ amount: 0, reason: 'Good work' });
    check('amount must be more than 0', r.status === 400, r.body);
    r = await add({ amount: 100, reason: 'x' });
    check('a reason is required', r.status === 400, r.body);
    r = await add({ amount: 100, reason: 'Good work', funded_by: 'CLIENT' });
    check('client-funded needs a placement', r.status === 400 && /placement_id/.test(JSON.stringify(r.body)), r.body);
    r = await add({ amount: 100, reason: 'Good work', funded_by: 'SOMEONE' });
    check('an unknown funder is refused', r.status === 400, r.body);

    // ── it waits for payroll ────────────────────────────────────────────
    r = await add({ amount: 1000, reason: 'Festival duty' });
    const mgmt = r.body?.id;
    check('management incentive added: waiting, no payroll yet', ok2xx(r) && r.body?.status === 'PENDING' && r.body?.funded_by === 'MANAGEMENT', r.body);
    r = await add({ amount: 500, reason: 'Client thanks', funded_by: 'CLIENT', placement_id: p.id });
    const clientFunded = r.body?.id;
    check('client-funded incentive added: waiting', ok2xx(r) && r.body?.status === 'PENDING', r.body);

    // ── it rides on the payroll row ─────────────────────────────────────
    r = await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: c.id, month: 6, year: 2024 } });
    const inv = r.body?.invoice;
    check('June invoiced', r.status === 201 && inv?.id, r.body);
    let pr = await row();
    check('gross_salary is only the wages: 15 of 30 days of 15000', near(pr.gross_salary, 7500), pr.gross_salary);
    check('incentive 1500 on the row, 500 of it client-funded', near(pr.incentive, 1500) && near(pr.incentive_client, 500), pr.incentive);
    check('ESIC on it: 11.25 employee, 48.75 employer, kept apart', near(pr.incentive_esic_employee, 11.25) && near(pr.incentive_esic_employer, 48.75), [pr.incentive_esic_employee, pr.incentive_esic_employer]);
    check('wage ESIC untouched (0.75% of 7500)', near(pr.esic_employee, 56.25), pr.esic_employee);
    const baseNet = Number(pr.net_salary) - 1500 + 11.25;
    check('net = wages net + 1500 − 11.25', near(baseNet, 7500 - Number(pr.esic_employee) - Number(pr.pf_employee)), { net: pr.net_salary, baseNet });
    check('the note names both', /Festival duty/.test(pr.incentive_note ?? '') && /Client thanks/.test(pr.incentive_note ?? ''), pr.incentive_note);
    check('both entries APPLIED to the row', (await statusOf(mgmt)).status === 'APPLIED' && (await statusOf(clientFunded)).applied_payroll_id === pr.id);

    // ── the invoice ─────────────────────────────────────────────────────
    const items = (await db.query(`SELECT description, amount FROM invoice_items WHERE invoice_id = $1`, [inv.id])).rows;
    const inc = items.filter((i) => / — Incentive$/.test(i.description));
    check('one incentive line: 500 + its share of employer ESIC = 516.25', inc.length === 1 && near(inc[0].amount, 516.25), inc);
    r = await req('GET', `/finance/invoices/${inv.id}`, { token: finance });
    check('the invoice still adds up', r.body?.reconciles === true, { total: r.body?.total_amount, items: r.body?.line_items_total });
    const expectedTaxable = 7500 + Number(pr.esic_employer) + Number(pr.pf_employer) + Number(pr.management_fee) + 516.25;
    check('taxable value = wages, statutory, fee and the client-funded incentive only', near(r.body?.taxable_value, expectedTaxable), { got: r.body?.taxable_value, expectedTaxable });
    r = await req('GET', `/finance/invoices/${inv.id}/download`, { token: finance, raw: true });
    check('client copy: the incentive is its own line', /Asha Ledger — Incentive/.test(r.text), r.status);
    check('client copy: the management incentive and its reason are not on it', !/Festival duty/.test(r.text));
    r = await req('GET', `/finance/invoices/${inv.id}/salary-slips`, { token: finance, raw: true });
    check('salary slip names the incentive and the ESIC on it', /Incentive: ₹1,500/.test(r.text) && /Festival duty/.test(r.text) && /ESIC on it ₹11\.25/.test(r.text), r.status);

    // ── added while the row can take it ─────────────────────────────────
    const netBefore = Number((await row()).net_salary);
    r = await add({ amount: 200, reason: 'Extra shift' });
    const late = r.body?.id;
    check('a management incentive goes on the unreleased row at once', r.body?.status === 'APPLIED' && r.body?.applied_payroll_id === pr.id, r.body);
    pr = await row();
    check('net rises by 200 − 1.50 ESIC', near(Number(pr.net_salary) - netBefore, 198.5), Number(pr.net_salary) - netBefore);
    r = await req('POST', `/finance/incentives/${late}/cancel`, { token: finance, body: { reason: 'Entered by mistake' } });
    check('it can be taken back', ok2xx(r) && r.body?.status === 'CANCELLED', r.body);
    pr = await row();
    check('…and the net returns exactly', near(pr.net_salary, netBefore) && near(pr.incentive, 1500), pr.net_salary);
    r = await add({ amount: 300, reason: 'Late client thanks', funded_by: 'CLIENT', placement_id: p.id });
    const lateClient = r.body?.id;
    check('a client-funded one waits: this row is already on an invoice', r.body?.status === 'PENDING', r.body);
    r = await req('POST', `/finance/incentives/${clientFunded}/cancel`, { token: finance, body: { reason: 'Try it' } });
    check('a client-funded one on an invoice cannot be cancelled', r.status === 400 && /invoice/i.test(JSON.stringify(r.body)), r.body);

    // ── voiding returns it to waiting ───────────────────────────────────
    r = await req('POST', `/finance/invoices/${inv.id}/cancel`, { token: finance, body: { reason: 'Test cancel, to raise it again' } });
    check('Finance cancels the invoice', ok2xx(r), r.body);
    check('the entries wait again', (await statusOf(mgmt)).status === 'PENDING' && (await statusOf(mgmt)).applied_payroll_id === null, await statusOf(mgmt));
    r = await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: c.id, month: 6, year: 2024 } });
    const inv2 = r.body?.invoice;
    check('raised again', r.status === 201 && inv2?.id, r.body);
    pr = await row();
    check('all three ride on the new row: 1000 + 500 + 300', near(pr.incentive, 1800) && near(pr.incentive_client, 800), [pr.incentive, pr.incentive_client]);
    const again = (await db.query(`SELECT amount FROM invoice_items WHERE invoice_id = $1 AND description LIKE '% — Incentive'`, [inv2.id])).rows;
    check('the new invoice bills the client-funded part: 800 + share of ESIC', again.length === 1 && near(again[0].amount, 800 + 58.5 * (800 / 1800)), again);

    // ── the ESIC filing counts it ───────────────────────────────────────
    r = await req('POST', `/finance/invoices/${inv2.id}/approve`, { token: finance });
    check('Finance approves: salary released', ok2xx(r), r.body);

    // ── released salary is settled ──────────────────────────────────────
    r = await req('POST', `/finance/incentives/${mgmt}/cancel`, { token: finance, body: { reason: 'Too late' } });
    check('applied to a released row: cannot be cancelled', r.status === 400 && /released/.test(JSON.stringify(r.body)), r.body);
    r = await add({ amount: 250, reason: 'After release' });
    const afterRelease = r.body?.id;
    check('a new one waits: the month\'s row is released', r.body?.status === 'PENDING', r.body);
    await days(7, 1, 10);
    r = await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: c.id, month: 7, year: 2024 } });
    check('July invoiced', r.status === 201, r.body);
    const july = (await db.query(`SELECT * FROM payroll_records WHERE staff_id = $1 AND period_month = 7`, [s.id])).rows[0];
    check('…it rides on July, named', near(july.incentive, 250) && /After release/.test(july.incentive_note ?? ''), july.incentive);
    check('…entry applied to July', (await statusOf(afterRelease)).applied_payroll_id === july.id);

    // ── a target month is respected ─────────────────────────────────────
    r = await add({ amount: 75, reason: 'For next year', target_month: 1, target_year: 2030 });
    const future = r.body?.id;
    await days(8, 1, 5);
    await req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: c.id, month: 8, year: 2024 } });
    check('an entry targeted at a later month does not ride early', (await statusOf(future)).status === 'PENDING', await statusOf(future));

    // ── the ESIC filing ─────────────────────────────────────────────────
    r = await req('GET', '/finance/esic/challan?month=6&year=2024', { token: finance });
    const filed = (r.body?.records ?? []).find((x) => x.staff_code === 'LED001');
    check('the ESIC challan files wages + incentive: 7500 + 1800', near(filed?.gross_salary, 9300), filed);
    check('…with the contribution on both, and reconciles', near(filed?.esic_employee, 69.75) && filed?.compliant === true, filed);
    r = await req('GET', '/finance/esic/pf-ecr?month=6&year=2024', { token: finance });
    const pfRow = (r.body?.records ?? []).find((x) => x.staff_code === 'LED001');
    check('the PF base stays the wages', !pfRow || near(pfRow.pf_base, 7500), pfRow);

    // ── the setting ─────────────────────────────────────────────────────
    await db.query(
      `INSERT INTO system_settings (id, key, value, description, updated_at)
       VALUES (gen_random_uuid(), 'finance.incentive_esic', to_jsonb('false'::text), 'test', NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const aug = (await db.query(`SELECT id, net_salary FROM payroll_records WHERE staff_id = $1 AND period_month = 8`, [s.id])).rows[0];
    r = await add({ amount: 400, reason: 'No ESIC on this', target_month: 8, target_year: 2024 });
    const augAfter = (await db.query(`SELECT net_salary, incentive_esic_employee FROM payroll_records WHERE id = $1`, [aug.id])).rows[0];
    check('with the ESIC setting off: no ESIC, the whole 400 reaches the net',
      r.body?.applied_payroll_id === aug.id && near(Number(augAfter.net_salary) - Number(aug.net_salary), 400) && near(augAfter.incentive_esic_employee, 0), augAfter);
    await db.query(`DELETE FROM system_settings WHERE key = 'finance.incentive_esic'`);

    r = await req('GET', `/finance/staff/${s.id}/ledger`, { token: finance });
    check('ledger: 75 still open, entries listed', near(r.body?.open?.incentive_pending, 75) && r.body?.entries?.length >= 6, r.body?.open);
    r = await req('GET', `/finance/incentives?staff_id=${s.id}`, { token: finance });
    check('the list names the staff member and the invoice', r.body?.items?.some((i) => i.id === mgmt && i.staff_code === 'LED001' && i.invoice_number), r.body?.items?.[0]);
    r = await req('GET', `/finance/payroll/adjustments`, { token: finance });
    check('the corrections list stays corrections only', !(Array.isArray(r.body) ? r.body : r.body?.items ?? r.body?.data ?? []).some((a) => a.kind === 'INCENTIVE'), r.status);
  } catch (e) {
    fail++; console.error('  ERROR', e.stack || e.message);
  } finally {
    const invs = (await db.query(`SELECT id FROM client_invoices WHERE client_id = ANY($1::uuid[])`, [made.customers])).rows;
    for (const { id } of invs) {
      await db.query(`UPDATE payroll_records SET client_invoice_id = NULL WHERE client_invoice_id = $1`, [id]);
      await db.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [id]);
      await db.query(`DELETE FROM client_invoices WHERE id = $1`, [id]);
    }
    await db.query(`DELETE FROM system_settings WHERE key = 'finance.incentive_esic'`).catch(() => {});
    await db.query(`DELETE FROM esic_reports WHERE month = 6 AND year = 2024 AND generated_at >= $1`, [started]).catch(() => {});
    await db.query(`DELETE FROM pf_reports WHERE month = 6 AND year = 2024 AND generated_at >= $1`, [started]).catch(() => {});
    await db.query(`DELETE FROM pay_adjustments WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records_voided WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM payroll_records WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM staff_daily_attendance WHERE staff_id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM notifications WHERE created_at >= $1 AND body LIKE '%Ledger%'`, [started]).catch(() => {});
    await db.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [made.placements]);
    await db.query(`DELETE FROM staff_applicants WHERE id = ANY($1::uuid[])`, [made.staff]);
    await db.query(`DELETE FROM finance_customers WHERE id = ANY($1::uuid[])`, [made.customers]);
    await db.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
