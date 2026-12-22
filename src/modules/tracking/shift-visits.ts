import { Prisma } from '@prisma/client';

/**
 * The visits of one shift day (QA_FIX_PLAN WP2.2, report R3).
 *
 * A shift is one row per staff, placement and IST day. "Check in again" at the
 * same house used to reopen that row and drop its check-out, so 20:44–20:50
 * then 22:00–22:53 was paid as 20:44–22:53 (2 h 09 m). Each check-in /
 * check-out pair is now a visit in `metadata.visits`, with its own time,
 * location, distance and selfie; hours worked are the sum of the visits.
 *
 * Kept in the shift's metadata rather than a new table: no migration on the
 * one production database, and a shift row from before this change (no
 * `visits`) reads as one visit from its check-in to its check-out.
 */
export interface ShiftVisit {
  in: string;
  out: string | null;
  in_lat?: number | null;
  in_lng?: number | null;
  out_lat?: number | null;
  out_lng?: number | null;
  in_distance_m?: number | null;
  out_distance_m?: number | null;
  /** FAR | NO_LOCATION | null — why the visit waits for the RM. */
  in_hold?: string | null;
  out_hold?: string | null;
  in_selfie_id?: string | null;
  out_selfie_id?: string | null;
  /** Closed by the system because the check-out was forgotten. */
  auto_closed?: boolean;
}

type ShiftLike = { checkInAt: Date | null; checkOutAt: Date | null; metadata: Prisma.JsonValue };

function metaOf(s: { metadata: Prisma.JsonValue }): Record<string, unknown> {
  return (s.metadata && typeof s.metadata === 'object' ? s.metadata : {}) as Record<string, unknown>;
}

export function visitsOf(s: ShiftLike): ShiftVisit[] {
  const v = metaOf(s).visits;
  if (Array.isArray(v) && v.length) {
    // The shift's own columns stay the record of the first check-in and the
    // last check-out, so a time corrected there is what counts.
    const list = (v as unknown as ShiftVisit[]).map((x) => ({ ...x }));
    if (s.checkInAt) list[0].in = s.checkInAt.toISOString();
    const last = list[list.length - 1];
    if (s.checkOutAt && last.out) last.out = s.checkOutAt.toISOString();
    return list;
  }
  if (!s.checkInAt) return [];
  const m = metaOf(s);
  return [{
    in: s.checkInAt.toISOString(),
    out: s.checkOutAt?.toISOString() ?? null,
    in_distance_m: typeof m.check_in_distance_m === 'number' ? m.check_in_distance_m : null,
    out_distance_m: typeof m.check_out_distance_m === 'number' ? m.check_out_distance_m : null,
    in_hold: (m.check_in_hold as string | null) ?? null,
    out_hold: (m.check_out_hold as string | null) ?? null,
    in_selfie_id: (m.check_in_selfie_id as string | null) ?? null,
    out_selfie_id: (m.check_out_selfie_id as string | null) ?? null,
  }];
}

/** Time actually worked: the visits added up (an open visit runs to `now`). */
export function workedMsOf(s: ShiftLike, now = Date.now()): number {
  let ms = 0;
  for (const v of visitsOf(s)) {
    const a = Date.parse(v.in);
    const b = v.out ? Date.parse(v.out) : now;
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) ms += b - a;
  }
  return ms;
}

/** Hours to one decimal, as staff_daily_attendance.hours_worked keeps them. */
export function workedHoursOf(s: ShiftLike, now = Date.now()): number {
  return Math.min(Math.round((workedMsOf(s, now) / 3_600_000) * 10) / 10, 99.9);
}

/** Whether the staff member was on a visit at this moment. */
export function onDutyAt(s: ShiftLike, at: number, now = Date.now()): boolean {
  return visitsOf(s).some((v) => {
    const a = Date.parse(v.in);
    const b = v.out ? Date.parse(v.out) : now;
    return at >= a && at <= b;
  });
}

/** Any visit of the day was away from the house or had no location. */
export function heldVisit(s: ShiftLike): ShiftVisit | null {
  const list = visitsOf(s);
  for (let i = list.length - 1; i >= 0; i--) if (list[i].in_hold || list[i].out_hold) return list[i];
  return null;
}
