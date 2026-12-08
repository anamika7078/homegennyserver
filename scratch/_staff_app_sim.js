/**
 * Plays the caretaker's app against the local server, until the new app
 * exists (CARE_PROOF_PLAN.md §5). Needs the fixture from
 * scratch/_seed_care_proof_fixture.js. Prints the server's answer as is.
 *
 *   node scratch/_staff_app_sim.js today
 *   node scratch/_staff_app_sim.js checkin [--far]
 *   node scratch/_staff_app_sim.js upload <task> <TAG> [--big] [--old] [--far] [--nogps] [--video]
 *   node scratch/_staff_app_sim.js done <task> [--bp 130/85 | --value 110] [--partial]
 *   node scratch/_staff_app_sim.js skip <task> <reason...>
 *   node scratch/_staff_app_sim.js ack <task>
 *   node scratch/_staff_app_sim.js not-consumed <task> <NAUSEA|REFUSED|FASTING|OTHER> [notes...]
 *   node scratch/_staff_app_sim.js allergy-ack
 *   node scratch/_staff_app_sim.js score
 *   ... --as other     act as the caretaker of the SECOND house (access checks)
 *
 * <task> is a task id, or the start of its title ("Metformin", "Night check",
 * "Breakfast"): the first open task that matches, else the first that matches.
 * TAG: MEDICINE PATIENT MEAL_BEFORE MEAL_AFTER READING SETUP MOBILITY NIGHT CHECKIN
 *
 * Photos: --old  taken 3 h ago (outside the window → refused or flagged)
 *         --far  taken 3 km from the house (GPS mismatch)
 *         --nogps no location sent        --big  2.1 MB (over the limit)
 */
const { HOME, JPEG, db, req, msg, login, needState } = require('./_care_proof_cli');

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const words = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--bp', '--value', '--as'].includes(args[i - 1])));
const [cmd, ...rest] = words;

const hm = (iso) => (iso ? new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(11, 16) : '--:--');

function show(r) {
  const ok = r.status < 300;
  console.log(`${ok ? 'OK' : 'REFUSED'} ${r.status}${ok ? '' : `: ${msg(r)}`}`);
  if (ok && r.body !== undefined) console.log(JSON.stringify(r.body, null, 2).slice(0, 4000));
}

