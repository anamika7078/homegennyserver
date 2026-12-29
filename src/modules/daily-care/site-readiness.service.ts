import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { AppConfigService } from '../health/app-config.service';
import { ACTIVE_PLACEMENT, CARE_SERIES, CareAccessService, addDays, dbDate, istNow } from './care-access.service';
import { FAR_METERS } from './checkins.service';

/**
 * Before "tasks only at the client's house" is switched on (CARE_ROUTINES_PLAN.md
 * R7, D13): which homes would block their caregiver. A home with no saved pin,
 * or whose caregiver's check-ins are mostly far from it, means a wrong address —
 * fix the pin first, or the caregiver cannot tick anything once the switch is on.
 */

export type Readiness = 'NO_PIN' | 'FAR' | 'NO_CHECKINS' | 'OK';
const DAYS = 14;

@Injectable()
export class SiteReadinessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly appConfig: AppConfigService,
  ) {}

  async report(user: AuthUser) {
    const scope =
      user.role === 'RM' ? Prisma.sql`AND (p.rm_id = ${user.id}::uuid OR s.assigned_rm_id = ${user.id}::uuid)`
      : user.role === 'BM' && user.branchId ? Prisma.sql`AND p.branch_id = ${user.branchId}::uuid`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ id: string; client_id: string; client_name: string | null; staff_name: string | null; series: string; metadata: Prisma.JsonValue }[]>`
      SELECT p.id, p.client_id, c.customer_name AS client_name, s.full_name AS staff_name, s.series::text AS series, p.metadata
        FROM placements p
        JOIN staff_applicants s ON s.id = p.staff_id
        LEFT JOIN finance_customers c ON c.id = p.client_id
       WHERE p.status::text = ANY(${ACTIVE_PLACEMENT}::text[])
         AND s.series::text = ANY(${CARE_SERIES as string[]}::text[])
         ${scope}
       ORDER BY c.customer_name, s.full_name`;
    const since = dbDate(addDays(istNow().date, -DAYS));
    const shifts = rows.length
      ? await this.prisma.shiftLog.findMany({
          where: { placementId: { in: rows.map((r) => r.id) }, shiftDate: { gte: since }, checkInAt: { not: null } },
          select: { placementId: true, metadata: true },
        })
      : [];
    const items: { status: Readiness; [k: string]: unknown }[] = [];
    for (const r of rows) {
      const home = await this.access.homeOf({ clientId: r.client_id, metadata: r.metadata });
      const d = shifts
        .filter((x) => x.placementId === r.id)
        .map((x) => Number(((x.metadata ?? {}) as Record<string, unknown>).check_in_distance_m))
        .filter((n) => Number.isFinite(n))
        .sort((a, z) => a - z);
      const median = d.length ? d[Math.floor(d.length / 2)] : null;
      const far = d.filter((n) => n > FAR_METERS).length;
      const status: Readiness = !home ? 'NO_PIN' : !d.length ? 'NO_CHECKINS' : median! > FAR_METERS ? 'FAR' : 'OK';
      items.push({
        placement_id: r.id,
        client: { id: r.client_id, name: r.client_name },
        staff_name: r.staff_name,
        series: r.series,
        status,
        home_pin: home ? { source: home.source } : null,
        checkins_14d: d.length,
        far_checkins: far,
        median_distance_m: median,
        what_to_do:
          status === 'NO_PIN' ? 'Save the home location for this client (address pin).'
          : status === 'FAR' ? `Most check-ins are over ${FAR_METERS} m from the saved pin: check the client's address pin.`
          : status === 'NO_CHECKINS' ? `No check-in in the last ${DAYS} days: cannot tell yet.`
          : null,
      });
    }
    const count = (s: Readiness) => items.filter((i) => i.status === s).length;
    return {
      switch_on: !!(await this.appConfig.all()).features.care_needs_checkin,
      far_meters: FAR_METERS,
      days: DAYS,
      summary: { total: items.length, ok: count('OK'), no_pin: count('NO_PIN'), far: count('FAR'), no_checkins: count('NO_CHECKINS') },
      ready: items.every((i) => i.status === 'OK' || i.status === 'NO_CHECKINS'),
      items,
    };
  }
}
