import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CareTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { ACTIVE_PLACEMENT, CARE_SERIES, CareAccessService, addDays, dateStr, dbDate, istNow, parseDate } from './care-access.service';
import { CarePlanService } from './care-plan.service';
import { CareSettingsService } from './care-settings.service';

/**
 * Phase C5 — the completion score (D8) and what is built on it.
 *
 *   score = done with proof ÷ (closed tasks − RM exceptions) × 100
 *
 * "Done with proof": DONE and not PARTIAL_PROOF — or PARTIAL_PROOF that the RM
 * approved, or that never went to review (a tick from the old app while proof
 * was not yet required; see markDone). Late or GPS-flagged but proven counts.
 * Skipped without an Exception, and missed, count as not done. Open tasks
 * (PENDING) are not counted yet, so today's score is live.
 *
 * Rows in care_daily_scores: today's refreshed every 15 min, yesterday's frozen
 * at 00:30 IST. Three frozen days in a row under care.score_escalate_below →
 * one escalation per streak to the RM — only once care.proof_required is on,
 * so the old app's missing photos never raise one.
 */

export interface DayScore {
  scheduled: number;
  closed: number;
  done_with_proof: number;
  missed: number;
  skipped: number;
  excepted: number;
  flagged: number;
  pending: number;
  score: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const flagsOf = (t: Pick<CareTask, 'flags'>) => (Array.isArray(t.flags) ? (t.flags as string[]) : []);

export function scoreOf(tasks: Pick<CareTask, 'status' | 'flags' | 'reviewStatus'>[]): DayScore {
  const closed = tasks.filter((t) => t.status !== 'PENDING');
  const excepted = closed.filter((t) => t.reviewStatus === 'EXCEPTION');
  const counted = closed.filter((t) => t.reviewStatus !== 'EXCEPTION');
  // Proof the RM rejected counts as missed (WP2.3).
  const rejected = (t: Pick<CareTask, 'reviewStatus'>) => t.reviewStatus === 'REJECTED';
  const proven = counted.filter(
    (t) => t.status === 'DONE' && !rejected(t) && (!flagsOf(t).includes('PARTIAL_PROOF') || ['APPROVED', 'NONE'].includes(t.reviewStatus)),
  );
  return {
    scheduled: tasks.length,
    closed: closed.length,
    done_with_proof: proven.length,
    missed: counted.filter((t) => t.status === 'MISSED' || rejected(t)).length,
    skipped: counted.filter((t) => t.status === 'SKIPPED').length,
    excepted: excepted.length,
    flagged: closed.filter((t) => flagsOf(t).some((f) => f !== 'MISSED')).length,
    pending: tasks.length - closed.length,
    score: counted.length ? round2((proven.length / counted.length) * 100) : null,
  };
}

@Injectable()
export class ScoreService {
  private readonly logger = new Logger(ScoreService.name);
  private summaryDoneFor: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly care: CarePlanService,
    private readonly settings: CareSettingsService,
  ) {}

  async compute(placementId: string, date: string): Promise<DayScore> {
    const tasks = await this.prisma.careTask.findMany({ where: { placementId, taskDate: dbDate(date) }, select: { status: true, flags: true, reviewStatus: true } });
    return scoreOf(tasks);
  }

  private async upsert(placementId: string, staffId: string, date: string, frozen: boolean) {
    const s = await this.compute(placementId, date);
    const data = {
      scheduled: s.scheduled, doneWithProof: s.done_with_proof, missed: s.missed, skipped: s.skipped,
      excepted: s.excepted, flagged: s.flagged, score: s.score, frozen, updatedAt: new Date(),
    };
    await this.prisma.careDailyScore.upsert({
      where: { placementId_staffId_scoreDate: { placementId, staffId, scoreDate: dbDate(date) } },
      update: data,
      create: { ...data, placementId, staffId, scoreDate: dbDate(date) },
    });
    return s;
  }

