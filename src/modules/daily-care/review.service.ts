import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { CareAccessService, addDays, dateStr, dbDate, istNow, parseDate } from './care-access.service';
import { CareEventsService } from './care-events.service';
import { CarePlanService } from './care-plan.service';
import { CareSettingsService, PROOF_TASK_TYPES } from './care-settings.service';
import { missingProof, proofTypeOf } from './proof-rules';

/**
 * Phase C4 — the RM's proof review (CARE_PROOF_PLAN.md §3.3, D6, D8).
 *
 * A task lands here (review_status PENDING) when its proof is flagged (late,
 * outside the window, far from home, incomplete), when it is missed, or when
 * the caretaker skips it. The RM approves it, escalates it (an escalation and
 * a BM notification), or marks an Exception (off the completion score). Every
 * decision is a care_task_events row.
 */

function cameraTimeOf(meta: Prisma.JsonValue): string | null {
  const v = meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>).camera_time : null;
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null;
}

const STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'ESCALATED', 'EXCEPTION'];
/** REJECT (WP2.3): the proof is not accepted — counted as missed, hidden from the family, the caretaker told why. */
const ACTIONS: Record<string, string> = { APPROVE: 'APPROVED', REJECT: 'REJECTED', ESCALATE: 'ESCALATED', EXCEPTION: 'EXCEPTION' };

