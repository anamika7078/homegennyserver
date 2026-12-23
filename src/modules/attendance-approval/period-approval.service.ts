import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { mapSeriesToShort } from '../../common/mappers/staff.mapper';
import {
  addDaysIso, ApprovalRow, countDays, DAY_NAMES, DayRec, hashDays, istToday, loadApprovals, loadDays, monthRange,
  PeriodRange, periodEnded, periodLabel, resolvePeriod, weekRange,
} from '../../common/finance/period-approval';

type Actor = { id: string; role: string };

interface PlacementRow {
  placement_id: string;
  client_id: string;
  client_name: string | null;
  client_user: string | null;
  staff_id: string;
  staff_name: string;
  staff_code: string | null;
  series: string | null;
  rm_id: string | null;
}

const SERIES_LABEL: Record<string, string> = {
  UNSKILLED_CARE: 'Unskilled Caretaker', // D8 (WP3.12): one job title
  SKILLED_CARE: 'Skilled Caretaker',
  COOK: 'Cook',
  MAID: 'Maid',
  DRIVER: 'Driver',
};

const firstName = (n: string | null) => (n ?? '').trim().split(/\s+/)[0] || null;

function attendanceOf(d: DayRec | undefined) {
  if (!d) return 'NONE';
  if (d.status === 'OVERTIME') return 'PRESENT';
  return d.status;
}
function colorOf(d: DayRec | undefined) {
  if (!d) return 'GREY';
  if (d.client_status === 'DISPUTED') return 'PURPLE';
  switch (d.status) {
    case 'PRESENT': case 'OVERTIME': return 'GREEN';
    case 'HALF_DAY': return 'AMBER';
    case 'ABSENT': return 'RED';
    case 'LEAVE': return 'BLUE';
    default: return 'GREY';
  }
}

/**
 * The client's weekly (Mon–Sun) and monthly approval of each staff member's
 * attendance: one card per staff member, one Approve button. Approving the
 * week confirms its days for billing; approving the month releases the
 * invoice (common/finance/period-approval.ts assertPeriodApproved). The RM can
 * approve for a client who does not use the app, with a note of how they
 * confirmed. Nothing is approved on its own.
 */
