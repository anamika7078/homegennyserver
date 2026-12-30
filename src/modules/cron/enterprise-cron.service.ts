import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { cycleEndsOn, monthBounds } from '../../common/finance/period.util';
import { addDaysIso, istToday } from '../../common/finance/period-approval';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PayrollService } from '../payroll/payroll.service';
import { ConsolidatedInvoiceService } from '../finance/invoice/consolidated-invoice.service';
import { FinanceOversightService } from '../finance/invoice/finance-oversight.service';
import { ACTIVE_EMPLOYEE_STATUSES } from '../../common/hr/employee-status';

@Injectable()
export class EnterpriseCronService {
  private readonly logger = new Logger(EnterpriseCronService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly events: EventEmitter2,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly payroll: PayrollService,
    private readonly consolidatedInvoices: ConsolidatedInvoiceService,
    private readonly oversight: FinanceOversightService,
  ) {}

  /**
   * Month-end billing, in the two passes the business model actually has.
   *
   * Pass 1 computes payroll per placement, because each staff member is paid
   * individually from their own attendance. Pass 2 issues **one invoice per
   * client** from those payroll records, because a client with a driver, a
   * cook and a maid is owed a single invoice listing three people — not three
   * unrelated invoices, which is what this cron used to produce (it looped
   * placements and let each one mint its own invoice numbered from the
   * placement id). See ONE_STAFF_MODEL_PLAN.md §B1.
   *
   * Both passes are best-effort per row: one bad placement or customer must
   * not block the rest of the month's billing.
   */
  @Cron(CronExpression.EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT)
  async autoGenerateAttendanceInvoices() {
    const now = new Date();
    const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const month = prevMonthDate.getMonth() + 1;
    const year = prevMonthDate.getFullYear();

    // ── Pass 1: payroll, per placement ──────────────────────────────────
    const placements = await this.prisma.placement.findMany({
      where: { status: 'CONFIRMED' },
      select: { id: true },
    });

    let paid = 0;
    let paySkipped = 0;
    for (const p of placements) {
      try {
        await this.payroll.generateAttendancePayrollOnly(p.id, month, year);
        paid++;
      } catch (e) {
        // Already run, no billable days, salary/fee not set, etc.
        paySkipped++;
        this.logger.warn(
          `[AUTO-BILLING] Payroll skipped for placement ${p.id} ${month}/${year}: ${(e as Error).message}`,
        );
      }
    }

    // ── Pass 2: one invoice per client, for what is left of the month ────
    // Month end closes a period on every cycle (monthly, fortnightly, weekly),
    // so this is the same cycle billing the morning job runs — MANUAL clients
    // are left alone, and a client already invoiced through month end is
    // skipped rather than billed twice.
    const lastDay = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const cycle = await this.consolidatedInvoices.runCycleBilling(lastDay);
    const invoiced = cycle.issued.length;
    const invSkipped = cycle.skipped.length;
    for (const sk of cycle.skipped) {
      this.logger.warn(`[AUTO-BILLING] Invoice skipped for ${sk.customer} ${month}/${year}: ${sk.reason}`);
    }

    this.logger.log(
      `[AUTO-BILLING] ${month}/${year}: payroll=${paid}/${placements.length} ` +
        `invoices=${invoiced} (skipped payroll=${paySkipped} invoices=${invSkipped})`,
    );
    if (invoiced) {
      this.events.emit('cron.attendance_invoices_generated', {
        month,
        year,
        generated: invoiced,
        skipped: invSkipped,
      });
    }
  }

