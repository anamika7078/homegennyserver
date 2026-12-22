// WP3.9: two actions at the same moment leave one result. Local copy only, QA data.
//   node scratch/_live_test_wp39.js <freeStaffId> <clientA> <clientB> <pendingTaskId> <approvedInvoiceId?>
const { req, msg, pwLogin, otpLogin } = require('./_qafix_lib');
const [STAFF, CLIENT_A, CLIENT_B, TASK, INVOICE] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const ok = (r) => r.status >= 200 && r.status < 300;
(async () => {
  const rm = await pwLogin('9800000002');
  const bm = await pwLogin('9800000001');
  const fin = await pwLogin('9800000004');

  // 1. Two advance requests at once → one advance.
  const adv = await Promise.all([1, 2].map(() => req('POST', '/finance/advances', { token: rm, body: { staff_id: STAFF, amount: 100, reason: 'QA two-at-once test' } })));
  check('two advance requests at once → one made, one refused', adv.filter(ok).length === 1 && adv.filter((r) => r.status === 409).length === 1, adv.map((r) => `${r.status} ${msg(r).slice(0, 60)}`).join(' | '));
  const made = adv.find(ok)?.body?.id;
  if (made) await req('POST', `/finance/advances/${made}/cancel`, { token: rm, body: { reason: 'QA test clean-up' } });

  // 2. Two people place the same free staff member permanently at once → placed once.
  const body = (client) => ({ staff_id: STAFF, client_id: client, placement_type: 'PERMANENT', staff_salary: 12000, management_fee: 1500 });
  const pl = await Promise.all([req('POST', '/placements', { token: rm, body: body(CLIENT_A) }), req('POST', '/placements', { token: bm, body: body(CLIENT_B) })]);
  check('two placements of the same staff at once → one placed, one refused with a clear message', pl.filter(ok).length === 1 && pl.some((r) => r.status === 409 && /just placed elsewhere/.test(msg(r))), pl.map((r) => `${r.status} ${msg(r).slice(0, 70)}`).join(' | '));

  // 3. Done and skip on the same task at once → one result.
  const nurse = await otpLogin('9600000203');
  const ts = await Promise.all([
    req('POST', `/staff/care/tasks/${TASK}/done`, { token: nurse, body: { value: { value: 74 } } }),
    req('POST', `/staff/care/tasks/${TASK}/skip`, { token: nurse, body: { reason: 'QA two-at-once' } }),
  ]);
  check('done and skip at once → one wins, one refused', ts.filter(ok).length === 1 && ts.filter((r) => r.status === 409 || r.status === 400).length === 1, ts.map((r) => `${r.status} ${msg(r).slice(0, 50)}`).join(' | '));

  // 4. Send the same invoice twice at once → sent once.
  if (INVOICE) {
    const sd = await Promise.all([1, 2].map(() => req('POST', `/finance/invoices/${INVOICE}/send`, { token: fin, body: {} })));
    check('two sends at once → sent once, one refused', sd.filter(ok).length === 1 && sd.filter((r) => r.status === 409 || r.status === 400).length === 1, sd.map((r) => `${r.status} ${msg(r).slice(0, 60)}`).join(' | '));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
