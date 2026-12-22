import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Placement, Prisma, StaffSeries } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { PushService } from '../push/push.service';
import { AppConfigService } from '../health/app-config.service';

/**
 * Who may see or change what on a placement, for everything in daily-care:
 *   CLIENT — the client of the placement (reads always, writes while it is active)
 *   STAFF  — the staff member of the placement, only while it is active
 *   RM/BM/ADMIN — the placement's RM, the branch BM, any Admin
 * Medical details live here, so every endpoint goes through one of these.
 */

export const ACTIVE_PLACEMENT = ['TRIAL', 'CONFIRMED'];
export const CARE_SERIES: StaffSeries[] = [StaffSeries.UNSKILLED_CARE, StaffSeries.SKILLED_CARE];

export interface PlacementCtx {
  placement: Placement;
  staff: { id: string; fullName: string; series: StaffSeries; userId: string | null; assignedRmId: string | null };
  client: { id: string; customerName: string; userId: string | null };
  role: 'CLIENT' | 'STAFF' | 'RM' | 'BM' | 'ADMIN';
  active: boolean;
}

/** IST — every date and HH:MM in daily care is the household's local time. */
export function istNow(): { date: string; hhmm: string; minutes: number } {
  const d = new Date(Date.now() + 330 * 60_000);
  const iso = d.toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
/** YYYY-MM-DD → UTC-midnight Date, so a @db.Date column stores the day meant (this server runs IST). */
export function dbDate(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}
export function dateStr(d: Date): string {
  return d.toISOString().slice(0, 10);
}
export function parseDate(v: unknown, field = 'date'): string {
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
    throw new BadRequestException(`${field} must be YYYY-MM-DD.`);
  }
  return s;
}
/** Staff may write today's or yesterday's record — not older, not the future. */
export function assertLoggableDate(date: string) {
  const today = istNow().date;
  if (date !== today && date !== addDays(today, -1)) {
    throw new BadRequestException(`Only today (${today}) or yesterday can be filled in — ${date} is closed.`);
  }
}
/**
 * JSON with object keys sorted. Postgres jsonb stores keys in its own order, so
 * comparing a stored value with a freshly built one needs this, not JSON.stringify.
 */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function hhmmToMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
export function parseTimes(v: unknown, field: string): string[] {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(',');
  const times = arr.map((x) => String(x).trim()).filter(Boolean);
  if (!times.length) throw new BadRequestException(`${field} needs at least one time (HH:MM).`);
  for (const t of times) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new BadRequestException(`${field}: "${t}" is not a time — use HH:MM (24h).`);
  }
  return [...new Set(times)].sort();
}

@Injectable()
export class CareAccessService {
  private readonly logger = new Logger(CareAccessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly appConfig: AppConfigService,
  ) {}

  /**
   * Care tasks, readings and meal logs are recorded only on duty (QA R35,
   * WP2.4): today's need an open check-in at this house; yesterday's need a
   * check-in at this house that day. Enforced with the app that hides the
   * buttons before check-in (switch care_needs_checkin).
   */
  async assertOnDuty(ctx: PlacementCtx, date: string) {
    if (ctx.role !== 'STAFF') return;
    if (!(await this.appConfig.all()).features.care_needs_checkin) return;
    const today = istNow().date;
    const open = await this.prisma.shiftLog.findFirst({
      where: {
        staffId: ctx.staff.id, placementId: ctx.placement.id, checkInAt: { not: null }, checkOutAt: null,
        shiftDate: { gte: dbDate(addDays(today, -31)) },
      },
      select: { id: true },
    });
    if (date === today) {
      if (!open) throw new BadRequestException('Check in at the house first: care tasks, readings and meals are recorded only while you are on duty.');
      return;
    }
    const that = await this.prisma.shiftLog.findFirst({
      where: { staffId: ctx.staff.id, placementId: ctx.placement.id, shiftDate: dbDate(date), checkInAt: { not: null } },
      select: { id: true },
    });
    if (!that && !open) throw new BadRequestException(`You did not check in at this house on ${date}, so nothing can be recorded for that day.`);
  }

