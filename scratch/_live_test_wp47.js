// WP4.7 / WP4.3 — the primary branch follows the family's address. Local copy
// only, QA Emu Family (9600000601); the address is put back at the end.
//   node scratch/_live_test_wp47.js
const { execFileSync } = require('child_process');
const { req, msg, otpLogin } = require('./_qafix_lib');
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const psql = (sql) => execFileSync('C:/Program Files/PostgreSQL/17/bin/psql.exe',
  ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-tAc', sql], { env: { ...process.env, PGPASSWORD: 'qafix' } }).toString().trim();
const C = '8e9316e3-e417-45da-8240-cab80a153c0a';
const branchAddr = () => psql(`select b.address from finance_customer_branches b join finance_customers c on c.id=b.customer_id and b.unit_code=c.unit_code where c.id='${C}'`);

(async () => {
  const fam = await otpLogin('9600000601');
  const before = psql(`select address from finance_customers where id='${C}'`);
  try {
    let r = await req('PATCH', '/client/profile', { token: fam, body: { address: '14 New Road, Hauz Khas' } });
    check('Family changes the address', r.status < 300, `${r.status} ${msg(r)}`);
    check('The branch (invoice address) moves with it', branchAddr() === '14 New Road, Hauz Khas', branchAddr());

    psql(`update finance_customer_branches set address='Finance office copy' where customer_id='${C}'`);
    r = await req('PATCH', '/client/profile', { token: fam, body: { address: '15 Other Road, Hauz Khas' } });
    check('A branch address Finance set by hand is left alone', branchAddr() === 'Finance office copy', branchAddr());
  } finally {
    psql(`update finance_customers set address='${before.replace(/'/g, "''")}' where id='${C}'`);
    psql(`update finance_customer_branches set address='${before.replace(/'/g, "''")}' where customer_id='${C}'`);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
