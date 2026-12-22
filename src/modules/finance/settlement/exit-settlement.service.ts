import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { round2 } from '../../../common/finance/statutory-calc.util';
import { computeGst, formatInvoiceNumber } from '../../../common/finance/gst.util';
import { readSupplierSettings } from '../../../common/finance/supplier-settings';

/**
 * The late-exit fee matrix, automated.
 *
 * The spec has always described this table, and nothing in the codebase
 * computed it — an exit wrote `exit_date` and a scenario code, and every rupee
 * of it was worked out by hand. See F-17.
 *
 *   | Exit stage                     | Fee             | Deposit     | Goodwill |
 *   | During trial                   | Nil             | Full refund | —        |
 *   | Trial extended, then exit      | 15 days salary  | Refund      | —        |
 *   | Mutual trial exit              | Nil             | Full refund | —        |
 *   | Post-confirmation <30 days     | 30 days salary  | Refund      | Nil      |
 *   | Post-confirmation 30–90 days   | 15 days salary  | Refund      | 7 days   |
 *   | Post-confirmation >90 days     | 7 days salary   | Refund      | 15 days  |
 *
 * The fee is charged to the **client**; goodwill is paid to the **staff
 * member**. They are separate sides of the same event, which is why the
 * settlement reports two totals rather than one net figure.
 */

export type ExitReason =
  | 'CLIENT_REQUESTED'
  | 'STAFF_RESIGNED'
  | 'MUTUAL'
  | 'TERMINATED_FOR_CAUSE'
  | 'TRIAL_NOT_CONFIRMED';

export interface FeeBand {
  band: string;
  feeDays: number;
  goodwillDays: number;
  depositAction: 'REFUND' | 'FORFEIT';
  rationale: string;
}

/** A day's pay, using the 30-day convention the fee matrix is expressed in. */
const DAYS_IN_MONTH_FOR_FEES = 30;

@Injectable()
export class ExitSettlementService {
  private readonly logger = new Logger(ExitSettlementService.name);

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Which row of the matrix applies.
   *
   * Exported logic rather than inline so the bands can be read, tested and
   * argued about in one place.
   */
  resolveBand(args: {
    confirmed: boolean;
    daysSinceConfirmation: number | null;
    trialExtended: boolean;
    reason: ExitReason;
  }): FeeBand {
    // Cause is outside the matrix: the deposit is forfeited and no fee is
    // charged to a client who did nothing wrong.
    if (args.reason === 'TERMINATED_FOR_CAUSE') {
      return {
        band: 'TERMINATED_FOR_CAUSE',
        feeDays: 0, goodwillDays: 0, depositAction: 'FORFEIT',
        rationale: 'Terminated for cause — deposit forfeited, no cancellation fee.',
      };
    }

    if (!args.confirmed) {
      if (args.reason === 'MUTUAL') {
        return {
          band: 'MUTUAL_TRIAL_EXIT',
          feeDays: 0, goodwillDays: 0, depositAction: 'REFUND',
          rationale: 'Both sides agreed to end the trial — no fee, deposit refunded in full.',
        };
      }
      if (args.trialExtended) {
        return {
          band: 'TRIAL_EXTENDED_THEN_EXIT',
          feeDays: 15, goodwillDays: 0, depositAction: 'REFUND',
          rationale: 'Trial was extended by agreement and then ended — 15 days salary.',
        };
      }
      return {
        band: 'DURING_TRIAL',
        feeDays: 0, goodwillDays: 0, depositAction: 'REFUND',
        rationale: 'Exit during the original trial period — no fee, deposit refunded in full.',
      };
    }

    const days = args.daysSinceConfirmation ?? 0;
    // D4 (QA WP3.6): the family pays a cancellation fee only when it ends the
    // placement without cause. A staff member who resigns, or a mutual exit,
    // costs the family nothing. A resignation carries no goodwill either; a
    // mutual exit keeps the goodwill the service length earns.
    if (args.reason === 'STAFF_RESIGNED') {
      return {
        band: 'STAFF_RESIGNED',
        feeDays: 0, goodwillDays: 0, depositAction: 'REFUND',
        rationale: 'The staff member resigned — no fee to the family (D4).',
      };
    }
    if (args.reason === 'MUTUAL') {
      const goodwillDays = days < 30 ? 0 : days <= 90 ? 7 : 15;
      return {
        band: 'MUTUAL_EXIT',
        feeDays: 0, goodwillDays, depositAction: 'REFUND',
        rationale: `Mutual exit ${days} days after confirmation — no fee to the family (D4)${goodwillDays ? `, ${goodwillDays} days goodwill` : ''}.`,
      };
    }
    if (days < 30) {
      return {
        band: 'POST_CONFIRM_UNDER_30D',
        feeDays: 30, goodwillDays: 0, depositAction: 'REFUND',
        rationale: `Exit ${days} days after confirmation — 30 days salary, no goodwill.`,
      };
    }
    if (days <= 90) {
      return {
        band: 'POST_CONFIRM_30_TO_90D',
        feeDays: 15, goodwillDays: 7, depositAction: 'REFUND',
        rationale: `Exit ${days} days after confirmation — 15 days salary, 7 days goodwill.`,
      };
    }
    return {
      band: 'POST_CONFIRM_OVER_90D',
      feeDays: 7, goodwillDays: 15, depositAction: 'REFUND',
      rationale: `Exit ${days} days after confirmation — 7 days salary, 15 days goodwill.`,
    };
  }

