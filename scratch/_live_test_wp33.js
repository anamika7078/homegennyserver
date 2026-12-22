// WP3.3: part-month payroll and deleting a payroll, the report's dead end. Local copy only.
//   node scratch/_live_test_wp33.js <staffCode> <customerId>
const { req, msg, pwLogin } = require('./_qafix_lib');
const [CODE, CUSTOMER] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const rowsOf = (b) => (Array.isArray(b) ? b : b?.records ?? b?.items ?? b?.data ?? []);
(async () => {
  const fin = await pwLogin('9800000004');
  let r = await req('POST', '/finance/payroll/attendance-generate', { token: fin, body: { code: CODE, month: 12, year: 2026 } });
  check('whole-month payroll runs', r.status === 201, msg(r).slice(0, 120));
  r = await req('POST', '/finance/invoices/consolidated/generate', { token: fin, body: { customer_id: CUSTOMER, month: 12, year: 2026, to_date: '2026-12-21' } });
  check('invoice 1–21 is refused, and says how to fix it', r.status === 400 && /Finance → Payroll → Delete/.test(msg(r)), msg(r));
  const list = await req('GET', '/finance/payroll?month=12&year=2026', { token: fin });
  const row = rowsOf(list.body).find((x) => x.staff_code === CODE && !x.client_invoice_id && !x.invoice_number);
  check('the payroll row is listed', !!row, row ? `${row.id} ${String(row.period_from).slice(0, 10)}…${String(row.period_to).slice(0, 10)}` : 'missing');
  r = await req('POST', `/finance/payroll/${row?.id}/delete`, { token: fin, body: {} });
  check('delete without a reason → 400', r.status === 400, msg(r));
  r = await req('POST', `/finance/payroll/${row?.id}/delete`, { token: fin, body: { reason: 'Invoice only up to the 21st' } });
  check('delete with a reason', r.status === 201, msg(r).slice(0, 120));
  r = await req('POST', '/finance/payroll/attendance-generate', { token: fin, body: { code: CODE, month: 12, year: 2026, to_date: '2026-12-21' } });
  check('payroll up to 21 Dec runs', r.status === 201, msg(r).slice(0, 120));
  r = await req('POST', '/finance/invoices/consolidated/generate', { token: fin, body: { customer_id: CUSTOMER, month: 12, year: 2026, to_date: '2026-12-21' } });
  check('invoice 1–21 Dec is issued', r.status === 201, msg(r).slice(0, 140));
  r = await req('POST', '/finance/payroll/attendance-generate', { token: fin, body: { code: CODE, month: 12, year: 2026, to_date: '2027-01-05' } });
  check('a to_date outside the month → 400', r.status === 400, msg(r));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
