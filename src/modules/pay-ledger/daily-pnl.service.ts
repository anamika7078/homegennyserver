import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { PayrollService } from '../payroll/payroll.service';
import { changeDatesWithin } from '../../common/finance/rate-history';

type Actor = { id: string; role: string };
type Group = 'day' | 'client' | 'staff' | 'branch';

const round2 = (n: number) => Math.round(n * 100) / 100;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const todayIst = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** What a stretch of a month comes to, from payroll's own preview. */
type Figures = { billable: number; salary: number; statutory: number; fee: number; gst: number };
const ZERO: Figures = { billable: 0, salary: 0, statutory: 0, fee: 0, gst: 0 };

/**
 * The daily snapshot and the P&L it adds up to.
 *
 * A day's figures come from payroll's own preview, as the month to this day less
 * the month to the day before. There is no second formula to drift from the
 * invoice: the monthly ESIC ceiling and PF cap land correctly, disputed days add
 * nothing, and a month's days add up to what that month's invoice bills.
 *
 * HomeGenny earns the management fee; salary and employer ESIC/PF pass through
 * (see getBranchPnl). So margin is the fee, less what management itself spends:
 * incentives it funds, and advances written off.
 */
@Injectable()
export class DailyPnlService {
  private readonly logger = new Logger(DailyPnlService.name);

  constructor(private readonly dataSource: DataSource, private readonly payroll: PayrollService) {}

  private async upTo(placementId: string, from: string, to: string): Promise<Figures> {
    const month = Number(from.slice(5, 7));
    const year = Number(from.slice(0, 4));
    const p = await this.payroll.previewAttendancePayroll(placementId, month, year, { from, to });
    const c = p.calculation;
    return {
      billable: round2(c.clientTotalCharge - c.gstOnFee),
      salary: round2(p.prorated_gross),
      statutory: round2(c.esicEmployer + c.pfEmployer),
      fee: round2(p.prorated_management_fee),
      gst: round2(c.gstOnFee),
    };
  }

  /** What this day adds. Measured from the last rate change, because the preview prices a stretch at one rate. */
  private async dayFigures(placementId: string, date: string): Promise<Figures> {
    const first = `${date.slice(0, 7)}-01`;
    const cuts = await changeDatesWithin(this.dataSource, placementId, first, date);
    const from = cuts.length ? cuts[cuts.length - 1] : first;
    const now = await this.upTo(placementId, from, date);
    const before = date > from ? await this.upTo(placementId, from, addDays(date, -1)) : ZERO;
    return {
      billable: round2(now.billable - before.billable),
      salary: round2(now.salary - before.salary),
      statutory: round2(now.statutory - before.statutory),
      fee: round2(now.fee - before.fee),
      gst: round2(now.gst - before.gst),
    };
  }

  /**
   * Builds one day: every placement active that day, and any other with
   * attendance on it. Re-runnable, so a corrected day is corrected by running it again.
   */
  async buildDay(date: string) {
    const rows = await this.dataSource.query(
      `SELECT p.id AS placement_id, p.staff_id, p.client_id, COALESCE(p.branch_id, sa.branch_id) AS branch_id,
              sda.status::text AS status, sda.source, sda.client_status
         FROM placements p
         JOIN staff_applicants sa ON sa.id = p.staff_id
         LEFT JOIN staff_daily_attendance sda ON sda.placement_id = p.id AND sda.attendance_date = $1::date
        WHERE sda.id IS NOT NULL
           OR (p.status IN ('CONFIRMED','TRIAL')
               AND COALESCE(p.trial_start_date, p.confirmed_at::date) <= $1::date)`,
      [date],
    ) as { placement_id: string; staff_id: string; client_id: string | null; branch_id: string | null; status: string | null; source: string | null; client_status: string | null }[];

    let built = 0;
    const problems: { placement_id: string; message: string }[] = [];
    for (const r of rows) {
      let f = ZERO;
      let note: string | null = null;
      if (r.status) {
        try {
          f = await this.dayFigures(r.placement_id, date);
        } catch (e) {
          // A placement with no rate yet must not stop the rest of the day.
          note = (e as Error).message;
          problems.push({ placement_id: r.placement_id, message: note });
        }
      }
      await this.dataSource.query(
        `INSERT INTO daily_pnl_snapshots
           (snapshot_date, placement_id, staff_id, client_id, branch_id, attendance_status, source, client_status,
            billable_amount, salary_cost, employer_statutory, fee_amount, gst_amount, note, computed_at)
         VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
         ON CONFLICT (snapshot_date, placement_id) DO UPDATE SET
           staff_id = EXCLUDED.staff_id, client_id = EXCLUDED.client_id, branch_id = EXCLUDED.branch_id,
           attendance_status = EXCLUDED.attendance_status, source = EXCLUDED.source, client_status = EXCLUDED.client_status,
           billable_amount = EXCLUDED.billable_amount, salary_cost = EXCLUDED.salary_cost,
           employer_statutory = EXCLUDED.employer_statutory, fee_amount = EXCLUDED.fee_amount,
           gst_amount = EXCLUDED.gst_amount, note = EXCLUDED.note, computed_at = NOW()`,
        [date, r.placement_id, r.staff_id, r.client_id, r.branch_id, r.status ?? 'NOT_MARKED', r.source, r.client_status,
          f.billable, f.salary, f.statutory, f.fee, f.gst, note],
      );
      built += 1;
    }
    return { date, built, problems };
  }

