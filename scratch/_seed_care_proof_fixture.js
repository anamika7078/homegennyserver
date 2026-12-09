/**
 * Manual-test fixture for care proof (CARE_PROOF_PLAN.md §5). LOCAL DATABASE ONLY.
 *
 *   node scratch/_seed_care_proof_fixture.js          create (or show the existing one)
 *   node scratch/_seed_care_proof_fixture.js --reset  remove it
 *
 * Creates: "Proof Test House" (client login, home pin), a second house, a
 * caretaker placed 24x7 at the first and one at the second (for "another
 * client's staff" checks), a second RM, a care plan (daily / alternate /
 * weekly medicines, BP, bath, walk) and a food profile with allergies and
 * restrictions. Your usual RM (9800000002) owns the caretakers.
 * Ids and logins go to scratch/.care_proof_fixture.json (never committed).
 */
const bcrypt = require('bcryptjs');
const fs = require('fs');
const { createCustomer } = require('./_fixtures');
const { STATE, RM_PHONE, ADMIN_PHONE, HOME, db, req, msg, login, readState, writeState, todayIst } = require('./_care_proof_cli');

const PW = 'hg';

async function remove(c, s) {
  const placements = s.placements ?? [];
  if (placements.length) {
    await c.query(`DELETE FROM escalation_logs WHERE metadata->>'placement_id' = ANY($1::text[])`, [placements]).catch(() => {});
    await c.query(`DELETE FROM notifications WHERE template LIKE 'CARE_%' AND payload->>'placement_id' = ANY($1::text[])`, [placements]).catch(() => {});
    await c.query(`DELETE FROM deployments WHERE placement_id = ANY($1::uuid[])`, [placements]).catch(() => {});
    await c.query(`DELETE FROM staff_daily_attendance WHERE placement_id = ANY($1::uuid[])`, [placements]).catch(() => {});
    await c.query(`DELETE FROM shift_logs WHERE placement_id = ANY($1::uuid[])`, [placements]).catch(() => {});
    // Placement delete cascades through care plans, tasks, events, files, scores.
    await c.query(`DELETE FROM placements WHERE id = ANY($1::uuid[])`, [placements]);
  }
  for (const id of s.staff ?? []) {
    // A suite that onboarded a fixture caretaker leaves append-only pipeline_events
    // pointing at it: then the row is soft-deleted, which hides it everywhere.
    await c.query(`DELETE FROM staff_applicants WHERE id = $1`, [id])
      .catch(() => c.query(`UPDATE staff_applicants SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`, [id]));
  }
  for (const cl of s.clients ?? []) {
    await c.query(`DELETE FROM food_profiles WHERE client_id = $1`, [cl.id]).catch(() => {});
    await c.query(`DELETE FROM finance_customers WHERE id = $1`, [cl.id]).catch((e) => console.log('  client:', e.message));
  }
  const users = [...(s.users ?? []), ...(s.clients ?? []).map((cl) => cl.user_id)];
  for (const u of users) {
    await c.query(`DELETE FROM notifications WHERE user_id = $1`, [u]).catch(() => {});
    await c.query(`DELETE FROM device_tokens WHERE user_id = $1`, [u]).catch(() => {});
    await c.query(`DELETE FROM user_sessions WHERE user_id = $1`, [u]).catch(() => {});
    await c.query(`DELETE FROM users WHERE id = $1`, [u]).catch((e) => console.log('  user:', e.message));
  }
}

