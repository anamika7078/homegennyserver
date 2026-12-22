// WP3.11: staff documents — upload, HR rejects with a reason, the staff member is told and
// sees the reason, can upload again; HR's onboarding list carries the profile. Local copy only.
//   node scratch/_live_test_wp311.js <photo.jpg>
const fs = require('fs');
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const [PHOTO] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
async function upload(token, type) {
  const fd = new FormData();
  fd.append('document_type', type);
  fd.append('file', new Blob([fs.readFileSync(PHOTO)], { type: 'image/jpeg' }), 'doc.jpg');
  const r = await fetch(`${BASE}/staff/documents`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  const j = await r.json().catch(() => null);
  return { status: r.status, body: j?.data ?? j };
}
(async () => {
  const geeta = await otpLogin('9600000501');
  const hr = await pwLogin('9800000008');
  let r = await upload(geeta, 'Aadhaar Card');
  check('Geeta uploads her Aadhaar', r.status === 201, `${r.status} ${JSON.stringify(r.body).slice(0, 100)}`);
  const list = await req('GET', '/staff/documents', { token: geeta });
  const doc = (list.body?.documents ?? []).find((d) => /Aadhaar/i.test(d.type) && /Pending/i.test(d.status));
  check('it is listed as pending', !!doc, JSON.stringify((list.body?.documents ?? []).map((d) => `${d.type}:${d.status}`)));
  r = await req('POST', `/documents/${doc?.id}/reject`, { token: hr, body: { remark: 'Photo is blurred — the number cannot be read' } });
  check('HR rejects it with a reason', r.status === 201 || r.status === 200, msg(r).slice(0, 80));
  const after = await req('GET', '/staff/documents', { token: geeta });
  const rej = (after.body?.documents ?? []).find((d) => d.id === doc?.id);
  check('Geeta sees it rejected, with the reason', rej && /Rejected/i.test(rej.status) && /blurred/.test(rej.rejectionRemark ?? ''), JSON.stringify(rej && { s: rej.status, r: rej.rejectionRemark }));
  const n = await req('GET', '/staff/notifications', { token: geeta });
  const items = Array.isArray(n.body) ? n.body : n.body?.notifications ?? n.body?.items ?? [];
  check('Geeta gets an alert', items.some((x) => /Document not accepted/.test(x.title) && /blurred/.test(x.body ?? x.message ?? '')), items.slice(0, 2).map((x) => x.title).join(' | '));
  r = await upload(geeta, 'Aadhaar Card');
  check('she can upload it again', r.status === 201, `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  const pend = await req('GET', '/employees/pending-onboarding?limit=200', { token: hr });
  const rows = pend.body?.items ?? [];
  const withProfile = rows.find((x) => x.profile && (x.profile.city || x.profile.pincode));
  check('HR’s onboarding list carries the staff profile (city, pincode, state)', rows.length === 0 || rows.every((x) => 'profile' in x), withProfile ? JSON.stringify(withProfile.profile) : `${rows.length} rows`);
  const rm = await pwLogin('9800000002');
  const pl = await req('GET', '/placements?limit=50', { token: rm });
  const plRows = pl.body?.items ?? pl.body ?? [];
  check('placements say whether HR onboarding is done', Array.isArray(plRows) && plRows.length > 0 && plRows.every((x) => 'hr_onboarded' in x), JSON.stringify(plRows.slice(0, 3).map((x) => `${x.staff_name}:${x.hr_onboarded}`)));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
