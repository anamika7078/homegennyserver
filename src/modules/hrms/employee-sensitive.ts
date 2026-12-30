import { BadRequestException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/**
 * HRMS P1: Aadhaar on the employee record is stored encrypted (AES-256-GCM)
 * with HRMS_DATA_KEY (32 bytes, base64 or hex), plus the last 4 digits for
 * display and a SHA-256 hash for duplicate checks (the same hash the
 * restricted list uses). Responses carry it as `aadhaar_number`, which the
 * P0 interceptor masks for every role without full access.
 */
function key(): Buffer | null {
  const raw = (process.env.HRMS_DATA_KEY ?? '').trim();
  if (!raw) return null;
  const k = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return k.length === 32 ? k : null;
}

export const aadhaarStorageReady = () => key() !== null;

export const aadhaarHash = (digits: string) => createHash('sha256').update(digits).digest('hex');

export function normaliseAadhaar(v: unknown): string | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const d = String(v).replace(/[\s-]/g, '');
  if (!/^\d{12}$/.test(d)) throw new BadRequestException('Aadhaar must be 12 digits.');
  return d;
}

export function encryptAadhaar(digits: string): { enc: string; last4: string; hash: string } {
  const k = key();
  if (!k) throw new BadRequestException('Aadhaar storage is not set up on this server (HRMS_DATA_KEY). Leave Aadhaar blank for now.');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const body = Buffer.concat([c.update(digits, 'utf8'), c.final()]);
  const enc = `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
  return { enc, last4: digits.slice(-4), hash: aadhaarHash(digits) };
}

/** The full number, or null if it cannot be read here (no key, or a bad value). */
export function decryptAadhaar(enc: string | null | undefined): string | null {
  if (!enc) return null;
  const k = key();
  if (!k) return null;
  try {
    const [v, iv, tag, body] = enc.split(':');
    if (v !== 'v1') return null;
    const d = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function normalisePan(v: unknown): string | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const p = String(v).trim().toUpperCase();
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(p)) throw new BadRequestException('PAN must look like ABCDE1234F.');
  return p;
}
