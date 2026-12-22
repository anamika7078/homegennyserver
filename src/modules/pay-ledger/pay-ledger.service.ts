import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DataSource } from 'typeorm';
import { PrismaService } from '../../prisma/prisma.service';
import { readPayLedgerSettings, syncPayrollLedger } from '../../common/finance/pay-ledger';
import { readSupplierSettings } from '../../common/finance/supplier-settings';
import { designationFor } from '../../common/finance/service-lines.util';
import { formatPeriod } from '../../common/finance/period.util';
import { PayrollService } from '../payroll/payroll.service';

type Actor = { id: string; role: string };

interface LedgerRow {
  id: string;
  kind: string;
  status: string;
  amount: string;
  reason: string;
  placement_id: string | null;
  parent_id: string | null;
  funded_by: string | null;
  target_month: number | null;
  target_year: number | null;
  instalments: number | null;
  payout_mode: string | null;
  payout_ref: string | null;
  applied_payroll_id: string | null;
  applied_at: Date | null;
  approved_at: Date | null;
  paid_at: Date | null;
  closed_at: Date | null;
  close_reason: string | null;
  created_at: Date;
  created_by_name: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The current month in IST, whatever the server's own zone. */
function istMonth() {
  const [y, m] = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7).split('-').map(Number);
  return { month: m, year: y };
}

/**
 * The field-staff pay ledger: every rupee outside the base salary for
 * attendance. Slip, payout, exit settlement and P&L all read these rows, so
 * they cannot disagree. Balances are always worked out from the rows and never
 * stored, so there is nothing to drift.
 */
@Injectable()
export class PayLedgerService {
  private readonly logger = new Logger(PayLedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dataSource: DataSource,
    private readonly payroll: PayrollService,
  ) {}

  private sql<T>(q: string, ...params: unknown[]) {
    return this.prisma.$queryRawUnsafe<T>(q, ...params);
  }

  /** An RM sees the staff on their own placements or assigned to them; Finance, HR and Admin see all. */
  async assertCanSee(user: Actor, staffId: string) {
    const [s] = await this.sql<{ id: string; full_name: string; staff_code: string; assigned_rm_id: string | null }[]>(
      `SELECT id, full_name, staff_code, assigned_rm_id FROM staff_applicants WHERE id = $1::uuid`,
      staffId,
    );
    if (!s) throw new NotFoundException('Staff member not found.');
    if (user.role === 'RM' && s.assigned_rm_id !== user.id) {
      const [mine] = await this.sql<{ n: number }[]>(
        `SELECT COUNT(*)::int AS n FROM placements WHERE staff_id = $1::uuid AND rm_id = $2::uuid`,
        staffId, user.id,
      );
      if (!mine?.n) throw new ForbiddenException('This staff member is not on your placements.');
    }
    return s;
  }

  /** Every ledger entry for a staff member, newest first, and what stands open. */
  async ledger(user: Actor, staffId: string) {
    const staff = await this.assertCanSee(user, staffId);
    const rows = await this.sql<LedgerRow[]>(
      `SELECT a.id, a.kind, a.status, a.amount::text AS amount, a.reason, a.placement_id, a.parent_id, a.funded_by,
              a.target_month, a.target_year, a.instalments, a.payout_mode, a.payout_ref,
              a.applied_payroll_id, a.applied_at, a.approved_at, a.paid_at, a.closed_at, a.close_reason,
              a.created_at, u.full_name AS created_by_name
         FROM pay_adjustments a
         LEFT JOIN users u ON u.id = a.created_by
        WHERE a.staff_id = $1::uuid
        ORDER BY a.created_at DESC`,
      staffId,
    );
    const sum = (test: (r: LedgerRow) => boolean) =>
      round2(rows.filter(test).reduce((s, r) => s + Number(r.amount), 0));
    return {
      staff: { id: staff.id, name: staff.full_name, code: staff.staff_code },
      open: {
        arrears_pending: sum((r) => r.kind === 'ARREARS' && r.status === 'PENDING'),
        incentive_pending: sum((r) => r.kind === 'INCENTIVE' && r.status === 'PENDING'),
        // What is still to be recovered: a paid advance always has its unrecovered
        // remainder as PENDING recovery rows.
        advance_balance: sum((r) => r.kind === 'ADVANCE_RECOVERY' && r.status === 'PENDING'),
      },
      entries: rows.map((r) => ({ ...r, amount: Number(r.amount) })),
    };
  }

  // ── Incentives ─────────────────────────────────────────────────────────

