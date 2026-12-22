// WP3.8: the family's state on the profile (from the PIN), checked against the GST names. Local copy only.
//   node scratch/_live_test_wp38.js <familyPhone>
const { req, msg, otpLogin } = require('./_qafix_lib');
const [PHONE] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
(async () => {
  let r = await req('GET', '/meta/states?pincode=201301');
  check('GET /meta/states lists the states and the PIN’s state', r.status === 200 && r.body?.states?.includes('Uttar Pradesh') && r.body?.pincode_state === 'Uttar Pradesh', JSON.stringify({ n: r.body?.states?.length, p: r.body?.pincode_state }));
  const fam = await otpLogin(PHONE);
  const before = await req('GET', '/client/profile', { token: fam });
  r = await req('PATCH', '/client/profile', { token: fam, body: { state: 'Dilli', pincode: '110017' } });
  check('a state that is not one → 400', r.status === 400 && /not an Indian state/.test(msg(r)), msg(r));
  r = await req('PATCH', '/client/profile', { token: fam, body: { pincode: '122002' } });
  check('PIN only: the state is filled from it (Gurugram → Haryana)', r.status === 200 && r.body?.state === 'Haryana', `${r.status} ${r.body?.state}`);
  r = await req('PATCH', '/client/profile', { token: fam, body: { state: 'up', pincode: '201301' } });
  check('an abbreviation is stored as the GST name', r.status === 200 && r.body?.state === 'Uttar Pradesh', `${r.status} ${r.body?.state}`);
  // Put the profile back as it was.
  await req('PATCH', '/client/profile', { token: fam, body: { pincode: before.body?.pincode ?? '110017', state: before.body?.state ?? 'Delhi' } });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