@Injectable()
export class ReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly events: CareEventsService,
    private readonly care: CarePlanService,
    private readonly settings: CareSettingsService,
  ) {}

  private scope(user: AuthUser) {
    return user.role === 'RM' ? Prisma.sql`AND (p.rm_id = ${user.id}::uuid OR s.assigned_rm_id = ${user.id}::uuid)`
      : user.role === 'BM' && user.branchId ? Prisma.sql`AND p.branch_id = ${user.branchId}::uuid`
      : Prisma.empty;
  }

  async queue(user: AuthUser, q: { status?: string; type?: string; from?: string; to?: string }) {
    const status = (q.status || 'PENDING').toUpperCase();
    if (status !== 'ALL' && !STATUSES.includes(status)) throw new BadRequestException(`status must be ALL or one of ${STATUSES.join(', ')}.`);
    const type = q.type ? q.type.toUpperCase() : null;
    if (type && !PROOF_TASK_TYPES.includes(type as never)) throw new BadRequestException(`type must be one of ${PROOF_TASK_TYPES.join(', ')}.`);
    const to = q.to ? parseDate(q.to, 'to') : istNow().date;
    const from = q.from ? parseDate(q.from, 'from') : addDays(to, -6);
    if (from > to) throw new BadRequestException('from is after to.');
    if (Date.parse(to) - Date.parse(from) > 31 * 86_400_000) throw new BadRequestException('At most 31 days at a time.');
    const statusSql = status === 'ALL' ? Prisma.sql`AND t.review_status <> 'NONE'` : Prisma.sql`AND t.review_status = ${status}`;
    // BATH is an ACTIVITY task in the table; filter it after reading the plans.
    const typeSql = type && type !== 'BATH' ? Prisma.sql`AND t.source_type = ${type}` : type === 'BATH' ? Prisma.sql`AND t.source_type = 'ACTIVITY'` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{
      id: string; placement_id: string; plan_id: string | null; task_date: Date; scheduled_time: string; source_type: string; source_id: string; title: string;
      status: string; flags: unknown; skip_reason: string | null; consumption: string | null; not_consumed_reason: string | null; value: unknown; notes: string | null;
      review_status: string; review_note: string | null; reviewed_at: Date | null; reviewed_by_name: string | null; done_at: Date | null;
      staff_id: string; staff_name: string | null; client_id: string; client_name: string | null;
    }[]>`
      SELECT t.id, t.placement_id, t.plan_id, t.task_date, t.scheduled_time, t.source_type, t.source_id, t.title, t.status, t.flags, t.skip_reason,
             t.consumption, t.not_consumed_reason, t.value, t.notes, t.review_status, t.review_note, t.reviewed_at, u.full_name AS reviewed_by_name, t.done_at,
             s.id AS staff_id, s.full_name AS staff_name, c.id AS client_id, c.customer_name AS client_name
        FROM care_tasks t
        JOIN placements p ON p.id = t.placement_id
        JOIN staff_applicants s ON s.id = p.staff_id
        LEFT JOIN finance_customers c ON c.id = p.client_id
        LEFT JOIN users u ON u.id = t.reviewed_by
       WHERE t.task_date BETWEEN ${dbDate(from)}::date AND ${dbDate(to)}::date
         ${statusSql} ${typeSql} ${this.scope(user)}
       ORDER BY t.task_date DESC, t.scheduled_time DESC
       LIMIT 300`;
    const ids = rows.map((r) => r.id);
    const files = ids.length
      ? await this.prisma.careFile.findMany({
          where: { taskId: { in: ids } },
          select: { id: true, taskId: true, kind: true, tag: true, capturedAt: true, createdAt: true, distanceM: true, lat: true, deviceMeta: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const planIds = [...new Set(rows.map((r) => r.plan_id).filter((x): x is string => !!x))];
    const plans = new Map((planIds.length ? await this.prisma.carePlan.findMany({ where: { id: { in: planIds } }, select: { id: true, activities: true } }) : []).map((p) => [p.id, p]));
    const rulesBy = new Map<string, Awaited<ReturnType<CarePlanService['rulesFor']>>>();
    const radius = await this.settings.get('gps_radius_m');
    const items: Record<string, unknown>[] = [];
    for (const r of rows) {
      const plan = r.plan_id ? plans.get(r.plan_id) ?? null : null;
      const ptype = proofTypeOf({ sourceType: r.source_type, sourceId: r.source_id }, plan);
      if (type === 'BATH' && ptype !== 'BATH') continue;
      if (type === 'ACTIVITY' && ptype !== 'ACTIVITY') continue;
      if (!rulesBy.has(r.placement_id)) rulesBy.set(r.placement_id, await this.care.rulesFor(r.placement_id));
      const mine = files.filter((f) => f.taskId === r.id);
      const rule = rulesBy.get(r.placement_id)![ptype];
      items.push({
        task: {
          id: r.id, date: dateStr(r.task_date), time: r.scheduled_time, type: ptype, title: r.title, status: r.status,
          flags: r.flags ?? [], skip_reason: r.skip_reason, consumption: r.consumption, not_consumed_reason: r.not_consumed_reason,
          value: r.value, notes: r.notes, done_at: r.done_at,
        },
        review: { status: r.review_status, note: r.review_note, at: r.reviewed_at, by: r.reviewed_by_name },
        placement_id: r.placement_id,
        staff: { id: r.staff_id, name: r.staff_name },
        client: { id: r.client_id, name: r.client_name },
        files: mine.map((f) => ({
          id: f.id, kind: f.kind, tag: f.tag, captured_at: f.capturedAt, received_at: f.createdAt, distance_m: f.distanceM,
          // The camera's own time (EXIF); null = the app could not prove when it was taken.
          camera_time: cameraTimeOf(f.deviceMeta),
          gps: f.lat !== null,
          gps_mismatch: f.distanceM !== null ? f.distanceM > radius : f.lat === null,
        })),
        proof: { required: rule?.photos ?? [], video_instead: !!rule?.video_instead, missing: r.status === 'DONE' && r.consumption !== 'NOT_CONSUMED' ? missingProof(rule, mine) : [] },
      });
    }
    const counts = await this.prisma.$queryRaw<{ review_status: string; n: number }[]>`
      SELECT t.review_status, count(*)::int AS n
        FROM care_tasks t JOIN placements p ON p.id = t.placement_id JOIN staff_applicants s ON s.id = p.staff_id
       WHERE t.review_status IN ('PENDING', 'ESCALATED') AND t.task_date >= ${dbDate(addDays(istNow().date, -30))}::date ${this.scope(user)}
       GROUP BY t.review_status`;
    return {
      from, to, status, type,
      counts: Object.fromEntries(counts.map((c) => [c.review_status, c.n])),
      items,
      rules: await this.settings.get('proof_rules'),
      windows: await this.settings.get('windows'),
    };
  }

  /** APPROVE | ESCALATE | EXCEPTION, with a note for the last two. */
  async review(user: AuthUser, taskId: string, body: Record<string, unknown>) {
    const task = await this.prisma.careTask.findUnique({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task not found.');
    const ctx = await this.access.resolve(user, task.placementId);
    const action = String(body.action ?? '').toUpperCase();
    const next = ACTIONS[action];
    if (!next) throw new BadRequestException('action must be APPROVE, REJECT, ESCALATE or EXCEPTION.');
    const note = String(body.note ?? '').trim();
    if (action !== 'APPROVE' && note.length < 3) {
      throw new BadRequestException(`A note is required to ${action === 'ESCALATE' ? 'escalate' : action === 'REJECT' ? 'reject (the caretaker sees it)' : 'mark an exception'}.`);
    }
    if (!['PENDING', 'ESCALATED'].includes(task.reviewStatus)) {
      throw new BadRequestException(task.reviewStatus === 'NONE' ? 'This task is not waiting for review.' : `Already reviewed (${task.reviewStatus.toLowerCase()}).`);
    }
    if (task.reviewStatus === 'ESCALATED' && action === 'ESCALATE') throw new BadRequestException('Already escalated.');
    if (task.status === 'PENDING') throw new BadRequestException('The task is still open — review it once it is done, skipped or missed.');
    // Guarded: the second of two clicks (or two reviewers) is refused, not applied twice.
    const claimed = await this.prisma.careTask.updateMany({
      where: { id: task.id, reviewStatus: task.reviewStatus },
      data: { reviewStatus: next, reviewedBy: user.id, reviewedAt: new Date(), reviewNote: note || null, updatedAt: new Date() },
    });
    if (!claimed.count) throw new ConflictException('Someone has just reviewed this task — refresh the list.');
    const updated = (await this.prisma.careTask.findUnique({ where: { id: task.id } }))!;
    await this.events.log({
      taskId: task.id, placementId: task.placementId, event: 'REVIEWED', actorId: user.id, actorRole: user.role,
      payload: { action, note: note || null, previous: task.reviewStatus, flags: task.flags },
    });
    if (action === 'ESCALATE') {
      await this.prisma.escalationLog.create({
        data: {
          staffId: ctx.staff.id,
          clientId: ctx.client.id,
          severity: 'HIGH',
          title: `Care task escalated: ${task.title} (${dateStr(task.taskDate)} ${task.scheduledTime})`,
          description: `${note} — escalated by ${user.role} for ${ctx.client.customerName}, caretaker ${ctx.staff.fullName}.`,
          metadata: { placement_id: task.placementId, care_task_id: task.id, flags: task.flags } as Prisma.InputJsonValue,
        },
      });
      await this.events.log({ taskId: task.id, placementId: task.placementId, event: 'ESCALATED', actorId: user.id, actorRole: user.role, payload: { note } });
      // The RM and the BM both hear of it (before, only the BMs did).
      await this.access.notify(
        [ctx.placement.rmId, ctx.staff.assignedRmId, ...(await this.access.bmsOf(ctx.placement.branchId))].filter((x) => x !== user.id),
        'Care task escalated',
        `${task.title} at ${ctx.client.customerName} (${ctx.staff.fullName}): ${note}`,
        'CARE_TASK_ESCALATED',
        { placement_id: task.placementId, task_id: task.id },
      );
    }
    // The caretaker hears the decision on their proof.
    if ((action === 'APPROVE' || action === 'REJECT') && ctx.staff.userId) {
      await this.access.notify(
        [ctx.staff.userId],
        action === 'APPROVE' ? 'Proof approved' : 'Proof rejected',
        action === 'APPROVE'
          ? `${task.title} (${dateStr(task.taskDate)} ${task.scheduledTime}): your RM approved the proof.`
          : `${task.title} (${dateStr(task.taskDate)} ${task.scheduledTime}): your RM rejected the proof — ${note}`,
        action === 'APPROVE' ? 'CARE_PROOF_APPROVED' : 'CARE_PROOF_REJECTED',
        { placement_id: task.placementId, task_id: task.id, ...(note ? { note } : {}) },
      );
    }
    return { task_id: updated.id, review_status: updated.reviewStatus, reviewed_at: updated.reviewedAt, note: updated.reviewNote };
  }

  // ── Overrides ─────────────────────────────────────────────────────────────

  async overrides(user: AuthUser, placementId: string) {
    await this.access.resolve(user, placementId);
    const rows = await this.prisma.careProofOverride.findMany({ where: { placementId }, orderBy: { createdAt: 'desc' } });
    return {
      placement_id: placementId,
      items: rows.map((o) => ({ id: o.id, task_type: o.taskType, extra_photos: o.extraPhotos, note: o.note, active: o.active, created_at: o.createdAt })),
      rules: await this.care.rulesFor(placementId),
    };
  }

  /** Ask for more photos of one task type at this placement. One active override per type. */
  async addOverride(user: AuthUser, placementId: string, body: Record<string, unknown>) {
    await this.access.resolve(user, placementId, { write: true });
    const type = String(body.task_type ?? '').toUpperCase();
    if (!PROOF_TASK_TYPES.includes(type as never)) throw new BadRequestException(`task_type must be one of ${PROOF_TASK_TYPES.join(', ')}.`);
    const extra = Number(body.extra_photos ?? 1);
    if (!Number.isInteger(extra) || extra < 1 || extra > 3) throw new BadRequestException('extra_photos must be 1 to 3.');
    const note = String(body.note ?? '').trim();
    if (!note) throw new BadRequestException('Say why (the caretaker sees it).');
    await this.prisma.careProofOverride.updateMany({ where: { placementId, taskType: type, active: true }, data: { active: false } });
    await this.prisma.careProofOverride.create({ data: { placementId, taskType: type, extraPhotos: extra, note, createdBy: user.id } });
    return this.overrides(user, placementId);
  }

  async removeOverride(user: AuthUser, placementId: string, id: string) {
    await this.access.resolve(user, placementId, { write: true });
    const r = await this.prisma.careProofOverride.updateMany({ where: { id, placementId, active: true }, data: { active: false } });
    if (!r.count) throw new NotFoundException('No such active override.');
    return this.overrides(user, placementId);
  }
}