  /**
   * The client (or the RM for them) approved a week or a month. If that
   * client's billing period has already closed and is not invoiced, make the
   * invoice now instead of waiting — the 06:00 run only looks at periods that
   * closed yesterday. Still refused (and only logged) while someone else at
   * the same client is waiting for approval.
   */
  @OnEvent('attendance.period_approved', { async: true })
  async invoiceAfterApproval(e: { client_id: string; from: string; to: string }) {
    const months = [...new Set([e.from.slice(0, 7), e.to.slice(0, 7)])];
    const yesterday = addDaysIso(istToday(), -1);
    for (const ym of months) {
      try {
        const [year, month] = ym.split('-').map(Number);
        const [c] = await this.dataSource.query<{ customer_name: string; billing_cycle: string }[]>(
          `SELECT customer_name, billing_cycle FROM finance_customers WHERE id = $1`, [e.client_id],
        );
        if (!c || c.billing_cycle === 'MANUAL') continue;
        const b = monthBounds(month, year);
        let close: string | null = null;
        for (let d = b.from; d <= b.to && d <= yesterday; d = addDaysIso(d, 1)) if (cycleEndsOn(c.billing_cycle, d)) close = d;
        if (!close) continue;
        const [last] = await this.dataSource.query<{ to: string | null }[]>(
          `SELECT max(period_to)::text AS to FROM client_invoices
            WHERE client_id = $1 AND period_month = $2 AND period_year = $3 AND is_consolidated = true AND status <> 'CANCELLED'`,
          [e.client_id, month, year],
        );
        if (last?.to && last.to >= close) continue;
        const r = await this.consolidatedInvoices.generate(e.client_id, month, year, undefined, close);
        this.logger.log(`[APPROVAL_BILLING] ${c.customer_name} ${ym} up to ${close}: invoice ${r.invoice.invoice_number}`);
        this.events.emit('cron.attendance_invoices_generated', { month, year, generated: 1, skipped: 0 });
      } catch (err) {
        this.logger.warn(`[APPROVAL_BILLING] client ${e.client_id} ${ym}: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Every morning: the DRAFT invoices of clients whose billing period closed
   * yesterday — weekly, fortnightly or monthly, per client. Finance approves
   * and sends them as usual. Runs on IST whatever the server's own clock.
   */
  @Cron('0 6 * * *', { timeZone: 'Asia/Kolkata' })
  async cycleBilling() {
    const yesterday = new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10);
    const r = await this.consolidatedInvoices.runCycleBilling(yesterday);
    for (const sk of r.skipped) {
      this.logger.warn(`[CYCLE_BILLING] ${yesterday} skipped ${sk.customer} (${sk.cycle}): ${sk.reason}`);
    }
    if (r.issued.length) {
      this.events.emit('cron.attendance_invoices_generated', {
        month: Number(yesterday.slice(5, 7)),
        year: Number(yesterday.slice(0, 4)),
        generated: r.issued.length,
        skipped: r.skipped.length,
      });
    }
  }

  /**
   * The morning note on what is stuck: draft invoices holding salary, slips
   * held past the grace period, rate reviews waiting on RMs, sent invoices to
   * correct, arrears waiting. Finance gets the counts; each RM their reviews.
   */
  @Cron('30 9 * * *', { timeZone: 'Asia/Kolkata' })
  async financeAttention() {
    await this.oversight.notifyDaily().catch((e: Error) => this.logger.warn(`[FINANCE_ATTENTION] ${e.message}`));
  }

  @Cron(CronExpression.EVERY_DAY_AT_6AM)
  async trialExpiryReminders() {
    const rows = await this.dataSource.query(`
      SELECT p.id, p.trial_end_date, sa.staff_code, sa.full_name
      FROM placements p
      JOIN staff_applicants sa ON sa.id = p.staff_id
      WHERE p.status = 'TRIAL'
        AND p.trial_end_date IS NOT NULL
        AND p.trial_end_date <= CURRENT_DATE + INTERVAL '3 days'
    `).catch(() => []);
    if (rows.length) {
      this.logger.log(`Trial expiry reminders: ${rows.length} placements`);
      this.events.emit('cron.trial_expiry', rows);
      this.events.emit('realtime.broadcast', {
        channel: 'cron',
        event: 'cron.trial_expiry',
        data: { count: rows.length },
      });
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_7AM)
  async pvRenewalCheck() {
    const rows = await this.dataSource.query(`
      SELECT id, staff_code, full_name, pv_status
      FROM staff_applicants
      WHERE pv_status IN ('EXPIRED', 'IN_PROGRESS')
        AND pipeline_stage IN ('S5_DEPLOY', 'S2_VERIFY')
    `).catch(() => []);
    if (rows.length) this.events.emit('cron.pv_renewal', rows);
  }

  @Cron(CronExpression.EVERY_DAY_AT_8AM)
  async dailyDeploymentChecks() {
    const rows = await this.dataSource.query(`
      SELECT d.id, d.staff_id, d.trial_end_date
      FROM deployments d
      WHERE d.status = 'TRIAL'
        AND d.daily_log_required = true
        AND NOT EXISTS (
          SELECT 1 FROM care_logs cl
          WHERE cl.deployment_id = d.id AND cl.log_date = CURRENT_DATE
        )
    `).catch(() => []);
    if (rows.length) {
      this.logger.warn(`Missing daily care logs: ${rows.length} deployments`);
      this.events.emit('cron.missing_daily_logs', rows);
    }
  }

  @Cron(CronExpression.EVERY_WEEK)
  async videoCertRenewal() {
    this.events.emit('cron.video_cert_renewal', { checkedAt: new Date() });
  }

  /**
   * Chases invoices that are due or overdue.
   *
   * Ran monthly against `status = 'PENDING'` — a status that no longer exists
   * (F-12 replaced it) and that would have matched nothing anyway once an
   * invoice was sent. Now runs daily against the states an unpaid invoice can
   * actually be in, and records each reminder in `payment_reminders`, which
   * had no writer at all (F-13). The table is what stops the same client being
   * chased twice on the same day.
   */
  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async invoiceReminders() {
    const rows = await this.dataSource.query(`
      SELECT ci.id, ci.invoice_number, ci.due_date, ci.total_amount, ci.status,
             ci.client_id, fc.customer_name,
             GREATEST(0, (CURRENT_DATE - ci.due_date))::int AS days_overdue
      FROM client_invoices ci
      LEFT JOIN finance_customers fc ON fc.id = ci.client_id
      WHERE ci.status IN ('SENT', 'PARTIALLY_PAID', 'OVERDUE')
        AND ci.due_date <= CURRENT_DATE + INTERVAL '3 days'
    `).catch(() => []);

    if (!rows.length) return;

    // Spec §5: chase on day 1, 3 and 7 past due. A reminder before the due
    // date goes out once, as a heads-up.
    const DUE_DAY_MARKS = [0, 1, 3, 7];
    let recorded = 0;

    for (const inv of rows) {
      const days = Number(inv.days_overdue ?? 0);
      if (!DUE_DAY_MARKS.includes(days) && days <= 7) continue;
      if (days > 7 && days % 7 !== 0) continue; // weekly after the first week

      const already = await this.dataSource.query(
        `SELECT 1 FROM payment_reminders
         WHERE invoice_id = $1 AND reminder_day = $2 LIMIT 1`,
        [inv.id, days],
      ).catch(() => []);
      if (already.length) continue;

      await this.dataSource.query(
        `INSERT INTO payment_reminders (id, invoice_id, type, reminder_day, sent_at, channel, status, metadata)
         VALUES (gen_random_uuid(), $1, $2, $3, NOW(), 'IN_APP', 'SENT', $4::jsonb)
         ON CONFLICT (invoice_id, reminder_day) DO NOTHING`,
        [
          inv.id,
          days === 0 ? 'DUE_SOON' : 'OVERDUE',
          days,
          JSON.stringify({
            invoice_number: inv.invoice_number,
            customer: inv.customer_name,
            amount: inv.total_amount,
            days_overdue: days,
          }),
        ],
      ).catch((e: Error) => this.logger.warn(`[INVOICE_REMINDER] could not record: ${e.message}`));
      recorded++;

      // Past due and still unpaid is a different state from merely sent.
      if (days > 0 && inv.status !== 'OVERDUE') {
        await this.dataSource.query(
          `UPDATE client_invoices SET status = 'OVERDUE' WHERE id = $1 AND status IN ('SENT','PARTIALLY_PAID')`,
          [inv.id],
        ).catch(() => undefined);
      }
    }

    if (recorded) {
      this.logger.log(`[INVOICE_REMINDER] ${recorded} reminder(s) recorded`);
      this.events.emit('cron.invoice_reminder', rows);
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_5AM)
  async deferredTimeoutCheck() {
    const rows = await this.dataSource.query(`
      SELECT dr.id, dr.staff_id, sa.staff_code, sa.full_name
      FROM deferred_records dr
      JOIN staff_applicants sa ON sa.id = dr.staff_id
      WHERE sa.pipeline_stage = 'DEFERRED'
        AND dr.timeout_at IS NOT NULL
        AND dr.timeout_at < NOW()
        AND dr.resume_at IS NULL
    `).catch(() => []);

    // One transaction per staff, so a failure on one neither half-applies
    // (stage moved, no event) nor stops the rest. The event insert used to
    // omit `id`, which has no database default — so the first row failed
    // after its stage had already changed, and the loop died there.
    const done: typeof rows = [];
    for (const row of rows) {
      try {
        await this.dataSource.transaction(async (manager) => {
          await manager.query(
            `UPDATE staff_applicants SET pipeline_stage = 'TERMINAL', terminal_outcome = 'DEFERRED', updated_at = NOW()
             WHERE id = $1 AND pipeline_stage = 'DEFERRED'`,
            [row.staff_id],
          );
          await manager.query(
            `UPDATE deferred_records SET resume_at = NOW() WHERE id = $1`,
            [row.id],
          );
          await manager.query(
            `INSERT INTO pipeline_events (id, staff_id, event_type, from_stage, to_stage, reason_code, payload)
             VALUES (gen_random_uuid(), $1, 'DEFERRED_TIMEOUT', 'DEFERRED', 'TERMINAL', '90_DAY_TIMEOUT', '{}')`,
            [row.staff_id],
          );
        });
        done.push(row);
      } catch (e) {
        this.logger.error(`Deferred timeout failed for ${row.staff_code}: ${(e as Error).message}`);
      }
    }

    if (done.length) {
      this.logger.warn(`Deferred timeout → terminal: ${done.length} staff`);
      this.events.emit('cron.deferred_timeout', done);
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_6AM)
  async dlExpiryAlerts() {
    const rows = await this.dataSource.query(`
      SELECT sa.id, sa.staff_code, sa.full_name
      FROM staff_applicants sa
      JOIN verification_tracks vt ON vt.staff_id = sa.id
      WHERE vt.track_type = 'SARATHI_API'
        AND vt.expires_at IS NOT NULL
        AND vt.expires_at <= CURRENT_DATE + INTERVAL '30 days'
        AND sa.pipeline_stage NOT IN ('TERMINAL')
    `).catch(() => []);
    if (rows.length) this.events.emit('cron.dl_expiry', rows);
  }

  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async escalationFollowUps() {
    const rows = await this.dataSource.query(`
      SELECT id, title, severity, created_at
      FROM escalation_logs
      WHERE status = 'OPEN' AND created_at < NOW() - INTERVAL '24 hours'
    `).catch(() => []);
    if (rows.length) this.events.emit('cron.escalation_followup', rows);
  }

  // ── HR Alerts & Expiries Daily Checks ──────────────────────────────────────

  @Cron(CronExpression.EVERY_DAY_AT_7AM)
  async checkHrDocumentExpiries() {
    this.logger.log('[CRON] Running HR document expiry checks...');
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Fetch all active employee documents that have expiry dates
    const docs = await this.prisma.employeeDocument.findMany({
      where: {
        employee: { deletedAt: null },
        validTill: { not: null },
        // Status here is recomputed from the expiry date alone; a staff upload
        // awaiting HR (or one HR rejected) must not become "Verified" overnight.
        status: { notIn: ['Pending Verification', 'Rejected', 'Not Available'] },
      },
      include: { employee: true },
    });

    for (const doc of docs) {
      if (!doc.validTill) continue;
      const expiry = new Date(doc.validTill);
      expiry.setHours(0, 0, 0, 0);

      const diffTime = expiry.getTime() - today.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      // Calculate status change
      let newStatus = 'Verified';
      if (diffDays < 0) {
        newStatus = 'Expired';
      } else if (diffDays <= 30) {
        newStatus = 'Expiring Soon';
      }

      if (newStatus !== doc.status) {
        await this.prisma.employeeDocument.update({
          where: { id: doc.id },
          data: { status: newStatus },
        });
      }

      // Check notification conditions: 30, 15, 7 days before, on expiry, and after expiry
      const employeeName = doc.employee.fullName;
      const docType = doc.type;
      let shouldNotify = false;
      let alertMsg = '';

      if (diffDays === 30) {
        shouldNotify = true;
        alertMsg = `${docType} for employee ${employeeName} expires in 30 days.`;
      } else if (diffDays === 15) {
        shouldNotify = true;
        alertMsg = `${docType} for employee ${employeeName} expires in 15 days.`;
      } else if (diffDays === 7) {
        shouldNotify = true;
        alertMsg = `URGENT: ${docType} for employee ${employeeName} expires in 7 days.`;
      } else if (diffDays === 0) {
        shouldNotify = true;
        alertMsg = `EXPIRED: ${docType} for employee ${employeeName} has expired today!`;
      } else if (diffDays < 0) {
        // Send alert after expiry until renewed
        shouldNotify = true;
        alertMsg = `EXPIRED REMINDER: ${docType} for employee ${employeeName} is expired. Please renew.`;
      }

      if (shouldNotify) {
        await this.notifications.createInAppNotification(
          `${docType} Expiry Alert`,
          alertMsg,
          null, // General HR notification
        );
      }
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_8AM)
  async checkHrMissingDocumentsAndEvents() {
    this.logger.log('[CRON] Running HR missing documents and birthdays/anniversaries checks...');
    const today = new Date();
    const currentMonth = today.getMonth();
    const currentDate = today.getDate();

    const employees = await this.prisma.employee.findMany({
      where: { deletedAt: null },
      include: { category: true },
    });

    for (const emp of employees) {
      // 1. Birthdays
      if (emp.dateOfBirth) {
        const dob = new Date(emp.dateOfBirth);
        if (dob.getMonth() === currentMonth && dob.getDate() === currentDate) {
          await this.notifications.createInAppNotification(
            'Employee Birthday Alert',
            `Happy Birthday to ${emp.fullName} (${emp.employeeId}) today!`,
            null,
          );
        }
      }

      // 2. Work Anniversaries
      if (emp.joiningDate) {
        const join = new Date(emp.joiningDate);
        if (join.getMonth() === currentMonth && join.getDate() === currentDate) {
          const years = today.getFullYear() - join.getFullYear();
          if (years > 0) {
            await this.notifications.createInAppNotification(
              'Work Anniversary Alert',
              `Happy Work Anniversary to ${emp.fullName} (${emp.employeeId}) for completing ${years} year(s) of service!`,
              null,
            );
          }
        }
      }

      // 3. Missing Mandatory Documents
      const mandatory = this.getMandatoryTypes(emp.category.name);
      const docs = await this.prisma.employeeDocument.findMany({
        where: { employeeId: emp.id },
      });
      const uploadedTypes = docs.map((d) => d.type);
      const missing = mandatory.filter((m) => !uploadedTypes.includes(m));

      if (missing.length > 0) {
        await this.notifications.createInAppNotification(
          'Missing Documents Alert',
          `Employee ${emp.fullName} (${emp.employeeId}) is missing mandatory documents: ${missing.join(', ')}`,
          null,
        );
      }
    }
  }

  @Cron('0 20 * * *') // Run daily at 8:00 PM
  async checkUnmarkedAttendance() {
    // Replaced by TrackingService.checkNoShows (QA WP2.5): this looked at the
    // HR employee table, not placements, and filed an "Attendance Warning"
    // for every office employee every day into the shared HR inbox (448 by
    // 2026-12-22). No-shows now go to the placement's RM and the family.
    return;
    this.logger.log('[CRON] Checking unmarked attendance...');
    const today = new Date();
    const start = new Date(today.setHours(0, 0, 0, 0));
    const end = new Date(today.setHours(23, 59, 59, 999));

    // Fetch all active employees
    const employees = await this.prisma.employee.findMany({
      where: { deletedAt: null, status: { in: ACTIVE_EMPLOYEE_STATUSES } },
    });

    for (const emp of employees) {
      const attendance = await this.prisma.employeeAttendance.findFirst({
        where: {
          employeeId: emp.id,
          date: { gte: start, lte: end },
        },
      });

      if (!attendance) {
        await this.notifications.createInAppNotification(
          'Attendance Warning',
          `Attendance not marked today for employee ${emp.fullName} (${emp.employeeId}).`,
          null,
        );
      }
    }
  }

  private getMandatoryTypes(categoryName: string): string[] {
    const common = ['Aadhaar Card', 'Passport Size Photo', 'Police Verification Certificate'];
    const standard = ['Aadhaar Card', 'PAN Card', 'Passport Size Photo', 'Police Verification Certificate'];

    switch (categoryName) {
      case 'Driver':
        return [...standard, 'Driving License'];
      case 'Maid':
        return common;
      case 'Caretaker':
        return [...standard, 'Medical Certificate'];
      case 'Cook':
      case 'Security Guard':
      default:
        return standard;
    }
  }
}
