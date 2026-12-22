import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { readSwitch, SWITCHES } from '../ops-switch';

/**
 * Weekly (Mon–Sun) and monthly attendance approval by the client — the shared
 * part: period dates, the attendance a card shows, the fingerprint of what was
 * approved, and the invoice gate.
 *
 * An approval holds only while the days are as they were approved: the row
 * keeps a hash of (date, status, hours) and a change to any day (an RM
 * correction, a resolved dispute) makes it no longer count.
 */

export type Runner =
  | { $queryRawUnsafe<T>(q: string, ...p: unknown[]): Promise<T> }
  | { query<T = any>(q: string, p?: unknown[]): Promise<T> };

export async function q<T>(runner: Runner, sql: string, params: unknown[] = []): Promise<T> {
  return '$queryRawUnsafe' in runner ? runner.$queryRawUnsafe<T>(sql, ...params) : runner.query<T>(sql, params);
}

export type PeriodType = 'WEEK' | 'MONTH';
export interface PeriodRange { type: PeriodType; from: string; to: string }

const DAY = 86_400_000;
export const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
export const addDaysIso = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dow = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0 = Sunday
export const mondayOf = (iso: string) => addDaysIso(iso, -((dow(iso) + 6) % 7));
export const isoOf = (d: unknown): string => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

export function weekRange(anyDay: string): PeriodRange {
  const from = mondayOf(anyDay);
  return { type: 'WEEK', from, to: addDaysIso(from, 6) };
}