function print(s) {
  console.log(`
Care proof fixture (local)
  Web  http://localhost:3000   API ${process.env.TEST_BASE || 'http://localhost:3001/api/v1'}

  RM (owns the caretakers)   ${RM_PHONE} / your usual password
  Second RM (no access)      ${s.rm2.phone} / ${PW}
  Admin                      ${ADMIN_PHONE} / your usual password + 2FA

  ${s.clients[0].name.padEnd(26)} client login ${s.clients[0].phone} / ${s.clients[0].password}
  ${s.clients[1].name.padEnd(26)} client login ${s.clients[1].phone} / ${s.clients[1].password}

  Caretaker (24x7, Proof Test House)  ${s.carer.name}  ${s.carer.phone} / ${PW}
  Caretaker at the second house       ${s.other.name}  ${s.other.phone} / ${PW}

  placement  ${s.placement_id}
  RM screen  http://localhost:3000/rm/care/${s.placement_id}
  staff page http://localhost:3000/rm/care/staff/${s.carer.staff_id}

Play the caretaker with: node scratch/_staff_app_sim.js today

Remove the fixture (--reset) before running the npm test suites: its RM and
caretakers are the newest of their kind, and test:hr onboards the newest S5 staff.
`);
}

async function main() {
  const reset = process.argv.includes('--reset');
  const c = await db();
  try {
    const cur = readState();
    if (reset) {
      if (!cur) { console.log('Nothing to remove.'); return; }
      await remove(c, cur);
      fs.unlinkSync(STATE);
      console.log('Fixture removed.');
      return;
    }
    if (cur) {
      const alive = (await c.query(`SELECT 1 FROM placements WHERE id = $1`, [cur.placement_id])).rowCount;
      if (alive) { print(cur); return; }
      console.log('The saved fixture is gone from the database; creating a new one.');
      fs.unlinkSync(STATE);
    }

    const { rows: [rm] } = await c.query(`SELECT id, branch_id FROM users WHERE phone = $1`, [RM_PHONE]);
    if (!rm) throw new Error(`RM ${RM_PHONE} not found in this database.`);
    const branch = rm.branch_id ?? (await c.query(`SELECT id FROM branches ORDER BY created_at LIMIT 1`)).rows[0]?.id;
    const tag = String(Date.now()).slice(-6);
    const hash = await bcrypt.hash(PW, 10);
    const s = { created_at: new Date().toISOString(), users: [], staff: [], placements: [], clients: [] };
    writeState(s); // so --reset can clean a half-made fixture

    for (const [label, name] of [['Prf', 'Proof Test House'], ['Sec', 'Second Test House']]) {
      const cu = await createCustomer(c, label);
      await c.query(`UPDATE finance_customers SET customer_name = $2 WHERE id = $1`, [cu.customerId, name]);
      s.clients.push({ id: cu.customerId, user_id: cu.portalUserId, name, phone: cu.phone, password: cu.password });
      writeState(s);
    }

    const { rows: [rm2] } = await c.query(
      `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
       VALUES (gen_random_uuid(), 'RM', 'Second RM (test)', $1, $2, true, NULL, NOW()) RETURNING id`,
      // No branch: an RM with no access here, who never takes the branch's
      // auto-assigned staff requests (that would break test:requests / test:booking).
      [`85${tag}20`, hash],
    );
    s.users.push(rm2.id);
    s.rm2 = { id: rm2.id, phone: `85${tag}20` };

    async function caretaker(name, n) {
      const phone = `85${tag}${n}`;
      const { rows: [u] } = await c.query(
        `INSERT INTO users (id, role, full_name, phone, password_hash, is_active, branch_id, updated_at)
         VALUES (gen_random_uuid(), 'STAFF', $1, $2, $3, true, $4, NOW()) RETURNING id`,
        [name, phone, hash, branch],
      );
      s.users.push(u.id);
      const { rows: [st] } = await c.query(
        `INSERT INTO staff_applicants (id, staff_code, series, full_name, date_of_birth, mobile, address, pipeline_stage, assigned_rm_id, branch_id, user_id, updated_at)
         VALUES (gen_random_uuid(), $1, 'SKILLED_CARE', $2, '1990-01-01', $3, 'Test address', 'S5_DEPLOY', $4, $5, $6, NOW()) RETURNING id`,
        [`ZP-${tag}-${n}`, name, phone, rm.id, branch, u.id],
      );
      s.staff.push(st.id);
      writeState(s);
      return { name, phone, user_id: u.id, staff_id: st.id };
    }
    async function place(staffId, clientId) {
      const { rows: [p] } = await c.query(
        `INSERT INTO placements (id, staff_id, client_id, branch_id, rm_id, status, placement_type, shift_hours, trial_start_date, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'CONFIRMED', 'PERMANENT', 24, CURRENT_DATE, NOW(), NOW()) RETURNING id`,
        [staffId, clientId, branch, rm.id],
      );
      s.placements.push(p.id);
      writeState(s);
      return p.id;
    }

    s.carer = await caretaker('Asha Test Nurse', 31);
    s.other = await caretaker('Meena Other Nurse', 32);
    s.placement_id = await place(s.carer.staff_id, s.clients[0].id);
    s.other_placement_id = await place(s.other.staff_id, s.clients[1].id);
    writeState(s);

    // The family's side goes through the API, as the client app would.
    const ct = await login(c, s.clients[0].phone, [s.clients[0].password]);
    const ct2 = await login(c, s.clients[1].phone, [s.clients[1].password]);
    await req('PUT', '/client/home-location', { token: ct, body: HOME });
    await req('PUT', '/client/home-location', { token: ct2, body: { lat: HOME.lat + 0.05, lng: HOME.lng } });

    const today = todayIst();
    const dow = ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7) + 1; // 1 = Monday
    const plan = await req('PUT', `/care/placements/${s.placement_id}/plan`, {
      token: ct,
      body: {
        patient: { name: 'Mr Test Patient', age: 78, conditions: ['Diabetes', 'Hypertension'], allergies: ['Peanuts'], mobility: 'ASSISTED' },
        medications: [
          { name: 'Metformin', dose: '500 mg', times: ['08:00', '20:00'], food_relation: 'AFTER' },
          { name: 'Calcium', dose: '1 tablet', times: ['09:00'], frequency: 'ALTERNATE', start_date: today },
          { name: 'Vitamin D3', dose: '60000 IU', times: ['10:00'], frequency: 'WEEKLY', days_of_week: [dow] },
        ],
        vitals: [{ type: 'BP', times: ['09:30', '18:30'] }],
        activities: [
          { type: 'BATH', title: 'Sponge bath', times: ['07:30'] },
          { type: 'WALK', title: 'Evening walk', times: ['17:30'], duration_min: 20 },
        ],
        dos: 'Keep water near the bed',
        donts: 'No sweets',
      },
    });
    if (plan.status !== 200) throw new Error(`care plan: ${plan.status} ${msg(plan)}`);
    const plan2 = await req('PUT', `/care/placements/${s.other_placement_id}/plan`, {
      token: ct2, body: { medications: [{ name: 'Telma', dose: '40 mg', times: ['09:00'] }] },
    });
    if (plan2.status !== 200) throw new Error(`second plan: ${plan2.status} ${msg(plan2)}`);

    const food = await req('PUT', '/client/food-profile', {
      token: ct,
      body: {
        diet_type: 'VEG',
        allergies: ['Peanuts'],
        intolerances: ['Lactose'],
        food_med_interactions: ['Grapefruit (with BP medicine)'],
        restricted: ['Sugar', 'Fried food'],
        health_conditions: ['DIABETES', 'HYPERTENSION'],
        texture: 'SOFT',
        spice_level: 2,
        salt: 'LOW',
        oil: 'LOW',
        meal_times: { BREAKFAST: '08:30', LUNCH: '13:00', SNACKS: '17:00', DINNER: '20:00' },
        medical_diet_notes: 'Diabetic diet, small portions',
      },
    });
    if (food.status !== 200) throw new Error(`food profile: ${food.status} ${msg(food)}`);
    s.food_profile_version = food.body?.version ?? food.body?.profile?.version ?? null;
    writeState(s);
    print(s);
  } catch (e) {
    console.error(`\nSeed failed: ${e.message}\nClean up with: node scratch/_seed_care_proof_fixture.js --reset`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}

main();