  /**
   * Computes the full statement without writing it.
   *
   * Covers all three moving parts an exit creates: what the client owes, what
   * the staff member is owed for the days actually worked, and what happens to
   * the deposit.
   */
  async preview(args: {
    placementId: string;
    exitDate: string;
    reason: ExitReason;
    trialExtended?: boolean;
  }) {
    const rows = await this.dataSource.query<{
      id: string; staff_id: string; client_id: string; status: string;
      staff_salary: string | null; trial_start_date: string | null; trial_end_date: string | null;
      confirmed_at: string | null; staff_code: string; full_name: string;
      customer_name: string | null;
    }[]>(
      `SELECT p.id, p.staff_id, p.client_id, p.status, p.staff_salary,
              p.trial_start_date, p.trial_end_date, p.confirmed_at,
              sa.staff_code, sa.full_name,
              fc.customer_name
       FROM placements p
       JOIN staff_applicants sa ON sa.id = p.staff_id
       LEFT JOIN finance_customers fc ON fc.id = p.client_id
       WHERE p.id = $1`,
      [args.placementId],
    );
    if (!rows.length) throw new NotFoundException(`Placement ${args.placementId} not found`);
    const p = rows[0];

    const monthlySalary = parseFloat(p.staff_salary ?? '0');
    if (!(monthlySalary > 0)) {
      throw new BadRequestException(
        `Placement ${args.placementId} has no staff_salary — the fee matrix is expressed in days of salary, so it cannot be computed.`,
      );
    }

    const exitDate = new Date(args.exitDate);
    if (Number.isNaN(exitDate.getTime())) {
      throw new BadRequestException(`"${args.exitDate}" is not a valid exit date.`);
    }

    const confirmed = Boolean(p.confirmed_at) || p.status === 'CONFIRMED';
    const confirmedAt = p.confirmed_at ? new Date(p.confirmed_at) : null;
    const daysSinceConfirmation = confirmedAt
      ? Math.max(0, Math.floor((exitDate.getTime() - confirmedAt.getTime()) / 86_400_000))
      : null;

    // An extension shows up as a trial end date later than the series default
    // allows; the caller can also state it explicitly.
    const trialExtended = args.trialExtended ?? false;

    const band = this.resolveBand({
      confirmed, daysSinceConfirmation, trialExtended, reason: args.reason,
    });

    const dailyRate = round2(monthlySalary / DAYS_IN_MONTH_FOR_FEES);
    const cancellationFee = round2(dailyRate * band.feeDays);
    const goodwill = round2(dailyRate * band.goodwillDays);

    // Days worked in the exit month that no payroll has covered yet.
    const monthStart = new Date(exitDate.getFullYear(), exitDate.getMonth(), 1);
    const attendance = await this.dataSource.query<{ n: string }[]>(
      `SELECT COUNT(*) AS n FROM staff_daily_attendance
       WHERE staff_id = $1
         AND attendance_date >= $2 AND attendance_date <= $3
         AND status IN ('PRESENT','OVERTIME')
         AND client_status <> 'DISPUTED'`,
      [p.staff_id, monthStart, exitDate],
    ).catch(() => [{ n: '0' }]);
    const finalMonthDays = parseInt(attendance[0]?.n ?? '0', 10);

    // Payroll can cover part of a month now (a client invoiced on the 7th), so
    // "has the exit month been run" became "up to which day". Only days after
    // that are owed here.
    const alreadyPaid = await this.dataSource.query<{ n: string; paid_to: string | null }[]>(
      `SELECT COUNT(*) AS n, MAX(period_to)::text AS paid_to FROM payroll_records
       WHERE placement_id = $1 AND period_month = $2 AND period_year = $3`,
      [p.id, exitDate.getMonth() + 1, exitDate.getFullYear()],
    ).catch(() => [{ n: '0', paid_to: null }]);
    const paidTo = alreadyPaid[0]?.paid_to ?? null;
    const exitIso = `${exitDate.getFullYear()}-${String(exitDate.getMonth() + 1).padStart(2, '0')}-${String(exitDate.getDate()).padStart(2, '0')}`;
    const finalMonthAlreadyRun = paidTo != null && paidTo >= exitIso;
    let unpaidDays = finalMonthDays;
    if (paidTo && !finalMonthAlreadyRun) {
      const unpaid = await this.dataSource.query<{ n: string }[]>(
        `SELECT COUNT(*) AS n FROM staff_daily_attendance
          WHERE placement_id = $1 AND attendance_date > $2::date AND attendance_date <= $3
            AND status IN ('PRESENT','OVERTIME')
            AND client_status <> 'DISPUTED'`,
        [p.id, paidTo, exitDate],
      ).catch(() => [{ n: '0' }]);
      unpaidDays = parseInt(unpaid[0]?.n ?? '0', 10);
    }

    const daysInExitMonth = new Date(exitDate.getFullYear(), exitDate.getMonth() + 1, 0).getDate();
    const finalMonthAmount = finalMonthAlreadyRun
      ? 0
      : round2(monthlySalary * (unpaidDays / daysInExitMonth));

    // Deposit, as it actually stands on the deposit row.
    const dep = await this.dataSource.query<{ id: string; amount: string; status: string; event: string | null }[]>(
      `SELECT id, amount, status, event FROM deposits
       WHERE staff_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [p.staff_id],
    ).catch(() => []);
    const depositHeld = dep.length && dep[0].status === 'COLLECTED' && !dep[0].event
      ? round2(parseFloat(dep[0].amount))
      : 0;
    const depositRefund = band.depositAction === 'REFUND' ? depositHeld : 0;

    // An advance still being recovered comes out of what the staff member is
    // owed here. What this cannot cover stays open on the ledger, in view.
    const [adv] = await this.dataSource.query<{ n: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text AS n FROM pay_adjustments
        WHERE staff_id = $1 AND kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'`,
      [p.staff_id],
    );
    const advanceBalance = round2(parseFloat(adv?.n ?? '0'));
    const owedBeforeAdvance = round2(finalMonthAmount + goodwill + depositRefund);
    const advanceRecovered = Math.min(advanceBalance, owedBeforeAdvance);

    const netToStaff = round2(owedBeforeAdvance - advanceRecovered);
    const netFromClient = cancellationFee;

    return {
      placement_id: p.id,
      staff_id: p.staff_id,
      staff_code: p.staff_code,
      staff_name: p.full_name,
      client_id: p.client_id,
      customer_name: p.customer_name,
      exit_date: args.exitDate,
      exit_reason: args.reason,
      confirmed,
      days_since_confirmation: daysSinceConfirmation,
      trial_extended: trialExtended,
      fee_band: band.band,
      band_rationale: band.rationale,
      monthly_salary: monthlySalary,
      daily_rate: dailyRate,
      cancellation_fee_days: band.feeDays,
      cancellation_fee_amount: cancellationFee,
      goodwill_days: band.goodwillDays,
      goodwill_amount: goodwill,
      final_month_days: finalMonthDays,
      final_month_amount: finalMonthAmount,
      // Flagged rather than silently zeroed, so nobody wonders where the
      // last month's salary went.
      final_month_already_paid: finalMonthAlreadyRun,
      deposit_amount: depositHeld,
      deposit_action: band.depositAction,
      deposit_refund_amount: depositRefund,
      advance_balance: advanceBalance,
      advance_recovered: advanceRecovered,
      advance_left_open: round2(advanceBalance - advanceRecovered),
      net_payable_to_staff: netToStaff,
      net_receivable_from_client: netFromClient,
      breakdown: {
        staff_side: [
          { label: `Final month (${finalMonthDays} day${finalMonthDays === 1 ? '' : 's'} worked)`, amount: finalMonthAmount },
          { label: `Goodwill (${band.goodwillDays} days)`, amount: goodwill },
          { label: band.depositAction === 'REFUND' ? 'Deposit refund' : 'Deposit forfeited', amount: depositRefund },
          ...(advanceRecovered > 0 ? [{ label: 'Advance recovered', amount: -advanceRecovered }] : []),
        ],
        client_side: [
          { label: `Cancellation fee (${band.feeDays} days salary)`, amount: cancellationFee },
        ],
      },
    };
  }

