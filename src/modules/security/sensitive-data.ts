/**
 * HRMS P0: masking of Aadhaar, PAN and bank account numbers (HRMS-003, 012,
 * BRD §22). Pure functions, no Nest: used by the response interceptor and by
 * the audit helper.
 *
 *   Aadhaar  999988887777  → XXXX-XXXX-7777
 *   PAN      ABCDE1234F    → XXXXXX234F
 *   Account  001234567890  → XXXXXXXX7890
 *
 * Only values that look like the real thing are masked, so a key that happens
 * to be called `pan` but holds something else (a flag, a label) is left alone.
 */

export type SensitiveCategory = 'aadhaar' | 'pan' | 'bank_account';

export const SENSITIVE_CATEGORIES: SensitiveCategory[] = ['aadhaar', 'pan', 'bank_account'];

/** Response keys that hold each category, in both snake_case and camelCase. */
const KEYS: Record<SensitiveCategory, string[]> = {
  aadhaar: ['aadhaar_number', 'aadhaarNumber', 'aadhaar_no', 'aadhaarNo', 'aadhaar'],
  pan: ['pan', 'pan_number', 'panNumber', 'pan_no', 'panNo'],
  bank_account: [
    'account_number', 'accountNumber', 'bank_account_number', 'bankAccountNumber', 'account_no', 'accountNo',
  ],
};

const KEY_TO_CATEGORY = new Map<string, SensitiveCategory>(
  (Object.entries(KEYS) as [SensitiveCategory, string[]][]).flatMap(([c, ks]) => ks.map((k) => [k, c] as const)),
);

/** Never leave the server, whoever asks (password/refresh hashes, TOTP secret). */
const SECRET_KEYS = new Set([
  'passwordHash', 'password_hash', 'refreshTokenHash', 'refresh_token_hash', 'totp_secret', 'totpSecret',
]);

/**
 * Blocks that hold the COMPANY's own identifiers (printed on every invoice and
 * muster roll), not a person's: values under these keys are never masked.
 */
const COMPANY_KEYS = new Set(['supplier', 'company', 'company_settings', 'companySettings']);

const digitsOf = (v: string) => v.replace(/\D/g, '');

export function looksLike(category: SensitiveCategory, value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (category === 'aadhaar') return digitsOf(value).length === 12 && /^[\d\s-]+$/.test(value.trim());
  if (category === 'pan') return /^[A-Z]{5}\d{4}[A-Z]$/i.test(value.trim());
  return /^\d{6,20}$/.test(value.replace(/[\s-]/g, ''));
}

export function maskAadhaar(v: string): string {
  return `XXXX-XXXX-${digitsOf(v).slice(-4)}`;
}
export function maskPan(v: string): string {
  const s = v.trim().toUpperCase();
  return `XXXXXX${s.slice(-4)}`;
}
export function maskAccount(v: string): string {
  const s = v.replace(/[\s-]/g, '');
  return `${'X'.repeat(Math.max(s.length - 4, 4))}${s.slice(-4)}`;
}

export function maskValue(category: SensitiveCategory, v: string): string {
  return category === 'aadhaar' ? maskAadhaar(v) : category === 'pan' ? maskPan(v) : maskAccount(v);
}

/** A value already masked by us (or typed as a mask): XXXX…, ••••…, ****… */
export function isMaskedValue(v: unknown): boolean {
  return typeof v === 'string' && /^[X•*]{4}/i.test(v.trim());
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const MAX_DEPTH = 14;

export interface MaskResult<T> {
  value: T;
  /** Categories whose full value was sent (the caller may see them). */
  revealed: SensitiveCategory[];
  revealedCount: number;
  maskedCount: number;
}

/**
 * Returns a copy of `input` with secrets removed and every sensitive value the
 * caller may not see masked. Only plain objects and arrays are copied; Dates,
 * Buffers, Decimals and class instances pass through untouched.
 */
export function maskResponse<T>(input: T, allowed: ReadonlySet<SensitiveCategory>): MaskResult<T> {
  const revealed = new Set<SensitiveCategory>();
  let revealedCount = 0;
  let maskedCount = 0;

  const walk = (v: unknown, depth: number, company = false): unknown => {
    if (depth > MAX_DEPTH) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, company));
    if (!isPlainObject(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (SECRET_KEYS.has(k)) continue;
      const cat = company ? undefined : KEY_TO_CATEGORY.get(k);
      if (cat && looksLike(cat, val)) {
        if (allowed.has(cat)) {
          revealed.add(cat);
          revealedCount++;
          out[k] = val;
        } else {
          maskedCount++;
          out[k] = maskValue(cat, val);
        }
        continue;
      }
      out[k] = walk(val, depth + 1, company || COMPANY_KEYS.has(k));
    }
    return out;
  };

  return { value: walk(input, 0) as T, revealed: [...revealed], revealedCount, maskedCount };
}

/**
 * Request bodies: a sensitive key holding a masked value (the screen echoed
 * back what it was shown) is dropped, so a save never overwrites the real
 * number with "XXXX-XXXX-1234". Changes the body in place.
 */
export function stripMaskedInput(body: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(body)) {
    body.forEach((x) => stripMaskedInput(x, depth + 1));
    return;
  }
  if (!isPlainObject(body)) return;
  for (const [k, val] of Object.entries(body)) {
    if (KEY_TO_CATEGORY.has(k) && isMaskedValue(val)) {
      delete body[k];
      continue;
    }
    stripMaskedInput(val, depth + 1);
  }
}

/** For audit rows: sensitive values always masked, secrets always removed. */
export function maskForAudit<T>(input: T): T {
  return maskResponse(input, new Set()).value;
}