async function main() {
  const s = needState();
  const other = opt('--as') === 'other';
  const me = other ? s.other : s.carer;
  const pid = other ? s.other_placement_id : s.placement_id;
  const c = await db();
  let token;
  try { token = await login(c, me.phone, ['hg']); } finally { await c.end(); }

  const today = async () => (await req('GET', '/staff/care/today', { token })).body;
  async function findTask(q) {
    if (!q) { console.log('Which task? Give an id or the start of its title.'); process.exit(1); }
    if (/^[0-9a-f-]{36}$/i.test(q)) return { id: q };
    const p = ((await today())?.placements ?? []).find((x) => x.placement_id === pid) ?? (await today())?.placements?.[0];
    const all = (p?.tasks ?? []).filter((t) => t.title.toLowerCase().startsWith(q.toLowerCase()));
    const t = all.find((x) => x.status === 'PENDING') ?? all[0];
    if (!t) { console.log(`No task starting with "${q}". Run: today`); process.exit(1); }
    console.log(`→ ${t.time} ${t.title} (${t.status}) ${t.id}`);
    return t;
  }

  if (cmd === 'today') {
    const d = await today();
    for (const p of d?.placements ?? []) {
      console.log(`\n${p.client?.name} · placement ${p.placement_id}`);
      console.log(`plan v${p.plan?.version ?? '-'}${p.plan && !p.plan.acknowledged ? ' (not read yet)' : ''} · ${p.summary.done}/${p.summary.total} done, ${p.summary.missed} missed`);
      const fc = p.food_chart ?? {};
      console.log(`food chart v${fc.version ?? '-'}${p.allergy_ack_required ? ' · MUST READ (allergy-ack)' : ' · read today'}`);
      if (fc.red?.length) console.log(`  RED   ${fc.red.map((x) => x.item ?? x.text ?? JSON.stringify(x)).join(', ')}`);
      if (fc.amber?.length) console.log(`  AMBER ${fc.amber.map((x) => x.item ?? x.text ?? JSON.stringify(x)).join(', ')}`);
      for (const t of p.tasks ?? []) {
        const need = t.proof?.required?.length ? ` needs [${t.proof.required.join(', ')}]` : '';
        const have = t.proof?.uploaded?.length ? ` has [${t.proof.uploaded.join(', ')}]` : '';
        const flags = (t.flags ?? []).length ? ` {${t.flags.join(', ')}}` : '';
        const review = t.review_status && t.review_status !== 'NONE' ? ` review:${t.review_status}` : '';
        console.log(`  ${t.time} ${t.status.padEnd(7)} ${t.title}${t.due_soon ? ' · DUE SOON' : ''}${need}${have}${flags}${review}  window ${hm(t.window_start)}-${hm(t.window_end)}  ${t.id}`);
      }
    }
    if (!(d?.placements ?? []).length) console.log('No active placement for this caretaker.');
    return;
  }
  if (cmd === 'checkin') {
    const at = flag('--far') ? { latitude: HOME.lat + 0.027, longitude: HOME.lng } : { latitude: HOME.lat, longitude: HOME.lng };
    return show(await req('POST', '/staff/attendance/check-in', { token, body: { placement_id: pid, ...at } }));
  }
  if (cmd === 'upload') {
    const t = await findTask(rest[0]);
    const tag = String(rest[1] ?? '').toUpperCase();
    const video = flag('--video');
    const form = new FormData();
    form.append('placement_id', pid);
    form.append('kind', video ? 'VIDEO' : 'PHOTO');
    form.append('task_id', t.id);
    if (tag) form.append('tag', tag);
    form.append('captured_at', new Date(Date.now() - (flag('--old') ? 3 * 3600_000 : 0)).toISOString());
    if (!flag('--nogps')) {
      form.append('lat', String(flag('--far') ? HOME.lat + 0.027 : HOME.lat + 0.0001));
      form.append('lng', String(HOME.lng));
    }
    form.append('device_meta', JSON.stringify({ app: 'staff-app-sim', model: 'sim' }));
    const buf = video
      ? Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(5000, 1)])
      : flag('--big') ? Buffer.concat([JPEG.subarray(0, 4), Buffer.alloc(2.1 * 1024 * 1024, 7)]) : JPEG;
    form.append('file', new Blob([buf], { type: video ? 'video/mp4' : 'image/jpeg' }), video ? 'proof.mp4' : 'proof.jpg');
    return show(await req('POST', '/care-files', { token, form }));
  }
  if (cmd === 'done') {
    const t = await findTask(rest[0]);
    const body = {};
    if (opt('--bp')) { const [sys, dia] = opt('--bp').split('/').map(Number); body.value = { systolic: sys, diastolic: dia }; }
    if (opt('--value')) body.value = { value: Number(opt('--value')) };
    if (flag('--partial')) body.consumption = 'PARTIAL';
    return show(await req('POST', `/staff/care/tasks/${t.id}/done`, { token, body }));
  }
  if (cmd === 'skip') {
    const t = await findTask(rest[0]);
    return show(await req('POST', `/staff/care/tasks/${t.id}/skip`, { token, body: { reason: rest.slice(1).join(' ') } }));
  }
  if (cmd === 'ack') {
    const t = await findTask(rest[0]);
    return show(await req('POST', `/staff/care/tasks/${t.id}/ack`, { token, body: {} }));
  }
  if (cmd === 'not-consumed') {
    const t = await findTask(rest[0]);
    return show(await req('POST', `/staff/care/tasks/${t.id}/not-consumed`, { token, body: { reason: String(rest[1] ?? '').toUpperCase(), notes: rest.slice(2).join(' ') || undefined } }));
  }
  if (cmd === 'allergy-ack') {
    const p = ((await today())?.placements ?? []).find((x) => x.placement_id === pid);
    return show(await req('POST', '/staff/care/allergy-ack', { token, body: { placement_id: pid, profile_version: p?.food_chart?.version } }));
  }
  if (cmd === 'score') return show(await req('GET', '/staff/care/score', { token }));
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
