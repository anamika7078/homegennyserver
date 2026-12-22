/**
 * What the client is shown on the invoice — one line per kind of staff, and
 * nothing about how the charge is made up internally.
 *
 * A client contracts for a person to do a job at an agreed rate. Salary,
 * employer ESIC, employer PF and HomeGenny's own fee are how that rate is
 * built and are HomeGenny's business, not the client's — itemising them
 * invites an argument about the margin on every invoice, and no agency in this
 * trade bills that way. The reference invoices this format follows show
 * strength, duties, the all-in monthly rate, and the amount. That is all.
 *
 * The full breakdown is still stored on `invoice_items` and still reconciles
 * to the total — Finance, payroll and the statutory filings all read it. This
 * only changes what leaves the building.
 */

/** Designation as the client knows it, from the series the pipeline stores. */
const DESIGNATION_BY_SERIES: Record<string, string> = {
  MAID: 'Maid',
  // D8 (WP3.12): one job title everywhere, the service type itself.
  UNSKILLED_CARE: 'Unskilled Caretaker',
  SKILLED_CARE: 'Skilled Caretaker',
  DRIVER: 'Driver',
  COOK: 'Cook',
  // Short codes, which some callers still use. See the series dual-representation
  // note in the pipeline FSM.
  UC: 'Unskilled Caretaker',
  SC: 'Skilled Caretaker',
  DR: 'Driver',
  CK: 'Cook',
};

export function designationFor(series: string | null | undefined): string {
  const key = String(series ?? '').trim().toUpperCase();
  return DESIGNATION_BY_SERIES[key] ?? 'Staff';
}

/**
 * The one job title a person shows under (D8, WP3.12). Field staff carry the
 * service type they were hired for, on the invoice, payslip, muster roll and
 * HR screens alike; HR's free-text title is only a note beside it. Office
 * employees have no series, so their HR title is the title.
 */
export function jobTitleFor(series: string | null | undefined, hrTitle?: string | null): string {
  const key = String(series ?? '').trim().toUpperCase();
  if (key && DESIGNATION_BY_SERIES[key]) return DESIGNATION_BY_SERIES[key];
  return (hrTitle ?? '').trim() || designationFor(series);
}

/** One staff member's contribution to the invoice, as stored. */
export interface BilledStaff {
  staff_name: string;
  series: string | null;
  placement_type: string | null;
  /** Days present — "duties", in the language of the trade. */
  shift_days: number;
  /** Hours worked, for an hourly placement. */
  hours_worked: number | null;
  hourly_rate: number | null;
  /** Contracted shift length, shown on the line. */
  shift_hours: number | null;
  /** Everything this person contributes to the taxable value, added up. */
  amount: number;
  /** PER_DUTY rows: the duty count and per-duty billing rate, as stored on payroll. */
  rate_basis?: string | null;
  duties?: number | null;
  duty_billing_rate?: number | null;
}

export interface ServiceLine {
  /** How many people this line covers. */
  strength: number;
  description: string;
  amount: number;
}

function money(n: number): string {
  return new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(n);
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Group what was billed into the lines the client sees.
 *
 * Monthly placements are grouped by designation and shift length, because
 * that is the unit a client thinks in — "two maids on 8-hour shifts" — and it
 * matches how the strength column is read.
 *
 * The rate shown is derived from the amount actually charged rather than from
 * the placement's stored monthly wage, and deliberately so: employer ESIC
 * stops applying above the statutory wage ceiling, so the all-in cost of a
 * part-month is not simply the full-month cost scaled down. Deriving it
 * backwards keeps the working in brackets reproducing the amount beside it,
 * which is the one thing a client will check.
 */
export function buildServiceLines(staff: BilledStaff[], daysInPeriod: number): ServiceLine[] {
  const perDuty = staff.filter((s) => s.rate_basis === 'PER_DUTY');
  const rest = staff.filter((s) => s.rate_basis !== 'PER_DUTY');
  const monthly = rest.filter((s) => s.placement_type !== 'TEMPORARY');
  const hourly = rest.filter((s) => s.placement_type === 'TEMPORARY');
  const lines: ServiceLine[] = [];

  // Per-duty (24×7 live-in) staff are listed one by one, by name, the way the
  // trade's own duty sheet lists them: relief staff cover the regular staff's
  // off days, and the client checks each person's duties against the house.
  // The rate is the agreed billing rate, and duties × rate is the amount.
  for (const s of perDuty) {
    const duties = Number(s.duties) || 0;
    const rate = Number(s.duty_billing_rate) || 0;
    const amount = round2(Number(s.amount) || 0);
    const kind = s.placement_type === 'TEMPORARY' ? 'relief' : `${s.shift_hours ?? 24}hrs`;
    lines.push({
      strength: 1,
      description: duties && rate
        ? `${designationFor(s.series)} — ${s.staff_name} (${kind}) — ${duties % 1 ? duties.toFixed(1) : duties} ` +
          `${duties === 1 ? 'duty' : 'duties'} at Rs.${money(rate)}/-per duty [${money(rate)} × ${duties}]`
        : `${designationFor(s.series)} — ${s.staff_name}`,
      amount,
    });
  }

  const groups = new Map<string, BilledStaff[]>();
  for (const s of monthly) {
    const key = `${designationFor(s.series)}|${s.shift_hours ?? 8}`;
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }

  for (const [key, members] of groups) {
    const [designation, hoursRaw] = key.split('|');
    const hours = Number(hoursRaw) || 8;
    const duties = members.reduce((t, m) => t + (Number(m.shift_days) || 0), 0);
    const amount = round2(members.reduce((t, m) => t + (Number(m.amount) || 0), 0));
    // No duties means nobody worked, so there is no rate to state and no
    // bracket working that would make sense. Show the amount on its own.
    if (!duties) {
      lines.push({ strength: members.length, description: designation, amount });
      continue;
    }
    const rate = round2((amount * daysInPeriod) / duties);
    lines.push({
      strength: members.length,
      description:
        `${designation} — ${duties.toFixed(2)} duties at Rs.${money(rate)}/-p.m for ${hours}hrs ` +
        `[${money(rate)} × ${duties.toFixed(2)} / ${daysInPeriod}]`,
      amount,
    });
  }

  // An hourly placement is billed per hour, so it states its own working and
  // never joins a monthly group — the two cannot share a rate.
  for (const s of hourly) {
    const hoursWorked = Number(s.hours_worked) || 0;
    const amount = round2(Number(s.amount) || 0);
    const rate = hoursWorked ? round2(amount / hoursWorked) : 0;
    lines.push({
      strength: 1,
      description: hoursWorked
        ? `${designationFor(s.series)} — ${hoursWorked.toFixed(2)} hours at Rs.${money(rate)}/-per hour ` +
          `[${money(rate)} × ${hoursWorked.toFixed(2)}]`
        : `${designationFor(s.series)} — hourly`,
      amount,
    });
  }

  return lines;
}

/**
 * The first and last day the invoice covers.
 *
 * Billing runs on calendar months today, which is also what the pro-rating
 * divides by, so the range is the whole month. When the 21st-to-20th cycle
 * lands this is the one place that has to change.
 */
export function periodRange(month: number, year: number): { from: Date; to: Date; days: number } {
  const from = new Date(Date.UTC(year, month - 1, 1));
  const to = new Date(Date.UTC(year, month, 0));
  return { from, to, days: to.getUTCDate() };
}
