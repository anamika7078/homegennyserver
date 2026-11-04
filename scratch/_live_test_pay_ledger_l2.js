/**
 * Live HTTP verification of L2 — advances to caregivers and cooks.
 *
 *  - request: capped at 50% of a month's earnings, one open at a time; from the
 *    RM's side (own staff only) and from the staff app
 *  - approve → pay with a reference → the recovery schedule, instalments adding up exactly
 *  - recovery on payroll: at most 50% of a row's net; the rest carries to the
 *    next row, another client this month or next month
 *  - the client's invoice does not move; the slip and the app payslip name it
 *  - voiding an invoice returns the recovery to waiting
 *  - reject, cancel; write-off is Admin's, and closes what is left
 *  - exit settlement takes the open balance from what the staff member is owed
 *
 * Uses June/July 2024. Builds and removes its own rows.
 *
 *   node scratch/_live_test_pay_ledger_l2.js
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
// The admin account has 2FA: its TOTP secret is read from the user row.
function totpCode(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const d = require('crypto').createHmac('sha1', key).update(buf).digest();
  const o = d[d.length - 1] & 0x0f;
  const c = ((d[o] & 0x7f) << 24) | ((d[o + 1] & 0xff) << 16) | ((d[o + 2] & 0xff) << 8) | (d[o + 3] & 0xff);
  return String(c % 1000000).padStart(6, '0');
}
async function adminLogin(db, phone) {
  const secret = ((await db.query(`SELECT metadata FROM users WHERE phone = $1`, [phone])).rows[0]?.metadata ?? {}).totp_secret;
  for (const password of PASSWORDS) {
    const r = await req('POST', '/auth/login', { body: { phone, password, ...(secret ? { totp: totpCode(secret) } : {}) } });
    const t = r.body?.access_token || r.body?.accessToken; if (t) return t;
  }
  throw new Error(`no admin login for ${phone}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;
const near =(a, b) => Math.abs(Number(a) - Number(b)) < 0.011;
let seq = 0;
const uniqPhone = () => `90${String(Date.now()).slice(-7)}${seq++ % 10}`;

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const made = { customers: [], staff: [], placements: [], users: [] };
  try {
    const finance = await login('9800000004');
    const rm = await login('9800000002');
    const { rows: [rmUser] } = await db.query(`SELECT id FROM users WHERE phone = '9800000002'`);
    const branchId = (await db.query(`SELECT id FROM branches LIMIT 1`)).rows[0].id;

    const customer = async (name, code) => {
      const { rows: [c] } = await db.query(
        `INSERT INTO finance_customers (id, customer_name, unit_code, unit_name, address, city, state, bill_no_prefix, status, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'x', 'x', 'New Delhi', 'Delhi', $3, 'ACTIVE', now(), now()) RETURNING id`,
        [name, code, code.replace('-', '')]);
      made.customers.push(c.id); return c.id;
    };
    const C1 = await customer('Advance Home One', 'ADVC-A');
    const C2 = await customer('Advance Home Two', 'ADVC-B');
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
    const days = async (staffId, placementId, month, a, b) => {
      for (let d = a; d <= b; d++) {
        await db.query(
          `INSERT INTO staff_daily_attendance (id, staff_id, placement_id, branch_id, attendance_date, status, hours_worked, marked_by, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4::date, 'PRESENT', 8, $5, now(), now())`,
          [staffId, placementId, branchId, `2024-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`, rmUser.id]);
      }
    };
    const invoice = (customerId, month) => req('POST', '/finance/invoices/consolidated/generate', { token: finance, body: { customer_id: customerId, month, year: 2024 } });
    // Recovery starts on the month it was paid; these fixtures run in June 2024.
    const moveRecoveryToJune = (advanceId) => db.query(
      `WITH o AS (SELECT id, row_number() OVER (ORDER BY target_year, target_month, created_at) - 1 AS i
                    FROM pay_adjustments WHERE parent_id = $1 AND kind = 'ADVANCE_RECOVERY')
       UPDATE pay_adjustments a SET target_month = 6 + o.i, target_year = 2024 FROM o WHERE a.id = o.id`, [advanceId]);
    const recoveries = async (advanceId) => (await db.query(
      `SELECT id, amount::float AS amount, status, applied_payroll_id FROM pay_adjustments
        WHERE parent_id = $1 AND kind = 'ADVANCE_RECOVERY' ORDER BY created_at`, [advanceId])).rows;
    const sum = (rows) => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;

    // ── Asha works two houses: ₹15,000 and ₹10,000 a month ──────────────
    const A = await staff('ADV001', 'Asha Advance');
    const P1 = await place(A, C1, 15000);
    const P2 = await place(A, C2, 10000);
    const ask = (body, token = rm) => req('POST', '/finance/advances', { token, body: { staff_id: A, ...body } });

    let r = await ask({ amount: 0, reason: 'Medical' });
    check('amount must be more than 0', r.status === 400, r.body);
    r = await ask({ amount: 100, reason: 'x' });
    check('a reason is required', r.status === 400, r.body);
    r = await ask({ amount: 100, reason: 'Medical', instalments: 4 });
    check('at most 3 instalments', r.status === 400, r.body);
    r = await ask({ amount: 12501, reason: 'Medical' });
    check('over 50% of a month (₹25,000 across both houses) is refused, naming the limit', r.status === 400 && /12,500/.test(JSON.stringify(r.body)), r.body);
    r = await ask({ amount: 12000, reason: 'Medical bills' });
    const adv = r.body?.id;
    check('₹12,000 requested by the RM: waiting', ok2xx(r) && r.body?.status === 'PENDING' && near(r.body?.cap, 12500), r.body);
    r = await ask({ amount: 100, reason: 'Another one' });
    check('a second open advance is refused', r.status === 400 && /open advance/.test(JSON.stringify(r.body)), r.body);

    const other = await staff('ADV009', 'Someone Else');
    const otherUser = (await db.query(`SELECT id FROM users WHERE role = 'RM' AND id <> $1 LIMIT 1`, [rmUser.id])).rows[0];
    if (otherUser) await place(other, C1, 9000, otherUser.id);
    r = await req('POST', '/finance/advances', { token: rm, body: { staff_id: other, amount: 100, reason: 'Not mine' } });
    check('an RM cannot request for staff not on their placements (403)', r.status === 403, r.status);

    // ── approve, pay ────────────────────────────────────────────────────
    r = await req('POST', `/finance/advances/${adv}/pay`, { token: finance, body: { mode: 'BANK', reference: 'UTR123456' } });
    check('cannot be paid before it is approved', r.status === 400, r.body);
    r = await req('POST', `/finance/advances/${adv}/approve`, { token: rm });
    check('an RM cannot approve (403)', r.status === 403, r.status);
    r = await req('POST', `/finance/advances/${adv}/approve`, { token: finance });
    check('Finance approves', ok2xx(r) && r.body?.status === 'APPROVED', r.body);
    r = await req('POST', `/finance/advances/${adv}/pay`, { token: finance, body: { mode: 'BANK' } });
    check('a bank payment needs its UTR', r.status === 400, r.body);
    r = await req('POST', `/finance/advances/${adv}/pay`, { token: finance, body: { mode: 'BANK', reference: 'UTR123456' } });
    check('Finance records the payment', ok2xx(r) && r.body?.status === 'PAID', r.body);
    await moveRecoveryToJune(adv);
    let rec = await recoveries(adv);
    check('one recovery row for the whole 12,000', rec.length === 1 && near(rec[0].amount, 12000) && rec[0].status === 'PENDING', rec);
    r = await req('GET', `/finance/staff/${A}/ledger`, { token: finance });
    check('ledger: advance balance 12,000', near(r.body?.open?.advance_balance, 12000), r.body?.open);

    // ── recovery rides on payroll, capped ───────────────────────────────
    await days(A, P1, 6, 1, 20);
    await days(A, P2, 6, 1, 15);
    const baseline = async (placementId) => (await db.query(`SELECT * FROM payroll_records WHERE placement_id = $1 AND period_month = 6`, [placementId])).rows[0];
    r = await invoice(C1, 6);
    const inv1 = r.body?.invoice;
    check('house one invoiced for June', r.status === 201 && inv1?.id, r.body);
    let row1 = await baseline(P1);
    const net1Before = Number(row1.net_salary) + Number(row1.advance_recovery);
    check('recovery capped at 50% of this row\'s net', near(row1.advance_recovery, Math.round(net1Before * 50) / 100), { rec: row1.advance_recovery, net1Before });
    check('net falls by exactly what was recovered', near(row1.net_salary, net1Before - Number(row1.advance_recovery)), row1.net_salary);
    check('gross and statutory do not move', near(row1.gross_salary, 10000), row1.gross_salary);
    rec = await recoveries(adv);
    check('the rest stays waiting, adding up to 12,000', rec.length === 2 && near(sum(rec), 12000) && rec.filter((x) => x.status === 'PENDING').length === 1, rec);
    const items = (await db.query(`SELECT description, amount FROM invoice_items WHERE invoice_id = $1`, [inv1.id])).rows;
    check('the client\'s invoice has no line for it', !items.some((i) => /recover/i.test(i.description)), items);
    r = await req('GET', `/finance/invoices/${inv1.id}`, { token: finance });
    check('the invoice still adds up', r.body?.reconciles === true, r.body?.line_items_total);
    r = await req('GET', `/finance/invoices/${inv1.id}/salary-slips`, { token: finance, raw: true });
    check('the slip names the recovery', /Advance recovered/.test(r.text) && /Medical bills/.test(r.text), r.status);

    r = await invoice(C2, 6);
    const inv2 = r.body?.invoice;
    let row2 = await baseline(P2);
    check('house two, same month: it takes up to its own 50% too', Number(row2.advance_recovery) > 0
      && near(row2.advance_recovery, Math.round((Number(row2.net_salary) + Number(row2.advance_recovery)) * 50) / 100), row2.advance_recovery);
    rec = await recoveries(adv);
    const leftAfterJune = sum(rec.filter((x) => x.status === 'PENDING'));
    check('still adds up to 12,000 across applied and waiting', near(sum(rec), 12000) && leftAfterJune > 0, rec);

    // ── voiding returns it ──────────────────────────────────────────────
    r = await req('POST', `/finance/invoices/${inv2.id}/cancel`, { token: finance, body: { reason: 'Test cancel, to raise again' } });
    check('house two\'s invoice cancelled', ok2xx(r), r.body);
    rec = await recoveries(adv);
    check('its recovery waits again', near(sum(rec.filter((x) => x.status === 'PENDING')), 12000 - Number(row1.advance_recovery)), rec);
    r = await invoice(C2, 6);
    check('raised again: recovered once more', r.status === 201 && Number((await baseline(P2)).advance_recovery) > 0, r.body);

    // ── carried to next month ───────────────────────────────────────────
    await days(A, P1, 7, 1, 30);
    await days(A, P2, 7, 1, 30);
    await invoice(C1, 7);
    const july = (await db.query(`SELECT advance_recovery FROM payroll_records WHERE placement_id = $1 AND period_month = 7`, [P1])).rows[0];
    rec = await recoveries(adv);
    check('the rest rides on July', Number(july.advance_recovery) > 0, july);
    check('…never more than was advanced', near(sum(rec), 12000), rec);
    await invoice(C2, 7);
    rec = await recoveries(adv);
    r = await req('GET', '/finance/advances?staff_id=' + A, { token: finance });
    const listed = r.body?.items?.find((x) => x.id === adv);
    check('the list shows recovered + left = 12,000', near(listed?.recovered + listed?.left_to_recover, 12000), listed);
    check('…with the UTR', listed?.payout_ref === 'UTR123456' && listed?.payout_mode === 'BANK', listed);

    // ── from the staff app, in instalments ──────────────────────────────
    const hash = await bcrypt.hash(STAFF_PASSWORD, 10);
    const phone = uniqPhone();
    const { rows: [u] } = await db.query(
      `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, updated_at)
       VALUES (gen_random_uuid(), 'STAFF', 'Bina Advance', $1, $2, true, now()) RETURNING id`, [phone, hash]);
    made.users.push(u.id);
    const B = await staff('ADV002', 'Bina Advance', u.id);
    const PB = await place(B, C1, 15000);
    const staffToken = await login(phone, [STAFF_PASSWORD]);
    r = await req('GET', '/me/advances', { token: staffToken });
    check('staff app: nothing yet, can ask for up to 7,500', ok2xx(r) && r.body?.can_request === true && near(r.body?.max_amount, 7500) && near(r.body?.balance, 0), r.body);
    r = await req('POST', '/me/advances', { token: staffToken, body: { amount: 8000, reason: 'School fees' } });
    check('staff app: over the limit is refused', r.status === 400, r.body);
    r = await req('POST', '/me/advances', { token: staffToken, body: { amount: 5000, reason: 'School fees', instalments: 3 } });
    const advB = r.body?.id;
    check('staff app: ₹5,000 in 3 instalments requested', ok2xx(r) && r.body?.status === 'PENDING', r.body);
    r = await req('GET', '/me/advances', { token: staffToken });
    check('staff app: it shows, and no second request', r.body?.items?.length === 1 && r.body?.can_request === false, r.body);
    r = await req('POST', `/finance/advances/${advB}/reject`, { token: finance, body: { reason: 'Please speak to your RM' } });
    check('Finance can refuse it', ok2xx(r) && r.body?.status === 'REJECTED', r.body);
    const note = (await db.query(`SELECT title FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [u.id])).rows[0];
    check('…and the staff member is told', /not approved/.test(note?.title ?? ''), note);
    r = await req('POST', `/finance/advances/${advB}/pay`, { token: finance, body: { mode: 'CASH' } });
    check('a refused advance cannot be paid', r.status === 400, r.body);

    r = await req('POST', '/me/advances', { token: staffToken, body: { amount: 5000, reason: 'School fees', instalments: 3 } });
    const advC = r.body?.id;
    check('she can ask again', ok2xx(r), r.body);
    await req('POST', `/finance/advances/${advC}/approve`, { token: finance });
    r = await req('POST', `/finance/advances/${advC}/pay`, { token: finance, body: { mode: 'CASH' } });
    check('cash needs no reference', ok2xx(r) && r.body?.instalments === 3, r.body);
    await moveRecoveryToJune(advC);
    rec = await recoveries(advC);
    check('three instalments adding up exactly: 1666.68, 1666.66, 1666.66',
      rec.length === 3 && near(sum(rec), 5000) && near(rec[0].amount, 1666.68) && near(rec[1].amount, 1666.66), rec);
    const target = (await db.query(`SELECT target_month FROM pay_adjustments WHERE parent_id = $1 ORDER BY target_month`, [advC])).rows.map((x) => x.target_month);
    check('one per month', target.join() === '6,7,8', target);

    await days(B, PB, 6, 1, 30);
    r = await invoice(C1, 6);
    check('June for Bina', r.status === 201, r.body);
    let rowB = (await db.query(`SELECT * FROM payroll_records WHERE placement_id = $1 AND period_month = 6`, [PB])).rows[0];
    check('only June\'s instalment rides on June', near(rowB.advance_recovery, 1666.68), rowB.advance_recovery);
    r = await req('POST', `/finance/invoices/${r.body?.invoice?.id}/approve`, { token: finance });
    check('Finance approves: released', ok2xx(r), r.body);
    r = await req('GET', '/staff/payslips', { token: staffToken });
    const slipList = Array.isArray(r.body) ? r.body : r.body?.payslips ?? r.body?.items ?? r.body?.data ?? [];
    const june = slipList.find((x) => x.period_month === 6 || x.periodMonth === 6);
    check('the staff app payslip names it', ok2xx(r) && june && (near(june.advance_recovery, 1666.68) || near(june.advanceRecovery, 1666.68)), slipList[0]);
    r = await req('GET', '/staff/salary', { token: staffToken });
    const sal = r.body?.salary;
    check('the staff app salary row carries it too', ok2xx(r) && near(sal?.advance_recovery, 1666.68), sal ?? r.body);

    // ── write-off ───────────────────────────────────────────────────────
    r = await req('POST', `/finance/advances/${advC}/write-off`, { token: finance, body: { reason: 'Staff left the city' } });
    check('Finance cannot write off (403)', r.status === 403, r.status);
    const admin = await adminLogin(db, '9800000003');
    r = await req('POST', `/finance/advances/${advC}/write-off`, { token: admin, body: { reason: 'x' } });
    check('a write-off needs a reason', r.status === 400, r.body);
    r = await req('POST', `/finance/advances/${advC}/write-off`, { token: admin, body: { reason: 'Staff left the city' } });
    check('Admin writes off what is left: 3333.32', ok2xx(r) && near(r.body?.written_off, 3333.32), r.body);
    r = await req('GET', '/finance/advances?staff_id=' + B, { token: finance });
    const wo = r.body?.items?.find((x) => x.id === advC);
    check('recovered 1666.68, written off 3333.32, nothing left', near(wo?.recovered, 1666.68) && near(wo?.written_off, 3333.32) && near(wo?.left_to_recover, 0), wo);
    r = await req('GET', '/me/advances', { token: staffToken });
    check('she can ask again: nothing is open', near(r.body?.balance, 0) && r.body?.can_request === true, r.body);

    // ── exit settlement ─────────────────────────────────────────────────
    const E = await staff('ADV003', 'Esha Advance');
    const PE = await place(E, C2, 15000);
    await days(E, PE, 6, 1, 10);
    r = await req('POST', '/finance/advances', { token: finance, body: { staff_id: E, amount: 7000, reason: 'Rent' } });
    const advE = r.body?.id;
    await req('POST', `/finance/advances/${advE}/approve`, { token: finance });
    await req('POST', `/finance/advances/${advE}/pay`, { token: finance, body: { mode: 'CASH' } });
    const exitBody = { placement_id: PE, exit_date: '2024-06-10', reason: 'MUTUAL' };
    r = await req('POST', '/finance/exit-settlements/preview', { token: finance, body: exitBody });
    const prev = r.body;
    check('exit preview shows the open advance', ok2xx(r) && near(prev?.advance_balance, 7000), prev);
    const owed = Number(prev?.final_month_amount ?? 0) + Number(prev?.goodwill_amount ?? 0) + Number(prev?.deposit_refund_amount ?? 0);
    check('…takes it from what she is owed, as far as it goes', near(prev?.advance_recovered, Math.min(7000, owed)) && near(prev?.net_payable_to_staff, owed - Math.min(7000, owed)), { owed, prev: prev?.net_payable_to_staff });
    check('…and says what stays open', near(prev?.advance_left_open, 7000 - Math.min(7000, owed)), prev?.advance_left_open);
    r = await req('POST', '/finance/exit-settlements', { token: finance, body: exitBody });
    const settlement = r.body?.settlement?.id;
    check('settlement created', ok2xx(r) && near(r.body?.settlement?.advance_recovered, prev?.advance_recovered), r.body);
    await req('POST', `/finance/exit-settlements/${settlement}/approve`, { token: finance });
    r = await req('POST', `/finance/exit-settlements/${settlement}/settle`, { token: finance });
    check('settled', ok2xx(r), r.body);
    rec = await recoveries(advE);
    check('the part taken is closed, the rest still waits, 7,000 in all',
      near(sum(rec.filter((x) => x.status === 'APPLIED')), prev?.advance_recovered) && near(sum(rec), 7000), rec);
  } catch (e) {
    fail++; console.error('  ERROR', e.stack || e.message);
  } finally {
    await db.query(`DELETE FROM exit_settlements WHERE staff_id = ANY($1::uuid[])`, [made.staff]).catch(() => {});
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
