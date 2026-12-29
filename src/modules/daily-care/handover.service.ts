import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CareHandover } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { ACTIVE_PLACEMENT, CARE_SERIES, CareAccessService, addDays, dbDate, dateStr, istNow, parseDate } from './care-access.service';
import { CareSettingsService } from './care-settings.service';
import { sectionByClock } from './home-routing';

/**
 * Shift handover notes (CARE_ROUTINES_PLAN.md R6).
 *
 * A caregiver going off duty leaves a short note for whoever comes next ("ate
 * little at lunch, BP 150/95 at 4 pm"). The next caregiver sees the latest unread
 * note at the top of Today and marks it read. The family and the office read
 * every note of the home. Works with one 24-hour caregiver too (for the relief).
 */

const MAX = 1000;
type Read = { staff_id: string; at: string };
const readsOf = (h: Pick<CareHandover, 'readBy'>) => (Array.isArray(h.readBy) ? (h.readBy as unknown as Read[]) : []);

@Injectable()
export class HandoverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly settings: CareSettingsService,
  ) {}

  private async names(ids: string[]) {
    const uniq = [...new Set(ids)];
    if (!uniq.length) return new Map<string, string>();
    const rows = await this.prisma.staffApplicant.findMany({ where: { id: { in: uniq } }, select: { id: true, fullName: true } });
    return new Map(rows.map((r) => [r.id, r.fullName ?? '']));
  }

  private dto(h: CareHandover, names: Map<string, string>, viewer: { role: string; staffId?: string }) {
    const reads = readsOf(h);
    return {
      id: h.id,
      placement_id: h.placementId,
      from: { staff_id: h.staffId, name: names.get(h.staffId) ?? '' },
      date: dateStr(h.shiftDate),
      section: h.section,
      text: h.text,
      created_at: h.createdAt,
      ...(viewer.role === 'STAFF'
        ? { mine: h.staffId === viewer.staffId, is_read: h.staffId === viewer.staffId || reads.some((r) => r.staff_id === viewer.staffId) }
        : { read_by: reads.map((r) => ({ staff_name: names.get(r.staff_id) ?? '', at: new Date(r.at) })) }),
    };
  }

  /** The caregiver writes a note for the next one on duty. */
  async create(user: AuthUser, body: Record<string, unknown>) {
    const placementId = String(body?.placement_id ?? '');
    if (!placementId) throw new BadRequestException('placement_id is required.');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new BadRequestException('Only the caregiver on duty writes a handover note.');
    this.access.assertCare(ctx);
    const text = String(body?.text ?? '').trim();
    if (!text) throw new BadRequestException('Write the note first.');
    if (text.length > MAX) throw new BadRequestException(`A handover note is at most ${MAX} characters (this one is ${text.length}).`);
    const now = istNow();
    const cfg = await this.settings.all();
    const raw = String(body?.section ?? '').toUpperCase();
    if (raw && raw !== 'DAY' && raw !== 'NIGHT') throw new BadRequestException('section must be DAY or NIGHT.');
    const section = raw || sectionByClock(now.hhmm, { day_starts: cfg.day_starts, night_starts: cfg.night_starts });
    const row = await this.prisma.careHandover.create({
      data: { clientId: ctx.client.id, placementId, staffId: ctx.staff.id, shiftDate: dbDate(now.date), section, text },
    });
    // Everyone else looking after this home now.
    const ps = await this.prisma.placement.findMany({
      where: { clientId: ctx.client.id, status: { in: ACTIVE_PLACEMENT as never }, id: { not: placementId } },
      select: { staffId: true },
    });
    const others = await this.prisma.staffApplicant.findMany({ where: { id: { in: ps.map((p) => p.staffId) }, series: { in: CARE_SERIES } }, select: { userId: true } });
    await this.access.notify(
      others.map((o) => o.userId),
      `Handover note from ${ctx.staff.fullName.split(' ')[0]}`,
      text.slice(0, 140),
      'CARE_HANDOVER',
      { placement_id: placementId, handover_id: row.id },
    );
    return this.dto(row, await this.names([row.staffId]), { role: 'STAFF', staffId: ctx.staff.id });
  }

  /** The caregiver's list: the home's recent notes (last 3 days), newest first, with unread ones flagged. */
  async forStaff(user: AuthUser, placementId: string) {
    const ctx = await this.access.resolve(user, placementId);
    if (ctx.role !== 'STAFF') throw new BadRequestException('This list is for the caregiver.');
    const rows = await this.prisma.careHandover.findMany({
      where: { clientId: ctx.client.id, shiftDate: { gte: dbDate(addDays(istNow().date, -3)) } },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    const names = await this.names(rows.map((r) => r.staffId));
    const items = rows.map((r) => this.dto(r, names, { role: 'STAFF', staffId: ctx.staff.id }));
    return { placement_id: placementId, unread: items.filter((i) => 'is_read' in i && !i.is_read).length, items };
  }

  /** The newest note from someone else that this caregiver has not read — for the top of Today. */
  async latestUnread(clientId: string, staffId: string) {
    const rows = await this.prisma.careHandover.findMany({
      where: { clientId, staffId: { not: staffId }, shiftDate: { gte: dbDate(addDays(istNow().date, -3)) } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    const r = rows.find((h) => !readsOf(h).some((x) => x.staff_id === staffId));
    if (!r) return null;
    return this.dto(r, await this.names([r.staffId]), { role: 'STAFF', staffId });
  }

  async markRead(user: AuthUser, id: string) {
    const row = await this.prisma.careHandover.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Handover note not found.');
    const staff = await this.access.staffForUser(user.id);
    const p = await this.prisma.placement.findFirst({ where: { clientId: row.clientId, staffId: staff.id, status: { in: ACTIVE_PLACEMENT as never } }, select: { id: true } });
    if (!p) throw new NotFoundException('Handover note not found.');
    await this.prisma.$executeRaw`
      UPDATE care_handovers
         SET read_by = read_by || jsonb_build_array(jsonb_build_object('staff_id', ${staff.id}::text, 'at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       WHERE id = ${id}::uuid AND staff_id <> ${staff.id}::uuid
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(read_by) e WHERE e->>'staff_id' = ${staff.id}::text)`;
    const fresh = (await this.prisma.careHandover.findUnique({ where: { id } }))!;
    return this.dto(fresh, await this.names([fresh.staffId]), { role: 'STAFF', staffId: staff.id });
  }

  /** Family and office: every note of the home, by day (default the last 7 days, at most 31). */
  async forHome(user: AuthUser, placementId: string, from?: string, to?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    if (ctx.role === 'STAFF') return this.forStaff(user, placementId);
    const end = to ? parseDate(to, 'to') : istNow().date;
    const start = from ? parseDate(from, 'from') : addDays(end, -6);
    if (start > end) throw new BadRequestException('from is after to.');
    if (Date.parse(end) - Date.parse(start) > 31 * 86_400_000) throw new BadRequestException('At most 31 days at a time.');
    const rows = await this.prisma.careHandover.findMany({
      where: { clientId: ctx.client.id, shiftDate: { gte: dbDate(start), lte: dbDate(end) } },
      orderBy: { createdAt: 'desc' },
    });
    const names = await this.names(rows.flatMap((r) => [r.staffId, ...readsOf(r).map((x) => x.staff_id)]));
    return { placement_id: placementId, from: start, to: end, count: rows.length, items: rows.map((r) => this.dto(r, names, { role: ctx.role })) };
  }
}
