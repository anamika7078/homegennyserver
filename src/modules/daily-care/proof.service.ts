import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { CareAccessService, addDays, dateStr, istNow, parseDate } from './care-access.service';
import { CareSettingsService } from './care-settings.service';
import { istDate } from './proof-rules';
import { SELFIE_TAGS } from './care-files.service';

const MAX_RANGE_DAYS = 31;

/**
 * The proof side of daily care that is not one upload or one tick
 * (CARE_PROOF_PLAN.md): the date-wise photo gallery for the client and RM.
 * Later phases add the proof gate, the review queue and scores here.
 */
@Injectable()
export class ProofService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly settings: CareSettingsService,
  ) {}

  /**
   * Photos and videos the staff uploaded for a placement, by day (IST, by when
   * they were taken), each day grouped by the task they prove. The client sees
   * the last `care.client_gallery_days`; the RM, BM and Admin any date.
   */
  async gallery(user: AuthUser, placementId: string, q: { from?: string; to?: string }) {
    const ctx = await this.access.resolve(user, placementId);
    if (ctx.role === 'STAFF') throw new ForbiddenException('The proof gallery is for the family and the RM.');

    const today = istNow().date;
    const to = q.to ? parseDate(q.to, 'to') : today;
    let from = q.from ? parseDate(q.from, 'from') : to;
    if (from > to) throw new BadRequestException('from is after to.');
    if (Date.parse(to) - Date.parse(from) > (MAX_RANGE_DAYS - 1) * 86_400_000) {
      throw new BadRequestException(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
    }
    let limitedFrom: string | null = null;
    if (ctx.role === 'CLIENT') {
      const days = await this.settings.get('client_gallery_days');
      const earliest = addDays(today, -(days - 1));
      if (from < earliest) {
        from = earliest;
        limitedFrom = earliest;
      }
    }

    const start = new Date(`${from}T00:00:00+05:30`);
    const end = new Date(`${addDays(to, 1)}T00:00:00+05:30`);
    const files = from > to
      ? []
      : await this.prisma.careFile.findMany({
          where: {
            placementId,
            kind: { in: ['PHOTO', 'VIDEO'] },
            uploadedRole: 'STAFF',
            OR: [
              { capturedAt: { gte: start, lt: end } },
              { capturedAt: null, createdAt: { gte: start, lt: end } },
            ],
          },
          orderBy: [{ createdAt: 'asc' }],
        });
    let taskIds = [...new Set(files.map((f) => f.taskId).filter((x): x is string => !!x))];
    const tasks = taskIds.length
      ? await this.prisma.careTask.findMany({ where: { id: { in: taskIds } } })
      : [];
    // The family never sees a check-in selfie, nor proof the RM rejected (WP2.3).
    if (ctx.role === 'CLIENT') {
      const rejected = new Set(tasks.filter((t) => t.reviewStatus === 'REJECTED').map((t) => t.id));
      for (let i = files.length - 1; i >= 0; i--) {
        const f = files[i];
        if ((f.tag && SELFIE_TAGS.includes(f.tag)) || (f.taskId && rejected.has(f.taskId))) files.splice(i, 1);
      }
      taskIds = taskIds.filter((id) => !rejected.has(id));
    }
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const gpsRadius = await this.settings.get('gps_radius_m');

    type Item = ReturnType<typeof item>;
    const item = (f: (typeof files)[number]) => ({
      id: f.id,
      kind: f.kind,
      url: `/api/v1/care-files/${f.id}`,
      tag: f.tag,
      captured_at: f.capturedAt,
      received_at: f.createdAt,
      distance_m: f.distanceM,
      gps: f.lat !== null && f.lng !== null,
      // Proof only: too far from home, or sent without GPS.
      gps_mismatch: f.taskId ? (f.distanceM !== null ? f.distanceM > gpsRadius : f.lat === null) : false,
    });
    const days = new Map<string, Map<string, { task: Record<string, unknown> | null; files: Item[] }>>();
    for (const f of files) {
      const d = istDate(f.capturedAt ?? f.createdAt);
      if (!days.has(d)) days.set(d, new Map());
      const groups = days.get(d)!;
      const key = f.taskId ?? 'OTHER';
      if (!groups.has(key)) {
        const t = f.taskId ? taskById.get(f.taskId) : undefined;
        groups.set(key, {
          task: f.taskId
            ? t
              ? {
                  id: t.id,
                  title: t.title,
                  type: t.sourceType,
                  date: dateStr(t.taskDate),
                  time: t.scheduledTime,
                  status: t.status,
                  flags: t.flags,
                  review_status: t.reviewStatus,
                }
              : { id: f.taskId, title: 'Task removed by a plan change', removed: true }
            : null,
          files: [],
        });
      }
      groups.get(key)!.files.push(item(f));
    }
    return {
      placement_id: placementId,
      from,
      to,
      limited_from: limitedFrom,
      total: files.length,
      days: [...days.entries()]
        .sort(([a], [b]) => (a < b ? 1 : -1))
        .map(([date, groups]) => ({
          date,
          // Tasks by time, then the photos not tied to a task (daily report, meals).
          groups: [...groups.values()].sort((a, b) => {
            if (!a.task) return 1;
            if (!b.task) return -1;
            return String(a.task.time ?? '').localeCompare(String(b.task.time ?? ''));
          }),
        })),
    };
  }
}
