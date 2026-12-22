// WP3.12 — one job title (D8). Field staff show the service type on HR lists,
// the payslip PDF, the muster roll and the invoice's salary slips; HR's own
// free-text title comes back only as designationNote.
// Local copy only:  node scratch/_live_test_wp312.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { req, pwLogin } = require('./_qafix_lib');

const GEETA_EMP = '3fad48fc-7550-4d64-8e1a-257d74f80e72';
const GEETA_CLIENT = '8e9316e3-e417-45da-8240-cab80a153c0a';
const GEETA_INVOICE = '6788d45f-afdb-4fea-b33d-2bf33130d2e7';
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { if (cond) { pass++; console.log(`✓ ${label}`); } else { fail++; console.log(`✗ ${label} ${extra}`); } };

async function raw(p, token) {
  const res = await fetch(BASE + p, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
}

(async () => {
  const hr = await pwLogin('9800000008', 'hg');
  const fin = await pwLogin('9800000004', 'hg');

  let r = await req('GET', '/employees?search=Geeta', { token: hr });
  const row = (r.body?.items || []).find((e) => e.id === GEETA_EMP);
  check('HR list: Geeta shows Unskilled Caretaker', row?.designation === 'Unskilled Caretaker', JSON.stringify(row?.designation));
  check('HR list: HR text kept as a note', row?.designationNote === 'Care Helper', JSON.stringify(row?.designationNote));

  r = await req('GET', `/employees/${GEETA_EMP}`, { token: hr });
  check('HR profile: same title', r.body?.designation === 'Unskilled Caretaker', JSON.stringify(r.body?.designation));

  r = await req('GET', '/employees/list?status=Active', { token: hr });
  const dd = Array.isArray(r.body) ? r.body.find((e) => e.id === GEETA_EMP) : null;
  if (dd) check('HR dropdown: same title', dd.designation === 'Unskilled Caretaker', JSON.stringify(dd.designation));

  // An office employee (no series) keeps HR's title.
  r = await req('GET', '/employees?limit=100', { token: hr });
  const office = (r.body?.items || []).find((e) => !e.staffApplicant && e.designation);
  if (office) check(`Office employee keeps HR title (${office.designation})`, office.designationNote === null);

  r = await req('GET', `/employees/${GEETA_EMP}/payslips`, { token: hr });
  const slip = (r.body?.items || [])[0];
  if (slip) {
    const pdf = await raw(`/employees/${GEETA_EMP}/payslips/pdf?ref=${encodeURIComponent(slip.ref)}`, hr);
    const file = path.join(os.tmpdir(), 'wp312_slip.pdf');
    fs.writeFileSync(file, pdf.buf);
    const text = execFileSync('python', ['-c', 'import sys,pypdf;print("".join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', file]).toString();
    check('Payslip PDF prints Unskilled Caretaker', /Unskilled Caretaker/.test(text), text.match(/DESGN[^\n]*/)?.[0]);
  } else check('Payslip exists for Geeta', false);

  const now = new Date();
  r = await req('GET', `/muster-rolls?client_id=${GEETA_CLIENT}&month=${now.getMonth() + 1}&year=${now.getFullYear()}`, { token: hr });
  const mr = (r.body?.rows || r.body?.staff || []).find((x) => /Geeta/.test(x.name));
  check('Muster roll rank is Unskilled Caretaker', mr?.rank === 'Unskilled Caretaker', `${r.status} ${JSON.stringify(mr?.rank)}`);

  const html = await raw(`/finance/invoices/${GEETA_INVOICE}/salary-slips`, fin);
  check('Invoice salary slips say Unskilled Caretaker', html.status === 200 && /Unskilled Caretaker/.test(html.buf.toString()), String(html.status));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
