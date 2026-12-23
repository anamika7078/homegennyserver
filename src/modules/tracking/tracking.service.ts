import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Placement, Prisma, ShiftLog } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DocumentsService } from '../documents/documents.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { addDays, dbDate, istNow, parseDate } from '../daily-care/care-access.service';
import { FAR_METERS, metersBetween } from '../daily-care/checkins.service';
import { CarePlanService } from '../daily-care/care-plan.service';
import { CareFilesService } from '../daily-care/care-files.service';
import { AppConfigService } from '../health/app-config.service';
import { ShiftVisit, onDutyAt, visitsOf, workedHoursOf, workedMsOf } from './shift-visits';

/**
 * Check-in / check-out, location during the shift, and what the client sees of
 * the staff in their home — docs/STAFF_TRACKING_AND_CLIENT_VISIBILITY_PLAN.md.
 *
 * A shift is one row per staff, placement and IST day (shift_logs). While it is
 * open the staff app sends its location about every 5 minutes
 * (staff_location_pings); the client sees it only while the shift is open.
 */

/** How often the app should send its location, in seconds. The app takes it from each response. */
export const LOCATION_INTERVAL_SEC = 300;
/** Points closer together than this are dropped. */
const MIN_GAP_MS = 2 * 60_000;
/** WP4.3: faster than this between two points is a GPS jump, not travel (150 km/h). */
const MAX_SPEED_MPS = 42;
/** Small hops are GPS noise, not jumps; only a jump this long is dropped. */
const JUMP_MIN_M = 2_000;

type TimedPoint = { lat: number; lng: number; at: Date };
/** True when getting from a to b would need an impossible speed. */
function isJump(a: TimedPoint, b: TimedPoint): boolean {
  const m = metersBetween(a, b);
  if (m < JUMP_MIN_M) return false;
  const s = Math.max(1, (b.at.getTime() - a.at.getTime()) / 1000);
  return m / s > MAX_SPEED_MPS;
}
/** Drops points that imply an impossible speed from the last good one. */
function withoutJumps<T extends TimedPoint>(points: T[], start?: TimedPoint | null): T[] {
  const out: T[] = [];
  let prev: TimedPoint | null = start ?? null;
  for (const p of points) {
    if (prev && isJump(prev, p)) continue;
    out.push(p);
    prev = p;
  }
  return out;
}
/** Coordinates that can be a home in India at all (WP4.3: one QA home was 5,949 km away). */
function inIndia(lat: number, lng: number): boolean {
  return lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 97.5;
}
/** No point for this long during a shift → "location not updated". */
const STALE_MS = 20 * 60_000;
const KEEP_DAYS = 30;
const MAX_POINTS = 50;
/**
 * A normal shift stays open this long past its own length, so a night shift
 * (10 pm–6 am) or a late check-out still finds it. After that it is a
 * forgotten check-out, closed when the staff member next checks in.
 */
const GRACE_HOURS = 6;
/** A live-in stay is never open longer than this; older ones are not looked at. */
const MAX_OPEN_DAYS = 31;
/** IST 12:00 noon, as minutes past UTC midnight of the same date (06:30 UTC). */
const NOON_IST_UTC_MS = (6 * 60 + 30) * 60_000;

const ACTIVE = ['TRIAL', 'CONFIRMED'] as const;

const SERIES_LABEL: Record<string, string> = {
  UNSKILLED_CARE: 'Unskilled Caretaker', // D8 (WP3.12): one job title
  SKILLED_CARE: 'Skilled Caretaker',
  COOK: 'Cook',
  MAID: 'Maid',
  DRIVER: 'Driver',
};
const LANGUAGE_TIER_LABEL: Record<string, string> = {
  T1: 'Tier 1',
  T2: 'Tier 2',
  T3: 'Tier 3',
  T4: 'Tier 4',
};
const PLACEMENT_STATUS_LABEL: Record<string, string> = {
  TRIAL: 'On trial',
  CONFIRMED: 'Active',
  EXITED: 'Ended',
  TERMINATED: 'Ended',
};
const TRAINED_STAGES = ['S4_AGREEMENTS', 'S5_DEPLOY'];

type Point = { lat: number; lng: number };
type Home = Point & { source: 'CLIENT' | 'STAFF_REQUEST' };

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function optPoint(lat: unknown, lng: unknown, field = 'latitude/longitude'): Point | null {
  const a = num(lat);
  const b = num(lng);
  if (a === null && b === null) return null;
  if (a === null || b === null || a < -90 || a > 90 || b < -180 || b > 180) {
    throw new BadRequestException(`${field} must be a real location (send both).`);
  }
  return { lat: a, lng: b };
}
/**
 * The check-in / check-out point. Missing (location refused or not found) is
 * allowed and held for the RM (D2); anything sent must be a real number, so
 * "north" is refused instead of being saved as "no location" (QA R2).
 */
