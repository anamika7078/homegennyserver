/**
 * Manual test E (CARE_PROOF_PLAN.md §5): puts 3 past days at 60% on the
 * fixture placement (3 done with proof, 2 missed each), then runs the 00:30
 * freeze for each day in order, as the night job would. LOCAL ONLY.
 *
 *   node scratch/_care_proof_backdate_scores.js            days -3, -2, -1
 *   node scratch/_care_proof_backdate_scores.js --days 4   days -4 .. -1
 *
 * The 3-day escalation is raised only while care.proof_required is ON
 * (Admin → Care Settings). With it off you still see the frozen scores.
 * Running it again adds no second escalation for the same streak.
 */
const { ADMIN_PHONE, db, req, msg, login, needState, todayIst, addDays } = require('./_care_proof_cli');

async function main() {
  const s = needState();
  const n = Number(process.argv[process.argv.indexOf('--days') + 1]) || 3;
  const c = await db();
  try {
    const { rows: [plan] } = await c.query(`SELECT id FROM care_plans WHERE placement_id = $1 AND status = 'ACTIVE'`, [s.placement_id]);
    if (!plan) throw new Error('The fixture has no active care plan.');
    const flagOn = (await c.query(`SELECT value FROM system_settings WHERE key = 'care.proof_required'`)).rows[0]?.value === true;
    const today = todayIst();
    const days = Array.from({ length: n }, (_, i) => addDays(today, -(n - i)));
    for (const d of days) {
      const already = (await c.query(`SELECT 1 FROM care_tasks WHERE placement_id = $1 AND task_date = $2 AND source_id LIKE 'backdate-%'`, [s.placement_id, d])).rowCount;
      if (already) { console.log(`${d}: already seeded`); continue; }
      const rows = [
        ['08:00', 'Metformin 500 mg', 'DONE'], ['10:00', 'Vitamin D3 60000 IU', 'DONE'], ['13:00', 'Lunch', 'DONE'],
        ['20:00', 'Metformin 500 mg', 'MISSED'], ['09:30', 'Blood pressure', 'MISSED'],
      ];
      for (const [i, [time, title, status]] of rows.entries()) {
        await c.query(
          `INSERT INTO care_tasks (placement_id, plan_id, task_date, source_type, source_id, title, scheduled_time, status, flags, review_status, done_at)
           VALUES ($1, $2, $3, 'MEDICATION', $4, $5, $6, $7, $8::jsonb, $9, $10)`,
          [s.placement_id, plan.id, d, `backdate-${i}`, title, time, status, status === 'MISSED' ? '["MISSED"]' : '[]', status === 'MISSED' ? 'PENDING' : 'NONE',
            status === 'DONE' ? new Date(`${d}T${time}:00+05:30`) : null],
        );
      }
      console.log(`${d}: 5 tasks (3 done, 2 missed)`);
    }
    const admin = await login(c, ADMIN_PHONE);
    for (const d of days) {
      const r = await req('POST', '/admin/care-scores/run', { token: admin, body: { job: 'freeze', date: d } });
      const row = (await c.query(`SELECT score FROM care_daily_scores WHERE placement_id = $1 AND score_date = $2`, [s.placement_id, d])).rows[0];
      console.log(`freeze ${d}: ${r.status < 300 ? `score ${row?.score ?? '—'}%, escalations raised ${r.body?.escalated ?? 0}` : `${r.status} ${msg(r)}`}`);
    }
    const esc = (await c.query(`SELECT title, created_at FROM escalation_logs WHERE metadata->>'placement_id' = $1 AND metadata->>'kind' = 'CARE_SCORE_STREAK'`, [s.placement_id])).rows;
    console.log(`\nEscalations for this placement: ${esc.length}${esc.length ? `\n  ${esc.map((e) => e.title).join('\n  ')}` : ''}`);
    if (!flagOn) console.log('\nNote: care.proof_required is OFF, so no escalation is raised. Switch it on in Admin → Care Settings and run this again.');
    console.log(`\nSee: http://localhost:3000/rm/care/${s.placement_id}  and  http://localhost:3000/rm/care/staff/${s.carer.staff_id}`);
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
