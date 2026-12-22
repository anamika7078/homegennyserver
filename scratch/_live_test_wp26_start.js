// WP2.6: a placement made from a booking starts on the booking's date and time (local copy only).
//   node scratch/_live_test_wp26_start.js <staffRequestId> <clientId> <staffId>
const { req, msg, pwLogin } = require('./_qafix_lib');
const [SR, CLIENT, STAFF] = process.argv.slice(2);
(async () => {
  const rm = await pwLogin('9800000002');
  let r = await req('POST', `/rm/staff-requests/${SR}/shortlist`, { token: rm, body: { staff_ids: [STAFF], rm_note: 'WP2.6 start-date test' } });
  console.log('shortlist', r.status, msg(r).slice(0, 120));
  r = await req('POST', '/placements', { token: rm, body: { staff_id: STAFF, client_id: CLIENT, staff_request_id: SR, hourly_rate: 200, hourly_fee: 50 } });
  console.log('placement', r.status, msg(r).slice(0, 160));
  const p = r.body ?? {};
  const start = String(p.trialStartDate ?? p.trial_start_date ?? '').slice(0, 10);
  const ok = r.status === 201 && start === '2026-12-24' && (p.shiftStart ?? p.shift_start) === '18:00';
  console.log(`${ok ? '✓' : '✗'} starts on the booking date and time — ${start} ${p.shiftStart ?? p.shift_start}`);
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
