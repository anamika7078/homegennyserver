/**
 * On/off switches kept in `system_settings` (value is JSON true/false).
 * Read on every use (cheap, one row) so Admin's change applies at once,
 * on every backend instance.
 */
type Runner = { $queryRawUnsafe<T>(q: string, ...p: unknown[]): Promise<T> } | { query<T = any>(q: string, p?: unknown[]): Promise<T> };

export const SWITCHES = {
  CONSENT_GATE: { key: 'legal.consent_gate_enabled', fallback: false },
  PERIOD_APPROVAL: { key: 'billing.period_approval_required', fallback: true },
} as const;

export async function readSwitch(runner: Runner, s: { key: string; fallback: boolean }): Promise<boolean> {
  const sql = `SELECT value FROM system_settings WHERE key = $1`;
  try {
    const rows: { value: unknown }[] =
      '$queryRawUnsafe' in runner ? await runner.$queryRawUnsafe(sql, s.key) : await runner.query(sql, [s.key]);
    if (!rows.length) return s.fallback;
    const v = rows[0].value;
    return v === true || v === 'true';
  } catch {
    return s.fallback;
  }
}
