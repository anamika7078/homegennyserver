// WP3.7: a calculation saves with the screen's fields, is approved into a rate card, the dashboard
// counts the same rate cards, and a quotation is created. Local copy only.
//   node scratch/_live_test_wp37.js <customerId>
const { req, msg, pwLogin } = require('./_qafix_lib');
const [CUSTOMER] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
(async () => {
  const fin = await pwLogin('9800000004');
  const item = {
    category: 'Unskilled Caretaker', no_of_resources: 1, working_hours: 12, shift_type: 'Day',
    basic_wage: 12000, basic: 12000, da: 0, hra: 0, skilled_allowance: 0, employer_pf_pct: 12, employer_pf_max: 15000,
    employee_pf_pct: 12, employer_esic_pct: 3.25, employee_esic_pct: 0.75, bonus_pct: 8.33, leave_days: 32,
    lwf_amount: 62, uniform_allowance: 275, relieving_pct: 0, management_pct: 10, professional_tax: 0,
    pf_applicable: true, esic_applicable: true, bonus_applicable: true, bonus_frequency: 'monthly',
    lwf_applicable: true, uniform_applicable: true, relieving_applicable: false, nfh_applicable: false,
    gst_applicable: true, gst_type: 'intra_state', gst_pct: 18,
  };
  let r = await req('POST', '/finance/commercial/calculations', { token: fin, body: { customer_id: CUSTOMER, unit_code: 'X', state: 'Delhi NCR', zone: 'Zone A', contract_duration: 12, items: [item] } });
  check('the calculator screen’s fields save', r.status === 201, `${r.status} ${msg(r).slice(0, 160)}`);
  const id = r.body?.id ?? r.body?.calculation?.id ?? r.body?.calculation_id;
  r = await req('POST', '/finance/commercial/calculations', { token: fin, body: { customer_id: CUSTOMER, state: 'Delhi NCR', zone: 'Zone A', contract_duration: 12, items: [{ ...item, nonsense: 1 }] } });
  check('an unknown field is refused with a readable message', r.status === 400 && /nonsense/.test(msg(r)), msg(r));
  r = await req('POST', `/finance/commercial/calculations/${id}/submit`, { token: fin, body: {} });
  check('submitted', r.status === 201, msg(r).slice(0, 80));
  for (const stage of ['executive', 'manager', 'super admin']) {
    r = await req('POST', `/finance/commercial/calculations/${id}/approve`, { token: fin, body: { comments: `QA ${stage} ok` } });
    check(`approved by ${stage}`, r.status === 201, msg(r).slice(0, 80));
  }
  const cards = await req('GET', '/finance/commercial/rate-cards', { token: fin });
  const list = Array.isArray(cards.body) ? cards.body : [];
  const rep = await req('GET', '/finance/commercial/reports', { token: fin });
  check('a rate card exists for it', list.some((c) => c.calculation_id === id || c.customer_id === CUSTOMER), `${list.length} cards`);
  check('dashboard counts the same rate cards', rep.body?.rate_card_count === list.length, `${rep.body?.rate_card_count} vs ${list.length}`);
  r = await req('POST', '/finance/commercial/quotations', { token: fin, body: { calculation_id: id, validity_days: 30, prepared_by: 'QA Finance' } });
  check('a quotation is created from it', r.status === 201, `${r.status} ${msg(r).slice(0, 120)}`);
  const qid = r.body?.id ?? r.body?.quotation?.id;
  if (qid) { const q = await req('GET', `/finance/commercial/quotations/${qid}`, { token: fin }); check('the quotation opens', q.status === 200, String(q.status)); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