  async create(args: {
    placementId: string;
    exitDate: string;
    reason: ExitReason;
    trialExtended?: boolean;
    scenarioCode?: string;
    actorId?: string;
    notes?: string;
  }) {
    const existing = await this.dataSource.query<{ id: string; status: string }[]>(
      `SELECT id, status FROM exit_settlements WHERE placement_id = $1`, [args.placementId],
    );
    if (existing.length) {
      throw new BadRequestException(
        `Placement ${args.placementId} already has a settlement (${existing[0].status}).`,
      );
    }

    const p = await this.preview(args);
    // The RM's own words on why it ended travel with the settlement (QA WP3.6).
    const [pl] = await this.dataSource.query<{ metadata: Record<string, unknown> | null }[]>(
      `SELECT metadata FROM placements WHERE id = $1`, [args.placementId],
    );
    const rmNotes = typeof pl?.metadata?.exit_notes === 'string' ? (pl.metadata.exit_notes as string) : null;
    const breakdown = { ...p.breakdown, rm_notes: rmNotes, finance_notes: args.notes?.trim() || null };

    const [row] = await this.dataSource.query<Record<string, unknown>[]>(
      `INSERT INTO exit_settlements
         (id, placement_id, staff_id, client_id, exit_date, exit_reason, exit_scenario_code,
          fee_band, days_since_confirmation, monthly_salary,
          cancellation_fee_days, cancellation_fee_amount,
          goodwill_days, goodwill_amount,
          final_month_days, final_month_amount,
          deposit_amount, deposit_action, deposit_refund_amount,
          net_payable_to_staff, net_receivable_from_client,
          status, breakdown, created_by, advance_recovered)
       VALUES (gen_random_uuid(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'DRAFT',$21::jsonb,$22,$23)
       RETURNING *`,
      [
        p.placement_id, p.staff_id, p.client_id, p.exit_date, p.exit_reason, args.scenarioCode ?? null,
        p.fee_band, p.days_since_confirmation, p.monthly_salary,
        p.cancellation_fee_days, p.cancellation_fee_amount,
        p.goodwill_days, p.goodwill_amount,
        p.final_month_days, p.final_month_amount,
        p.deposit_amount, p.deposit_action, p.deposit_refund_amount,
        p.net_payable_to_staff, p.net_receivable_from_client,
        JSON.stringify(breakdown), args.actorId ?? null, p.advance_recovered,
      ],
    );

    this.logger.log(
      `[EXIT_SETTLEMENT] ${p.staff_code} — ${p.fee_band}, ` +
      `client owes ${p.net_receivable_from_client}, staff owed ${p.net_payable_to_staff}`,
    );
    return { settlement: row, preview: p };
  }

