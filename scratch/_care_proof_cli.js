/**
 * Shared bits for the care-proof manual-test scripts (local only):
 *   _seed_care_proof_fixture.js, _staff_app_sim.js,
 *   _care_proof_backdate_scores.js, _care_proof_run_summary.js
 *
 * The fixture's ids and logins live in scratch/.care_proof_fixture.json
 * (written by the seed, never committed).
 */
const fs = require('fs');
const path = require('path');
const { createHmac } = require('crypto');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { assertSafeTarget } = require('./_fixtures');

const BASE = process.env.TEST_BASE || 'http://localhost:3001/api/v1';
const STATE = path.join(__dirname, '.care_proof_fixture.json');
const PASSWORDS = ['hg', 'HomeGenny@2024', 'Admin@123', 'Password@123'];
const RM_PHONE = '9800000002';
const ADMIN_PHONE = '9800000003';
/** Fixture home (the client's map pin). Check-ins and photos are compared with it. */
const HOME = { lat: 30.3165, lng: 78.0322 };

async function db() {
  const host = assertSafeTarget(process.env.DATABASE_URL || '');
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) throw new Error(`Local database only — DATABASE_URL points at ${host}.`);
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  return c;
}

async function req(method, p, { token, body, form } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + p, {
      method,
      headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(form ? { body: form } : body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && attempt < 6) {
      console.log('  (rate limited, waiting)');
      await new Promise((r) => setTimeout(r, 10_000));
      continue;
    }
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    const data = json?.data !== undefined && json?.success !== undefined ? json.data : json;
    return { status: res.status, body: data, raw: json };
  }
}
const msg = (r) => String(r.raw?.message?.message ?? r.raw?.message ?? '');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret) {
  let bits = 0, v = 0; const out = [];
  for (const ch of String(secret).toUpperCase().replace(/=+$/, '')) {
    const i = B32.indexOf(ch); if (i < 0) continue;
    v = (v << 5) | i; bits += 5;
    if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; }
  }
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = createHmac('sha1', Buffer.from(out)).update(b).digest();
  const o = d[d.length - 1] & 15;
  return String((((d[o] & 127) << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) % 1e6).padStart(6, '0');
}

async function login(c, phone, passwords = PASSWORDS) {
  const secret = ((await c.query(`SELECT metadata FROM users WHERE phone = $1`, [phone])).rows[0]?.metadata ?? {}).totp_secret;
  for (const password of passwords) {
    const r = await req('POST', '/auth/login', { body: { phone, password, ...(secret ? { totp: totp(secret) } : {}) } });
    const t = r.body?.access_token ?? r.body?.accessToken;
    if (t) return t;
  }
  throw new Error(`Could not log in as ${phone} (server running? rate limit is 5 logins a minute)`);
}

const readState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : null);
const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
function needState() {
  const s = readState();
  if (!s) { console.log('No fixture yet. Run: node scratch/_seed_care_proof_fixture.js'); process.exit(1); }
  return s;
}

const istNow = () => new Date(Date.now() + 330 * 60_000);
const todayIst = () => istNow().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** A real (decodable) small JPEG, so the audit PDF can embed it. */
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMooorE+aP/9k=', 'base64');

module.exports = { BASE, STATE, PASSWORDS, RM_PHONE, ADMIN_PHONE, HOME, JPEG, db, req, msg, login, readState, writeState, needState, istNow, todayIst, addDays };