  private async load(placementId: string) {
    const placement = await this.prisma.placement.findUnique({ where: { id: placementId } });
    if (!placement) throw new NotFoundException('Placement not found.');
    const [staff, client] = await Promise.all([
      this.prisma.staffApplicant.findUnique({
        where: { id: placement.staffId },
        select: { id: true, fullName: true, series: true, userId: true, assignedRmId: true },
      }),
      this.prisma.financeCustomer.findUnique({
        where: { id: placement.clientId },
        select: { id: true, customerName: true, userId: true },
      }),
    ]);
    if (!staff || !client) throw new NotFoundException('Placement not found.');
    // Only an app sign-up still at S1 has no series, and nobody is placed from S1.
    if (!staff.series) throw new BadRequestException('This staff member has not finished S1 intake.');
    return {
      placement,
      staff: { ...staff, fullName: staff.fullName ?? '', series: staff.series },
      client,
      active: ACTIVE_PLACEMENT.includes(placement.status),
    };
  }

  /** Any logged-in role, dispatched on role. `write` additionally needs an active placement. */
  async resolve(user: AuthUser, placementId: string, opts: { write?: boolean } = {}): Promise<PlacementCtx> {
    const base = await this.load(placementId);
    let role: PlacementCtx['role'];
    switch (user.role) {
      case 'CLIENT':
        if (base.client.userId !== user.id) throw new NotFoundException('Placement not found.');
        role = 'CLIENT';
        break;
      case 'STAFF':
        // A staff member sees a household only while working there.
        if (base.staff.userId !== user.id || !base.active) throw new NotFoundException('Placement not found.');
        role = 'STAFF';
        break;
      case 'RM':
        if (base.placement.rmId !== user.id && base.staff.assignedRmId !== user.id) {
          throw new ForbiddenException('This placement belongs to another RM.');
        }
        role = 'RM';
        break;
      case 'BM':
        if (user.branchId && base.placement.branchId !== user.branchId) throw new ForbiddenException('Not your branch.');
        role = 'BM';
        break;
      case 'ADMIN':
        role = 'ADMIN';
        break;
      default:
        throw new ForbiddenException('Not allowed.');
    }
    if (opts.write && !base.active) {
      throw new BadRequestException(`This placement is ${base.placement.status} — it can no longer be changed.`);
    }
    return { ...base, role };
  }

  /**
   * The RM side may write a household's food profile (D1) when it is theirs:
   * an RM with a placement there (or the staff's assigned RM), a BM of a branch
   * with a placement there, or Admin.
   */
  async assertClientScope(user: AuthUser, clientId: string) {
    const client = await this.prisma.financeCustomer.findUnique({ where: { id: clientId }, select: { id: true, customerName: true, userId: true } });
    if (!client) throw new NotFoundException('Client not found.');
    if (user.role === 'ADMIN') return client;
    const ps = await this.prisma.placement.findMany({ where: { clientId }, select: { rmId: true, branchId: true, staffId: true } });
    if (user.role === 'RM') {
      if (ps.some((p) => p.rmId === user.id)) return client;
      const assigned = await this.prisma.staffApplicant.count({ where: { id: { in: ps.map((p) => p.staffId) }, assignedRmId: user.id } });
      if (assigned) return client;
    }
    if (user.role === 'BM' && ps.some((p) => !user.branchId || p.branchId === user.branchId)) return client;
    throw new ForbiddenException('This client belongs to another RM.');
  }

  /** Staff logins working at this household now (caretakers and cooks). */
  async householdStaffUsers(clientId: string, series?: StaffSeries[]) {
    const ps = await this.prisma.placement.findMany({ where: { clientId, status: { in: ACTIVE_PLACEMENT as never } }, select: { staffId: true } });
    const staff = await this.prisma.staffApplicant.findMany({
      where: { id: { in: ps.map((p) => p.staffId) }, ...(series ? { series: { in: series } } : {}) },
      select: { userId: true },
    });
    return staff.map((x) => x.userId).filter((x): x is string => !!x);
  }

