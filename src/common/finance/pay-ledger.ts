import { ESIC_EMPLOYEE_RATE_DEFAULT, ESIC_EMPLOYER_RATE_DEFAULT } from './statutory-calc.util';

/**
 * Laying the pay ledger on a field-staff payroll row.
 *
 * Every rupee outside the base salary is a `pay_adjustments` row. A row that
 * rides on a payroll row is APPLIED with `applied_payroll_id`, and the payroll
 * row's columns are always worked out from those entries (syncPayrollLedger),
 * so applying, cancelling and voiding cannot leave the two disagreeing.
 *
 * The figures stay out of gross_salary and esic_*. Those feed the client's bill
 * and the month-to-date ESIC true-up (previewAttendancePayroll subtracts what
 * earlier parts of the month already carried), so a management incentive in
 * them would be billed to the client and then taken back from the next part.
 */

export type Runner = { query: <T = any>(sql: string, params?: unknown[]) => Promise<T> };

const round2 = (n: number) => Math.round(n * 100) / 100;

export const PAY_LEDGER_SETTING_KEYS = {
  advanceCapPct: 'finance.advance_cap_pct',
  recoveryCapPct: 'finance.recovery_cap_pct',
  incentiveEsic: 'finance.incentive_esic',
} as const;

export interface PayLedgerSettings {
  /** Open advances may not pass this share of the monthly salary. */
  advanceCapPct: number;
  /** One payroll row gives up at most this share of its net to recovery. */
  recoveryCapPct: number;
  /** ESIC is charged on an incentive for a staff member ESIC already covers. */
  incentiveEsic: boolean;
}

/**
 * Settings rather than constants: the recovery cap and the ESIC treatment are
 * awaiting the CA, and an answer should be a data change, not a release.
 */
export async function readPayLedgerSettings(runner: Runner): Promise<PayLedgerSettings> {
  const rows = await runner.query<{ key: string; value: unknown }[]>(
    `SELECT key, value FROM system_settings WHERE key = ANY($1::text[])`,
    [Object.values(PAY_LEDGER_SETTING_KEYS)],
  );
  const text = (key: string) => {
    const raw = rows.find((r) => r.key === key)?.value;
    return raw == null ? '' : String(raw).replace(/^"|"$/g, '').trim();
  };
  const pct = (key: string, fallback: number) => {
    const n = Number(text(key));
    return text(key) !== '' && Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
  };
  return {
    advanceCapPct: pct(PAY_LEDGER_SETTING_KEYS.advanceCapPct, 50),
    recoveryCapPct: pct(PAY_LEDGER_SETTING_KEYS.recoveryCapPct, 50),
    incentiveEsic: text(PAY_LEDGER_SETTING_KEYS.incentiveEsic) !== 'false',
  };
}

async function readRow(runner: Runner, payrollId: string) {
  const rows = await runner.query<Record<string, unknown>[]>(`SELECT * FROM payroll_records WHERE id = $1`, [payrollId]);
  return rows[0];
}

/**
 * Makes a payroll row's ledger columns and its net match the entries applied to
 * it. Only the difference moves the net, so the base salary is never recomputed.
 */
export async function syncPayrollLedger(runner: Runner, payrollId: string, settings?: PayLedgerSettings) {
  const row = await readRow(runner, payrollId);
  if (!row) return null;
  const s = settings ?? await readPayLedgerSettings(runner);
  const entries = await runner.query<{ kind: string; amount: string; reason: string; funded_by: string | null }[]>(
    `SELECT kind, amount, reason, funded_by FROM pay_adjustments
      WHERE applied_payroll_id = $1 AND status = 'APPLIED'
      ORDER BY created_at`,
    [payrollId],
  );
  const of = (kind: string) => entries.filter((e) => e.kind === kind);
  const total = (list: { amount: string }[]) => round2(list.reduce((sum, e) => sum + Number(e.amount), 0));
  const note = (list: { amount: string; reason: string }[]) =>
    list.length ? list.map((e) => `₹${Number(e.amount).toLocaleString('en-IN')} — ${e.reason}`).join('; ') : null;

  const incentives = of('INCENTIVE');
  const arrears = of('ARREARS');
  const recoveries = of('ADVANCE_RECOVERY');
  const incentive = total(incentives);
  const incentiveClient = total(incentives.filter((e) => e.funded_by === 'CLIENT'));
  const recovery = total(recoveries);
  const arrearsTotal = total(arrears);

  // A staff member ESIC covers this month stays covered on the extra pay.
  const covered = s.incentiveEsic && Number(row.esic_employee ?? 0) > 0;
  const esicEmployee = covered ? round2(incentive * (ESIC_EMPLOYEE_RATE_DEFAULT / 100)) : 0;
  const esicEmployer = covered ? round2(incentive * (ESIC_EMPLOYER_RATE_DEFAULT / 100)) : 0;

  const delta = round2(
    (arrearsTotal - Number(row.arrears ?? 0))
    + (incentive - Number(row.incentive ?? 0))
    - (esicEmployee - Number(row.incentive_esic_employee ?? 0))
    - (recovery - Number(row.advance_recovery ?? 0)),
  );

  await runner.query(
    `UPDATE payroll_records
        SET arrears = $2, arrears_note = $3,
            incentive = $4, incentive_note = $5, incentive_client = $6,
            incentive_esic_employee = $7, incentive_esic_employer = $8,
            advance_recovery = $9, advance_recovery_note = $10,
            net_salary = net_salary + $11
      WHERE id = $1`,
    [payrollId, arrearsTotal, note(arrears), incentive, note(incentives), incentiveClient,
      esicEmployee, esicEmployer, recovery, note(recoveries), delta],
  );
  return readRow(runner, payrollId);
}

