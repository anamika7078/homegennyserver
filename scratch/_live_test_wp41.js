// WP4.1 — every office decision reaches the right phone as an in-app alert
// (the push relay then sends it as a push). Local copy only, QA data.
//   node scratch/_live_test_wp41.js
const { execFileSync } = require('child_process');
const { req, msg, pwLogin, otpLogin } = require('./_qafix_lib');

const GEETA = '96454857-20f7-4b68-8ac8-68ae688dd2da';
const GEETA_USER = '4ffb2767-3abb-4354-bf43-b0f3de02680a';
const REKHA = '3c87c1b9-4677-4b04-adf1-aa4b69884fb3';
const REKHA_USER = '542ed998-26e1-4b54-a4d8-b23ece6cce4a';
const FAMILY_PHONE = '9600000601';
const NURSE = 'a81605bf-7d26-4b67-aa08-4ebc48401538';
const NURSE_USER = '15df46a0-9926-4e41-9792-6813a7472bc1';
const OT_DATE = '2026-12-23';

let pass = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`); };
const psql = (sql) => execFileSync('C:/Program Files/PostgreSQL/17/bin/psql.exe',
  ['-h', 'localhost', '-p', '5433', '-U', 'qafix', '-d', 'homegenny', '-tAc', sql], { env: { ...process.env, PGPASSWORD: 'qafix' } }).toString().trim();
const latest = (userId, template, since) => psql(
  `select title || ' | ' || body from notifications where user_id='${userId}' and template='${template}' and created_at >= '${since}' order by created_at desc limit 1`);

(async () => {
  const since = psql('select now()');
  const rm = await pwLogin('9800000002');
  const fin = await pwLogin('9800000004');
  const family = await otpLogin(FAMILY_PHONE);
  const familyUser = psql(`select id from users where phone='${FAMILY_PHONE}' and role='CLIENT'`);

  // 1. Complaint resolved → the family.
  let r = await req('POST', '/incidents', { token: family, body: { staff_id: GEETA, type: 'CLIENT_COMPLAINT', title: 'WP4.1 test: arrived late' } });
  const incident = r.body?.id;
  check('Family files a complaint', !!incident, `${r.status} ${msg(r)}`);
  r = await req('POST', `/incidents/${incident}/resolve`, { token: rm, body: { resolution: 'Spoke to the caretaker; she will be on time.' } });
  check('RM resolves it', r.status < 300, `${r.status} ${msg(r)}`);
  let n = latest(familyUser, 'COMPLAINT_RESOLVED', since);
  check('Family gets "Complaint resolved"', /WP4\.1 test/.test(n), n);

  // 2. Advance approved → the staff member.
  r = await req('POST', '/finance/advances', { token: rm, body: { staff_id: REKHA, amount: 100, reason: 'WP4.1 test advance' } });
  const adv = r.body?.id;
  check('RM raises an advance', !!adv, `${r.status} ${msg(r)}`);
  r = await req('POST', `/finance/advances/${adv}/approve`, { token: fin });
  check('Finance approves it', r.status < 300, `${r.status} ${msg(r)}`);
  n = latest(REKHA_USER, 'ADVANCE_APPROVED', since);
  check('Staff gets "Advance approved"', /₹100/.test(n), n);
  await req('POST', `/finance/advances/${adv}/cancel`, { token: fin, body: { reason: 'WP4.1 test clean-up' } });
  n = latest(REKHA_USER, 'ADVANCE_CLOSED', since);
  check('Staff gets "Advance cancelled"', /cancelled/i.test(n), n);

  // 3. Overtime recorded → the staff member (same 3 h as before, so pay is unchanged).
  r = await req('PUT', '/rm/attendance', { token: rm, body: { staff_id: NURSE, date: OT_DATE, status: 'OVERTIME', overtime_hours: 3 } });
  check('RM records 3 h overtime', r.status < 300, `${r.status} ${msg(r)}`);
  n = latest(NURSE_USER, 'OVERTIME_RECORDED', since);
  check('Staff gets "Overtime recorded" with a readable date', /3 h of overtime on 23 Dec 2026/.test(n), n);

  // 4. Every alert written above is in English (no Hinglish).
  const bodies = psql(`select string_agg(body, ' || ') from notifications where created_at >= '${since}'`);
  check('No Hinglish in the new alerts', !/\b(aapke|aapki|karein|hai|dobara)\b/i.test(bodies));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