  assertCare(ctx: PlacementCtx) {
    if (!CARE_SERIES.includes(ctx.staff.series)) {
      throw new BadRequestException('Care plans are for caretaker (UC/SC) placements.');
    }
  }
  assertCook(ctx: PlacementCtx) {
    if (ctx.staff.series !== StaffSeries.COOK) {
      throw new BadRequestException('Menus and meal logs are for cook (CK) placements.');
    }
  }

  /**
   * Where the client lives: their saved home pin, else the pin of the staff
   * request this placement filled. Null when neither is known.
   */
  async homeOf(p: Pick<Placement, 'clientId' | 'metadata'>): Promise<{ lat: number; lng: number; source: 'CLIENT' | 'STAFF_REQUEST' } | null> {
    const c = await this.prisma.financeCustomer.findUnique({ where: { id: p.clientId }, select: { lat: true, lng: true } });
    if (c?.lat != null && c?.lng != null) return { lat: Number(c.lat), lng: Number(c.lng), source: 'CLIENT' };
    const meta = (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) ? p.metadata : {}) as Record<string, unknown>;
    if (typeof meta.staff_request_id === 'string') {
      const sr = await this.prisma.staffRequest.findUnique({ where: { id: meta.staff_request_id }, select: { lat: true, lng: true } }).catch(() => null);
      if (sr?.lat != null && sr?.lng != null) return { lat: Number(sr.lat), lng: Number(sr.lng), source: 'STAFF_REQUEST' };
    }
    return null;
  }

  /** The staff record behind a STAFF login. */
  async staffForUser(userId: string) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { userId, deletedAt: null },
      select: { id: true, fullName: true, series: true },
    });
    if (!staff) throw new BadRequestException('No staff record is linked to this login.');
    return staff;
  }

  /** The staff member's active placements, with the client's name. */
  async activePlacementsForStaff(staffId: string) {
    const ps = await this.prisma.placement.findMany({
      where: { staffId, status: { in: ACTIVE_PLACEMENT as never } },
      orderBy: { createdAt: 'asc' },
    });
    const clients = await this.prisma.financeCustomer.findMany({
      where: { id: { in: ps.map((p) => p.clientId) } },
      select: { id: true, customerName: true, address: true },
    });
    const byId = new Map(clients.map((c) => [c.id, c]));
    return ps.map((p) => ({ placement: p, client: byId.get(p.clientId) ?? null }));
  }

  // ── notifications (in-app) ────────────────────────────────────────────────

  /**
   * In-app notification for each user. The phone push follows within 15 seconds
   * from PushRelayService, which handles every notification the same way
   * (quiet hours for non-urgent ones, never twice).
   */
  async notify(userIds: (string | null | undefined)[], title: string, body: string, template: string, payload: Record<string, unknown>) {
    const ids = [...new Set(userIds.filter((x): x is string => !!x))];
    if (!ids.length) return;
    await this.prisma.notification
      .createMany({
        data: ids.map((userId) => ({
          userId,
          title,
          body,
          template,
          payload: payload as Prisma.InputJsonValue,
          channel: 'IN_APP' as const,
          status: 'SENT',
          sentAt: new Date(),
        })),
      })
      .catch((e) => this.logger.warn(`notify ${template} failed: ${e.message}`));
  }

  /** The people who answer for a placement: its RM, and the branch BMs when it is serious. */
  async rmOf(ctx: Pick<PlacementCtx, 'placement' | 'staff'>): Promise<string | null> {
    return ctx.placement.rmId ?? ctx.staff.assignedRmId ?? null;
  }
  async bmsOf(branchId: string | null): Promise<string[]> {
    const bms = branchId
      ? await this.prisma.user.findMany({ where: { role: 'BM', isActive: true, branchId }, select: { id: true } })
      : [];
    if (bms.length) return bms.map((b) => b.id);
    const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
    return admins.map((a) => a.id);
  }
}
