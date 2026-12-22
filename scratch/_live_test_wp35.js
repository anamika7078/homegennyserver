// WP3.5: overtime paid and billed at 1× the hourly equivalent. Local copy only.
//   node scratch/_live_test_wp35.js <staffId> <staffCode> <customerId> <date> <monthlySalary> <shiftHours>
const { req, msg, pwLogin, otpLogin } = require('./_qafix_lib');
const [STAFF, CODE, CUSTOMER, DATE, SALARY, SHIFT] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
(async () => {
  const rm = await pwLogin('9800000002');
  const fin = await pwLogin('9800000004');
  let r = await req('PUT', '/rm/attendance', { token: rm, body: { staff_id: STAFF, date: DATE, status: 'OVERTIME', overtime_hours: 3 } });
  check('RM marks an overtime day with 3 hours', r.status === 200 && Number(r.body?.overtime_hours) === 3, `${r.status} ${msg(r).slice(0, 100)}`);
  const d = new Date(DATE + 'T00:00:00Z');
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const expected = Math.round(3 * (Number(SALARY) / (days * Number(SHIFT))) * 100) / 100;
  r = await req('POST', '/finance/payroll/attendance-generate', { token: fin, body: { code: CODE, month: d.getUTCMonth() + 1, year: d.getUTCFullYear(), to_date: DATE } });
  const pv = r.body?.preview ?? r.body?.runs?.[0]?.preview;
  check('payroll runs', r.status === 201, msg(r).slice(0, 100));
  check(`overtime paid at 1× (3 h × ${SALARY}/(${days}×${SHIFT}) = ${expected})`, pv && pv.overtime_hours === 3 && Math.abs(pv.overtime_amount - expected) < 0.02, JSON.stringify(pv && { h: pv.overtime_hours, amt: pv.overtime_amount, rate: pv.overtime_rate }));
  r = await req('POST', '/finance/invoices/consolidated/generate', { token: fin, body: { customer_id: CUSTOMER, month: d.getUTCMonth() + 1, year: d.getUTCFullYear(), to_date: DATE } });
  const items = r.body?.invoice?.line_items ?? r.body?.line_items ?? r.body?.items ?? [];
  const ot = items.find?.((i) => /Overtime \(3 h at/.test(i.description));
  check('invoice has its own Overtime line', r.status === 201 && !!ot && Math.abs(Number(ot.amount) - expected) < 0.02, `${r.status} ${ot ? `${ot.description} ${ot.amount}` : msg(r).slice(0, 140)}`);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
