import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PrismaService } from '../../prisma/prisma.service';
import { syncPayrollLedger } from '../../common/finance/pay-ledger';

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

  constructor(private readonly prisma: PrismaService, private readonly dataSource: DataSource) {}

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
}