  /** Every 15 min: today's live score for each active care placement. */
  @Cron('*/15 * * * *')
  async refreshToday() {
    const today = istNow().date;
    const ps = await this.prisma.placement.findMany({
      where: { status: { in: ACTIVE_PLACEMENT as never }, carePlans: { some: { status: 'ACTIVE' } } },
      select: { id: true, staffId: true },
    });
    for (const p of ps) await this.upsert(p.id, p.staffId, today, false).catch((e) => this.logger.warn(`score ${p.id}: ${e.message}`));
    return { placements: ps.length };
  }

  /** 00:30 IST: close yesterday, freeze its scores, then look for streaks. */
  @Cron('30 0 * * *', { timeZone: 'Asia/Kolkata' })
  async freezeYesterday(date = addDays(istNow().date, -1)) {
    await this.care.tick();
    const rows = await this.prisma.$queryRaw<{ placement_id: string; staff_id: string }[]>`
      SELECT DISTINCT t.placement_id, p.staff_id FROM care_tasks t JOIN placements p ON p.id = t.placement_id WHERE t.task_date = ${dbDate(date)}::date`;
    for (const r of rows) await this.upsert(r.placement_id, r.staff_id, date, true).catch((e) => this.logger.warn(`freeze ${r.placement_id}: ${e.message}`));
    const escalated = await this.escalateStreaks(date);
    return { frozen: rows.length, escalated };
  }

  /**
   * care.score_escalate_days frozen days in a row under care.score_escalate_below,
   * ending on `date` → one escalation and the RM is told. Once per streak: a
   * streak that already raised one stays quiet until a day at or above the bar.
   */
  async escalateStreaks(date: string) {
    const cfg = await this.settings.all();
    if (!cfg.proof_required) return 0;
    const below = cfg.score_escalate_below;
    const days = cfg.score_escalate_days;
    const low = await this.prisma.careDailyScore.findMany({ where: { scoreDate: dbDate(date), frozen: true, score: { lt: below } } });
    let raised = 0;
    for (const row of low) {
      const hist = await this.prisma.careDailyScore.findMany({
        where: { placementId: row.placementId, staffId: row.staffId, frozen: true, scoreDate: { lte: dbDate(date) } },
        orderBy: { scoreDate: 'desc' },
        take: 60,
      });
      // The run of consecutive days below the bar ending on `date`.
      const run: typeof hist = [];
      let expect = date;
      for (const h of hist) {
        if (dateStr(h.scoreDate) !== expect || h.score === null || Number(h.score) >= below) break;
        run.push(h);
        expect = addDays(expect, -1);
      }
      if (run.length < days || run.some((h) => h.escalatedAt)) continue;
      const ctx = await this.access.resolve({ id: '', role: 'ADMIN' }, row.placementId).catch(() => null);
      if (!ctx) continue;
      const scores = run.slice(0, days).reverse().map((h) => `${dateStr(h.scoreDate).slice(5)} ${Number(h.score)}%`).join(', ');
      await this.prisma.escalationLog.create({
        data: {
          staffId: ctx.staff.id,
          clientId: ctx.client.id,
          severity: 'HIGH',
          title: `Care score under ${below}% for ${run.length} days: ${ctx.staff.fullName}`,
          description: `${ctx.client.customerName}: ${scores}.`,
          metadata: { placement_id: row.placementId, kind: 'CARE_SCORE_STREAK', days: run.length, until: date } as Prisma.InputJsonValue,
        },
      });
      await this.prisma.careDailyScore.update({ where: { id: row.id }, data: { escalatedAt: new Date() } });
      await this.access.notify(
        [await this.access.rmOf(ctx)],
        'Care score low for 3 days',
        `${ctx.staff.fullName} at ${ctx.client.customerName}: ${scores}.`,
        'CARE_SCORE_LOW',
        { placement_id: row.placementId, staff_id: ctx.staff.id, until: date },
      );
      raised++;
    }
    return raised;
  }

  // ── Client daily summary ──────────────────────────────────────────────────

