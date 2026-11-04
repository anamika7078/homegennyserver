/**
 * Live HTTP verification of L0 — the field-staff pay ledger's foundation.
 *
 *  - the ledger accepts the new kinds and statuses, and refuses unknown ones
 *  - GET /finance/staff/:id/ledger: entries newest first, with open amounts
 *    worked out from them (arrears, incentives, the advance balance)
 *  - an RM sees only staff on their own placements; Client and staff cannot read it
 *
 * Builds and removes its own rows.
 *
 *   node scratch/_live_test_pay_ledger_l0.js
 */
const { Client } = require('pg');
require('dotenv').config();
const { createCustomer } = require('./_fixtures');

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
let pass = 0, fail = 0;
const check = (l, ok, d) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${l}${!ok && d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 700) : ''}`); };
async function req(method, path, { token, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await fetch(BASE + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (res.status === 429 && attempt < 8) { await new Promise((r) => setTimeout(r, 6000 * (attempt + 1))); continue; }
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

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const made = { staff: [], placements: [] };
  let cust;
  try {
    const finance = await login('9800000004');
    const rm = await login('9800000002');
    const { rows: [rmUser] } = await db.query(`SELECT id FROM users WHERE phone = '9800000002'`);
    const branchId = (await db.query(`SELECT id FROM branches LIMIT 1`)).rows[0].id;
    cust = await createCustomer(db, 'Ledger');
    const client = await login(cust.phone, [cust.password]);

    const staff = async (code, name) => {
      const { rows: [s] } = await db.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, branch_id, updated_at)
         VALUES (gen_random_uuid(), $1, 'MAID', $2, '1990-01-01', $3, 'x', $4, NOW()) RETURNING id`,
        [code, name, `95${String(Date.now()).slice(-8)}`, branchId]);
      made.staff.push(s.id);
      return s.id;
    };
    const A = await staff('LED-A', 'Asha Ledger');
    await new Promise((r) => setTimeout(r, 5));
    const B = await staff('LED-B', 'Bina Ledger');
    const { rows: [p] } = await db.query(
      `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, staff_salary,
                               management_fee, trial_start_date, confirmed_at, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 8, 15000, 1500, '2025-03-01', '2025-03-01', NOW(), NOW())
       RETURNING id`, [A, cust.customerId, branchId, rmUser.id]);
    made.placements.push(p.id);

    const entry = (staffId, kind, status, amount, extra = {}) => db.query(
      `INSERT INTO pay_adjustments (staff_id, kind, status, amount, reason, funded_by, parent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [staffId, kind, status, amount, `${kind} test`, extra.funded_by ?? null, extra.parent_id ?? null]);

    // ── the database takes the new kinds ────────────────────────────────
    await entry(A, 'ARREARS', 'PENDING', 100);
    await entry(A, 'INCENTIVE', 'PENDING', 500, { funded_by: 'MANAGEMENT' });
    await entry(A, 'INCENTIVE', 'APPLIED', 50, { funded_by: 'CLIENT' });
    const { rows: [adv] } = await entry(A, 'ADVANCE', 'PAID', 3000);
    await entry(A, 'ADVANCE_RECOVERY', 'APPLIED', 1000, { parent_id: adv.id });
    await entry(A, 'ADVANCE_RECOVERY', 'PENDING', 2000, { parent_id: adv.id });
    check('new kinds and statuses are accepted', true);
    const bad = await entry(A, 'BONUS', 'PENDING', 1).then(() => null, (e) => e.message);
    check('an unknown kind is refused', /pay_adjustments_kind_check/.test(bad ?? ''), bad);
    const badFund = await entry(A, 'INCENTIVE', 'PENDING', 1, { funded_by: 'NOBODY' }).then(() => null, (e) => e.message);
    check('an unknown funder is refused', /pay_adjustments_funded_by_check/.test(badFund ?? ''), badFund);

    // ── the ledger view ─────────────────────────────────────────────────
    let r = await req('GET', `/finance/staff/${A}/ledger`, { token: finance });
    check('Finance reads the ledger: 6 entries', ok2xx(r) && r.body?.entries?.length === 6, r.body);
    check('names the staff member', r.body?.staff?.code === 'LED-A', r.body?.staff);
    check('open arrears 100, open incentive 500 (the applied one is not open)',
      r.body?.open?.arrears_pending === 100 && r.body?.open?.incentive_pending === 500, r.body?.open);
    check('advance balance 2000: paid 3000, recovered 1000', r.body?.open?.advance_balance === 2000, r.body?.open);
    check('amounts are numbers', typeof r.body?.entries?.[0]?.amount === 'number', r.body?.entries?.[0]);

    // ── who can see it ──────────────────────────────────────────────────
    r = await req('GET', `/finance/staff/${A}/ledger`, { token: rm });
    check('the RM sees their own placement\'s staff', ok2xx(r), r.status);
    r = await req('GET', `/finance/staff/${B}/ledger`, { token: rm });
    check('the RM cannot see staff not on their placements (403)', r.status === 403, r.status);
    r = await req('GET', `/finance/staff/${B}/ledger`, { token: finance });
    check('a staff member with no entries reads as empty, nothing open',
      ok2xx(r) && r.body?.entries?.length === 0 && r.body?.open?.advance_balance === 0, r.body);
    r = await req('GET', `/finance/staff/${A}/ledger`, { token: client });
    check('a client cannot read it (403)', r.status === 403, r.status);
    r = await req('GET', '/finance/staff/00000000-0000-0000-0000-000000000000/ledger', { token: finance });
    check('an unknown staff member is 404', r.status === 404, r.status);
  } catch (e) {
    fail++; console.error('  ERROR', e.stack || e.message);
  } finally {
    for (const sid of made.staff) await db.query(`DELETE FROM pay_adjustments WHERE staff_id = $1`, [sid]);
    for (const pid of made.placements) await db.query(`DELETE FROM placements WHERE id = $1`, [pid]);
    for (const sid of made.staff) await db.query(`DELETE FROM staff_applicants WHERE id = $1`, [sid]);
    if (cust) await cust.teardown();
    await db.end();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
