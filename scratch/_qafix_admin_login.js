// Admin login for the Level 1 LOCAL COPY only: reads the admin's TOTP secret from the
// copy database (port 5433) and computes the current code. Refuses any other database.
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { req } = require('./_qafix_lib.js');
const COPY = 'postgresql://qafix@localhost:5433/homegenny?schema=public';
function b32(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function totp(secret) { const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac('sha1', b32(secret)).update(c).digest(); const o = h[h.length - 1] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); }
async function adminToken(phone = '9800000003') {
  if (!/localhost:31\d\d/.test(process.env.QA_BASE || 'http://localhost:3101/api/v1')) throw new Error('admin helper is for the local copy only');
  const p = new PrismaClient({ datasources: { db: { url: COPY } } });
  const u = await p.user.findFirst({ where: { phone }, select: { metadata: true } });
  await p.$disconnect();
  const secret = u?.metadata?.totp_secret; if (!secret) throw new Error('no TOTP secret on the copy');
  const r = await req('POST', '/auth/login', { body: { phone, password: 'hg', totp: totp(secret) } });
  const t = r.body?.access_token ?? r.body?.accessToken; if (!t) throw new Error('admin login failed: ' + r.status + ' ' + JSON.stringify(r.raw).slice(0, 200));
  return t;
}
module.exports = { adminToken };