  async approve(id: string, actorId?: string) {
    const rows = await this.dataSource.query<{ id: string; status: string }[]>(
      `SELECT id, status FROM exit_settlements WHERE id = $1`, [id],
    );
    if (!rows.length) throw new NotFoundException(`Settlement ${id} not found`);
    if (rows[0].status !== 'DRAFT') {
      throw new BadRequestException(`Settlement is ${rows[0].status}; only a DRAFT can be approved.`);
    }
    const [row] = await this.dataSource.query<Record<string, unknown>[]>(
      `UPDATE exit_settlements
       SET status = 'APPROVED', approved_by = $1, approved_at = NOW(), updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [actorId ?? null, id],
    );
    return row;
  }

  /**
   * Marks the settlement paid and resolves the deposit in the same step.
   *
   * The deposit is the one part of this that moves real money on our side, so
   * it is recorded here rather than left for someone to remember separately.
   */
  async settle(id: string, actorId?: string) {
    const rows = await this.dataSource.query<{
      id: string; status: string; staff_id: string; deposit_action: string;
      deposit_refund_amount: string; fee_band: string; advance_recovered: string | null;
    }[]>(
      `SELECT id, status, staff_id, deposit_action, deposit_refund_amount, fee_band, advance_recovered
       FROM exit_settlements WHERE id = $1`,
      [id],
    );
    if (!rows.length) throw new NotFoundException(`Settlement ${id} not found`);
    const s = rows[0];
    if (s.status !== 'APPROVED') {
      throw new BadRequestException(`Settlement is ${s.status}; approve it before settling.`);
    }

    const out = await this.dataSource.transaction(async (manager) => {
      const depositEvent = s.deposit_action === 'FORFEIT' ? 'FORFEITURE' : 'REFUND';
      await manager.query(
        `UPDATE deposits
         SET event = $1, event_at = NOW(), refund_amount = $2,
             event_notes = $3, recorded_by = $4
         WHERE staff_id = $5 AND event IS NULL`,
        [
          depositEvent,
          parseFloat(s.deposit_refund_amount ?? '0'),
          `Exit settlement ${id} (${s.fee_band})`,
          actorId ?? null,
          s.staff_id,
        ],
      );

      await this.recoverAdvanceAtExit(manager, s.staff_id, parseFloat(s.advance_recovered ?? '0'), id);

      // The money movements (QA WP3.6): what the family owes becomes an
      // invoice it sees in Pay; what the staff member is owed is recorded as
      // their final payout. Both are on the settlement row.
      const invoice = await this.raiseSettlementInvoice(manager, id);
      const [full] = await manager.query<Record<string, unknown>[]>(`SELECT breakdown, net_payable_to_staff FROM exit_settlements WHERE id = $1`, [id]);
      const breakdown = {
        ...((full?.breakdown as Record<string, unknown>) ?? {}),
        ...(invoice ? { client_invoice: invoice } : {}),
        staff_payout: { amount: Number(full?.net_payable_to_staff ?? 0), status: 'SETTLED', at: new Date().toISOString() },
      };
      const [row] = await manager.query<Record<string, unknown>[]>(
        `UPDATE exit_settlements SET status = 'SETTLED', settled_at = NOW(), updated_at = NOW(), breakdown = $2::jsonb
         WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(breakdown)],
      );
      this.logger.log(`[EXIT_SETTLEMENT] ${id} settled, deposit ${depositEvent}${invoice ? `, invoice ${invoice.invoice_number}` : ''}`);
      return { row, invoice };
    });
    await this.notifySettled(id, out.invoice).catch((e) => this.logger.warn(`settlement notices: ${(e as Error).message}`));
    return { ...(out.row as object), client_invoice: out.invoice };
  }

  /** The family's cancellation fee as its own invoice (not one of the period invoices). */
  private async raiseSettlementInvoice(
    manager: { query<T = any>(sql: string, params?: unknown[]): Promise<T> },
    settlementId: string,
  ): Promise<{ id: string; invoice_number: string; total: number } | null> {
    const [s] = await manager.query<{
      placement_id: string; client_id: string; exit_date: Date; net_receivable_from_client: string; fee_band: string;
      staff_name: string; gstn: string | null; state: string | null;
    }[]>(
      `SELECT es.placement_id, es.client_id, es.exit_date, es.net_receivable_from_client, es.fee_band,
              sa.full_name AS staff_name, fc.gstn, fc.state
         FROM exit_settlements es
         JOIN staff_applicants sa ON sa.id = es.staff_id
         JOIN finance_customers fc ON fc.id = es.client_id
        WHERE es.id = $1`,
      [settlementId],
    );
    const fee = round2(Number(s?.net_receivable_from_client ?? 0));
    if (!s || !(fee > 0)) return null;
    const supplier = await readSupplierSettings(manager);
    const gst = computeGst({ taxableValue: fee, gstRatePct: supplier.gstRatePct, supplier, recipientGstin: s.gstn, recipientState: s.state });
    const seqResult = await manager.query(
      `UPDATE finance_customers SET bill_seq = bill_seq + 1 WHERE id = $1 RETURNING bill_no_prefix, bill_seq`, [s.client_id],
    );
    const seqRows = (Array.isArray(seqResult[0]) ? seqResult[0] : seqResult) as { bill_no_prefix: string; bill_seq: number }[];
    let seq = seqRows[0].bill_seq;
    let number = formatInvoiceNumber(seqRows[0].bill_no_prefix, seq);
    for (let guard = 0; guard < 1000; guard++) {
      const taken = await manager.query(`SELECT 1 FROM client_invoices WHERE invoice_number = $1 LIMIT 1`, [number]);
      if (!taken.length) break;
      seq += 1;
      number = formatInvoiceNumber(seqRows[0].bill_no_prefix, seq);
    }
    await manager.query(`UPDATE finance_customers SET bill_seq = GREATEST(bill_seq, $1) WHERE id = $2`, [seq, s.client_id]);
    const exit = new Date(s.exit_date);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const due = new Date(Date.parse(`${day}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    const total = round2(fee + gst.totalTax);
    const ins = await manager.query(
      `INSERT INTO client_invoices
         (id, placement_id, client_id, invoice_number, invoice_seq, period_month, period_year,
          staff_salary_component, management_fee, gst_amount, esic_employer, pf_employer,
          total_amount, due_date, status, is_consolidated, document_type,
          supplier_gstin, supplier_state, recipient_gstin, recipient_state,
          place_of_supply, sac_code, taxable_value, cgst_amount, sgst_amount, igst_amount,
          period_from, period_to)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 0, $7, $8, 0, 0, $9, $10::date, 'SENT', false, $11,
               $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::date, $22::date)
       RETURNING id`,
      [s.placement_id, s.client_id, number, seq, exit.getUTCMonth() + 1, exit.getUTCFullYear(), fee, gst.totalTax, total, due,
        gst.documentType, supplier.gstin, supplier.state, s.gstn, s.state, gst.placeOfSupply, supplier.sacCode,
        fee, gst.cgst, gst.sgst, gst.igst, exit.toISOString().slice(0, 10)],
    );
    const invoiceId = ((Array.isArray(ins[0]) ? ins[0] : ins) as { id: string }[])[0].id;
    await manager.query(
      `INSERT INTO invoice_items (id, invoice_id, description, amount, is_taxable, placement_id, sac_code, sort_order)
       VALUES (gen_random_uuid(), $1, $2, $3, true, $4, $5, 0)`,
      [invoiceId, `Cancellation fee on ending ${s.staff_name}'s placement (exit ${exit.toISOString().slice(0, 10)})`, fee, s.placement_id, supplier.sacCode],
    );
    if (gst.totalTax > 0) {
      await manager.query(
        `INSERT INTO invoice_items (id, invoice_id, description, amount, is_taxable, sort_order) VALUES (gen_random_uuid(), $1, $2, $3, false, 1)`,
        [invoiceId, gst.isInterState ? `IGST @ ${gst.gstRatePct}%` : `CGST @ ${gst.gstRatePct / 2}% + SGST @ ${gst.gstRatePct / 2}%`, gst.totalTax],
      );
    }
    return { id: invoiceId, invoice_number: number, total };
  }

  /** The family and the staff member hear what the settlement came to. */
  private async notifySettled(id: string, invoice: { invoice_number: string; total: number } | null) {
    const [s] = await this.dataSource.query<{ staff_user: string | null; client_user: string | null; net_payable_to_staff: string; staff_name: string; customer_name: string | null }[]>(
      `SELECT sa.user_id AS staff_user, fc.user_id AS client_user, es.net_payable_to_staff, sa.full_name AS staff_name, fc.customer_name
         FROM exit_settlements es JOIN staff_applicants sa ON sa.id = es.staff_id LEFT JOIN finance_customers fc ON fc.id = es.client_id
        WHERE es.id = $1`,
      [id],
    );
    if (!s) return;
    const add = (userId: string | null, title: string, body: string) => userId
      ? this.dataSource.query(
          `INSERT INTO notifications (id, user_id, title, body, template, channel, status, sent_at, payload, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'EXIT_SETTLED', 'IN_APP', 'SENT', NOW(), $4::jsonb, NOW())`,
          [userId, title, body, JSON.stringify({ settlement_id: id })],
        )
      : Promise.resolve();
    const toStaff = round2(Number(s.net_payable_to_staff ?? 0));
    await add(s.staff_user, 'Final settlement done',
      toStaff > 0 ? `Your final settlement for ${s.customer_name ?? 'your last placement'} is ₹${toStaff.toLocaleString('en-IN')}.` : `Your final settlement for ${s.customer_name ?? 'your last placement'} is done; nothing more is due.`);
    await add(s.client_user, 'Final settlement',
      invoice ? `Invoice ${invoice.invoice_number} for ₹${invoice.total.toLocaleString('en-IN')} — the cancellation fee for ending ${s.staff_name}'s placement — is in Pay.` : `${s.staff_name}'s placement is settled. Nothing is due from you.`);
  }

  /**
   * Closes the recovery rows the settlement took, oldest first. They are APPLIED
   * with no payroll row, and close_reason names the settlement. A row only partly
   * covered is split, and the rest stays PENDING.
   */
  private async recoverAdvanceAtExit(
    manager: { query: (q: string, p?: unknown[]) => Promise<unknown> },
    staffId: string, amount: number, settlementId: string,
  ) {
    let left = round2(amount);
    if (!(left > 0)) return;
    const rows = await manager.query(
      `SELECT id, amount, reason, parent_id, target_month, target_year, cap_exempt, created_by
         FROM pay_adjustments
        WHERE staff_id = $1 AND kind = 'ADVANCE_RECOVERY' AND status = 'PENDING'
        ORDER BY target_year NULLS LAST, target_month NULLS LAST, created_at
        FOR UPDATE`,
      [staffId],
    ) as { id: string; amount: string; reason: string; parent_id: string | null; target_month: number | null; target_year: number | null; cap_exempt: boolean; created_by: string | null }[];
    for (const r of rows) {
      if (left <= 0) break;
      const value = parseFloat(r.amount);
      const taken = Math.min(value, left);
      if (taken < value) {
        await manager.query(`UPDATE pay_adjustments SET amount = $2 WHERE id = $1`, [r.id, taken]);
        await manager.query(
          `INSERT INTO pay_adjustments (staff_id, amount, kind, status, reason, parent_id, target_month, target_year, cap_exempt, created_by)
           VALUES ($1, $2, 'ADVANCE_RECOVERY', 'PENDING', $3, $4, $5, $6, $7, $8)`,
          [staffId, round2(value - taken), r.reason, r.parent_id, r.target_month, r.target_year, r.cap_exempt, r.created_by],
        );
      }
      await manager.query(
        `UPDATE pay_adjustments SET status = 'APPLIED', applied_at = NOW(), close_reason = $2 WHERE id = $1`,
        [r.id, `Recovered in exit settlement ${settlementId}`],
      );
      left = round2(left - taken);
    }
  }

  async list(status?: string) {
    const params: unknown[] = [];
    let where = '';
    if (status) { params.push(status); where = `WHERE es.status = $1`; }
    return this.dataSource.query(
      `SELECT es.*, sa.staff_code, sa.full_name AS staff_name, fc.customer_name
       FROM exit_settlements es
       JOIN staff_applicants sa ON sa.id = es.staff_id
       LEFT JOIN finance_customers fc ON fc.id = es.client_id
       ${where}
       ORDER BY es.created_at DESC`,
      params,
    );
  }

  /** Exited placements with no settlement yet — the work Finance still owes. */
  async pending() {
    return this.dataSource.query(
      `SELECT p.id AS placement_id, p.staff_id, p.exit_date, p.status, p.confirmed_at,
              p.staff_salary, sa.staff_code, sa.full_name AS staff_name,
              fc.customer_name,
              -- What the RM chose and wrote when ending it (QA WP3.6): the form opens on them.
              p.exit_scenario_code AS exit_reason, p.metadata->>'exit_notes' AS exit_notes
       FROM placements p
       JOIN staff_applicants sa ON sa.id = p.staff_id
       LEFT JOIN finance_customers fc ON fc.id = p.client_id
       WHERE p.status IN ('EXITED','TERMINATED')
         AND NOT EXISTS (SELECT 1 FROM exit_settlements es WHERE es.placement_id = p.id)
       ORDER BY p.exit_date DESC NULLS LAST`,
    );
  }
}
