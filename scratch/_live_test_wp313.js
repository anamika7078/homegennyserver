// WP3.13 — training: batch service type, English quiz texts, trainer alerts.
// Local copy only:  node scratch/_live_test_wp313.js
// Uses trainer Sunita (9800000005) and QA Quiz Kavita (9600000502), batch a33cb312.
const { req, pwLogin, otpLogin } = require('./_qafix_lib');
const BATCH = 'a33cb312-ac5d-4b0b-9b25-15179d341727';
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { if (cond) { pass++; console.log(`✓ ${label}`); } else { fail++; console.log(`✗ ${label} ${extra}`); } };
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

(async () => {
  const trainer = await pwLogin('9800000005', 'hg');
  const kavita = await otpLogin('9600000502');

  // 1. Batch needs a service type.
  let r = await req('POST', '/training/batches', { token: trainer, body: { start_date: today, end_date: today } });
  check('Batch without a service type is refused (400)', r.status === 400, `${r.status}`);
  r = await req('POST', '/training/batches', { token: trainer, body: { series: 'XX', start_date: today, end_date: today } });
  check('Unknown service type is refused (400)', r.status === 400, `${r.status}`);
  r = await req('POST', '/training/batches', { token: trainer, body: { series: 'UNSKILLED_CARE', start_date: today, end_date: today, classroom: 'WP3.13 test' } });
  const batch = r.body?.batch ?? r.body;
  check('Caretaker batch is coded UC', r.status < 300 && batch?.series === 'UC' && /UC/.test(batch?.batchCode ?? batch?.batch_code ?? ''), `${r.status} ${batch?.series} ${batch?.batchCode}`);

  // 2. A quiz Kavita fails tells the trainer and shows on the dashboard.
  const before = (await req('GET', '/trainer/dashboard', { token: trainer })).body?.quizAwaitingReschedule ?? 0;
  r = await req('POST', '/training/quizzes', { token: trainer, body: {
    batch_id: BATCH, title: 'WP3.13 fail check', pass_marks: 1,
    questions: [{ question_text: 'Normal body temperature?', type: 'MCQ', options: ['98.6 F', '110 F'], correct_option: 0, points: 1 }],
  } });
  const quizId = r.body?.id ?? r.body?.quiz?.id;
  check('Trainer creates a one-question quiz', !!quizId, `${r.status} ${JSON.stringify(r.raw)?.slice(0, 200)}`);

  r = await req('POST', `/training/quizzes/${quizId}/start`, { token: kavita });
  const attemptId = r.body?.attemptId ?? r.body?.attempt?.id ?? r.body?.id;
  const qId = (r.body?.questions ?? [])[0]?.id ?? (r.body?.questions ?? [])[0]?.questionId;
  check('Kavita starts the quiz', !!attemptId && !!qId, `${r.status} ${JSON.stringify(r.raw)?.slice(0, 200)}`);

  r = await req('POST', `/training/quizzes/attempts/${attemptId}/submit`, { token: kavita, body: { answers: [{ question_id: qId, selected_option: 1 }] } });
  check('Wrong answer fails the quiz', r.body?.state === 'FAILED', `${r.status} ${r.body?.state}`);

  r = await req('GET', '/notifications/in-app?limit=20', { token: trainer });
  const items = r.body?.items ?? r.body?.notifications ?? (Array.isArray(r.body) ? r.body : []);
  const note = items.find((n) => n.template === 'QUIZ_FAILED_TRAINER' && /WP3\.13 fail check/.test(n.body));
  check('Trainer gets "Quiz failed: reschedule needed"', !!note, `${r.status} ${items.length}`);
  if (note) console.log(`    "${note.body}"`);

  r = await req('GET', '/staff/notifications', { token: kavita });
  const kItems = r.body?.items ?? r.body?.notifications ?? (Array.isArray(r.body) ? r.body : []);
  const kNote = kItems.find((n) => (n.template ?? n.type) === 'QUIZ_FAILED' && /WP3\.13 fail check/.test(n.body));
  check('Staff result text is English', !!kNote && /^You scored/.test(kNote.body), kNote?.body);

  const after = (await req('GET', '/trainer/dashboard', { token: trainer })).body?.quizAwaitingReschedule ?? 0;
  check(`Dashboard waiting-for-new-date count goes up (${before} → ${after})`, after === before + 1);

  // 3. Reschedule: English text to staff, and the dashboard count goes back down.
  const staffId = 'fff679ee-9abc-4aa1-a70c-314f452cf05b';
  r = await req('POST', `/training/quizzes/${quizId}/reschedule`, { token: trainer, body: { staff_id: staffId, available_at: new Date(Date.now() + 86400e3).toISOString(), note: 'Read the temperature topic again' } });
  check('Trainer reschedules', r.status < 300, `${r.status} ${JSON.stringify(r.raw)?.slice(0, 200)}`);
  r = await req('GET', '/staff/notifications', { token: kavita });
  const rItems = r.body?.items ?? r.body?.notifications ?? (Array.isArray(r.body) ? r.body : []);
  const rNote = rItems.find((n) => (n.template ?? n.type) === 'QUIZ_RESCHEDULED' && /WP3\.13 fail check/.test(n.body));
  check('Reschedule alert is English', !!rNote && /opens again on/.test(rNote.body), rNote?.body);
  const end = (await req('GET', '/trainer/dashboard', { token: trainer })).body?.quizAwaitingReschedule ?? 0;
  check('Dashboard count back down after reschedule', end === before, `${end}`);

  // Clean up the test quiz.
  await req('DELETE', `/training/quizzes/${quizId}`, { token: trainer });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