  /** The day in numbers, from the same task list the day view shows. */
  async summary(user: AuthUser, placementId: string, date?: string) {
    const d = date ? parseDate(date) : istNow().date;
    const day = await this.care.getDay(user, placementId, d);
    const tasks = day.tasks as { id: string; title: string; time: string; type: string; status: string; flags: unknown; review_status: string; proof?: { uploaded: string[] } }[];
    const rows = await this.prisma.careTask.findMany({ where: { placementId, taskDate: dbDate(d) }, select: { status: true, flags: true, reviewStatus: true } });
    return {
      placement_id: placementId,
      date: d,
      total: day.summary.total,
      done: day.summary.done,
      missed: day.summary.missed,
      skipped: day.summary.skipped,
      pending: day.summary.pending,
      with_proof: tasks.filter((t) => (t.proof?.uploaded ?? []).length > 0).length,
      flagged: tasks.filter((t) => Array.isArray(t.flags) && (t.flags as string[]).some((f) => f !== 'MISSED')).length,
      score: scoreOf(rows).score,
      missed_tasks: tasks.filter((t) => t.status === 'MISSED').map((t) => ({ id: t.id, time: t.time, title: t.title })),
      flagged_tasks: tasks
        .filter((t) => Array.isArray(t.flags) && (t.flags as string[]).some((f) => f !== 'MISSED'))
        .map((t) => ({ id: t.id, time: t.time, title: t.title, flags: t.flags })),
    };
  }

  /** At care.client_summary_time (21:00): each family gets today's numbers once. */
  @Cron(CronExpression.EVERY_MINUTE)
  async summaryTick() {
    const now = istNow();
    const at = await this.settings.get('client_summary_time');
    if (now.hhmm < at || this.summaryDoneFor === now.date) return null;
    const r = await this.sendSummaries(now.date);
    this.summaryDoneFor = now.date;
    return r;
  }

  async sendSummaries(date: string) {
    const ps = await this.prisma.placement.findMany({
      where: { status: { in: ACTIVE_PLACEMENT as never }, carePlans: { some: { status: 'ACTIVE' } } },
      select: { id: true },
    });
    let sent = 0;
    for (const p of ps) {
      const already = await this.prisma.notification.findFirst({
        where: { template: 'CARE_DAILY_SUMMARY', AND: [{ payload: { path: ['placement_id'], equals: p.id } }, { payload: { path: ['date'], equals: date } }] },
        select: { id: true },
      });
      if (already) continue;
      const ctx = await this.access.resolve({ id: '', role: 'ADMIN' }, p.id).catch(() => null);
      if (!ctx || !CARE_SERIES.includes(ctx.staff.series)) continue;
      const s = await this.summary({ id: '', role: 'ADMIN' }, p.id, date).catch(() => null);
      if (!s || !s.total) continue;
      const parts = [`${s.done}/${s.total} done`, s.missed ? `${s.missed} missed` : null, `${s.with_proof} with photo proof`, s.flagged ? `${s.flagged} flagged` : null];
      await this.access.notify(
        [ctx.client.userId],
        `Today's care · ${ctx.staff.fullName}`,
        parts.filter(Boolean).join(' · ') + (s.score !== null ? ` · score ${s.score}%` : ''),
        'CARE_DAILY_SUMMARY',
        { placement_id: p.id, date, total: s.total, done: s.done, missed: s.missed, with_proof: s.with_proof, flagged: s.flagged, score: s.score },
      );
      sent++;
    }
    return { placements: ps.length, sent };
  }

  // ── Reading scores ────────────────────────────────────────────────────────

  private range(from?: string, to?: string, maxDays = 92) {
    const end = to ? parseDate(to, 'to') : istNow().date;
    const start = from ? parseDate(from, 'from') : addDays(end, -6);
    if (start > end) throw new BadRequestException('from is after to.');
    if (Date.parse(end) - Date.parse(start) > maxDays * 86_400_000) throw new BadRequestException(`At most ${maxDays} days at a time.`);
    return { start, end };
  }