/**
 * Lays everything waiting for this staff member on a newly written payroll row:
 * incentives and arrears first, then recovery out of the net they leave.
 *
 *  - An entry with a target month waits for that month's payroll or a later one.
 *  - A client-funded incentive rides only on that client's row: it has to reach
 *    that client's invoice.
 *  - Recovery takes at most the capped share of this row's net; the rest stays
 *    PENDING for the next row, which may be another client this same month.
 */
export async function applyLedger(runner: Runner, row: Record<string, unknown>) {
  const payrollId = String(row.id);
  const staffId = String(row.staff_id);
  const when = Number(row.period_year) * 12 + Number(row.period_month);

  const pending = await runner.query<{
    id: string; kind: string; amount: string; reason: string; funded_by: string | null;
    placement_id: string | null; parent_id: string | null; target_month: number | null;
    target_year: number | null; cap_exempt: boolean; created_by: string | null;
  }[]>(
    `SELECT id, kind, amount, reason, funded_by, placement_id, parent_id, target_month, target_year, cap_exempt, created_by
       FROM pay_adjustments
      WHERE staff_id = $1 AND status = 'PENDING' AND kind IN ('ARREARS','INCENTIVE','ADVANCE_RECOVERY')
      ORDER BY created_at`,
    [staffId],
  );
  const due = pending.filter((p) => p.target_year == null || p.target_month == null
    || Number(p.target_year) * 12 + Number(p.target_month) <= when);
  if (!due.length) return row;

  const settings = await readPayLedgerSettings(runner);
  const markApplied = (ids: string[]) => runner.query(
    `UPDATE pay_adjustments SET status = 'APPLIED', applied_payroll_id = $2, applied_at = NOW()
      WHERE id = ANY($1::uuid[])`,
    [ids, payrollId],
  );

  const credits = due.filter((p) => p.kind === 'ARREARS'
    || (p.kind === 'INCENTIVE' && (p.funded_by !== 'CLIENT' || p.placement_id === row.placement_id)));
  if (credits.length) await markApplied(credits.map((c) => c.id));
  let current = credits.length ? await syncPayrollLedger(runner, payrollId, settings) : row;

  const recoveries = due.filter((p) => p.kind === 'ADVANCE_RECOVERY');
  if (recoveries.length && current) {
    const net = Number(current.net_salary ?? 0);
    let capRoom = round2(net * (settings.recoveryCapPct / 100));
    let wholeRoom = round2(net);
    const take: string[] = [];
    for (const r of recoveries) {
      const amount = Number(r.amount);
      const room = r.cap_exempt ? wholeRoom : Math.min(capRoom, wholeRoom);
      if (room <= 0) continue;
      if (amount > room) {
        // The part this row can bear is applied; the rest waits, same advance.
        await runner.query(`UPDATE pay_adjustments SET amount = $2 WHERE id = $1`, [r.id, room]);
        await runner.query(
          `INSERT INTO pay_adjustments (staff_id, placement_id, amount, kind, status, reason, parent_id, target_month, target_year, cap_exempt, created_by)
           VALUES ($1, $2, $3, 'ADVANCE_RECOVERY', 'PENDING', $4, $5, $6, $7, $8, $9)`,
          [staffId, r.placement_id, round2(amount - room), r.reason, r.parent_id, r.target_month, r.target_year, r.cap_exempt, r.created_by],
        );
      }
      const taken = Math.min(amount, room);
      wholeRoom = round2(wholeRoom - taken);
      if (!r.cap_exempt) capRoom = round2(capRoom - taken);
      take.push(r.id);
    }
    if (take.length) {
      await markApplied(take);
      current = await syncPayrollLedger(runner, payrollId, settings);
    }
  }
  return current ?? row;
}

