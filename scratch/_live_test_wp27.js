// WP2.7 live check: day confirmation and disputes. Local copy only, QA families.
//   node scratch/_live_test_wp27.js <openDayId> <closedDayId> <lateDayId> <lateDate> <lateStaffId>
// Family 9600000101 owns all three days; family 9600000199 signs its December sheet.
const { req, msg, otpLogin, pwLogin } = require('./_qafix_lib');
const [OPEN_DAY, CLOSED_DAY, LATE_DAY, LATE_DATE, LATE_STAFF] = process.argv.slice(2);
let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };

(async () => {
  const fam = await otpLogin('9600000101');
  const rm = await pwLogin('9800000002');

  // A day still on duty cannot be answered.
  const list = await req('GET', '/client/attendance/approvals?status=ALL&from=2026-12-20&to=2026-12-22', { token: fam });
  const open = (list.body?.items ?? []).find((d) => d.id === OPEN_DAY);
  check('list says the on-duty day is not closed', open && open.closed === false, JSON.stringify(open && { closed: open.closed, status: open.client_status }));
  let r = await req('POST', '/client/attendance/approve', { token: fam, body: { ids: [OPEN_DAY] } });
  check('confirm an on-duty day → 400', r.status === 400 && /checked out/.test(msg(r)), `${r.status} ${msg(r)}`);
  r = await req('POST', `/client/attendance/${OPEN_DAY}/dispute`, { token: fam, body: { reason: 'Not here yet today' } });
  check('dispute an on-duty day → 400', r.status === 400 && /checked out/.test(msg(r)), `${r.status} ${msg(r)}`);

  // Confirm and dispute at the same moment: one wins, the other is refused.
  const [a, d] = await Promise.all([
    req('POST', '/client/attendance/approve', { token: fam, body: { ids: [CLOSED_DAY] } }),
    req('POST', `/client/attendance/${CLOSED_DAY}/dispute`, { token: fam, body: { reason: 'She left at 2 pm, not 8 pm', actual: 'LEFT_EARLY' } }),
  ]);
  const approved = a.status < 300 && a.body?.approved === 1;
  const disputed = d.status < 300;
  check('simultaneous confirm + dispute: exactly one wins', approved !== disputed, `approve ${a.status}/${a.body?.approved} dispute ${d.status} ${disputed ? '' : msg(d)}`);
  const after = (await req('GET', '/client/attendance/approvals?status=ALL&from=2026-12-20&to=2026-12-22', { token: fam })).body?.items?.find((x) => x.id === CLOSED_DAY);
  check('the day has one result', after && (approved ? after.client_status === 'APPROVED' : after.client_status === 'DISPUTED'), after?.client_status);
  if (approved) {
    r = await req('POST', `/client/attendance/${CLOSED_DAY}/dispute`, { token: fam, body: { reason: 'Changed my mind later' } });
    check('dispute after confirm → 409', r.status === 409, `${r.status} ${msg(r)}`);
  } else {
    check('the family note is kept', /LEFT_EARLY: She left at 2 pm/.test(after.client_note ?? ''), after.client_note);
  }

  // "Late arrival" from Raise an issue becomes a lateness dispute in the RM's queue.
  r = await req('POST', '/client/attendance/raise-issue', { token: fam, body: { kind: 'LATE', message: 'Late arrival: came at 11, not 9', date: LATE_DATE, staff_id: LATE_STAFF } });
  check('late arrival → dispute of the day', r.status === 201 && r.body?.kind === 'DISPUTE', `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  const q = await req('GET', '/rm/attendance/disputes', { token: rm });
  const items = q.body?.items ?? q.body ?? [];
  const late = items.find((x) => x.id === LATE_DAY);
  check('it appears in the RM Disputes list as LATE', late && /^LATE: Late arrival: came at 11/.test(late.client_note ?? ''), JSON.stringify(late && late.client_note));
  const inc = await req('GET', '/rm/incidents', { token: rm });
  const fraud = (inc.body?.items ?? inc.body ?? []).filter((i) => i.type === 'ATTENDANCE_FRAUD' && /came at 11/.test(i.description ?? ''));
  check('no "Attendance fraud" incident filed', fraud.length === 0, `${fraud.length}`);

  // The December sheet on 22 December: signed only up to the 21st.
  const fam2 = await otpLogin('9600000199');
  r = await req('POST', '/client/muster-rolls/sign', { token: fam2, body: { month: 12, year: 2026, name: 'QA Sample Client' } });
  check('December sheet signed up to 21 Dec', r.status === 201 && r.body?.signed_up_to === '2026-12-21', `${r.status} ${JSON.stringify(r.body ?? msg(r)).slice(0, 160)}`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