  /** Yesterday, every night. */
  @Cron('30 1 * * *', { timeZone: 'Asia/Kolkata' })
  async nightly() {
    const date = addDays(todayIst(), -1);
    try {
      const out = await this.buildDay(date);
      this.logger.log(`[DAILY_PNL] ${date}: ${out.built} placement-day(s), ${out.problems.length} problem(s)`);
    } catch (e) {
      this.logger.error(`[DAILY_PNL] ${date}: ${(e as Error).message}`);
    }
  }

  private range(q: { from?: string; to?: string }) {
    const to = String(q.to ?? addDays(todayIst(), -1));
    const from = String(q.from ?? `${to.slice(0, 7)}-01`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw new BadRequestException('from and to must be dates (YYYY-MM-DD).');
    }
    if (from > to) throw new BadRequestException('from must not be after to.');
    return { from, to };
  }

  /** Builds or rebuilds a range: a backfill, or after a late correction. */
  async run(q: { from?: string; to?: string }) {
    const { from, to } = this.range(q);
    if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 92 * 86_400_000) {
      throw new BadRequestException('Run at most three months at a time.');
    }
    const days: { date: string; built: number; problems: number }[] = [];
    const problems: { date: string; placement_id: string; message: string }[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const out = await this.buildDay(d);
      days.push({ date: d, built: out.built, problems: out.problems.length });
      problems.push(...out.problems.map((p) => ({ date: d, ...p })));
    }
    return { from, to, days, problems };
  }

  /** A BM sees their own branch only; Finance and Admin may narrow to any. */
  private async branchScope(user: Actor, branchId?: string) {
    if (user.role !== 'BM') return branchId || null;
    const [u] = await this.dataSource.query(`SELECT branch_id FROM users WHERE id = $1`, [user.id]) as { branch_id: string | null }[];
    if (!u?.branch_id) throw new ForbiddenException('No branch on this login.');
    return u.branch_id;
  }

  /**
   * The statement for a range, grouped by day, client, staff or branch: fee earned,
   * what management spent, and the margin; with a check against approved invoices.
   */
  async statement(user: Actor, q: { from?: string; to?: string; group?: string; branch_id?: string; client_id?: string; staff_id?: string }) {
    const { from, to } = this.range(q);
    const group = String(q.group ?? 'day').toLowerCase() as Group;
    if (!['day', 'client', 'staff', 'branch'].includes(group)) throw new BadRequestException('group must be day, client, staff or branch.');
    const branch = await this.branchScope(user, q.branch_id);

    const key = {
      day: `s.snapshot_date::text`, client: `s.client_id::text`, staff: `s.staff_id::text`, branch: `s.branch_id::text`,
    }[group];
    const label = {
      day: `s.snapshot_date::text`,
      client: `COALESCE(fc.customer_name, 'No client')`,
      staff: `COALESCE(sa.full_name, 'Unknown') || ' (' || COALESCE(sa.staff_code, '—') || ')'`,
      branch: `COALESCE(b.name, 'No branch')`,
    }[group];
    const filter = `s.snapshot_date BETWEEN $1::date AND $2::date
          AND ($3::uuid IS NULL OR s.branch_id = $3::uuid)
          AND ($4::uuid IS NULL OR s.client_id = $4::uuid)
          AND ($5::uuid IS NULL OR s.staff_id = $5::uuid)`;
    const params = [from, to, branch, q.client_id || null, q.staff_id || null];

    const rows = await this.dataSource.query(
      `SELECT ${key} AS key, ${label} AS label,
              COUNT(*) FILTER (WHERE s.attendance_status IN ('PRESENT','OVERTIME'))::int AS present,
              COUNT(*) FILTER (WHERE s.attendance_status = 'HALF_DAY')::int AS half_days,
              COUNT(*) FILTER (WHERE s.attendance_status = 'ABSENT')::int AS absent,
              COUNT(*) FILTER (WHERE s.attendance_status = 'LEAVE')::int AS leave,
              COUNT(*) FILTER (WHERE s.attendance_status = 'NOT_MARKED')::int AS not_marked,
              COUNT(*) FILTER (WHERE s.client_status = 'DISPUTED')::int AS disputed,
              COALESCE(SUM(s.billable_amount), 0)::float AS billable,
              COALESCE(SUM(s.salary_cost), 0)::float AS salary,
              COALESCE(SUM(s.employer_statutory), 0)::float AS statutory,
              COALESCE(SUM(s.fee_amount), 0)::float AS fee
         FROM daily_pnl_snapshots s
         LEFT JOIN finance_customers fc ON fc.id = s.client_id
         LEFT JOIN staff_applicants sa ON sa.id = s.staff_id
         LEFT JOIN branches b ON b.id = s.branch_id
        WHERE ${filter}
        GROUP BY 1, 2
        ORDER BY ${group === 'day' ? '1' : 'fee DESC, 2'}`,
      params,
    ) as ({ key: string; label: string; billable: number; salary: number; statutory: number; fee: number } & Record<string, unknown>)[];

    // What management itself spent in the range, from the ledger.
    const costs = await this.dataSource.query(
      `SELECT a.kind, a.staff_id::text AS staff_id, p.client_id::text AS client_id,
              COALESCE(p.branch_id, sa.branch_id)::text AS branch_id,
              (CASE WHEN a.kind = 'INCENTIVE' THEN a.created_at ELSE a.closed_at END AT TIME ZONE 'Asia/Kolkata')::date::text AS day,
              a.amount::float + CASE
                WHEN a.kind = 'INCENTIVE' AND pr.incentive > 0
                  THEN pr.incentive_esic_employer::float * a.amount::float / pr.incentive::float
                ELSE 0 END AS cost
         FROM pay_adjustments a
         JOIN staff_applicants sa ON sa.id = a.staff_id
         LEFT JOIN placements p ON p.id = a.placement_id
         LEFT JOIN payroll_records pr ON pr.id = a.applied_payroll_id
        WHERE ((a.kind = 'INCENTIVE' AND a.funded_by = 'MANAGEMENT' AND a.status IN ('PENDING','APPLIED'))
            OR (a.kind = 'ADVANCE_RECOVERY' AND a.status = 'WRITTEN_OFF'))
          AND (CASE WHEN a.kind = 'INCENTIVE' THEN a.created_at ELSE a.closed_at END AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date
          AND ($3::uuid IS NULL OR COALESCE(p.branch_id, sa.branch_id) = $3::uuid)
          AND ($4::uuid IS NULL OR p.client_id = $4::uuid)
          AND ($5::uuid IS NULL OR a.staff_id = $5::uuid)`,
      params,
    ) as { kind: string; staff_id: string; client_id: string | null; branch_id: string | null; day: string; cost: number }[];

    const byKey = new Map(rows.map((r) => [r.key, { ...r, incentives: 0, written_off: 0 }]));
    const costKey = (c: (typeof costs)[number]) => ({ day: c.day, client: c.client_id, staff: c.staff_id, branch: c.branch_id }[group]);
    const unallocated = { incentives: 0, written_off: 0 };
    for (const c of costs) {
      const target = byKey.get(costKey(c) ?? '');
      const field = c.kind === 'INCENTIVE' ? 'incentives' : 'written_off';
      if (target) target[field] += c.cost;
      else unallocated[field] += c.cost;
    }
    const groups = [...byKey.values()].map((r) => ({
      ...r,
      billable: round2(r.billable), salary: round2(r.salary), statutory: round2(r.statutory), fee: round2(r.fee),
      incentives: round2(r.incentives), written_off: round2(r.written_off),
      margin: round2(r.fee - r.incentives - r.written_off),
    }));
    const sum = (k: 'billable' | 'salary' | 'statutory' | 'fee' | 'incentives' | 'written_off') => round2(groups.reduce((s, g) => s + g[k], 0));
    const incentives = round2(sum('incentives') + unallocated.incentives);
    const writtenOff = round2(sum('written_off') + unallocated.written_off);

    return {
      from, to, group,
      totals: {
        billable: sum('billable'), salary: sum('salary'), statutory: sum('statutory'),
        fee: sum('fee'), incentives, written_off: writtenOff,
        margin: round2(sum('fee') - incentives - writtenOff),
        // Spent on a staff member with no client or branch day in this view.
        unallocated_costs: round2(unallocated.incentives + unallocated.written_off),
      },
      groups,
      reconciliation: await this.reconcile(from, to, branch, q.client_id || null),
    };
  }

  /**
   * Whole months in the range, against approved invoices. The invoice is the truth;
   * a difference is shown, never silently adopted. Only months fully inside the
   * range compare, because an invoice bills a month, not an arbitrary stretch.
   */
  private async reconcile(from: string, to: string, branch: string | null, clientId: string | null) {
    const rows = await this.dataSource.query(
      `WITH invoiced AS (
         SELECT ci.client_id, ci.period_year, ci.period_month,
                SUM(ci.management_fee)::float AS invoice_fee,
                string_agg(ci.invoice_number, ', ' ORDER BY ci.invoice_number) AS invoices
           FROM client_invoices ci
          WHERE ci.status IN ('APPROVED','SENT','PARTIALLY_PAID','OVERDUE','PAID')
            AND ci.is_consolidated
            AND make_date(ci.period_year, ci.period_month, 1) >= $1::date
            AND (make_date(ci.period_year, ci.period_month, 1) + INTERVAL '1 month - 1 day')::date <= $2::date
            AND ($3::uuid IS NULL OR ci.client_id = $3::uuid)
          GROUP BY 1, 2, 3
       ), snapped AS (
         SELECT s.client_id, EXTRACT(YEAR FROM s.snapshot_date)::int AS period_year,
                EXTRACT(MONTH FROM s.snapshot_date)::int AS period_month,
                SUM(s.fee_amount)::float AS snapshot_fee
           FROM daily_pnl_snapshots s
          WHERE s.snapshot_date BETWEEN $1::date AND $2::date
            AND ($4::uuid IS NULL OR s.branch_id = $4::uuid)
          GROUP BY 1, 2, 3
       )
       SELECT i.client_id, fc.customer_name, i.period_month, i.period_year, i.invoices, i.invoice_fee,
              COALESCE(n.snapshot_fee, 0)::float AS snapshot_fee
         FROM invoiced i
         LEFT JOIN snapped n ON n.client_id = i.client_id AND n.period_year = i.period_year AND n.period_month = i.period_month
         LEFT JOIN finance_customers fc ON fc.id = i.client_id
        WHERE $4::uuid IS NULL OR n.client_id IS NOT NULL
        ORDER BY i.period_year, i.period_month, fc.customer_name`,
      [from, to, clientId, branch],
    ) as { client_id: string; customer_name: string; period_month: number; period_year: number; invoices: string; invoice_fee: number; snapshot_fee: number }[];
    return rows.map((r) => {
      const difference = round2(r.snapshot_fee - r.invoice_fee);
      return { ...r, invoice_fee: round2(r.invoice_fee), snapshot_fee: round2(r.snapshot_fee), difference, matches: Math.abs(difference) <= 1 };
    });
  }

  /** The day-wise attendance snapshot itself: who was where, and how the day was marked. */
  async attendance(user: Actor, q: { date?: string; branch_id?: string; client_id?: string }) {
    const date = String(q.date ?? addDays(todayIst(), -1));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('date must be YYYY-MM-DD.');
    const branch = await this.branchScope(user, q.branch_id);
    const rows = await this.dataSource.query(
      `SELECT s.snapshot_date::text AS date, s.placement_id, s.staff_id, sa.full_name AS staff_name, sa.staff_code,
              fc.customer_name AS client_name, b.name AS branch_name,
              s.attendance_status, s.source, s.client_status,
              s.billable_amount::float AS billable, s.salary_cost::float AS salary,
              s.employer_statutory::float AS statutory, s.fee_amount::float AS fee, s.note, s.computed_at
         FROM daily_pnl_snapshots s
         LEFT JOIN staff_applicants sa ON sa.id = s.staff_id
         LEFT JOIN finance_customers fc ON fc.id = s.client_id
         LEFT JOIN branches b ON b.id = s.branch_id
        WHERE s.snapshot_date = $1::date
          AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
          AND ($3::uuid IS NULL OR s.client_id = $3::uuid)
        ORDER BY fc.customer_name, sa.full_name`,
      [date, branch, q.client_id || null],
    ) as Record<string, unknown>[];
    return { date, built: rows.length > 0, items: rows };
  }
}
