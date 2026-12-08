/**
 * Manual test E (CARE_PROOF_PLAN.md §5): sends the family's daily summary now
 * instead of waiting for 21:00 (care.client_summary_time). Once per placement
 * per day: a second run sends nothing new. LOCAL ONLY.
 *
 *   node scratch/_care_proof_run_summary.js               today
 *   node scratch/_care_proof_run_summary.js 2026-12-08    another day
 */
const { ADMIN_PHONE, db, req, msg, login, needState, todayIst } = require('./_care_proof_cli');

async function main() {
  const s = needState();
  const date = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2]) ? process.argv[2] : todayIst();
  const c = await db();
  try {
    const admin = await login(c, ADMIN_PHONE);
    const r = await req('POST', '/admin/care-scores/run', { token: admin, body: { job: 'summary', date } });
    console.log(r.status < 300 ? `Summary job for ${date}: ${r.body?.sent ?? 0} sent across ${r.body?.placements ?? 0} placements` : `${r.status} ${msg(r)}`);
    const n = (await c.query(
      `SELECT title, body, created_at FROM notifications WHERE user_id = $1 AND template = 'CARE_DAILY_SUMMARY' AND payload->>'date' = $2 ORDER BY created_at`,
      [s.clients[0].user_id, date],
    )).rows;
    console.log(n.length ? `\n${s.clients[0].name} received:\n  ${n[0].title}\n  ${n[0].body}` : `\n${s.clients[0].name} has no summary for ${date} (no tasks that day?)`);
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