/**
 * What applyLedger will do to the payroll rows about to be written — read
 * only, nothing changes (QA R17, WP3.2). The one-staff preview showed the
 * attendance pay alone, so a staff member with an advance saw ₹343.72 in the
 * preview and ₹171.86 on the slip. Same rules as applyLedger: arrears and
 * incentives first, then recovery out of the net they leave, at most the
 * recovery cap share of it (cap-exempt recovery may take the whole net).
 * Rows are taken in the order the real run writes them.
 */
export async function previewLedger(
  runner: Runner,
  rows: { staff_id: string; placement_id: string; period_month: number; period_year: number; net_salary: number; esic_employee: number }[],
) {
  if (!rows.length) return [];
  const staffId = rows[0].staff_id;
  const pending = await runner.query<{
    id: string; kind: string; amount: string; reason: string; funded_by: string | null;
    placement_id: string | null; target_month: number | null; target_year: number | null; cap_exempt: boolean;
  }[]>(
    `SELECT id, kind, amount, reason, funded_by, placement_id, target_month, target_year, cap_exempt
       FROM pay_adjustments
      WHERE staff_id = $1 AND status = 'PENDING' AND kind IN ('ARREARS','INCENTIVE','ADVANCE_RECOVERY')
      ORDER BY created_at`,
    [staffId],
  );
  const settings = await readPayLedgerSettings(runner);
  // Amounts still waiting, as the run goes from row to row.
  const left = new Map(pending.map((p) => [p.id, Number(p.amount)]));
  return rows.map((row) => {
    const when = Number(row.period_year) * 12 + Number(row.period_month);
    const due = pending.filter((p) => (left.get(p.id) ?? 0) > 0
      && (p.target_year == null || p.target_month == null || Number(p.target_year) * 12 + Number(p.target_month) <= when));
    const credits = due.filter((p) => p.kind === 'ARREARS'
      || (p.kind === 'INCENTIVE' && (p.funded_by !== 'CLIENT' || p.placement_id === row.placement_id)));
    const sum = (list: typeof due, kind: string) => round2(list.filter((p) => p.kind === kind).reduce((s, p) => s + (left.get(p.id) ?? 0), 0));
    const arrears = sum(credits, 'ARREARS');
    const incentive = sum(credits, 'INCENTIVE');
    for (const c of credits) left.set(c.id, 0);
    const covered = settings.incentiveEsic && Number(row.esic_employee ?? 0) > 0;
    const incentiveEsic = covered ? round2(incentive * (ESIC_EMPLOYEE_RATE_DEFAULT / 100)) : 0;
    let net = round2(Number(row.net_salary) + arrears + incentive - incentiveEsic);
    let capRoom = round2(net * (settings.recoveryCapPct / 100));
    let wholeRoom = net;
    const recovered: { amount: number; reason: string }[] = [];
    for (const r of due.filter((p) => p.kind === 'ADVANCE_RECOVERY')) {
      const amount = left.get(r.id) ?? 0;
      const room = r.cap_exempt ? wholeRoom : Math.min(capRoom, wholeRoom);
      if (room <= 0 || amount <= 0) continue;
      const taken = round2(Math.min(amount, room));
      left.set(r.id, round2(amount - taken));
      wholeRoom = round2(wholeRoom - taken);
      if (!r.cap_exempt) capRoom = round2(capRoom - taken);
      recovered.push({ amount: taken, reason: r.reason });
    }
    const advanceRecovery = round2(recovered.reduce((s, r) => s + r.amount, 0));
    net = round2(net - advanceRecovery);
    return {
      placement_id: row.placement_id,
      arrears, incentive, incentive_esic_employee: incentiveEsic,
      advance_recovery: advanceRecovery,
      advance_recovery_note: recovered.length ? recovered.map((r) => `₹${r.amount.toLocaleString('en-IN')} — ${r.reason}`).join('; ') : null,
      recovery_cap_pct: settings.recoveryCapPct,
      net_salary: net,
      advance_left_after: round2(pending.filter((p) => p.kind === 'ADVANCE_RECOVERY').reduce((s, p) => s + (left.get(p.id) ?? 0), 0)),
    };
  });
}