@Injectable()
export class PeriodApprovalService {
  private readonly logger = new Logger(PeriodApprovalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  private sql<T>(q: string, ...params: unknown[]) {
    return this.prisma.$queryRawUnsafe<T>(q, ...params);
  }

  private async customerFor(userId: string) {
    const c = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true, customerName: true } });
    if (!c) throw new BadRequestException('No client account is linked to this login.');
    return c;
  }

  /** Placements with attendance in the period: of one client, or of an RM (null = all, for BM/Admin). */
  private async placements(r: PeriodRange, f: { clientId?: string; rmId?: string | null; placementId?: string }) {
    return this.sql<PlacementRow[]>(
      `SELECT DISTINCT p.id AS placement_id, p.client_id, fc.customer_name AS client_name, fc.user_id AS client_user,
              sa.id AS staff_id, sa.full_name AS staff_name, sa.staff_code, sa.series::text AS series,
              COALESCE(p.rm_id, sa.assigned_rm_id) AS rm_id
         FROM placements p
         JOIN staff_applicants sa ON sa.id = p.staff_id
         LEFT JOIN finance_customers fc ON fc.id = p.client_id
        WHERE EXISTS (SELECT 1 FROM staff_daily_attendance sda
                       WHERE sda.placement_id = p.id AND sda.attendance_date BETWEEN $1::date AND $2::date)
          AND ($3::uuid IS NULL OR p.client_id = $3::uuid)
          AND ($4::uuid IS NULL OR p.rm_id = $4::uuid OR (p.rm_id IS NULL AND sa.assigned_rm_id = $4::uuid))
          AND ($5::uuid IS NULL OR p.id = $5::uuid)
        ORDER BY fc.customer_name, sa.full_name`,
      r.from, r.to, f.clientId ?? null, f.rmId ?? null, f.placementId ?? null,
    );
  }

  private async cards(r: PeriodRange, pls: PlacementRow[], office = false) {
    const ids = pls.map((p) => p.placement_id);
    const [days, approvals] = await Promise.all([
      loadDays(this.prisma, ids, r.from, r.to),
      loadApprovals(this.prisma, ids, r.type, r.from, r.from),
    ]);
    const ended = periodEnded(r);
    return pls.map((p) => {
      const mine = days.get(p.placement_id) ?? [];
      const byDate = new Map(mine.map((d) => [d.date, d]));
      const list: Record<string, unknown>[] = [];
      for (let d = r.from; d <= r.to; d = addDaysIso(d, 1)) {
        const rec = byDate.get(d);
        const dn = DAY_NAMES[new Date(`${d}T00:00:00Z`).getUTCDay()];
        list.push({
          date: d,
          day_of_month: Number(d.slice(8, 10)),
          day_name: dn,
          day_short: dn[0],
          day_abbr: dn.slice(0, 3),
          attendance: attendanceOf(rec),
          client_status: rec?.client_status ?? null,
          color: colorOf(rec),
          attendance_id: rec?.id ?? null,
          future: d > istToday(),
        });
      }
      const counts = countDays(mine);
      const total = list.length;
      const row = approvals.find((a) => a.placement_id === p.placement_id && a.period_from === r.from);
      const valid = !!row && row.days_hash === hashDays(mine);
      const disputed = mine.filter((d) => d.client_status === 'DISPUTED');
      let status: string;
      let blocked: string | null = null;
      if (valid) status = row!.status;
      else if (!ended) { status = 'NOT_DUE'; blocked = `You can approve after ${r.type === 'WEEK' ? 'the week' : 'the month'} ends (${r.to}).`; }
      else if (disputed.length) {
        status = 'BLOCKED';
        blocked = `${disputed.length} day${disputed.length > 1 ? 's' : ''} under RM review (${disputed.map((d) => d.date).join(', ')}). Approve after the RM resolves ${disputed.length > 1 ? 'them' : 'it'}.`;
      } else status = 'PENDING';
      return {
        placement_id: p.placement_id,
        ...(office ? { client: { id: p.client_id, name: p.client_name, uses_app: !!p.client_user } } : {}),
        staff: {
          id: p.staff_id,
          first_name: firstName(p.staff_name),
          ...(office ? { full_name: p.staff_name, staff_code: p.staff_code } : {}),
          series: mapSeriesToShort(p.series as never),
          series_label: p.series ? SERIES_LABEL[p.series] ?? p.series : null,
          photo_url: `/client/staff/${p.staff_id}/photo`,
        },
        days: list,
        summary: { ...counts, none: total - mine.length, marked: mine.length, total_days: total },
        approval: {
          status,
          can_approve: status === 'PENDING',
          blocked_reason: blocked,
          changed_after_approval: !!row && !valid,
          approved_at: valid ? new Date(row!.approved_at).toISOString() : null,
          approved_via: valid ? row!.via : null,
          approved_by: valid && office ? row!.approver_name : null,
          note: valid && office ? row!.note : null,
        },
      };
    });
  }

  private periodOut(r: PeriodRange) {
    return { type: r.type, from: r.from, to: r.to, label: periodLabel(r), ended: periodEnded(r) };
  }

  // ── Client ─────────────────────────────────────────────────────────────

  async clientCards(user: Actor, qy: { period?: string; from?: string; month?: string }) {
    const c = await this.customerFor(user.id);
    const r = resolvePeriod(qy.period, qy.from, qy.month);
    const cards = await this.cards(r, await this.placements(r, { clientId: c.id }));
    const pending = await this.pendingFor({ clientId: c.id });
    return {
      period: this.periodOut(r),
      previous: r.type === 'WEEK' ? addDaysIso(r.from, -7) : monthRange(addDaysIso(r.from, -1).slice(0, 7)).from.slice(0, 7),
      next: r.type === 'WEEK' ? addDaysIso(r.from, 7) : addDaysIso(r.to, 1).slice(0, 7),
      pending_count: pending.total,
      cards,
    };
  }

  /** Cards waiting for an Approve: the last 4 finished weeks and the last 2 months. For the app's home banner. */
  async pendingFor(f: { clientId?: string; rmId?: string | null }) {
    const today = istToday();
    const ranges: PeriodRange[] = [];
    for (let i = 1; i <= 4; i++) ranges.push(weekRange(addDaysIso(today, -7 * i)));
    const d = new Date(`${today}T00:00:00Z`);
    for (let i = 1; i <= 2; i++) {
      ranges.push(monthRange(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7)));
    }
    const periods: Record<string, unknown>[] = [];
    let total = 0;
    for (const r of ranges) {
      const cards = await this.cards(r, await this.placements(r, f));
      const n = cards.filter((c) => c.approval.status === 'PENDING' || c.approval.status === 'BLOCKED').length;
      if (n) {
        total += n;
        periods.push({ ...this.periodOut(r), pending: cards.filter((c) => c.approval.status === 'PENDING').length, blocked: cards.filter((c) => c.approval.status === 'BLOCKED').length });
      }
    }
    return { total, periods };
  }

  async clientPending(user: Actor) {
    const c = await this.customerFor(user.id);
    return this.pendingFor({ clientId: c.id });
  }

  async clientApprove(user: Actor, body: { placement_id?: string; period?: string; from?: string; month?: string }) {
    const c = await this.customerFor(user.id);
    if (!body?.placement_id) throw new BadRequestException('placement_id is required.');
    const r = resolvePeriod(body.period, body.from, body.month);
    const [p] = await this.placements(r, { placementId: body.placement_id });
    if (!p) {
      const own = await this.prisma.placement.findFirst({ where: { id: body.placement_id, clientId: c.id }, select: { id: true } });
      if (!own) throw new ForbiddenException('That staff member is not placed with you.');
      throw new NotFoundException('No attendance for this staff member in that period.');
    }
    if (p.client_id !== c.id) throw new ForbiddenException('That staff member is not placed with you.');
    return this.approve(r, p, { by: user.id, via: 'APP', note: null });
  }

  // ── RM ─────────────────────────────────────────────────────────────────

  async rmCards(user: Actor, qy: { period?: string; from?: string; month?: string; client_id?: string }) {
    const r = resolvePeriod(qy.period, qy.from, qy.month);
    const rmId = user.role === 'RM' ? user.id : null;
    const cards = await this.cards(r, await this.placements(r, { rmId, clientId: qy.client_id || undefined }), true);
    const count = (s: string) => cards.filter((c) => c.approval.status === s).length;
    return {
      period: this.periodOut(r),
      previous: r.type === 'WEEK' ? addDaysIso(r.from, -7) : addDaysIso(r.from, -1).slice(0, 7),
      next: r.type === 'WEEK' ? addDaysIso(r.from, 7) : addDaysIso(r.to, 1).slice(0, 7),
      counts: { pending: count('PENDING'), blocked: count('BLOCKED'), approved: count('APPROVED'), not_due: count('NOT_DUE') },
      cards,
    };
  }

  async rmPending(user: Actor) {
    return this.pendingFor({ rmId: user.role === 'RM' ? user.id : null });
  }

  async rmApprove(user: Actor, body: { placement_id?: string; period?: string; from?: string; month?: string; note?: string }) {
    if (!body?.placement_id) throw new BadRequestException('placement_id is required.');
    const note = String(body.note ?? '').trim();
    if (note.length < 5) {
      throw new BadRequestException('Say how the client confirmed (at least 5 characters), e.g. "confirmed on the phone" or "signed muster roll".');
    }
    const r = resolvePeriod(body.period, body.from, body.month);
    const [p] = await this.placements(r, { placementId: body.placement_id });
    if (!p) throw new NotFoundException('No attendance for this placement in that period.');
    if (user.role === 'RM' && p.rm_id !== user.id) throw new ForbiddenException('Not your placement.');
    return this.approve(r, p, { by: user.id, via: 'RM_ON_BEHALF', note });
  }

  // ── Approve ────────────────────────────────────────────────────────────

  private async approve(r: PeriodRange, p: PlacementRow, who: { by: string; via: string; note: string | null }) {
    if (!periodEnded(r)) {
      throw new ConflictException({ statusCode: 409, error: 'PERIOD_NOT_ENDED', message: `${periodLabel(r)} has not ended yet — approve it after ${r.to}.` });
    }
    const days = (await loadDays(this.prisma, [p.placement_id], r.from, r.to)).get(p.placement_id) ?? [];
    const disputed = days.filter((d) => d.client_status === 'DISPUTED');
    if (disputed.length) {
      throw new ConflictException({
        statusCode: 409, error: 'DAY_DISPUTED',
        message: `${disputed.length} day(s) are under RM review (${disputed.map((d) => d.date).join(', ')}). They must be resolved first.`,
        dates: disputed.map((d) => d.date),
      });
    }
    const hash = hashDays(days);
    const [existing] = await this.sql<ApprovalRow[]>(
      `SELECT * FROM attendance_period_approvals WHERE placement_id = $1::uuid AND period_type = $2 AND period_from = $3::date`,
      p.placement_id, r.type, r.from,
    );
    const already = existing && existing.days_hash === hash;
    if (!already) {
      // The staff-app days in it count as confirmed by the client, as with a day-by-day approve.
      await this.sql(
        `UPDATE staff_daily_attendance
            SET client_status = 'APPROVED', client_action_at = NOW(), client_action_by = $1::uuid,
                client_note = COALESCE($5, client_note), updated_at = NOW()
          WHERE placement_id = $2::uuid AND attendance_date BETWEEN $3::date AND $4::date
            AND source = 'STAFF_APP' AND client_status IN ('PENDING','DEEMED')`,
        who.by, p.placement_id, r.from, r.to,
        who.via === 'RM_ON_BEHALF' ? `RM on behalf of the client: ${who.note}` : null,
      );
      await this.sql(
        `INSERT INTO attendance_period_approvals
            (placement_id, client_id, staff_id, period_type, period_from, period_to, status, via, approved_by, approved_at, note, counts, days_hash)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6::date, 'APPROVED', $7, $8::uuid, NOW(), $9, $10::jsonb, $11)
         ON CONFLICT (placement_id, period_type, period_from) DO UPDATE
            SET status = 'APPROVED', via = EXCLUDED.via, approved_by = EXCLUDED.approved_by, approved_at = NOW(),
                note = EXCLUDED.note, counts = EXCLUDED.counts, days_hash = EXCLUDED.days_hash, period_to = EXCLUDED.period_to`,
        p.placement_id, p.client_id, p.staff_id, r.type, r.from, r.to, who.via, who.by, who.note,
        JSON.stringify({ ...countDays(days), marked: days.length }), hash,
      );
      this.logger.log(`[PERIOD_APPROVED] ${r.type} ${r.from} placement ${p.placement_id} via ${who.via}`);
      // Start the invoice now if its billing period has closed (cron/enterprise-cron.service.ts).
      this.events.emit('attendance.period_approved', {
        client_id: p.client_id, placement_id: p.placement_id, period_type: r.type, from: r.from, to: r.to,
      });
      if (who.via === 'RM_ON_BEHALF') {
        await this.notify([p.client_user], 'Attendance approved for you',
          `Your RM approved ${(p.staff_name ?? 'your staff')}'s attendance for ${periodLabel(r)} on your behalf: ${who.note}`,
          'ATTENDANCE_APPROVED_BY_RM', { placement_id: p.placement_id, period: r.type, from: r.from });
      }
    }
    const [card] = await this.cards(r, [p], who.via === 'RM_ON_BEHALF');
    return card;
  }

  // ── Reminders ──────────────────────────────────────────────────────────

  /**
   * 9 am IST. The morning after a week (Monday) or a month (the 1st) ends,
   * each client with something to approve gets one note; the next two
   * mornings a reminder; on the third the RM is told who is still waiting.
   */
  @Cron('0 9 * * *', { timeZone: 'Asia/Kolkata' })
  async morningNotes() {
    const today = istToday();
    const out = { week: 0, month: 0, rm: 0 };
    const dayOfWeek = new Date(`${today}T00:00:00Z`).getUTCDay(); // 1 = Monday
    const lag = (dayOfWeek + 6) % 7; // days since Monday
    if (lag <= 2) {
      const r = weekRange(addDaysIso(today, -7));
      const n = await this.notePeriod(r, lag === 0 ? 'ATTENDANCE_WEEK_READY' : 'ATTENDANCE_APPROVAL_REMINDER', lag === 2);
      out.week = n.clients; out.rm += n.rms;
    }
    const dom = Number(today.slice(8, 10));
    if (dom <= 3) {
      const r = monthRange(addDaysIso(`${today.slice(0, 7)}-01`, -1).slice(0, 7));
      const n = await this.notePeriod(r, dom === 1 ? 'ATTENDANCE_MONTH_READY' : 'ATTENDANCE_APPROVAL_REMINDER', dom === 3);
      out.month = n.clients; out.rm += n.rms;
    }
    if (out.week || out.month || out.rm) this.logger.log(`[PERIOD_NOTES] ${today}: ${JSON.stringify(out)}`);
    return out;
  }

  private async notePeriod(r: PeriodRange, template: string, tellRm: boolean) {
    const pls = await this.placements(r, {});
    const cards = await this.cards(r, pls);
    const waiting = pls.filter((p, i) => cards[i].approval.status === 'PENDING' || cards[i].approval.status === 'BLOCKED');
    const byClient = new Map<string, PlacementRow[]>();
    for (const p of waiting) if (p.client_user) byClient.set(p.client_user, [...(byClient.get(p.client_user) ?? []), p]);
    const what = r.type === 'WEEK' ? 'week' : 'month';
    for (const [userId, list] of byClient) {
      const names = list.map((p) => (p.staff_name ?? 'staff')).join(', ');
      await this.notify([userId],
        template === 'ATTENDANCE_APPROVAL_REMINDER' ? `Reminder: approve ${periodLabel(r)}` : `Approve attendance — ${periodLabel(r)}`,
        `${names}: check the ${what}'s attendance and tap Approve.${r.type === 'MONTH' ? ' The invoice is made after you approve.' : ''}`,
        template, { period: r.type, from: r.from, to: r.to, placement_ids: list.map((p) => p.placement_id) });
    }
    let rms = 0;
    if (tellRm) {
      const byRm = new Map<string, PlacementRow[]>();
      for (const p of waiting) if (p.rm_id) byRm.set(p.rm_id, [...(byRm.get(p.rm_id) ?? []), p]);
      for (const [rmId, list] of byRm) {
        rms++;
        await this.notify([rmId], `Attendance not approved — ${periodLabel(r)}`,
          `${list.length} card(s) still waiting on the client: ${list.map((p) => `${p.client_name ?? 'client'} / ${p.staff_name}`).join('; ')}. ` +
            `Approve for them in Attendance approvals once they confirm.`,
          'ATTENDANCE_APPROVAL_OVERDUE', { period: r.type, from: r.from, placement_ids: list.map((p) => p.placement_id) });
      }
    }
    return { clients: byClient.size, rms };
  }

  private async notify(userIds: (string | null | undefined)[], title: string, body: string, template: string, payload: Record<string, unknown>) {
    const ids = [...new Set(userIds.filter((x): x is string => !!x))];
    if (!ids.length) return;
    await this.prisma.notification
      .createMany({
        data: ids.map((userId) => ({
          userId, title, body, template,
          payload: payload as Prisma.InputJsonValue,
          channel: 'IN_APP' as const, status: 'SENT', sentAt: new Date(),
        })),
      })
      .catch((e: Error) => this.logger.warn(`notify ${template}: ${e.message}`));
  }
}