  /**
   * An incentive, at any time. It rides on the target month's payroll: at once
   * if a row for that month can still take it, otherwise on the next row written.
   * Nothing already released changes; that money has been decided.
   */
  async addIncentive(user: Actor, body: {
    staff_id?: string; amount?: unknown; reason?: string; funded_by?: string;
    placement_id?: string; target_month?: unknown; target_year?: unknown;
  }) {
    const staffId = String(body.staff_id ?? '');
    if (!staffId) throw new BadRequestException('staff_id is required.');
    await this.assertCanSee(user, staffId);
    const amount = round2(Number(body.amount));
    if (!(amount > 0)) throw new BadRequestException('amount must be more than 0.');
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 3) throw new BadRequestException('Say what the incentive is for (at least 3 characters).');
    const fundedBy = String(body.funded_by ?? 'MANAGEMENT').toUpperCase();
    if (!['MANAGEMENT', 'CLIENT'].includes(fundedBy)) throw new BadRequestException('funded_by must be MANAGEMENT or CLIENT.');
    const now = istMonth();
    const month = body.target_month == null || body.target_month === '' ? now.month : Number(body.target_month);
    const year = body.target_year == null || body.target_year === '' ? now.year : Number(body.target_year);
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000) {
      throw new BadRequestException('target_month and target_year must be a real month.');
    }
    const placementId = body.placement_id ? String(body.placement_id) : null;
    if (fundedBy === 'CLIENT' && !placementId) {
      throw new BadRequestException('A client-funded incentive needs placement_id: it decides whose invoice it goes on.');
    }
    if (placementId) {
      const [p] = await this.sql<{ staff_id: string }[]>(`SELECT staff_id FROM placements WHERE id = $1::uuid`, placementId);
      if (!p || p.staff_id !== staffId) throw new BadRequestException('That placement is not this staff member\'s.');
    }

    return this.dataSource.transaction(async (m) => {
      const [entry] = await m.query(
        `INSERT INTO pay_adjustments (staff_id, placement_id, amount, kind, status, reason, funded_by, target_month, target_year, created_by)
         VALUES ($1, $2, $3, 'INCENTIVE', 'PENDING', $4, $5, $6, $7, $8) RETURNING id`,
        [staffId, placementId, amount, reason, fundedBy, month, year, user.id],
      ) as { id: string }[];

      // A row for the month that can still take it. A client-funded one needs a
      // row not yet on an invoice, or the client would never be billed for it.
      const [row] = await m.query(
        `SELECT pr.id FROM payroll_records pr
          WHERE pr.staff_id = $1 AND pr.period_month = $2 AND pr.period_year = $3
            AND pr.released_at IS NULL AND pr.disbursed_at IS NULL
            AND ($4::uuid IS NULL OR (pr.placement_id = $4::uuid AND pr.client_invoice_id IS NULL))
          ORDER BY pr.period_to DESC LIMIT 1`,
        [staffId, month, year, fundedBy === 'CLIENT' ? placementId : null],
      ) as { id: string }[];
      if (row) {
        await m.query(
          `UPDATE pay_adjustments SET status = 'APPLIED', applied_payroll_id = $2, applied_at = NOW() WHERE id = $1`,
          [entry.id, row.id],
        );
        await syncPayrollLedger(m, row.id);
      }
      this.logger.log(`[INCENTIVE] ₹${amount} ${fundedBy} for staff ${staffId} by ${user.id}${row ? ` on payroll ${row.id}` : ' (waiting for payroll)'}`);
      return { id: entry.id, status: row ? 'APPLIED' : 'PENDING', applied_payroll_id: row?.id ?? null, amount, funded_by: fundedBy, target_month: month, target_year: year };
    });
  }

  async listIncentives(q: { status?: string; staff_id?: string; month?: string; year?: string }) {
    const rows = await this.sql<Record<string, unknown>[]>(
      `SELECT a.id, a.staff_id, sa.full_name AS staff_name, sa.staff_code, a.placement_id, fc.customer_name AS client_name,
              a.amount::float AS amount, a.status, a.reason, a.funded_by, a.target_month, a.target_year,
              a.applied_payroll_id, a.applied_at, a.created_at, u.full_name AS created_by_name, a.close_reason,
              pr.released_at AS payroll_released_at, ci.invoice_number
         FROM pay_adjustments a
         JOIN staff_applicants sa ON sa.id = a.staff_id
         LEFT JOIN placements p ON p.id = a.placement_id
         LEFT JOIN finance_customers fc ON fc.id = p.client_id
         LEFT JOIN users u ON u.id = a.created_by
         LEFT JOIN payroll_records pr ON pr.id = a.applied_payroll_id
         LEFT JOIN client_invoices ci ON ci.id = pr.client_invoice_id
        WHERE a.kind = 'INCENTIVE'
          AND ($1::text IS NULL OR a.status = $1)
          AND ($2::uuid IS NULL OR a.staff_id = $2::uuid)
          AND ($3::int IS NULL OR a.target_month = $3::int)
          AND ($4::int IS NULL OR a.target_year = $4::int)
        ORDER BY a.created_at DESC
        LIMIT 500`,
      q.status ? q.status.toUpperCase() : null, q.staff_id || null,
      q.month ? Number(q.month) : null, q.year ? Number(q.year) : null,
    );
    return { items: rows };
  }

  /**
   * Takes an incentive back: freely while it waits, and off its payroll row until
   * that row is released. A client-funded one already on an invoice has been
   * billed, so that invoice has to be rejected first.
   */
  async cancelIncentive(user: Actor, id: string, reason?: string) {
    const why = String(reason ?? '').trim();
    if (why.length < 3) throw new BadRequestException('Say why it is being cancelled.');
    return this.dataSource.transaction(async (m) => {
      const [a] = await m.query(
        `SELECT a.id, a.status, a.funded_by, a.applied_payroll_id, pr.released_at, pr.client_invoice_id
           FROM pay_adjustments a LEFT JOIN payroll_records pr ON pr.id = a.applied_payroll_id
          WHERE a.id = $1 AND a.kind = 'INCENTIVE' FOR UPDATE OF a`,
        [id],
      ) as { id: string; status: string; funded_by: string | null; applied_payroll_id: string | null; released_at: Date | null; client_invoice_id: string | null }[];
      if (!a) throw new NotFoundException('Incentive not found.');
      if (!['PENDING', 'APPLIED'].includes(a.status)) throw new BadRequestException(`This incentive is already ${a.status.toLowerCase()}.`);
      if (a.status === 'APPLIED') {
        if (a.released_at) throw new BadRequestException('Its salary has been released, so it cannot be taken back.');
        if (a.funded_by === 'CLIENT' && a.client_invoice_id) {
          throw new BadRequestException('It has been billed on an invoice. Reject that invoice first.');
        }
      }
      await m.query(
        `UPDATE pay_adjustments
            SET status = 'CANCELLED', applied_payroll_id = NULL, applied_at = NULL,
                closed_by = $2, closed_at = NOW(), close_reason = $3
          WHERE id = $1`,
        [id, user.id, why],
      );
      if (a.applied_payroll_id) await syncPayrollLedger(m, a.applied_payroll_id);
      return { id, status: 'CANCELLED' };
    });
  }

  // ── Advances ───────────────────────────────────────────────────────────

  /**
   * What a staff member earns in a month, to measure an advance against. The
   * agreed salary where there is one; a per-duty placement as thirty duties;
   * otherwise (hourly) what their latest month of payroll actually came to.
   */
  async monthlyEarnings(staffId: string): Promise<number> {
    const placements = await this.sql<{ staff_salary: string | null; duty_rate: string | null }[]>(
      `SELECT staff_salary::text, duty_rate::text FROM placements
        WHERE staff_id = $1::uuid AND status IN ('CONFIRMED','TRIAL')`,
      staffId,
    );
    const agreed = placements.reduce((s, p) => {
      const salary = Number(p.staff_salary ?? 0);
      return s + (salary > 0 ? salary : Number(p.duty_rate ?? 0) * 30);
    }, 0);
    if (agreed > 0) return round2(agreed);
    const [latest] = await this.sql<{ gross: string }[]>(
      `SELECT SUM(gross_salary)::text AS gross FROM payroll_records
        WHERE staff_id = $1::uuid
        GROUP BY period_year, period_month
        ORDER BY period_year DESC, period_month DESC LIMIT 1`,
      staffId,
    );
    return round2(Number(latest?.gross ?? 0));
  }

  /** Money out or on its way, not yet recovered. */
  private async openAdvance(staffId: string) {
    // Earned wages paid early are not a loan, so they do not block an advance.
    const [row] = await this.sql<{ requested: string; to_recover: string }[]>(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'ADVANCE' AND status IN ('PENDING','APPROVED')), 0)::text AS requested,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'), 0)::text AS to_recover
         FROM pay_adjustments WHERE staff_id = $1::uuid AND NOT cap_exempt`,
      staffId,
    );
    return { requested: Number(row?.requested ?? 0), toRecover: Number(row?.to_recover ?? 0) };
  }

  /** A request for an advance, from the RM's side or the staff member's own app. */
  async requestAdvance(user: Actor, body: {
    staff_id?: string; amount?: unknown; reason?: string; instalments?: unknown;
    earned_from?: string; earned_to?: string;
  }) {
    const staffId = String(body.staff_id ?? '');
    if (!staffId) throw new BadRequestException('staff_id is required.');
    if (user.role !== 'STAFF') await this.assertCanSee(user, staffId);
    const amount = round2(Number(body.amount));
    if (!(amount > 0)) throw new BadRequestException('amount must be more than 0.');

    // Paying against a partial slip: wages already earned, so the measure is what
    // the slip says is earned, and the month-end payroll takes it back whole.
    if (body.earned_from || body.earned_to) {
      const slip = await this.partialSlip(user, staffId, { from: body.earned_from, to: body.earned_to }, true);
      if (amount > slip.payable_now) {
        throw new BadRequestException(`Only ₹${slip.payable_now.toLocaleString('en-IN')} is earned and unpaid for ${slip.period_label}.`);
      }
      const [row] = await this.dataSource.query(
        `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, instalments, cap_exempt, target_month, target_year, created_by)
         VALUES ($1, $2, 'ADVANCE', 'PENDING', $3, 1, true, $4, $5, $6) RETURNING id, status`,
        [staffId, amount, `Earned wages ${slip.period_label}`, slip.month, slip.year, user.id],
      ) as { id: string; status: string }[];
      this.logger.log(`[ADVANCE] ₹${amount} of earned wages requested for staff ${staffId} by ${user.id}`);
      return { id: row.id, status: row.status, amount, instalments: 1, earned_wages: true, payable_now: slip.payable_now };
    }

    const reason = String(body.reason ?? '').trim();
    if (reason.length < 3) throw new BadRequestException('Say what the advance is for (at least 3 characters).');
    const instalments = body.instalments == null || body.instalments === '' ? 1 : Number(body.instalments);
    if (!Number.isInteger(instalments) || instalments < 1 || instalments > 3) {
      throw new BadRequestException('Recovery is in one go or up to 3 instalments.');
    }
    const settings = await readPayLedgerSettings(this.dataSource);
    const earnings = await this.monthlyEarnings(staffId);
    if (!(earnings > 0)) throw new BadRequestException('No salary on record for this staff member, so no advance can be measured against it.');
    const cap = round2(earnings * (settings.advanceCapPct / 100));
    if (amount > cap) {
      throw new BadRequestException(
        `The most that can be advanced is ₹${cap.toLocaleString('en-IN')} (${settings.advanceCapPct}% of a month's ₹${earnings.toLocaleString('en-IN')}).`,
      );
    }
    // One open advance per staff member (QA R25, WP3.9): the check and the
    // insert run under a lock on the staff member, so two requests sent at
    // the same moment leave one advance, not two.
    const row = await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`advance:${staffId}`]);
      const [open] = await m.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'ADVANCE' AND status IN ('PENDING','APPROVED')), 0)::text AS requested,
                COALESCE(SUM(amount) FILTER (WHERE kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'), 0)::text AS to_recover
           FROM pay_adjustments WHERE staff_id = $1::uuid AND NOT cap_exempt`,
        [staffId],
      ) as { requested: string; to_recover: string }[];
      const owed = Number(open?.requested ?? 0) + Number(open?.to_recover ?? 0);
      if (owed > 0) {
        throw new ConflictException(`There is already an open advance (₹${owed.toLocaleString('en-IN')}). It has to be recovered first.`);
      }
      const [inserted] = await m.query(
        `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, instalments, created_by)
         VALUES ($1, $2, 'ADVANCE', 'PENDING', $3, $4, $5) RETURNING id, status`,
        [staffId, amount, reason, instalments, user.id],
      ) as { id: string; status: string }[];
      return inserted;
    });
    this.logger.log(`[ADVANCE] ₹${amount} requested for staff ${staffId} by ${user.id}`);
    return { id: row.id, status: row.status, amount, instalments, cap, monthly_earnings: earnings };
  }

  /** The staff member's own request, from the app. */
  async requestOwnAdvance(user: Actor, body: { amount?: unknown; reason?: string; instalments?: unknown }) {
    const staff = await this.staffFor(user.id);
    return this.requestAdvance(user, { ...body, staff_id: staff.id });
  }

  private async staffFor(userId: string) {
    const [s] = await this.sql<{ id: string }[]>(`SELECT id FROM staff_applicants WHERE user_id = $1::uuid`, userId);
    if (!s) throw new NotFoundException('No staff profile on this login.');
    return s;
  }

  private async advanceFor(m: { query: (q: string, p?: unknown[]) => Promise<unknown> }, id: string) {
    const [a] = await m.query(
      `SELECT id, staff_id, amount, status, reason, instalments, cap_exempt, target_month, target_year
         FROM pay_adjustments WHERE id = $1 AND kind = 'ADVANCE' FOR UPDATE`,
      [id],
    ) as {
      id: string; staff_id: string; amount: string; status: string; reason: string; instalments: number | null;
      cap_exempt: boolean; target_month: number | null; target_year: number | null;
    }[];
    if (!a) throw new NotFoundException('Advance not found.');
    return a;
  }

  async approveAdvance(user: Actor, id: string) {
    return this.dataSource.transaction(async (m) => {
      const a = await this.advanceFor(m, id);
      if (a.status !== 'PENDING') throw new BadRequestException(`This advance is ${a.status.toLowerCase()}.`);
      await m.query(`UPDATE pay_adjustments SET status = 'APPROVED', approved_by = $2, approved_at = NOW() WHERE id = $1`, [id, user.id]);
      // WP4.1: the staff member hears it was approved, not only when it is paid.
      await this.notifyStaff(m, a.staff_id, 'Advance approved', `Your advance request of ₹${Number(a.amount).toLocaleString('en-IN')} is approved. You will get a message when it is paid.`, 'ADVANCE_APPROVED', { advance_id: id });
      return { id, status: 'APPROVED' };
    });
  }

  /** Stops a request before any money moves. Reject is Finance saying no; cancel is it being withdrawn. */
  async closeAdvance(user: Actor, id: string, status: 'REJECTED' | 'CANCELLED', reason?: string) {
    const why = String(reason ?? '').trim();
    if (why.length < 3) throw new BadRequestException('Say why.');
    return this.dataSource.transaction(async (m) => {
      const a = await this.advanceFor(m, id);
      if (!['PENDING', 'APPROVED'].includes(a.status)) {
        throw new BadRequestException(`This advance is ${a.status.toLowerCase()}; it can only be stopped before it is paid.`);
      }
      await m.query(
        `UPDATE pay_adjustments SET status = $4, closed_by = $2, closed_at = NOW(), close_reason = $3 WHERE id = $1`,
        [id, user.id, why, status],
      );
      await this.notifyStaff(m, a.staff_id, status === 'REJECTED' ? 'Advance not approved' : 'Advance cancelled', `Your advance request of ₹${Number(a.amount).toLocaleString('en-IN')}: ${why}`, 'ADVANCE_CLOSED', { advance_id: id });
      return { id, status };
    });
  }

  /**
   * Records that the money went out, and from that moment what is owed back: one
   * recovery row per instalment, the first on this month's payroll. Equal parts,
   * with any odd paise on the first.
   */
  async payAdvance(user: Actor, id: string, body: { mode?: string; reference?: string }) {
    const mode = String(body.mode ?? '').toUpperCase();
    if (!['BANK', 'UPI', 'CASH'].includes(mode)) throw new BadRequestException('mode must be BANK, UPI or CASH.');
    const reference = String(body.reference ?? '').trim();
    if (mode !== 'CASH' && reference.length < 4) throw new BadRequestException('Give the UTR or transaction reference.');
    return this.dataSource.transaction(async (m) => {
      const a = await this.advanceFor(m, id);
      if (a.status !== 'APPROVED') throw new BadRequestException(`This advance is ${a.status.toLowerCase()}; approve it before paying.`);
      await m.query(
        `UPDATE pay_adjustments SET status = 'PAID', paid_by = $2, paid_at = NOW(), payout_mode = $3, payout_ref = $4 WHERE id = $1`,
        [id, user.id, mode, reference || null],
      );
      const amount = Number(a.amount);
      const count = a.instalments && a.instalments > 0 ? a.instalments : 1;
      const each = Math.floor((amount / count) * 100) / 100;
      const first = round2(amount - each * (count - 1));
      // Earned wages come back from the month they were earned in.
      const start = a.target_month && a.target_year ? { month: a.target_month, year: a.target_year } : istMonth();
      for (let i = 0; i < count; i++) {
        const when = start.year * 12 + (start.month - 1) + i;
        await m.query(
          `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, parent_id, target_month, target_year, cap_exempt, created_by)
           VALUES ($1, $2, 'ADVANCE_RECOVERY', 'PENDING', $3, $4, $5, $6, $7, $8)`,
          [a.staff_id, i === 0 ? first : each,
            count > 1 ? `Advance recovery ${i + 1} of ${count}: ${a.reason}` : `Advance recovery: ${a.reason}`,
            id, (when % 12) + 1, Math.floor(when / 12), a.cap_exempt, user.id],
        );
      }
      await this.notifyStaff(m, a.staff_id, 'Advance paid', `₹${amount.toLocaleString('en-IN')} advance paid${reference ? ` (ref ${reference})` : ''}. It will be recovered from your salary${count > 1 ? ` over ${count} months` : ''}.`, 'ADVANCE_PAID', { advance_id: id });
      this.logger.log(`[ADVANCE] ₹${amount} paid to staff ${a.staff_id}, ${mode}, by ${user.id}`);
      return { id, status: 'PAID', instalments: count };
    });
  }

  /** Writes off what is left of a paid advance. The loss shows on the P&L. */
  async writeOffAdvance(user: Actor, id: string, reason?: string) {
    const why = String(reason ?? '').trim();
    if (why.length < 5) throw new BadRequestException('Say why it is being written off (at least 5 characters).');
    return this.dataSource.transaction(async (m) => {
      const a = await this.advanceFor(m, id);
      if (a.status !== 'PAID') throw new BadRequestException(`This advance is ${a.status.toLowerCase()}; only a paid one can be written off.`);
      const [left] = await m.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS n FROM pay_adjustments
          WHERE parent_id = $1 AND kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'`,
        [id],
      ) as { n: string }[];
      const amount = Number(left?.n ?? 0);
      if (!(amount > 0)) throw new BadRequestException('Nothing is left to recover on this advance.');
      await m.query(
        `UPDATE pay_adjustments SET status = 'WRITTEN_OFF', closed_by = $2, closed_at = NOW(), close_reason = $3
          WHERE parent_id = $1 AND kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'`,
        [id, user.id, why],
      );
      await m.query(`UPDATE pay_adjustments SET closed_by = $2, closed_at = NOW(), close_reason = $3 WHERE id = $1`, [id, user.id, why]);
      this.logger.log(`[ADVANCE] ₹${amount} written off on ${id} by ${user.id}`);
      return { id, written_off: round2(amount) };
    });
  }

  /** Staff to pick from: name, code or mobile, with their houses. An RM finds only their own. */
  async searchStaff(user: Actor, q: { search?: string }) {
    const term = String(q.search ?? '').trim();
    const mine = user.role === 'RM';
    const rows = await this.sql<{ id: string; full_name: string; staff_code: string; series: string | null; placements: unknown }[]>(
      `SELECT sa.id, sa.full_name, sa.staff_code, sa.series::text AS series,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object('id', p.id, 'client_name', fc.customer_name, 'status', p.status) ORDER BY p.created_at DESC)
                  FROM placements p LEFT JOIN finance_customers fc ON fc.id = p.client_id
                 WHERE p.staff_id = sa.id AND p.status IN ('CONFIRMED','TRIAL')
              ), '[]'::jsonb) AS placements
         FROM staff_applicants sa
        WHERE EXISTS (SELECT 1 FROM placements p WHERE p.staff_id = sa.id)
          AND ($1 = '' OR sa.full_name ILIKE '%' || $1 || '%' OR sa.staff_code ILIKE '%' || $1 || '%' OR sa.mobile ILIKE '%' || $1 || '%')
          AND (NOT $2::boolean OR sa.assigned_rm_id = $3::uuid
               OR EXISTS (SELECT 1 FROM placements p WHERE p.staff_id = sa.id AND p.rm_id = $3::uuid))
        ORDER BY sa.full_name
        LIMIT 50`,
      term, mine, user.id,
    );
    return { items: rows };
  }

  /** Advances with what has been recovered and what is left. An RM sees those of their own staff. */
  async listAdvances(q: { status?: string; staff_id?: string }, staffId?: string, user?: Actor) {
    const rmId = user?.role === 'RM' ? user.id : null;
    const rows = await this.sql<Record<string, unknown>[]>(
      `SELECT a.id, a.staff_id, sa.full_name AS staff_name, sa.staff_code, a.amount::float AS amount, a.status, a.reason,
              a.instalments, a.cap_exempt, a.payout_mode, a.payout_ref, a.approved_at, a.paid_at, a.closed_at, a.close_reason,
              a.created_at, u.full_name AS requested_by_name,
              COALESCE(rec.recovered, 0)::float AS recovered,
              COALESCE(rec.left_to_recover, 0)::float AS left_to_recover,
              COALESCE(rec.written_off, 0)::float AS written_off
         FROM pay_adjustments a
         JOIN staff_applicants sa ON sa.id = a.staff_id
         LEFT JOIN users u ON u.id = a.created_by
         LEFT JOIN LATERAL (
           SELECT SUM(r.amount) FILTER (WHERE r.status = 'APPLIED') AS recovered,
                  SUM(r.amount) FILTER (WHERE r.status = 'PENDING') AS left_to_recover,
                  SUM(r.amount) FILTER (WHERE r.status = 'WRITTEN_OFF') AS written_off
             FROM pay_adjustments r WHERE r.parent_id = a.id AND r.kind = 'ADVANCE_RECOVERY'
         ) rec ON true
        WHERE a.kind = 'ADVANCE'
          AND ($1::text IS NULL OR a.status = $1)
          AND ($2::uuid IS NULL OR a.staff_id = $2::uuid)
          AND ($3::uuid IS NULL OR sa.assigned_rm_id = $3::uuid
               OR EXISTS (SELECT 1 FROM placements p WHERE p.staff_id = a.staff_id AND p.rm_id = $3::uuid))
        ORDER BY a.created_at DESC
        LIMIT 500`,
      q.status ? q.status.toUpperCase() : null, staffId ?? q.staff_id ?? null, rmId,
    );
    return { items: rows };
  }

  /** The staff app's view: my advances, and the most I can ask for today. */
  async myAdvances(user: Actor) {
    const staff = await this.staffFor(user.id);
    const { items } = await this.listAdvances({}, staff.id);
    const settings = await readPayLedgerSettings(this.dataSource);
    const earnings = await this.monthlyEarnings(staff.id);
    const open = await this.openAdvance(staff.id);
    return {
      items,
      balance: round2(open.toRecover),
      can_request: !(open.requested > 0 || open.toRecover > 0) && earnings > 0,
      max_amount: round2(earnings * (settings.advanceCapPct / 100)),
    };
  }

  // ── Partial salary slip ────────────────────────────────────────────────

  /**
   * What a staff member earned for some days of a month, across every house,
   * worked out by the same preview payroll itself uses, so the month-end figure
   * for those days cannot differ. A statement only: nothing is written, and money
   * paid against it is an advance of earned wages.
   */
  async partialSlip(user: Actor, staffId: string, q: { from?: string; to?: string }, internal = false) {
    if (!internal && user.role !== 'STAFF') await this.assertCanSee(user, staffId);
    const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const to = String(q.to ?? today);
    const from = String(q.from ?? `${to.slice(0, 7)}-01`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw new BadRequestException('from and to must be dates (YYYY-MM-DD).');
    }
    if (from > to) throw new BadRequestException('from must not be after to.');
    if (from.slice(0, 7) !== to.slice(0, 7)) throw new BadRequestException('A partial slip covers days within one month.');
    if (to > today) throw new BadRequestException('A partial slip covers days already worked.');
    const year = Number(from.slice(0, 4));
    const month = Number(from.slice(5, 7));

    const [staff] = await this.sql<{ full_name: string; staff_code: string; series: string | null }[]>(
      `SELECT full_name, staff_code, series::text AS series FROM staff_applicants WHERE id = $1::uuid`, staffId,
    );
    if (!staff) throw new NotFoundException('Staff member not found.');
    const placements = await this.sql<{ id: string; customer_name: string | null }[]>(
      `SELECT p.id, fc.customer_name
         FROM placements p LEFT JOIN finance_customers fc ON fc.id = p.client_id
        WHERE p.staff_id = $1::uuid
        ORDER BY p.created_at`,
      staffId,
    );

    const lines: { client_name: string | null; worked: string; gross: number; esic: number; pf: number; net: number }[] = [];
    const problems: string[] = [];
    for (const p of placements) {
      let preview: Awaited<ReturnType<PayrollService['previewAttendancePayroll']>>;
      try {
        preview = await this.payroll.previewAttendancePayroll(p.id, month, year, { from, to });
      } catch (e) {
        problems.push(`${p.customer_name ?? 'A client'}: ${(e as Error).message}`);
        continue;
      }
      const worked = preview.rate_basis === 'PER_DUTY'
        ? Number(preview.duties ?? 0)
        : preview.rate_basis === 'HOURLY' ? Number(preview.hours_worked ?? 0) : Number(preview.billable_days ?? 0);
      if (!(worked > 0)) continue;
      const c = preview.calculation;
      lines.push({
        client_name: p.customer_name,
        worked: preview.rate_basis === 'PER_DUTY'
          ? `${worked} ${worked === 1 ? 'duty' : 'duties'}`
          : preview.rate_basis === 'HOURLY' ? `${worked} hours` : `${worked} of ${preview.days_in_month} days`,
        gross: round2(preview.prorated_gross),
        esic: round2(c.esicEmployee),
        pf: round2(c.pfEmployee),
        net: round2(c.netSalary),
      });
    }
    const add = (k: 'gross' | 'esic' | 'pf' | 'net') => round2(lines.reduce((s, l) => s + l[k], 0));
    const net = add('net');

    const [paidEarly] = await this.sql<{ n: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text AS n FROM pay_adjustments
        WHERE staff_id = $1::uuid AND kind = 'ADVANCE' AND cap_exempt
          AND status IN ('PENDING','APPROVED','PAID') AND target_month = $2 AND target_year = $3`,
      staffId, month, year,
    );
    const alreadyPaid = round2(Number(paidEarly?.n ?? 0));
    const open = await this.openAdvance(staffId);

    return {
      partial: true,
      staff: { id: staffId, name: staff.full_name, code: staff.staff_code, designation: designationFor(staff.series) },
      month, year, from, to,
      period_label: formatPeriod({ from, to }),
      lines,
      gross_salary: add('gross'),
      esic_employee: add('esic'),
      pf_employee: add('pf'),
      net_salary: net,
      already_paid_early: alreadyPaid,
      payable_now: Math.max(0, round2(net - alreadyPaid)),
      advance_balance: round2(open.toRecover),
      problems,
    };
  }

  async ownPartialSlip(user: Actor, q: { from?: string; to?: string }) {
    const staff = await this.staffFor(user.id);
    return this.partialSlip(user, staff.id, q);
  }

  /** The printable slip. */
  async partialSlipHtml(user: Actor, staffId: string, q: { from?: string; to?: string }) {
    const s = await this.partialSlip(user, staffId, q);
    const supplier = await readSupplierSettings(this.dataSource);
    const fmt = (n: number) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
    const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
    const rows = s.lines.map((l) => `
      <tr><td>${esc(l.client_name ?? '—')}</td><td>${esc(l.worked)}</td><td class="r">${fmt(l.gross)}</td>
          <td class="r">${l.esic ? fmt(l.esic) : '—'}</td><td class="r">${l.pf ? fmt(l.pf) : '—'}</td><td class="r">${fmt(l.net)}</td></tr>`).join('');
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Partial salary slip — ${esc(s.staff.name)} (${esc(s.period_label)})</title>
<style>
  *{box-sizing:border-box}
  @page{size:A4;margin:12mm}
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#0f172a;font-size:13px;margin:0;padding:24px;
       -webkit-print-color-adjust:exact;print-color-adjust:exact}
  @media print{body{padding:0}.slip{border:0;padding:0}}
  .slip{max-width:760px;margin:0 auto;border:1px solid #cbd5e1;border-radius:8px;padding:20px}
  .head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:10px;margin-bottom:12px}
  .co{font-weight:700;font-size:16px}
  .ttl{font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#334155;text-align:right}
  .tag{display:inline-block;margin-top:4px;padding:2px 8px;border:1px solid #b45309;border-radius:4px;color:#b45309;font-size:11px;font-weight:700}
  .muted{color:#64748b;font-size:12px}
  table{width:100%;border-collapse:collapse;margin-top:10px}
  th,td{border:1px solid #e2e8f0;padding:6px 8px;text-align:left}
  th{background:#f1f5f9;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
  .r{text-align:right}
  .tot td{font-weight:700;background:#f8fafc}
  .net{margin-top:12px;text-align:right;font-size:15px}
  .note{margin-top:12px;padding:8px 10px;background:#fffbeb;border-left:3px solid #b45309;font-size:12px}
  .foot{display:flex;justify-content:space-between;margin-top:16px;color:#64748b;font-size:11px}
</style></head><body>
<section class="slip">
  <div class="head">
    <div><div class="co">${esc(supplier.legalName)}</div>${supplier.address ? `<div class="muted">${esc(supplier.address)}</div>` : ''}</div>
    <div class="ttl">Salary slip<br><span class="tag">PARTIAL — ${esc(s.period_label)}</span></div>
  </div>
  <div><strong>${esc(s.staff.name)}</strong> (${esc(s.staff.code)}) · ${esc(s.staff.designation)}</div>
  <table>
    <tr><th>Worked at</th><th>Worked</th><th class="r">Earned ₹</th><th class="r">ESIC ₹</th><th class="r">PF ₹</th><th class="r">Net ₹</th></tr>
    ${rows || '<tr><td colspan="6">No days recorded in this period.</td></tr>'}
    <tr class="tot"><td colspan="2">Total</td><td class="r">${fmt(s.gross_salary)}</td><td class="r">${fmt(s.esic_employee)}</td><td class="r">${fmt(s.pf_employee)}</td><td class="r">${fmt(s.net_salary)}</td></tr>
  </table>
  ${s.already_paid_early > 0 ? `<div class="muted" style="margin-top:8px">Already paid early this month: ₹${fmt(s.already_paid_early)}</div>` : ''}
  ${s.advance_balance > 0 ? `<div class="muted" style="margin-top:4px">Advance still being recovered: ₹${fmt(s.advance_balance)}</div>` : ''}
  <div class="net">Net for these days <strong>₹${fmt(s.net_salary)}</strong></div>
  <div class="note">This is a statement of the days above, not a payment. The month's final slip is the settled figure.</div>
  <div class="foot"><span>Generated ${esc(new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))}</span><span>Computer-generated — no signature required</span></div>
</section>
</body></html>`;
  }

  async ownPartialSlipHtml(user: Actor, q: { from?: string; to?: string }) {
    const staff = await this.staffFor(user.id);
    return this.partialSlipHtml(user, staff.id, q);
  }

  private async notifyStaff(
    m: { query: (q: string, p?: unknown[]) => Promise<unknown> },
    staffId: string, title: string, body: string, template: string, payload: Record<string, unknown>,
  ) {
    const [s] = await m.query(`SELECT user_id FROM staff_applicants WHERE id = $1`, [staffId]) as { user_id: string | null }[];
    if (!s?.user_id) return;
    await this.prisma.notification
      .create({ data: { userId: s.user_id, title, body, template, payload: payload as Prisma.InputJsonValue, channel: 'IN_APP', status: 'SENT', sentAt: new Date() } })
      .catch((e: Error) => this.logger.warn(`notify ${template}: ${e.message}`));
  }
}