export function monthRange(ym: string): PeriodRange {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) throw new BadRequestException('month must be YYYY-MM.');
  const y = Number(m[1]); const mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new BadRequestException('month must be YYYY-MM.');
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { type: 'MONTH', from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}` };
}

/** From an API's { period, from, month }: default the last finished week / last month. */
export function resolvePeriod(period: unknown, from?: unknown, month?: unknown): PeriodRange {
  const p = String(period ?? 'week').toUpperCase();
  const today = istToday();
  if (p === 'WEEK') {
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(String(from))) throw new BadRequestException('from must be YYYY-MM-DD.');
    return weekRange(from ? String(from) : addDaysIso(today, -7));
  }
  if (p === 'MONTH') {
    if (month) return monthRange(String(month));
    const d = new Date(`${today}T00:00:00Z`);
    const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
    return monthRange(prev.toISOString().slice(0, 7));
  }
  throw new BadRequestException('period must be week or month.');
}

export const periodEnded = (r: PeriodRange) => r.to < istToday();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const short = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
export function periodLabel(r: PeriodRange) {
  if (r.type === 'MONTH') return `${MONTHS_LONG[Number(r.from.slice(5, 7)) - 1]} ${r.from.slice(0, 4)}`;
  return r.from.slice(5, 7) === r.to.slice(5, 7)
    ? `Week · ${Number(r.from.slice(8, 10))}–${short(r.to)}`
    : `Week · ${short(r.from)} – ${short(r.to)}`;
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface DayRec {
  id: string;
  placement_id: string;
  date: string;
  status: string;
  hours_worked: string | null;
  source: string;
  client_status: string;
}

/** Attendance rows of these placements in [from, to], by placement. */
export async function loadDays(runner: Runner, placementIds: string[], from: string, to: string) {
  const out = new Map<string, DayRec[]>();
  if (!placementIds.length) return out;
  const rows = await q<DayRec[]>(
    runner,
    `SELECT id, placement_id, attendance_date::text AS date, status::text AS status, hours_worked::text AS hours_worked,
            source, client_status
       FROM staff_daily_attendance
      WHERE placement_id = ANY($1::uuid[]) AND attendance_date BETWEEN $2::date AND $3::date
      ORDER BY attendance_date`,
    [placementIds, from, to],
  );
  for (const r of rows) out.set(r.placement_id, [...(out.get(r.placement_id) ?? []), r]);
  return out;
}

/** The fingerprint of a period's attendance as approved (not the approval status itself). */
export function hashDays(days: DayRec[]) {
  const s = days
    .map((d) => `${d.date}|${d.status}|${d.hours_worked == null ? '' : Number(d.hours_worked)}`)
    .sort()
    .join(';');
  return createHash('sha256').update(s).digest('hex');
}

export function countDays(days: DayRec[]) {
  const c = { present: 0, half_day: 0, absent: 0, leave: 0 };
  for (const d of days) {
    if (d.status === 'PRESENT' || d.status === 'OVERTIME') c.present++;
    else if (d.status === 'HALF_DAY') c.half_day++;
    else if (d.status === 'ABSENT') c.absent++;
    else if (d.status === 'LEAVE') c.leave++;
  }
  return c;
}

export interface ApprovalRow {
  id: string;
  placement_id: string;
  client_id: string;
  staff_id: string;
  period_type: PeriodType;
  period_from: string;
  period_to: string;
  status: string;
  via: string;
  approved_by: string | null;
  approver_name: string | null;
  approved_at: Date;
  note: string | null;
  counts: unknown;
  days_hash: string;
}

export async function loadApprovals(runner: Runner, placementIds: string[], type: PeriodType | null, from: string, to: string) {
  if (!placementIds.length) return [] as ApprovalRow[];
  return q<ApprovalRow[]>(
    runner,
    `SELECT a.id, a.placement_id, a.client_id, a.staff_id, a.period_type, a.period_from::text AS period_from,
            a.period_to::text AS period_to, a.status, a.via, a.approved_by, u.full_name AS approver_name,
            a.approved_at, a.note, a.counts, a.days_hash
       FROM attendance_period_approvals a
       LEFT JOIN users u ON u.id = a.approved_by
      WHERE a.placement_id = ANY($1::uuid[]) AND ($2::text IS NULL OR a.period_type = $2)
        AND a.period_from <= $4::date AND a.period_to >= $3::date`,
    [placementIds, type, from, to],
  );
}

/**
 * The invoice gate. A client's invoice for [from, to] is raised only once
 * every staff member who has attendance in it is approved:
 *  - MONTHLY clients, invoice up to the month end: that month's approval;
 *  - every other case (weekly / fortnightly cycles, a part-month invoice):
 *    each day with attendance lies in an approved week or month.
 * Off with billing.period_approval_required = false.
 */
export async function assertPeriodApproved(runner: Runner, customerId: string, from: string, to: string) {
  if (!(await readSwitch(runner, SWITCHES.PERIOD_APPROVAL))) return;
  const [cust] = await q<{ billing_cycle: string }[]>(runner, `SELECT billing_cycle FROM finance_customers WHERE id = $1::uuid`, [customerId]);
  const people = await q<{ placement_id: string; staff_name: string }[]>(
    runner,
    `SELECT DISTINCT sda.placement_id, sa.full_name AS staff_name
       FROM staff_daily_attendance sda
       JOIN placements p ON p.id = sda.placement_id
       JOIN staff_applicants sa ON sa.id = p.staff_id
      WHERE p.client_id = $1::uuid AND sda.attendance_date BETWEEN $2::date AND $3::date`,
    [customerId, from, to],
  );
  if (!people.length) return;
  const ids = people.map((p) => p.placement_id);
  const approvals = await loadApprovals(runner, ids, null, addDaysIso(from, -6), addDaysIso(to, 6));
  // The days each approval covers, to check it still holds.
  const span = approvals.reduce(
    (acc, a) => ({ from: a.period_from < acc.from ? a.period_from : acc.from, to: a.period_to > acc.to ? a.period_to : acc.to }),
    { from, to },
  );
  const days = await loadDays(runner, ids, span.from, span.to);
  const valid = approvals.filter((a) =>
    hashDays((days.get(a.placement_id) ?? []).filter((d) => d.date >= a.period_from && d.date <= a.period_to)) === a.days_hash,
  );
  const monthEnd = monthRange(from.slice(0, 7)).to;
  const wholeMonth = cust?.billing_cycle === 'MONTHLY' && to === monthEnd;

  const waiting: string[] = [];
  for (const p of people) {
    const mine = valid.filter((a) => a.placement_id === p.placement_id);
    if (wholeMonth) {
      if (!mine.some((a) => a.period_type === 'MONTH' && a.period_from === `${from.slice(0, 7)}-01`)) {
        waiting.push(`${p.staff_name} (${periodLabel(monthRange(from.slice(0, 7)))})`);
      }
      continue;
    }
    const open = (days.get(p.placement_id) ?? [])
      .filter((d) => d.date >= from && d.date <= to)
      .filter((d) => !mine.some((a) => d.date >= a.period_from && d.date <= a.period_to));
    if (open.length) {
      const weeks = [...new Set(open.map((d) => mondayOf(d.date)))].map((m) => periodLabel(weekRange(m)).replace('Week · ', 'week '));
      waiting.push(`${p.staff_name} (${weeks.join(', ')})`);
    }
  }
  if (!waiting.length) return;
  throw new BadRequestException(
    `Waiting for the client to approve attendance: ${waiting.join('; ')}. ` +
      `The client approves it in the app, or the RM approves it for them (RM → Attendance approvals).`,
  );
}
