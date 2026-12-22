// WP2.3 live check: proof review reject / notify / hide from family, and the camera-time flag.
//   node scratch/_live_test_wp23.js <photo.jpg> <rejectTaskId> <openTaskId>
// QA accounts only: Nurse Sunita 9600000203, family 9600000101, RM 9800000002.
// Needs app.features.proof_camera_time = true on the server under test.
const fs = require('fs');
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');
const BASE = process.env.QA_BASE || 'http://localhost:3101/api/v1';
const [PHOTO, REJECT_TASK, OPEN_TASK] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const list = (x) => (Array.isArray(x.body) ? x.body : x.body?.items ?? x.body?.notifications ?? []);

(async () => {
  const staff = await otpLogin('9600000203');
  const fam = await otpLogin('9600000101');
  const rm = await pwLogin('9800000002');

  // The task to reject and its file.
  const q = await req('GET', '/rm/care/review?status=ALL&from=2026-12-15', { token: rm });
  const item = (q.body?.items ?? []).find((i) => i.task.id === REJECT_TASK);
  check('task in the RM queue', !!item, `${(q.body?.items ?? []).length} items`);
  const pid = item?.placement_id;
  const fileId = item?.files?.[0]?.id;
  const day = item?.task?.date;
  check('queue rows carry camera_time', item && item.files.every((f) => 'camera_time' in f));

  // Before: the family can open the photo.
  let r = await fetch(`${BASE}/care-files/${fileId}`, { headers: { Authorization: `Bearer ${fam}` } });
  check('family opens the photo before review', r.status === 200, String(r.status));

  // Reject needs a reason.
  r = await req('POST', `/rm/care/tasks/${REJECT_TASK}/review`, { token: rm, body: { action: 'REJECT' } });
  check('reject without a reason → 400', r.status === 400, msg(r));
  r = await req('POST', `/rm/care/tasks/${REJECT_TASK}/review`, { token: rm, body: { action: 'REJECT', note: 'This is a screenshot, not the medicine' } });
  check('RM rejects with a reason', r.status === 201 || r.status === 200, msg(r));
  check('status REJECTED', r.body?.review_status === 'REJECTED', r.body?.review_status);
  r = await req('POST', `/rm/care/tasks/${REJECT_TASK}/review`, { token: rm, body: { action: 'APPROVE' } });
  check('second review refused', r.status === 400 || r.status === 409, `${r.status} ${msg(r)}`);

  // The family no longer sees it.
  r = await fetch(`${BASE}/care-files/${fileId}`, { headers: { Authorization: `Bearer ${fam}` } });
  check('family cannot open the rejected photo', r.status === 404, String(r.status));
  const gal = await req('GET', `/care/placements/${pid}/gallery?from=${day}&to=${day}`, { token: fam });
  const ids = JSON.stringify(gal.body ?? {});
  check('family gallery hides it', gal.status === 200 && !ids.includes(fileId), `${gal.status}`);
  const famDay = await req('GET', `/care/placements/${pid}/day?date=${day}`, { token: fam });
  const ft = (famDay.body?.tasks ?? []).find((t) => t.id === REJECT_TASK);
  check('family day view: no photo ids, no RM note', ft && ft.photo_file_ids.length === 0 && ft.review_note === null, JSON.stringify(ft && { p: ft.photo_file_ids, n: ft.review_note }));
  // The RM still can.
  r = await fetch(`${BASE}/care-files/${fileId}`, { headers: { Authorization: `Bearer ${rm}` } });
  check('RM still opens it', r.status === 200, String(r.status));

  // The caretaker is told and sees the reason.
  const sn = await req('GET', '/staff/notifications', { token: staff });
  check('staff told: Proof rejected + reason', list(sn).some((n) => /Proof rejected/.test(n.title) && /screenshot/.test(n.body ?? n.message ?? '')), list(sn).slice(0, 2).map((n) => n.title).join(' | '));
  const sd = await req('GET', `/care/placements/${pid}/day?date=${day}`, { token: staff });
  const st = (sd.body?.tasks ?? []).find((t) => t.id === REJECT_TASK);
  check('staff day view shows REJECTED with the reason', st && st.review_status === 'REJECTED' && /screenshot/.test(st.review_note ?? ''), JSON.stringify(st && { s: st.review_status, n: st.review_note }));

  // Counted as missed in the score.
  const sc = await req('GET', `/care/placements/${pid}/score?date=${day}`, { token: rm });
  console.log('  score:', sc.status, JSON.stringify(sc.body)?.slice(0, 200));

  // Camera time: a proof photo without it is flagged for the RM.
  if (OPEN_TASK) {
    const fd = new FormData();
    fd.append('placement_id', pid); fd.append('kind', 'PHOTO'); fd.append('task_id', OPEN_TASK); fd.append('tag', 'MEDICINE');
    fd.append('captured_at', new Date().toISOString());
    fd.append('lat', '28.5592'); fd.append('lng', '77.2066');
    fd.append('device_meta', JSON.stringify({ os: 'test' }));
    fd.append('file', new Blob([fs.readFileSync(PHOTO)], { type: 'image/jpeg' }), 'p.jpg');
    const up = await fetch(`${BASE}/care-files`, { method: 'POST', headers: { Authorization: `Bearer ${staff}` }, body: fd }).then(async (x) => ({ status: x.status, body: (await x.json()).data }));
    check('photo without camera time → NO_CAMERA_TIME flag', up.body?.flags_added?.includes('NO_CAMERA_TIME'), `${up.status} ${JSON.stringify(up.body?.flags_added ?? up.body)}`);
    const fd2 = new FormData();
    fd2.append('placement_id', pid); fd2.append('kind', 'PHOTO'); fd2.append('task_id', OPEN_TASK); fd2.append('tag', 'MEDICINE');
    const now = new Date().toISOString();
    fd2.append('captured_at', now); fd2.append('lat', '28.5592'); fd2.append('lng', '77.2066');
    fd2.append('device_meta', JSON.stringify({ os: 'test', camera_time: now }));
    fd2.append('file', new Blob([fs.readFileSync(PHOTO)], { type: 'image/jpeg' }), 'p.jpg');
    const up2 = await fetch(`${BASE}/care-files`, { method: 'POST', headers: { Authorization: `Bearer ${staff}` }, body: fd2 }).then(async (x) => ({ status: x.status, body: (await x.json()).data }));
    check('photo with camera time → no camera flag', up2.status === 201 && !up2.body?.flags_added?.includes('NO_CAMERA_TIME'), `${up2.status} ${JSON.stringify(up2.body?.flags_added ?? up2.body)}`);
  }

  // Escalate tells the RM as well as the BM.
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