  /** Per day: the frozen row, else computed now (today and days not yet frozen). */
  private async days(placementId: string, start: string, end: string) {
    const stored = await this.prisma.careDailyScore.findMany({ where: { placementId, frozen: true, scoreDate: { gte: dbDate(start), lte: dbDate(end) } } });
    const byDate = new Map(stored.map((r) => [dateStr(r.scoreDate), r]));
    const out: (DayScore & { date: string; frozen: boolean })[] = [];
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const r = byDate.get(d);
      if (r) {
        out.push({
          date: d, frozen: true, scheduled: r.scheduled, closed: r.scheduled, done_with_proof: r.doneWithProof, missed: r.missed,
          skipped: r.skipped, excepted: r.excepted, flagged: r.flagged, pending: 0, score: r.score === null ? null : Number(r.score),
        });
      } else {
        const s = await this.compute(placementId, d);
        if (s.scheduled) out.push({ date: d, frozen: false, ...s });
      }
    }
    return out;
  }

  private average(days: { done_with_proof: number; closed: number; excepted: number }[]) {
    const proven = days.reduce((n, d) => n + d.done_with_proof, 0);
    const counted = days.reduce((n, d) => n + d.closed - d.excepted, 0);
    return counted ? round2((proven / counted) * 100) : null;
  }

  async placementScore(user: AuthUser, placementId: string, from?: string, to?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const { start, end } = this.range(from, to);
    const days = await this.days(placementId, start, end);
    return {
      placement_id: placementId,
      staff: { id: ctx.staff.id, name: ctx.staff.fullName },
      from: start, to: end,
      average: this.average(days),
      escalate_below: await this.settings.get('score_escalate_below'),
      days,
    };
  }

  /** The caretaker's own score, per placement. */
  async staffScore(user: AuthUser, from?: string, to?: string) {
    const staff = await this.access.staffForUser(user.id);
    const { start, end } = this.range(from, to);
    const ps = await this.prisma.placement.findMany({
      where: { staffId: staff.id, carePlans: { some: {} }, OR: [{ status: { in: ACTIVE_PLACEMENT as never } }, { careTasks: { some: { taskDate: { gte: dbDate(start) } } } }] },
      select: { id: true, clientId: true },
    });
    const clients = new Map((await this.prisma.financeCustomer.findMany({ where: { id: { in: ps.map((p) => p.clientId) } }, select: { id: true, customerName: true } })).map((c) => [c.id, c.customerName]));
    const placements: Record<string, unknown>[] = [];
    for (const p of ps) {
      const days = await this.days(p.id, start, end);
      placements.push({ placement_id: p.id, client_name: clients.get(p.clientId) ?? null, average: this.average(days), days });
    }
    return { from: start, to: end, placements };
  }

  /** RM view of one staff member: score per day per household, flagged tasks, decisions. */
  async accountability(user: AuthUser, staffId: string, from?: string, to?: string) {
    const staff = await this.prisma.staffApplicant.findUnique({ where: { id: staffId }, select: { id: true, fullName: true, series: true, assignedRmId: true, branchId: true } });
    if (!staff) throw new NotFoundException('Staff not found.');
    const { start, end } = this.range(from, to, 31);
    const ps = await this.prisma.placement.findMany({ where: { staffId, careTasks: { some: { taskDate: { gte: dbDate(start), lte: dbDate(end) } } } }, select: { id: true, rmId: true, branchId: true, clientId: true } });
    const mine = user.role === 'ADMIN'
      || (user.role === 'RM' && (staff.assignedRmId === user.id || ps.some((p) => p.rmId === user.id)))
      || (user.role === 'BM' && (!user.branchId || staff.branchId === user.branchId || ps.some((p) => p.branchId === user.branchId)));
    if (!mine) throw new ForbiddenException('This staff member belongs to another RM.');
    const clients = new Map((await this.prisma.financeCustomer.findMany({ where: { id: { in: ps.map((p) => p.clientId) } }, select: { id: true, customerName: true } })).map((c) => [c.id, c.customerName]));
    const placements: Record<string, unknown>[] = [];
    const all: { done_with_proof: number; closed: number; excepted: number }[] = [];
    for (const p of ps) {
      const days = await this.days(p.id, start, end);
      all.push(...days);
      placements.push({ placement_id: p.id, client_name: clients.get(p.clientId) ?? null, average: this.average(days), days });
    }
    const flagged = await this.prisma.$queryRaw<{ id: string; placement_id: string; task_date: Date; scheduled_time: string; title: string; status: string; flags: unknown; review_status: string; review_note: string | null; reviewed_at: Date | null; reviewer: string | null }[]>`
      SELECT t.id, t.placement_id, t.task_date, t.scheduled_time, t.title, t.status, t.flags, t.review_status, t.review_note, t.reviewed_at, u.full_name AS reviewer
        FROM care_tasks t
        JOIN placements p ON p.id = t.placement_id
        LEFT JOIN users u ON u.id = t.reviewed_by
       WHERE p.staff_id = ${staffId}::uuid AND t.review_status <> 'NONE'
         AND t.task_date BETWEEN ${dbDate(start)}::date AND ${dbDate(end)}::date
       ORDER BY t.task_date DESC, t.scheduled_time DESC
       LIMIT 300`;
    const count = (st: string) => flagged.filter((f) => f.review_status === st).length;
    return {
      staff: { id: staff.id, name: staff.fullName, series: staff.series },
      from: start, to: end,
      average: this.average(all),
      decisions: { pending: count('PENDING'), approved: count('APPROVED'), escalated: count('ESCALATED'), exception: count('EXCEPTION') },
      placements,
      flagged: flagged.map((f) => ({
        task_id: f.id, placement_id: f.placement_id, client_name: clients.get(ps.find((p) => p.id === f.placement_id)?.clientId ?? '') ?? null,
        date: dateStr(f.task_date), time: f.scheduled_time, title: f.title, status: f.status, flags: f.flags ?? [],
        review: { status: f.review_status, note: f.review_note, at: f.reviewed_at, by: f.reviewer },
      })),
    };
  }

  /** Every recorded step of the placement's tasks, newest first. */
  async audit(user: AuthUser, placementId: string, from?: string, to?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const { start, end } = this.range(from, to, 31);
    const startAt = new Date(`${start}T00:00:00+05:30`);
    const endAt = new Date(`${addDays(end, 1)}T00:00:00+05:30`);
    const evs = await this.prisma.careTaskEvent.findMany({
      where: { placementId, at: { gte: startAt, lt: endAt } },
      orderBy: { at: 'desc' },
      take: 2000,
    });
    const taskIds = [...new Set(evs.map((e) => e.taskId))];
    const tasks = new Map((await this.prisma.careTask.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true, scheduledTime: true, taskDate: true, sourceType: true } })).map((t) => [t.id, t]));
    const actorIds = [...new Set(evs.map((e) => e.actorId).filter((x): x is string => !!x))];
    const actors = new Map((actorIds.length ? await this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, fullName: true } }) : []).map((u) => [u.id, u.fullName]));
    return {
      placement_id: placementId,
      from: start, to: end,
      items: evs.map((e) => {
        const t = tasks.get(e.taskId);
        const p = (e.payload ?? {}) as Record<string, unknown>;
        return {
          id: e.id,
          at: e.at,
          event: e.event,
          task: { id: e.taskId, title: t?.title ?? (p.title as string) ?? null, time: t?.scheduledTime ?? (p.time as string) ?? null, date: t ? dateStr(t.taskDate) : null, type: t?.sourceType ?? null, removed: !t },
          actor: e.actorRole === 'SYSTEM' ? { role: 'SYSTEM', name: 'HomeGenny' } : { role: e.actorRole, name: e.actorId ? actors.get(e.actorId) ?? null : null },
          payload: p,
        };
      }),
    };
  }
}
