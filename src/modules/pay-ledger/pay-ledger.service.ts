import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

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

/**
 * The field-staff pay ledger: every rupee outside the base salary for
 * attendance. Slip, payout, exit settlement and P&L all read these rows, so
 * they cannot disagree. Balances are always worked out from the rows and never
 * stored, so there is nothing to drift.
 */
@Injectable()
export class PayLedgerService {
  constructor(private readonly prisma: PrismaService) {}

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
      Math.round(rows.filter(test).reduce((s, r) => s + Number(r.amount), 0) * 100) / 100;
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
}