function shiftPoint(lat: unknown, lng: unknown): Point | null {
  const sent = (v: unknown) => !(v === null || v === undefined || v === '');
  for (const [v, name] of [[lat, 'latitude'], [lng, 'longitude']] as const) {
    if (sent(v) && (typeof v === 'boolean' || num(v) === null)) {
      throw new BadRequestException(`${name} must be a number, as the phone's GPS gives it.`);
    }
  }
  return optPoint(lat, lng);
}
/** D3: the RM is alerted this long after the shift start with no check-in, the family later. */
const NO_SHOW_RM_MIN = 30;
const NO_SHOW_FAMILY_MIN = 60;
/** "1 h 05 m", never "65 min" (QA L24). */
function lateText(min: number): string {
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} m`;
}
function istDateOf(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}
function istMinutesOf(d: Date): number {
  const x = new Date(d.getTime() + 330 * 60_000);
  return x.getUTCHours() * 60 + x.getUTCMinutes();
}
/** Why a check-in or check-out waits for the RM: away from the house (D1) or no location (D2). */
/** LATE_SYNC (WP4.6): made offline on the phone and sent later; the RM checks it. */
type Hold = 'FAR' | 'NO_LOCATION' | 'LATE_SYNC' | null;
/** A phone-time check-in this much older than now counts as sent late. */
const LATE_SYNC_MS = 2 * 60_000;
/** The oldest offline check-in the server takes; older ones the RM marks by hand. */
const MAX_OFFLINE_MS = 12 * 3_600_000;
function holdOf(point: Point | null, distance: number | null): Hold {
  if (!point) return 'NO_LOCATION';
  return distance !== null && distance > FAR_METERS ? 'FAR' : null;
}
/** 8:02 AM, in IST. */
function clock(d: Date): string {
  return d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
}
function howFar(m: number | null): string | null {
  if (m === null) return null;
  if (m <= FAR_METERS) return 'at home';
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km from home` : `${m} m from home`;
}
function duration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} m`;
}
function firstName(full: string | null | undefined): string {
  return (full ?? '').trim().split(/\s+/)[0] || 'Your staff';
}
function ageFrom(dob: Date | null): number | null {
  if (!dob) return null;
  const today = istNow().date;
  const [y, m, d] = today.split('-').map(Number);
  let age = y - dob.getUTCFullYear();
  if (m < dob.getUTCMonth() + 1 || (m === dob.getUTCMonth() + 1 && d < dob.getUTCDate())) age--;
  return age;
}
function meta(p: { metadata: Prisma.JsonValue }): Record<string, unknown> {
  return (p.metadata && typeof p.metadata === 'object' ? p.metadata : {}) as Record<string, unknown>;
}

@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly documents: DocumentsService,
    private readonly care: CarePlanService,
    private readonly files: CareFilesService,
    private readonly appConfig: AppConfigService,
  ) {}

  /**
   * The day stops being billable while its shift waits for the RM: the staff
   * app's row goes (only one the family has not confirmed yet). Approving the
   * shift puts it back (RmService.reviewShift).
   */
  private async unbill(staffId: string, placementId: string, day: Date) {
    await this.prisma.staffDailyAttendance
      .deleteMany({ where: { staffId, placementId, attendanceDate: day, source: 'STAFF_APP', clientStatus: 'PENDING' } })
      .catch((e) => this.logger.warn(`unbill held shift failed: ${e.message}`));
  }

  /** The camera selfie of a check-in or check-out, kept with the shift (WP2.1). */
  private async selfie(userId: string, placementId: string, file: Express.Multer.File | undefined, which: 'IN' | 'OUT') {
    const required = which === 'IN' && (await this.appConfig.all()).features.checkin_selfie;
    if (!file) {
      if (required) throw new BadRequestException('Take a selfie with the camera to check in.');
      return null;
    }
    return this.files.storeShiftSelfie(userId, placementId, file, which);
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private async staffOf(userId: string) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId, deletedAt: null } });
    if (!staff) throw new BadRequestException('No staff record linked to this account');
    return staff;
  }

  /** The client's saved home, else the pin from the staff request the placement filled. */
  private async homeOf(p: Pick<Placement, 'clientId' | 'metadata'>): Promise<Home | null> {
    const c = await this.prisma.financeCustomer.findUnique({ where: { id: p.clientId }, select: { lat: true, lng: true, customerName: true } });
    if (c?.lat != null && c?.lng != null) {
      if (inIndia(Number(c.lat), Number(c.lng))) return { lat: Number(c.lat), lng: Number(c.lng), source: 'CLIENT' };
      await this.flagBadHome(p, c.customerName ?? 'A client', Number(c.lat), Number(c.lng));
    }
    const srId = meta(p).staff_request_id;
    if (typeof srId === 'string') {
      const sr = await this.prisma.staffRequest.findUnique({ where: { id: srId }, select: { lat: true, lng: true } }).catch(() => null);
      if (sr?.lat != null && sr?.lng != null && inIndia(Number(sr.lat), Number(sr.lng))) {
        return { lat: Number(sr.lat), lng: Number(sr.lng), source: 'STAFF_REQUEST' };
      }
    }
    return null;
  }

  /**
   * WP4.3: a home pin that cannot be in India is not used for distance checks;
   * the RM is told once a day to fix the client's pin.
   */
  private async flagBadHome(p: Pick<Placement, 'clientId' | 'metadata'>, name: string, lat: number, lng: number) {
    const full = 'id' in p ? (p as Placement) : null;
    if (!full?.id) return;
    const today = istNow().date;
    if (meta(full).home_pin_flagged === today) return;
    await this.prisma.placement.update({
      where: { id: full.id },
      data: { metadata: { ...(meta(full) as object), home_pin_flagged: today } as Prisma.InputJsonObject },
    }).catch(() => undefined);
    await this.notify([full.rmId], 'Check the client\'s home pin',
      `${name}: the saved home location (${lat.toFixed(3)}, ${lng.toFixed(3)}) is not in India, so check-in distances are not checked. Ask the family to pin their home again.`,
      'HOME_PIN_INVALID', { placement_id: full.id, client_id: full.clientId });
  }

  /**
   * Placements the staff member can check in at today: trial or confirmed.
   * A one-time visit only on its own day.
   */
  private async checkInable(staffId: string, today: string) {
    const all = await this.prisma.placement.findMany({
      where: { staffId, status: { in: [...ACTIVE] } },
      orderBy: { createdAt: 'desc' },
    });
    const ok = all.filter((p) => {
      const m = meta(p);
      if (m.visit_type !== 'ONE_TIME') return true;
      const day = (m.visit_date as string | undefined) ?? (p.trialStartDate ? p.trialStartDate.toISOString().slice(0, 10) : undefined);
      return day === today;
    });
    return { ok, all };
  }

  private async clientsById(ids: string[]) {
    const rows = ids.length
      ? await this.prisma.financeCustomer.findMany({
          where: { id: { in: [...new Set(ids)] } },
          select: { id: true, customerName: true, address: true, userId: true },
        })
      : [];
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async notify(userIds: (string | null | undefined)[], title: string, body: string, template: string, payload: Record<string, unknown>) {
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

  /**
   * A 24×7 live-in stays checked in across days; anything else is a shift of
   * `shift_hours`. Relief priced per duty is a 24-hour duty too.
   */
  private isLiveIn(p: Pick<Placement, 'shiftHours' | 'rateBasis'> | null | undefined): boolean {
    if (!p) return false;
    return Number(p.shiftHours ?? 0) >= 24 || p.rateBasis === 'PER_DUTY';
  }

  /** Whether an open shift is still a live one, or a check-out that was forgotten. */
  private async stillOpen(shift: ShiftLog): Promise<boolean> {
    if (!shift.checkInAt) return false;
    const placement = shift.placementId
      ? await this.prisma.placement.findUnique({ where: { id: shift.placementId }, select: { shiftHours: true, rateBasis: true } })
      : null;
    if (this.isLiveIn(placement)) return true;
    const hours = Number(placement?.shiftHours ?? 8);
    return Date.now() - shift.checkInAt.getTime() <= (hours + GRACE_HOURS) * 3_600_000;
  }

  /**
   * The staff member's open shift (checked in, not out), at any placement —
   * whatever day it began.
   *
   * This used to look only at today's date, so a shift that crossed midnight
   * vanished at 12: the app's location stopped ("you are not checked in"),
   * check-out next morning failed, and the family saw "not checked in" for
   * someone asleep in the next room. A live-in stays open until check-out; a
   * normal shift for its own length plus a grace period.
   */
  private async openShift(staffId: string, placementId?: string): Promise<ShiftLog | null> {
    const rows = await this.prisma.shiftLog.findMany({
      where: {
        staffId,
        checkInAt: { not: null },
        checkOutAt: null,
        shiftDate: { gte: dbDate(addDays(istNow().date, -MAX_OPEN_DAYS)) },
        ...(placementId ? { placementId } : {}),
      },
      orderBy: { checkInAt: 'desc' },
      take: 5,
    });
    for (const shift of rows) if (await this.stillOpen(shift)) return shift;
    return null;
  }

  /**
   * Closes check-outs that were forgotten: a normal shift still open long past
   * its length is ended at check-in + shift length, and says so. Run before a
   * new check-in, so yesterday's forgotten shift neither blocks today's nor
   * gets mistaken for it.
   */
  private async closeForgotten(staffId: string) {
    const rows = await this.prisma.shiftLog.findMany({
      where: { staffId, checkInAt: { not: null }, checkOutAt: null },
    });
    for (const shift of rows) {
      if (await this.stillOpen(shift)) continue;
      const placement = shift.placementId
        ? await this.prisma.placement.findUnique({ where: { id: shift.placementId }, select: { shiftHours: true } })
        : null;
      const visits = visitsOf(shift);
      const last = visits[visits.length - 1];
      const from = last ? Date.parse(last.in) : shift.checkInAt!.getTime();
      const end = new Date(from + Number(placement?.shiftHours ?? 8) * 3_600_000);
      if (last && !last.out) Object.assign(last, { out: end.toISOString(), auto_closed: true });
      await this.prisma.shiftLog.update({
        where: { id: shift.id },
        data: { checkOutAt: end, metadata: { ...(meta(shift) as object), visits: visits as unknown as Prisma.InputJsonArray, auto_closed: true, auto_closed_at: new Date().toISOString() } },
      });
    }
  }

  /**
   * Marks the days a live-in stay covers, after the day it began.
   *
   * A live-in's check-in day is a duty (marked at check-in). Each later day
   * is a duty when they were still on duty at 12 noon IST that day. So: in on
   * the 10th at 8 pm, out on the 12th at 9 am → the 10th and the 11th, two
   * duties; out on the 12th at 3 pm → three. A day already marked — absent or
   * on leave by the RM, say — is left as it is.
   */
  async markLiveInDays(shift: ShiftLog, actorId?: string): Promise<number> {
    if (!shift.checkInAt || !shift.placementId) return 0;
    // A stay waiting for the RM is not billed until it is approved.
    if (shift.status !== 'APPROVED') return 0;
    const placement = await this.prisma.placement.findUnique({ where: { id: shift.placementId } });
    if (!placement || !this.isLiveIn(placement)) return 0;
    const start = shift.shiftDate.toISOString().slice(0, 10);
    const until = (shift.checkOutAt ?? new Date()).getTime();
    const days: string[] = [];
    for (let i = 1; i <= MAX_OPEN_DAYS; i++) {
      const d = addDays(start, i);
      const noon = Date.parse(`${d}T00:00:00Z`) + NOON_IST_UTC_MS;
      if (noon > until) break;
      // On duty at noon: inside one of the day's visits, not in a break between two.
      if (noon >= shift.checkInAt.getTime() && onDutyAt(shift, noon)) days.push(d);
    }
    if (!days.length) return 0;
    const res = await this.prisma.staffDailyAttendance.createMany({
      data: days.map((d) => ({
        staffId: shift.staffId,
        placementId: placement.id,
        branchId: placement.branchId,
        attendanceDate: dbDate(d),
        status: 'PRESENT' as const,
        markedBy: actorId ?? placement.rmId ?? shift.staffId,
        notes: 'Live-in: on duty at noon',
        // The staff member's own stay — the client confirms it like a check-in.
        source: 'STAFF_APP',
        clientStatus: 'PENDING',
      })),
      skipDuplicates: true,
    });
    return res.count;
  }

  /**
   * Every hour: each open live-in stay gets the day it has now been on duty
   * through noon. Same rule as at check-out — this just keeps attendance
   * (and so billing) current while the stay is still going.
   */
  @Cron('5 * * * *')
  async markOpenLiveInDays() {
    const open = await this.prisma.shiftLog.findMany({
      where: {
        checkInAt: { not: null }, checkOutAt: null,
        shiftDate: { gte: dbDate(addDays(istNow().date, -MAX_OPEN_DAYS)) },
      },
    });
    let marked = 0;
    for (const shift of open) marked += await this.markLiveInDays(shift).catch(() => 0);
    if (marked) this.logger.log(`[LIVE_IN] marked ${marked} day(s) present for open live-in stays`);
    return marked;
  }

  // ── no-shows (QA WP2.5, D3) ───────────────────────────────────────────────

  /**
   * Today's placements whose staff member has not checked in, with how late
   * they are. A placement counts when it is trial or confirmed, has started,
   * has not ended, is not on its weekly off, is a one-time visit only on its
   * day, and has no leave or office entry for today. A live-in already on
   * duty (open stay) is not a no-show. `withStartOnly`: only those with a
   * known shift start (the alerts need it; the day-end absent does not).
   */
  async noShows(opts: { withStartOnly: boolean; rmId?: string; branchId?: string; date?: string }) {
    const now = istNow();
    const today = opts.date ?? now.date;
    // A past day is over: no lateness to count, only "no check-in at all".
    const hhmm = opts.date && opts.date < now.date ? '23:59' : now.hhmm;
    const day = dbDate(today);
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const nowMin = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    const mine = opts.rmId
      ? (await this.prisma.staffApplicant.findMany({ where: { assignedRmId: opts.rmId }, select: { id: true } })).map((x) => x.id)
      : [];
    const rows = await this.prisma.placement.findMany({
      where: {
        status: { in: [...ACTIVE] },
        ...(opts.withStartOnly ? { shiftStart: { not: null } } : {}),
        ...(opts.rmId ? { OR: [{ rmId: opts.rmId }, { staffId: { in: mine } }] } : {}),
        ...(opts.branchId ? { branchId: opts.branchId } : {}),
      },
    });
    const staffRows = rows.length
      ? await this.prisma.staffApplicant.findMany({
          where: { id: { in: [...new Set(rows.map((p) => p.staffId))] } },
          select: { id: true, fullName: true, mobile: true, assignedRmId: true },
        })
      : [];
    const staffById = new Map(staffRows.map((x) => [x.id, x]));
    const all = rows.map((p) => ({ ...p, staff: staffById.get(p.staffId) ?? { id: p.staffId, fullName: 'Staff', mobile: '', assignedRmId: null } }));
    const out: { placement: (typeof all)[number]; startMin: number | null; lateMin: number | null }[] = [];
    for (const p of all) {
      const m = meta(p);
      if (m.visit_type === 'ONE_TIME') {
        const visit = (m.visit_date as string | undefined) ?? p.trialStartDate?.toISOString().slice(0, 10);
        if (visit !== today) continue;
      } else if (p.trialStartDate && p.trialStartDate.toISOString().slice(0, 10) > today) continue;
      if (p.exitDate && p.exitDate.toISOString().slice(0, 10) <= today) continue;
      if (p.weeklyOffDay !== null && p.weeklyOffDay === dow) continue;
      const checkedIn = await this.prisma.shiftLog.findFirst({
        where: { staffId: p.staffId, placementId: p.id, OR: [{ shiftDate: day, checkInAt: { not: null } }, { checkInAt: { not: null }, checkOutAt: null }] },
        select: { id: true },
      });
      if (checkedIn) continue;
      // Leave, or a day the office already entered (absent, half day…), is not a no-show.
      const entered = await this.prisma.staffDailyAttendance.findFirst({
        where: { staffId: p.staffId, attendanceDate: day, OR: [{ status: 'LEAVE' }, { placementId: p.id, source: { not: 'STAFF_APP' } }] },
        select: { id: true },
      });
      if (entered) continue;
      const startMin = p.shiftStart && /^\d{2}:\d{2}$/.test(p.shiftStart) ? Number(p.shiftStart.slice(0, 2)) * 60 + Number(p.shiftStart.slice(3, 5)) : null;
      // Placed later today than the shift's start: the first day starts tomorrow.
      const createdToday = istDateOf(p.createdAt) === today;
      const createdMin = createdToday ? istMinutesOf(p.createdAt) : -1;
      if (startMin !== null && createdToday && createdMin > startMin) continue;
      out.push({ placement: p, startMin, lateMin: startMin === null ? null : nowMin - startMin });
    }
    return out;
  }

  /** Has this alert already gone out for this placement today? */
  private async alerted(template: string, placementId: string, date: string) {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications
       WHERE template = ${template} AND payload->>'placement_id' = ${placementId} AND payload->>'date' = ${date}`;
    return (rows[0]?.n ?? 0) > 0;
  }

  /**
   * Every 5 minutes: no check-in 30 minutes after the shift start → the RM is
   * told (with the staff member's phone); at 60 minutes → the family is told
   * too (D3). Once per placement and day. Switch `no_show_alerts`.
   */
  @Cron('*/5 * * * *')
  async checkNoShows() {
    if (!(await this.appConfig.all()).features.no_show_alerts) return { rm: 0, family: 0 };
    const today = istNow().date;
    let rm = 0;
    let family = 0;
    for (const { placement: p, lateMin } of await this.noShows({ withStartOnly: true })) {
      if (lateMin === null || lateMin < NO_SHOW_RM_MIN) continue;
      const client = (await this.clientsById([p.clientId])).get(p.clientId);
      const payload = { placement_id: p.id, staff_id: p.staffId, date: today, shift_start: p.shiftStart, staff_phone: p.staff.mobile };
      if (!(await this.alerted('STAFF_NO_SHOW_RM', p.id, today))) {
        await this.notify(
          [p.rmId ?? p.staff.assignedRmId],
          `${p.staff.fullName} has not checked in`,
          `${p.staff.fullName} has not checked in at ${client?.customerName ?? 'the client'} (shift from ${p.shiftStart}, ${lateText(lateMin)} late). Call ${p.staff.mobile}.`,
          'STAFF_NO_SHOW_RM',
          payload,
        );
        rm++;
      }
      if (lateMin >= NO_SHOW_FAMILY_MIN && client?.userId && !(await this.alerted('STAFF_NO_SHOW_FAMILY', p.id, today))) {
        await this.notify(
          [client.userId],
          `${(p.staff.fullName ?? 'Your staff')} has not arrived yet`,
          `${(p.staff.fullName ?? 'Your staff')} has not checked in for the ${p.shiftStart} shift. Your Relationship Manager has been told and will contact you.`,
          'STAFF_NO_SHOW_FAMILY',
          payload,
        );
        family++;
      }
    }
    if (rm || family) this.logger.log(`[NO_SHOW] alerts: ${rm} to RMs, ${family} to families`);
    return { rm, family };
  }

  /**
   * 23:50 IST: a placement with no check-in all day, no leave and no office
   * entry is marked absent (source SYSTEM) (D3). Switch `no_show_alerts`.
   */
  @Cron('50 23 * * *', { timeZone: 'Asia/Kolkata' })
  async markNoShowAbsent(forDate?: string) {
    if (!forDate && !(await this.appConfig.all()).features.no_show_alerts) return 0;
    // The day being closed. A run that comes late — after midnight, because
    // the server was asleep or restarting — closes the day that just ended,
    // never the new one (found 2026-12-23: a 00:34 run marked the new day).
    const now = istNow();
    const target = forDate ?? (now.hhmm < '12:00' ? addDays(now.date, -1) : now.date);
    if (!forDate && now.hhmm >= '12:00' && now.hhmm < '23:00') return 0;
    if (target > now.date || (target === now.date && now.hhmm < '23:00')) {
      throw new BadRequestException(`${target} is not over yet — a day is closed from 23:00 on.`);
    }
    const day = dbDate(target);
    let marked = 0;
    for (const { placement: p } of await this.noShows({ withStartOnly: false, date: target })) {
      const r = await this.prisma.staffDailyAttendance.createMany({
        data: [{
          staffId: p.staffId, placementId: p.id, branchId: p.branchId, attendanceDate: day, status: 'ABSENT',
          markedBy: p.rmId ?? p.staff.assignedRmId ?? p.staffId, source: 'SYSTEM', clientStatus: 'NOT_REQUIRED',
          notes: 'No check-in all day (marked by the system)',
        }],
        skipDuplicates: true,
      });
      marked += r.count;
    }
    if (marked) this.logger.log(`[NO_SHOW] marked ${marked} day(s) absent`);
    return marked;
  }

  /** The RM's "not checked in" list: today, past the shift start, with the phone to call. */
  async noShowsForOffice(user: AuthUser) {
    const scope = user.role === 'RM' ? { rmId: user.id } : user.role === 'BM' && user.branchId ? { branchId: user.branchId } : {};
    const rows = (await this.noShows({ withStartOnly: true, ...scope })).filter((r) => (r.lateMin ?? 0) >= 0);
    const clients = await this.clientsById(rows.map((r) => r.placement.clientId));
    return {
      date: istNow().date,
      items: rows
        .sort((a, b) => (b.lateMin ?? 0) - (a.lateMin ?? 0))
        .map(({ placement: p, lateMin }) => ({
          placement_id: p.id,
          staff_id: p.staffId,
          staff_name: p.staff.fullName,
          staff_phone: p.staff.mobile,
          client_name: clients.get(p.clientId)?.customerName ?? null,
          shift_start: p.shiftStart,
          late_min: lateMin,
          late_text: lateText(lateMin ?? 0),
        })),
    };
  }

  // ── staff app ─────────────────────────────────────────────────────────────

  /** Where the staff member can check in today — for the app's picker. */
  async placementsForStaff(userId: string) {
    const staff = await this.staffOf(userId);
    const today = istNow().date;
    const { ok } = await this.checkInable(staff.id, today);
    const clients = await this.clientsById(ok.map((p) => p.clientId));
    const open = await this.openShift(staff.id);
    const items = await Promise.all(ok.map(async (p) => {
      const c = clients.get(p.clientId);
      const home = await this.homeOf(p);
      // A stay that began on an earlier day is still today's shift.
      const shift = open?.placementId === p.id
        ? open
        : await this.prisma.shiftLog.findFirst({ where: { staffId: staff.id, placementId: p.id, shiftDate: dbDate(today) } });
      return {
        placement_id: p.id,
        client_name: c?.customerName ?? 'Client',
        address: c?.address ?? null,
        home: home ? { lat: home.lat, lng: home.lng } : null,
        placement_type: p.placementType,
        visit_type: meta(p).visit_type === 'ONE_TIME' ? 'ONE_TIME' : 'REGULAR',
        live_in: this.isLiveIn(p),
        today: shift?.checkOutAt ? 'CHECKED_OUT' : shift?.checkInAt ? 'CHECKED_IN' : 'NOT_CHECKED_IN',
      };
    }));
    return { date: today, checked_in_at: open?.placementId ?? null, location_interval_sec: LOCATION_INTERVAL_SEC, placements: items };
  }

  async checkIn(userId: string, body: Record<string, unknown>, selfieFile?: Express.Multer.File) {
    const staff = await this.staffOf(userId);
    const today = istNow().date;
    const day = dbDate(today);
    const point = shiftPoint(body.latitude ?? body.lat, body.longitude ?? body.lng);
    const wanted = body.placement_id ? String(body.placement_id) : null;

    const { ok, all } = await this.checkInable(staff.id, today);
    if (!ok.length) {
      const visit = all.find((p) => meta(p).visit_type === 'ONE_TIME');
      throw new BadRequestException(
        visit
          ? `Your visit is on ${String(meta(visit).visit_date ?? visit.trialStartDate?.toISOString().slice(0, 10))} — you can check in on that day.`
          : 'No active placement — you can check in once your RM has placed you.',
      );
    }

    // Choose the house.
    let placement: Placement | undefined;
    if (wanted) {
      placement = ok.find((p) => p.id === wanted);
      if (!placement) throw new BadRequestException('You are not placed at that house today.');
    } else if (ok.length === 1) {
      placement = ok[0];
    } else if (point) {
      // Several houses: the one whose home is nearest to where the phone is.
      let best: { p: Placement; d: number } | null = null;
      for (const p of ok) {
        const h = await this.homeOf(p);
        if (!h) continue;
        const d = metersBetween(point, h);
        if (!best || d < best.d) best = { p, d };
      }
      placement = best?.p;
    }
    if (!placement) {
      throw new BadRequestException('You work at more than one house — choose where you are checking in (placement_id).');
    }

    await this.closeForgotten(staff.id);
    const open = await this.openShift(staff.id);
    if (open && open.placementId !== placement.id) {
      const other = open.placementId ? await this.prisma.placement.findUnique({ where: { id: open.placementId }, select: { clientId: true } }) : null;
      const name = other ? (await this.clientsById([other.clientId])).get(other.clientId)?.customerName : null;
      throw new BadRequestException(`You are checked in at ${name ?? 'another house'} — check out there first.`);
    }

    const home = await this.homeOf(placement);
    const distance = point && home ? metersBetween(point, home) : null;
    // WP4.6: a check-in made with no signal carries the phone's own time.
    // Within 12 hours (and today) it keeps that time; the RM reviews it.
    let now = new Date();
    let lateSync = false;
    if (body.recorded_at) {
      const at = new Date(String(body.recorded_at));
      if (Number.isNaN(at.getTime())) throw new BadRequestException('recorded_at must be an ISO date-time.');
      if (at.getTime() > Date.now() + LATE_SYNC_MS) throw new BadRequestException('The phone\'s clock is ahead. Set the right time and check in again.');
      if (Date.now() - at.getTime() > MAX_OFFLINE_MS || new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10) !== today) {
        throw new BadRequestException('This offline check-in is too old to send. Ask your RM to mark the day.');
      }
      if (Date.now() - at.getTime() > LATE_SYNC_MS) {
        now = at;
        lateSync = true;
      }
    }
    const hold: Hold = holdOf(point, distance) ?? (lateSync ? 'LATE_SYNC' : null);

    let shift: ShiftLog;
    let already = false;
    if (open) {
      // Pressed twice: nothing to change.
      shift = open;
      already = true;
    } else {
      const selfieId = await this.selfie(userId, placement.id, selfieFile, 'IN');
      const existing = await this.prisma.shiftLog.findFirst({ where: { staffId: staff.id, placementId: placement.id, shiftDate: day } });
      // Away from the house, or no location: the RM decides (D1, D2). Until then
      // the day is not billable and the family is not asked to confirm it.
      const status = hold ? 'PENDING' : 'APPROVED';
      const visit: ShiftVisit = {
        in: now.toISOString(), out: null,
        in_lat: point?.lat ?? null, in_lng: point?.lng ?? null,
        in_distance_m: distance, in_hold: hold, in_selfie_id: selfieId,
        ...(lateSync ? { in_synced_at: new Date().toISOString() } : {}),
      };
      const metaPatch = { check_in_distance_m: distance, check_in_hold: hold, check_in_selfie_id: selfieId, visits: [visit] } as unknown as Prisma.InputJsonObject;
      if (existing?.checkInAt) {
        // Back at the same house after checking out (e.g. after lunch): a new
        // visit of the same day (WP2.2). The earlier visits keep their own
        // times, so the break between them is not paid. A day already
        // waiting for the RM keeps waiting; the family's answer on the
        // earlier part of the day is kept.
        const visits = [...visitsOf(existing), visit];
        shift = await this.prisma.shiftLog.update({
          where: { id: existing.id },
          data: {
            checkOutAt: null, checkOutLat: null, checkOutLng: null,
            // A day the RM rejected or kept aside goes back to them with the new visit.
            status: hold || existing.status !== 'APPROVED' ? 'PENDING' : 'APPROVED',
            metadata: { ...(meta(existing) as object), reopened_at: now.toISOString(), visits: visits as unknown as Prisma.InputJsonArray },
          },
        });
      } else if (existing) {
        shift = await this.prisma.shiftLog.update({
          where: { id: existing.id },
          data: { checkInAt: now, checkInLat: point?.lat, checkInLng: point?.lng, status, metadata: { ...(meta(existing) as object), ...metaPatch } },
        });
      } else {
        shift = await this.prisma.shiftLog.create({
          data: {
            staffId: staff.id,
            placementId: placement.id,
            shiftDate: day,
            checkInAt: now,
            checkInLat: point?.lat,
            checkInLng: point?.lng,
            status,
            metadata: metaPatch,
          },
        });
      }

      // An approved check-in is billable at once — the same sync reviewShift()
      // does on APPROVED. Keyed by placement: the day belongs to the client
      // whose invoice carries it. A held one waits for the RM.
      if (shift.status !== 'APPROVED') await this.unbill(staff.id, placement.id, shift.shiftDate);
      else await this.prisma.staffDailyAttendance
        .upsert({
          where: { staffId_placementId_attendanceDate: { staffId: staff.id, placementId: placement.id, attendanceDate: day } },
          // From the staff app, so the client confirms it (M1). An HR or RM
          // entry for the same day keeps its own source: the update below
          // leaves source and client_status alone.
          create: { staffId: staff.id, placementId: placement.id, branchId: placement.branchId, attendanceDate: day, status: 'PRESENT', markedBy: userId, source: 'STAFF_APP', clientStatus: 'PENDING' },
          update: { status: 'PRESENT', branchId: placement.branchId, markedBy: userId },
        })
        .catch((e) => this.logger.warn(`attendance sync on check-in failed: ${e.message}`));

      const client = (await this.clientsById([placement.clientId])).get(placement.clientId);
      const where = howFar(distance);
      await this.notify(
        [client?.userId],
        `${(staff.fullName ?? 'Your staff')} checked in`,
        `Checked in at ${clock(shift.checkInAt ?? now)}${where ? ` · ${where}` : ''}`,
        'STAFF_CHECKED_IN',
        { placement_id: placement.id, staff_id: staff.id, shift_id: shift.id },
      );
      if (hold) {
        // The RM is told in both cases (today nobody was told when the location was missing).
        await this.notify(
          [placement.rmId ?? staff.assignedRmId],
          hold === 'FAR' ? 'Check-in away from home: review it' : hold === 'LATE_SYNC' ? 'Offline check-in sent late: review it' : 'Check-in without location: review it',
          hold === 'FAR'
            ? `${staff.fullName} checked in ${howFar(distance)} at ${client?.customerName ?? 'the client'}. Approve or reject it under Shifts.`
            : hold === 'LATE_SYNC'
              ? `${staff.fullName} checked in at ${client?.customerName ?? 'the client'} at ${clock(now)} with no signal; it reached us at ${clock(new Date())}. Approve or reject it under Shifts.`
              : `${staff.fullName} checked in at ${client?.customerName ?? 'the client'} without a location. Approve or reject it under Shifts.`,
          hold === 'FAR' ? 'STAFF_CHECKIN_FAR' : hold === 'LATE_SYNC' ? 'STAFF_CHECKIN_LATE_SYNC' : 'STAFF_CHECKIN_NO_LOCATION',
          { placement_id: placement.id, staff_id: staff.id, shift_id: shift.id, distance_m: distance },
        );
      }
    }

    // A caretaker's check-in opens today's patient check-in photo task (C4) —
    // once a day: a second visit does not ask for the patient photo again.
    const secondVisit = visitsOf(shift).length > 1;
    // Care that was over before this first check-in of the day is not counted against them (WP2.6).
    if (!already && !secondVisit) {
      await this.care.excuseBeforeCheckIn(placement.id, shift.checkInAt ?? now).catch((e) => this.logger.warn(`excuse before check-in: ${e.message}`));
    }
    const patientTask = already || secondVisit ? null : await this.care.onCheckIn(placement.id).catch((e) => {
      this.logger.warn(`patient check-in task: ${e.message}`);
      return null;
    });
    const client = (await this.clientsById([placement.clientId])).get(placement.clientId);
    return {
      success: true,
      attendanceId: shift.id,
      patient_checkin_task_id: patientTask,
      status: 'CHECKED_IN',
      already_checked_in: already,
      placement_id: placement.id,
      client_name: client?.customerName ?? 'Client',
      latitude: point?.lat ?? null,
      longitude: point?.lng ?? null,
      distance_m: distance,
      at_home: distance === null ? null : distance <= FAR_METERS,
      // APPROVED, or PENDING while the RM reviews it (away from the house / no location).
      visit_number: visitsOf(shift).length,
      ask_patient_photo: !secondVisit,
      review: shift.status,
      hold_reason: already ? ((visitsOf(shift).at(-1)?.in_hold as Hold) ?? null) : hold,
      review_message: shift.status === 'PENDING'
        ? hold === 'FAR' || (already && visitsOf(shift).at(-1)?.in_hold === 'FAR')
          ? `You are ${howFar(distance) ?? 'away from the house'}. Your RM will review this check-in.`
          : hold === 'LATE_SYNC'
            ? `Checked in at ${clock(now)} without signal. Your RM will review this check-in.`
            : 'Your location could not be read. Your RM will review this check-in.'
        : null,
      // This visit's own time (a second visit of the day, or one sent late offline).
      timestamp: already ? shift.checkInAt?.toISOString() : now.toISOString(),
      location_interval_sec: LOCATION_INTERVAL_SEC,
    };
  }

  async checkOut(userId: string, body: Record<string, unknown>, selfieFile?: Express.Multer.File) {
    const staff = await this.staffOf(userId);
    const today = istNow().date;
    const day = dbDate(today);
    const point = shiftPoint(body.latitude ?? body.lat, body.longitude ?? body.lng);
    const open = await this.openShift(staff.id, body.placement_id ? String(body.placement_id) : undefined);
    if (!open) {
      const done = await this.prisma.shiftLog.findFirst({ where: { staffId: staff.id, shiftDate: day, checkOutAt: { not: null } } });
      throw new BadRequestException(done ? 'You have already checked out today.' : 'No check-in found for today — check in before checking out');
    }
    const now = new Date();
    const placement = open.placementId ? await this.prisma.placement.findUnique({ where: { id: open.placementId } }) : null;
    const home = placement ? await this.homeOf(placement) : null;
    const distance = point && home ? metersBetween(point, home) : null;
    // Same rule as the check-in: a far check-out, or one without a location, waits for the RM.
    const hold = holdOf(point, distance);
    const selfieId = open.placementId ? await this.selfie(userId, open.placementId, selfieFile, 'OUT') : null;
    // Close the open visit of the day (WP2.2).
    const visits = visitsOf(open);
    const last = visits[visits.length - 1];
    if (last && !last.out) {
      Object.assign(last, {
        out: now.toISOString(), out_lat: point?.lat ?? null, out_lng: point?.lng ?? null,
        out_distance_m: distance, out_hold: hold, out_selfie_id: selfieId,
      });
    }
    const shift = await this.prisma.shiftLog.update({
      where: { id: open.id },
      data: {
        checkOutAt: now,
        checkOutLat: point?.lat,
        checkOutLng: point?.lng,
        ...(hold && open.status === 'APPROVED' ? { status: 'PENDING' as const } : {}),
        metadata: {
          ...(meta(open) as object),
          check_out_distance_m: distance, check_out_hold: hold, check_out_selfie_id: selfieId, away_notified: false,
          visits: visits as unknown as Prisma.InputJsonArray,
        },
      },
    });
    if (hold && placement) {
      await this.unbill(staff.id, placement.id, open.shiftDate);
      await this.notify(
        [placement.rmId ?? staff.assignedRmId],
        hold === 'FAR' ? 'Check-out away from home: review it' : 'Check-out without location: review it',
        `${staff.fullName} checked out ${hold === 'FAR' ? howFar(distance) : 'without a location'} at ${clock(now)}. Approve or reject the shift under Shifts.`,
        hold === 'FAR' ? 'STAFF_CHECKOUT_FAR' : 'STAFF_CHECKOUT_NO_LOCATION',
        { placement_id: placement.id, staff_id: staff.id, shift_id: shift.id, distance_m: distance },
      );
    }
    // The visits added up — a break between two visits is not work.
    const workedMs = workedMsOf(shift, now.getTime());

    // An hourly placement is billed on the hours worked, so the day carries them.
    if (placement?.placementType === 'TEMPORARY' && shift.status === 'APPROVED') {
      const hours = workedHoursOf(shift, now.getTime());
      await this.prisma.staffDailyAttendance
        // On the day the shift began — a night shift's hours belong to the evening it started.
        .updateMany({ where: { staffId: staff.id, placementId: placement.id, attendanceDate: open.shiftDate }, data: { hoursWorked: Math.min(hours, 99.9) } })
        .catch((e) => this.logger.warn(`hours on check-out failed: ${e.message}`));
    }

    // A live-in stay: every day after the first that it was on duty at noon is
    // a duty. The hourly job keeps this current; doing it here as well means a
    // stay closed between two runs is never short a day.
    const liveInDays = await this.markLiveInDays(shift, userId).catch(() => 0);

    if (placement) {
      const client = (await this.clientsById([placement.clientId])).get(placement.clientId);
      await this.notify(
        [client?.userId],
        `${(staff.fullName ?? 'Your staff')} checked out`,
        `Checked out at ${clock(now)} · ${duration(workedMs)}`,
        'STAFF_CHECKED_OUT',
        { placement_id: placement.id, staff_id: staff.id, shift_id: shift.id },
      );
    }

    return {
      success: true,
      attendanceId: shift.id,
      status: 'CHECKED_OUT',
      placement_id: shift.placementId,
      latitude: point?.lat ?? null,
      longitude: point?.lng ?? null,
      distance_m: distance,
      worked: duration(workedMs),
      visits: visitsOf(shift).map((v) => ({ in: v.in, out: v.out })),
      review: shift.status,
      hold_reason: hold,
      review_message: shift.status === 'PENDING' ? 'Your RM will review this shift before it counts.' : null,
      live_in_days_marked: liveInDays,
      timestamp: shift.checkOutAt?.toISOString(),
    };
  }

  /**
   * Location while checked in: { points: [{ latitude, longitude, accuracy?, battery?, recorded_at? }] }
   * (or one point at the top level). Points collected offline can come in one batch.
   */
  async addLocation(userId: string, body: Record<string, unknown>) {
    const staff = await this.staffOf(userId);
    const open = await this.openShift(staff.id);
    if (!open || !open.placementId) {
      throw new BadRequestException('You are not checked in — location is shared only during a shift.');
    }
    const raw = Array.isArray(body.points) ? (body.points as Record<string, unknown>[]) : [body];
    if (!raw.length) throw new BadRequestException('Send at least one point.');
    if (raw.length > MAX_POINTS) throw new BadRequestException(`Send at most ${MAX_POINTS} points at a time.`);

    const now = Date.now();
    const from = (open.checkInAt ?? new Date(now)).getTime() - 60_000;
    const parsed = raw.map((r, i) => {
      const p = optPoint(r.latitude ?? r.lat, r.longitude ?? r.lng, `points[${i}]`);
      if (!p) throw new BadRequestException(`points[${i}]: latitude and longitude are required.`);
      const at = r.recorded_at ? new Date(String(r.recorded_at)) : new Date(now);
      if (Number.isNaN(at.getTime())) throw new BadRequestException(`points[${i}].recorded_at must be an ISO date-time.`);
      const acc = num(r.accuracy ?? r.accuracy_m);
      const bat = num(r.battery ?? r.battery_pct);
      return { ...p, at, accuracy: acc === null ? null : Math.round(acc), battery: bat === null ? null : Math.max(0, Math.min(100, Math.round(bat))) };
    });

    // Only points inside the shift, and at most one per MIN_GAP_MS.
    const last = await this.prisma.staffLocationPing.findFirst({ where: { shiftLogId: open.id }, orderBy: { recordedAt: 'desc' } });
    let prev = last?.recordedAt.getTime() ?? -Infinity;
    // WP4.3: a point that needs an impossible speed from the last good one is a GPS jump.
    let prevPoint: TimedPoint | null = last && inIndia(Number(last.lat), Number(last.lng)) ? { lat: Number(last.lat), lng: Number(last.lng), at: last.recordedAt } : null;
    const keep: typeof parsed = [];
    for (const p of parsed.sort((a, b) => a.at.getTime() - b.at.getTime())) {
      const t = p.at.getTime();
      if (t < from || t > now + 2 * 60_000) continue;
      if (t - prev < MIN_GAP_MS) continue;
      // Not in India (or latitude and longitude swapped, which drew the "Arctic line"): not a real fix.
      if (!inIndia(p.lat, p.lng)) continue;
      if (prevPoint && isJump(prevPoint, p)) continue;
      keep.push(p);
      prev = t;
      prevPoint = p;
    }
    if (keep.length) {
      await this.prisma.staffLocationPing.createMany({
        data: keep.map((p) => ({
          staffId: staff.id,
          placementId: open.placementId!,
          shiftLogId: open.id,
          lat: p.lat,
          lng: p.lng,
          accuracyM: p.accuracy,
          batteryPct: p.battery,
          recordedAt: p.at,
        })),
      });
      await this.checkAway(open, staff);
    }
    return { accepted: keep.length, dropped: parsed.length - keep.length, next_in_sec: LOCATION_INTERVAL_SEC };
  }

  /** Two points in a row away from home → tell the client and the RM, once until they are back. */
  private async checkAway(shift: ShiftLog, staff: { id: string; fullName: string | null; assignedRmId: string | null }) {
    const placement = await this.prisma.placement.findUnique({ where: { id: shift.placementId! } });
    if (!placement) return;
    const home = await this.homeOf(placement);
    if (!home) return;
    const lastTwo = await this.prisma.staffLocationPing.findMany({ where: { shiftLogId: shift.id }, orderBy: { recordedAt: 'desc' }, take: 2 });
    const dist = lastTwo.map((p) => metersBetween({ lat: Number(p.lat), lng: Number(p.lng) }, home));
    const fresh = await this.prisma.shiftLog.findUnique({ where: { id: shift.id } });
    const m = meta(fresh ?? shift);
    const away = dist.length === 2 && dist.every((d) => d > FAR_METERS);
    if (away && m.away_notified !== true) {
      await this.prisma.shiftLog.update({ where: { id: shift.id }, data: { metadata: { ...(m as object), away_notified: true } as Prisma.InputJsonObject } });
      const client = (await this.clientsById([placement.clientId])).get(placement.clientId);
      const where = howFar(dist[0]);
      await this.notify(
        [client?.userId, placement.rmId ?? staff.assignedRmId],
        `${(staff.fullName ?? 'Your staff')} is away from home`,
        `${staff.fullName} is ${where} during the shift (${clock(lastTwo[0].recordedAt)}).`,
        'STAFF_AWAY_FROM_HOME',
        { placement_id: placement.id, staff_id: staff.id, shift_id: shift.id, distance_m: dist[0] },
      );
    } else if (!away && dist.length && dist[0] <= FAR_METERS && m.away_notified === true) {
      await this.prisma.shiftLog.update({ where: { id: shift.id }, data: { metadata: { ...(m as object), away_notified: false } as Prisma.InputJsonObject } });
    }
  }

  // ── client app ────────────────────────────────────────────────────────────

  /** The finance customer behind a client login. Office roles get null (they are not a household). */
  private async customerOf(user: AuthUser) {
    const c = await this.prisma.financeCustomer.findFirst({ where: { userId: user.id }, select: { id: true, customerName: true } });
    if (!c && user.role === 'CLIENT') throw new ForbiddenException('No client account is linked to this login.');
    return c;
  }

  /** A placement of this staff member at this client, the active one first. Office roles: any placement. */
  private async placementAtClient(user: AuthUser, staffId: string, activeOnly: boolean) {
    const customer = await this.customerOf(user);
    const p = await this.prisma.placement.findFirst({
      where: { staffId, ...(customer ? { clientId: customer.id } : {}), ...(activeOnly ? { status: { in: [...ACTIVE] } } : {}) },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    });
    if (!p) throw new ForbiddenException('This staff member does not work at your home.');
    return p;
  }

  /** CHECKED_IN / CHECKED_OUT / NOT_CHECKED_IN for today, counting a stay that began earlier. */
  async dutyStatus(staffId: string, placementId: string): Promise<'CHECKED_IN' | 'CHECKED_OUT' | 'NOT_CHECKED_IN'> {
    if (await this.openShift(staffId, placementId)) return 'CHECKED_IN';
    const today = await this.prisma.shiftLog.findFirst({
      where: { staffId, placementId, shiftDate: dbDate(istNow().date) },
    });
    return today?.checkOutAt ? 'CHECKED_OUT' : today?.checkInAt ? 'CHECKED_IN' : 'NOT_CHECKED_IN';
  }

  private async shiftView(p: Placement, day: Date) {
    // A stay or night shift that began on an earlier day is still today's.
    const shift = (await this.openShift(p.staffId, p.id))
      ?? await this.prisma.shiftLog.findFirst({ where: { staffId: p.staffId, placementId: p.id, shiftDate: day } });
    const home = await this.homeOf(p);
    const open = !!(shift?.checkInAt && !shift.checkOutAt);
    const latest = open ? await this.prisma.staffLocationPing.findFirst({ where: { shiftLogId: shift!.id }, orderBy: { recordedAt: 'desc' } }) : null;
    // An old swapped or foreign point is never shown as where the staff is.
    const last = latest && inIndia(Number(latest.lat), Number(latest.lng)) ? latest : null;
    const pt = last
      ? { lat: Number(last.lat), lng: Number(last.lng), at: last.recordedAt, accuracy_m: last.accuracyM, battery_pct: last.batteryPct }
      : open && shift?.checkInLat != null && shift.checkInLng != null
        ? { lat: Number(shift.checkInLat), lng: Number(shift.checkInLng), at: shift.checkInAt!, accuracy_m: null, battery_pct: null }
        : null;
    const d = pt && home ? metersBetween(pt, home) : null;
    // WP4.3: once updates stop, the last point is history: say when it was, not "at home".
    const stale = !!pt && Date.now() - pt.at.getTime() > STALE_MS;
    const seen = pt ? pt.at.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }) : null;
    return {
      shift,
      home,
      status: shift?.checkOutAt ? 'CHECKED_OUT' : shift?.checkInAt ? 'PRESENT' : 'NOT_CHECKED_IN',
      last: pt
        ? {
            at: pt.at.toISOString(),
            lat: pt.lat,
            lng: pt.lng,
            accuracy_m: pt.accuracy_m,
            distance_m: d,
            at_home: stale || d === null ? null : d <= FAR_METERS,
            label: stale ? `Last seen ${seen}` : howFar(d),
            stale,
            battery_pct: pt.battery_pct ?? null,
          }
        : null,
    };
  }

  /** Every staff member working at this home today (one entry per active placement). */
  async todayForClient(user: AuthUser) {
    const customer = await this.customerOf(user);
    if (!customer) return { staffCode: null, todayStatus: 'NO_ACTIVE_PLACEMENT', staff: [] };
    const day = dbDate(istNow().date);
    const placements = await this.prisma.placement.findMany({
      where: { clientId: customer.id, status: { in: [...ACTIVE] } },
      orderBy: { createdAt: 'desc' },
    });
    const staffRows = await this.prisma.staffApplicant.findMany({
      where: { id: { in: placements.map((p) => p.staffId) } },
      select: { id: true, staffCode: true, fullName: true, series: true },
    });
    const byId = new Map(staffRows.map((s) => [s.id, s]));
    const staff = await Promise.all(placements.map(async (p) => {
      const s = byId.get(p.staffId);
      const v = await this.shiftView(p, day);
      return {
        staff_id: p.staffId,
        placement_id: p.id,
        staff_code: s?.staffCode ?? null,
        name: s?.fullName ?? null,
        series: s?.series ?? null,
        series_label: s?.series ? SERIES_LABEL[s.series] ?? s.series : null,
        status: v.status,
        check_in: v.shift?.checkInAt?.toISOString() ?? null,
        check_out: v.shift?.checkOutAt?.toISOString() ?? null,
        gps_verified: !!(v.shift?.checkInLat && v.shift?.checkInLng),
        check_in_distance_m: (meta(v.shift ?? { metadata: {} }).check_in_distance_m as number | null | undefined) ?? null,
        last_location: v.last,
      };
    }));
    // The first staff member's fields at the top level, as before, so older app builds keep working.
    const first = staff[0];
    return {
      staffCode: first?.staff_code ?? null,
      staffName: first?.name ?? null,
      todayStatus: first ? (first.status === 'NOT_CHECKED_IN' ? 'NOT_CHECKED_IN' : first.status) : 'NO_ACTIVE_PLACEMENT',
      checkInTime: first?.check_in ?? null,
      checkOutTime: first?.check_out ?? null,
      gpsVerified: first?.gps_verified ?? false,
      date: istNow().date,
      staff,
    };
  }

  /** Days worked at this home only — never the staff member's days at other houses. */
  async historyForClient(user: AuthUser, q: { staff_id?: string; from?: string; to?: string }) {
    const customer = await this.customerOf(user);
    if (!customer) return { totalPresent: 0, totalAbsent: 0, history: [] };
    const today = istNow().date;
    const to = q.to ? parseDate(q.to, 'to') : today;
    const from = q.from ? parseDate(q.from, 'from') : addDays(to, -29);
    if (from > to) throw new BadRequestException('from is after to.');
    if (Date.parse(to) - Date.parse(from) > 92 * 86_400_000) throw new BadRequestException('Ask for at most 3 months at a time.');
    const placements = await this.prisma.placement.findMany({
      where: { clientId: customer.id, ...(q.staff_id ? { staffId: q.staff_id } : {}) },
      select: { id: true, staffId: true, placementType: true, shiftStart: true },
    });
    // WP4.3: a check-in more than 15 minutes after the shift start is LATE, not "on time".
    const startOf = new Map(placements.map((p) => [p.id, p.shiftStart]));
    const lateBy = (s: { placementId: string | null; checkInAt: Date | null }) => {
      const start = s.placementId ? startOf.get(s.placementId) : null;
      if (!start || !s.checkInAt || !/^\d{2}:\d{2}/.test(start)) return null;
      const ist = new Date(s.checkInAt.getTime() + 330 * 60_000);
      const m = ist.getUTCHours() * 60 + ist.getUTCMinutes() - (Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5)));
      return m > 15 && m < 12 * 60 ? m : null;
    };
    const shifts = placements.length
      ? await this.prisma.shiftLog.findMany({
          where: { placementId: { in: placements.map((p) => p.id) }, shiftDate: { gte: dbDate(from), lte: dbDate(to) } },
          orderBy: [{ shiftDate: 'desc' }, { checkInAt: 'desc' }],
          include: { staff: { select: { fullName: true, staffCode: true } } },
        })
      : [];
    return {
      from,
      to,
      totalPresent: shifts.filter((s) => s.checkInAt && s.status !== 'REJECTED').length,
      totalAbsent: shifts.filter((s) => !s.checkInAt || s.status === 'REJECTED').length,
      history: shifts.map((s) => ({
        date: s.shiftDate.toISOString().slice(0, 10),
        staff_id: s.staffId,
        staff_name: s.staff.fullName,
        placement_id: s.placementId,
        status: s.checkInAt && s.status !== 'REJECTED' ? (lateBy(s) ? 'LATE' : 'PRESENT') : 'ABSENT',
        late_by_min: s.checkInAt && s.status !== 'REJECTED' ? lateBy(s) : null,
        checkIn: s.checkInAt?.toISOString() ?? null,
        checkOut: s.checkOutAt?.toISOString() ?? null,
        worked: s.checkInAt && s.checkOutAt ? duration(workedMsOf(s)) : null,
        visits: visitsOf(s).map((v) => ({ in: v.in, out: v.out })),
      })),
    };
  }

  /** Where the staff member is now — only while they are checked in at this home. */
  async locationForClient(user: AuthUser, staffId: string) {
    const p = await this.placementAtClient(user, staffId, true);
    const day = dbDate(istNow().date);
    const v = await this.shiftView(p, day);
    const open = v.status === 'PRESENT';
    const trail = open
      ? await this.prisma.staffLocationPing.findMany({ where: { shiftLogId: v.shift!.id }, orderBy: { recordedAt: 'asc' }, take: 300 })
      : [];
    const checkInPoint =
      v.shift?.checkInLat != null && v.shift.checkInLng != null
        ? { lat: Number(v.shift.checkInLat), lng: Number(v.shift.checkInLng) }
        : null;
    const ciDist = checkInPoint && v.home ? metersBetween(checkInPoint, v.home) : null;
    return {
      staff_id: staffId,
      placement_id: p.id,
      status: v.status,
      check_in: v.shift?.checkInAt
        ? { at: v.shift.checkInAt.toISOString(), ...(checkInPoint ?? { lat: null, lng: null }), distance_m: ciDist, label: howFar(ciDist) }
        : null,
      check_out: v.shift?.checkOutAt ? { at: v.shift.checkOutAt.toISOString() } : null,
      // Never shown outside the shift.
      last: open ? v.last : null,
      home: v.home ? { lat: v.home.lat, lng: v.home.lng } : null,
      // Older pings may still hold GPS jumps: the map never draws them.
      trail: withoutJumps(trail.map((t) => ({ at: t.recordedAt, lat: Number(t.lat), lng: Number(t.lng) })).filter((t) => inIndia(t.lat, t.lng)))
        .map((t) => ({ at: t.at.toISOString(), lat: t.lat, lng: t.lng })),
      far_meters: FAR_METERS,
      next_refresh_sec: open ? 60 : null,
    };
  }

  /** The latest photo document of the staff member, if any. */
  private async photoDoc(staffId: string) {
    const emp = await this.prisma.employee.findFirst({ where: { staffApplicantId: staffId, deletedAt: null }, select: { id: true } });
    if (!emp) return null;
    return this.prisma.employeeDocument.findFirst({
      where: { employeeId: emp.id, type: { contains: 'photo', mode: 'insensitive' }, NOT: { status: { in: ['REJECTED', 'Rejected', 'rejected'] } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
  }

  /**
   * Who is working in this home. Only staff placed here (now or before). Never:
   * Aadhaar, home address, bank, documents, salary.
   */
  async profileForClient(user: AuthUser, staffId: string) {
    const p = await this.placementAtClient(user, staffId, false);
    const staff = await this.prisma.staffApplicant.findUnique({ where: { id: staffId }, include: { verificationTracks: true } });
    if (!staff) throw new NotFoundException('Staff record not found');
    const m = meta(staff);
    const track = (t: string) => staff.verificationTracks.find((v) => v.trackType === t)?.status === 'CLEAR';
    const rmId = p.rmId ?? staff.assignedRmId;
    const rm = rmId ? await this.prisma.user.findUnique({ where: { id: rmId }, select: { fullName: true, phone: true } }).catch(() => null) : null;
    const photo = await this.photoDoc(staffId);
    const required = (staff.series && REQUIRED_TRACKS[staff.series]) || [];
    const pvOk = staff.series === 'MAID' ? staff.pvStatus !== 'ADVERSE' : staff.pvStatus === 'CLEAR';
    return {
      staff_id: staff.id,
      staff_code: staff.staffCode,
      full_name: staff.fullName,
      first_name: firstName(staff.fullName),
      photo_url: photo ? `/client/staff/${staff.id}/photo` : null,
      phone: staff.mobile,
      age: ageFrom(staff.dateOfBirth),
      gender: (m.gender as string | undefined) ?? null,
      series: staff.series,
      series_label: staff.series ? SERIES_LABEL[staff.series] ?? staff.series : null,
      language_tier: staff.languageTier,
      language_tier_label: staff.languageTier ? LANGUAGE_TIER_LABEL[staff.languageTier] : null,
      city: (m.city as string | undefined) ?? null,
      hometown: (m.hometown as string | undefined) ?? null,
      experience_years: num(m.experience_years),
      emergency_contact_name: staff.emergencyContactName ?? null,
      verification: {
        is_verified: required.every((t) => track(t)) && pvOk,
        police_verification: staff.pvStatus,
        id_verified: track('AADHAAR_EKYC'),
        health_screening: required.includes('HEALTH_SCREENING') ? track('HEALTH_SCREENING') : null,
        video_certified: !!staff.videoCertId,
        trained: TRAINED_STAGES.includes(staff.pipelineStage),
      },
      placement: {
        placement_id: p.id,
        status: p.status,
        status_label: PLACEMENT_STATUS_LABEL[p.status] ?? p.status,
        placement_type: p.placementType,
        visit_type: meta(p).visit_type === 'ONE_TIME' ? 'ONE_TIME' : 'REGULAR',
        start_date: p.trialStartDate?.toISOString().slice(0, 10) ?? p.createdAt.toISOString().slice(0, 10),
        shift_hours: p.shiftHours != null ? Number(p.shiftHours) : null,
      },
      rm: rm ? { name: rm.fullName, phone: rm.phone } : null,
      // Legacy fields, so older app builds keep working.
      staffId: staff.id,
      staffCode: staff.staffCode,
      fullName: staff.fullName,
      isVerified: required.every((t) => track(t)) && pvOk,
      pvStatus: staff.pvStatus,
      videoCertAvailable: !!staff.videoCertId,
    };
  }

  async photoForClient(user: AuthUser, staffId: string) {
    await this.placementAtClient(user, staffId, false);
    const doc = await this.photoDoc(staffId);
    if (!doc) throw new NotFoundException('No photo on file for this staff member.');
    return this.documents.getFileDetails(doc.id);
  }

  // ── housekeeping ──────────────────────────────────────────────────────────

  /** Location points are kept 30 days. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeOldPoints() {
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000);
    const r = await this.prisma.staffLocationPing.deleteMany({ where: { recordedAt: { lt: cutoff } } });
    if (r.count) this.logger.log(`purged ${r.count} location points older than ${KEEP_DAYS} days`);
    return r.count;
  }
}

/**
 * Verification tracks each series needs, besides police verification. Keyed by
 * the long StaffSeries values (not UC/SC short codes) — keying by short codes once
 * made every lookup miss and showed unverified staff as verified.
 */
const REQUIRED_TRACKS: Record<string, string[]> = {
  DRIVER: ['AADHAAR_EKYC', 'SARATHI_API', 'ECHALLAN_API', 'HEALTH_SCREENING'],
  SKILLED_CARE: ['AADHAAR_EKYC', 'HEALTH_SCREENING'],
  UNSKILLED_CARE: ['AADHAAR_EKYC'],
  MAID: ['AADHAAR_EKYC'],
  COOK: ['AADHAAR_EKYC', 'HEALTH_SCREENING'],
};
