// WP3.1: an invoice is not approved while the family has unconfirmed days, unless Finance
// gives a reason per day. Local copy only.   node scratch/_live_test_wp31.js <customerId>
const { req, msg, pwLogin } = require('./_qafix_lib');
const [CUSTOMER] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
(async () => {
  const fin = await pwLogin('9800000004');
  // The week/month approval gate (live since 2026-12-22) must pass first: the RM approves for the family.
  const rm = await pwLogin('9800000002');
  for (const [pid, from] of (process.env.WEEKS || '').split(',').filter(Boolean).map((x) => x.split('@'))) {
    const w = await req('POST', '/rm/attendance/periods/approve-on-behalf', { token: rm, body: { placement_id: pid, period: 'WEEK', from, note: 'Family confirmed on the phone (WP3.1 test)' } });
    console.log('  week approval', from, w.status, msg(w).slice(0, 100));
  }
  let r = await req('POST', '/finance/invoices/consolidated/generate', { token: fin, body: { customer_id: CUSTOMER, month: 12, year: 2026, to_date: '2026-12-22' } });
  console.log('  generate:', r.status, msg(r).slice(0, 160));
  const id = r.body?.id ?? r.body?.invoice?.id ?? r.body?.invoice_id;
  if (!id) { console.log('no draft invoice — stopping'); process.exit(1); }
  const proof = await req('GET', `/finance/invoices/${id}`, { token: fin });
  const open = proof.body?.attendance_proof?.open_days ?? [];
  check('invoice shows the open days', open.length > 0, `${open.length} open`);
  r = await req('POST', `/finance/invoices/${id}/approve`, { token: fin, body: {} });
  const days = r.raw?.message?.open_days ?? r.raw?.open_days;
  check('approve without reasons → 409 listing the days', r.status === 409 && Array.isArray(days) && days.length === open.length, `${r.status} ${msg(r)}`);
  const partial = open.slice(0, Math.max(0, open.length - 1)).map((d) => ({ attendance_id: d.id, reason: 'Family confirmed on the phone' }));
  if (open.length > 1) {
    r = await req('POST', `/finance/invoices/${id}/approve`, { token: fin, body: { overrides: partial } });
    check('a reason missing for one day → still 409', r.status === 409, String(r.status));
  }
  r = await req('POST', `/finance/invoices/${id}/approve`, { token: fin, body: { overrides: open.map((d) => ({ attendance_id: d.id, reason: 'Family confirmed on the phone' })) } });
  check('approve with a reason for every day', r.status === 201 || r.status === 200, `${r.status} ${msg(r).slice(0, 160)}`);
  check('the answer counts the overridden days', r.body?.days_overridden === open.length, String(r.body?.days_overridden));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
