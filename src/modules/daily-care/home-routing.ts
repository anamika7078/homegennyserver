/**
 * One home, one or more caregivers (CARE_ROUTINES_PLAN.md R1/R2).
 *
 * The care plan belongs to the home: every caretaker placement there holds the
 * same plan (copied on save). Each task time belongs to the Day or the Night
 * section, and goes to the ONE caregiver on duty at that time — so a home with a
 * day and a night caregiver never gets the same dose twice, and a 12-hour day
 * caregiver is never marked "missed" for the 22:00 medicine.
 *
 * Pure functions only; the service loads the placements and settings.
 */
import { StaffSeries } from '@prisma/client';

export type Section = 'DAY' | 'NIGHT';
export const SECTIONS: Section[] = ['DAY', 'NIGHT'];

export interface SectionBounds { day_starts: string; night_starts: string }
export const DEFAULT_BOUNDS: SectionBounds = { day_starts: '08:00', night_starts: '20:00' };

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The section a time falls in by the clock: Day from day_starts to night_starts, Night the rest. */
export function sectionByClock(time: string, b: SectionBounds = DEFAULT_BOUNDS): Section {
  const t = mins(time);
  const d = mins(b.day_starts);
  const n = mins(b.night_starts);
  // Day may wrap midnight only if someone sets day_starts after night_starts.
  const inDay = d <= n ? t >= d && t < n : t >= d || t < n;
  return inDay ? 'DAY' : 'NIGHT';
}

/** A plan item's section for one of its times: its hand-set override, else the clock. */
export function sectionOf(item: { sections?: Record<string, string> } | null | undefined, time: string, b: SectionBounds): Section {
  const o = item?.sections?.[time];
  return o === 'DAY' || o === 'NIGHT' ? o : sectionByClock(time, b);
}

/** Night checks are always the Night section, whatever the clock says. */
export function sectionOfTask(sourceType: string, time: string, item: { sections?: Record<string, string> } | null | undefined, b: SectionBounds): Section {
  if (sourceType === 'NIGHT_CHECK') return 'NIGHT';
  return sectionOf(item, time, b);
}

/** One caretaker placement of the home, as routing needs it. */
export interface HomeCaregiver {
  placementId: string;
  staffId: string;
  staffName: string;
  series: StaffSeries;
  shiftStart: string | null;
  shiftHours: number;
  rateBasis: string | null;
  /** Relief placement: on duty only on a day its staff checked in at this home. */
  coversPlacementId: string | null;
  createdAt: Date;
  /** Relief only: checked in today. */
  onDutyToday?: boolean;
}

export type Duty =
  | { kind: 'ALL_DAY' }
  | { kind: 'WINDOW'; start: number; end: number }
  | { kind: 'UNKNOWN' };

/** When a caregiver is on duty, by the clock. 24-hour / per-duty = all day; no start time = unknown. */
export function dutyOf(c: Pick<HomeCaregiver, 'shiftStart' | 'shiftHours' | 'rateBasis'>): Duty {
  const hours = Number(c.shiftHours ?? 0);
  if (hours >= 24 || c.rateBasis === 'PER_DUTY') return { kind: 'ALL_DAY' };
  if (!c.shiftStart || !HHMM.test(c.shiftStart) || !(hours > 0)) return { kind: 'UNKNOWN' };
  const start = mins(c.shiftStart);
  return { kind: 'WINDOW', start, end: start + Math.round(hours * 60) };
}

export function dutyCovers(d: Duty, time: string): boolean {
  if (d.kind === 'ALL_DAY') return true;
  if (d.kind === 'UNKNOWN') return false;
  const t = mins(time);
  // The window may run past midnight (20:00 + 12h = 08:00 next morning).
  return (t >= d.start && t < d.end) || (t + 1440 >= d.start && t + 1440 < d.end);
}

/** "08:00–20:00", "24 hours", or null when unknown. */
export function dutyLabel(d: Duty): string | null {
  if (d.kind === 'ALL_DAY') return '24 hours';
  if (d.kind === 'UNKNOWN') return null;
  const f = (m: number) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `${f(d.start)}–${f(d.end)}`;
}

/** The section a caregiver's shift mostly belongs to (by its start), for overlap ties (D2). */
function shiftSection(d: Duty, b: SectionBounds): Section | null {
  if (d.kind !== 'WINDOW') return null;
  const f = `${String(Math.floor((d.start % 1440) / 60)).padStart(2, '0')}:${String(d.start % 60).padStart(2, '0')}`;
  return sectionByClock(f, b);
}

/** Who is on duty today: the regular caregivers, with a relief replacing the post it covers on a day it checked in. */
export function onDutyToday(home: HomeCaregiver[]): HomeCaregiver[] {
  const reliefsIn = home.filter((c) => c.coversPlacementId && c.onDutyToday);
  const covered = new Set(reliefsIn.map((c) => c.coversPlacementId!));
  return [
    ...home.filter((c) => !c.coversPlacementId && !covered.has(c.placementId)),
    ...reliefsIn,
  ];
}

export type Uncovered = 'NO_CAREGIVER' | 'NEEDS_SC';
export type Route = { placementId: string; viaFallback: boolean } | { uncovered: Uncovered };

/** Medicines and vitals are a Skilled Caretaker's (an Unskilled Caretaker may not give them). */
const needsSc = (sourceType: string) => sourceType === 'MEDICATION' || sourceType === 'VITAL';

/**
 * Who does the task at `time` (D2–D4):
 *   1. a caregiver whose known duty covers the time (an SC for medicines/vitals);
 *      two of them → the one whose shift is of the task's section, then the first placed;
 *   2. none known covers it → a caregiver with no start time saved (as before: they get everything);
 *   3. nobody → uncovered: NEEDS_SC when only an Unskilled Caretaker is there, else NO_CAREGIVER.
 */
export function routeTask(onDuty: HomeCaregiver[], sourceType: string, time: string, section: Section, b: SectionBounds): Route {
  const able = onDuty.filter((c) => !needsSc(sourceType) || c.series === StaffSeries.SKILLED_CARE);
  const byAge = (a: HomeCaregiver, z: HomeCaregiver) => a.createdAt.getTime() - z.createdAt.getTime() || a.placementId.localeCompare(z.placementId);
  const covering = able.filter((c) => dutyCovers(dutyOf(c), time));
  if (covering.length) {
    const sorted = [...covering].sort((a, z) => {
      const sa = shiftSection(dutyOf(a), b) === section ? 0 : 1;
      const sz = shiftSection(dutyOf(z), b) === section ? 0 : 1;
      // A fixed window of the right section beats a 24-hour one, which beats the wrong section.
      const rank = (c: HomeCaregiver, s: number) => (dutyOf(c).kind === 'ALL_DAY' ? 0.5 : s);
      return rank(a, sa) - rank(z, sz) || byAge(a, z);
    });
    return { placementId: sorted[0].placementId, viaFallback: false };
  }
  const unknown = able.filter((c) => dutyOf(c).kind === 'UNKNOWN').sort(byAge);
  if (unknown.length) return { placementId: unknown[0].placementId, viaFallback: true };
  const anyoneThere = onDuty.some((c) => dutyCovers(dutyOf(c), time) || dutyOf(c).kind === 'UNKNOWN');
  return { uncovered: needsSc(sourceType) && anyoneThere ? 'NEEDS_SC' : 'NO_CAREGIVER' };
}

/** Warnings the family/RM should see about how tasks are split in this home. */
export function homeWarnings(home: HomeCaregiver[]): string[] {
  const out: string[] = [];
  const regular = home.filter((c) => !c.coversPlacementId);
  const unknown = regular.filter((c) => dutyOf(c).kind === 'UNKNOWN');
  if (regular.length > 1 && unknown.length) {
    out.push(
      `${unknown.map((c) => c.staffName).join(', ')}: no duty start time is saved, so the tasks cannot be split by duty hours. Ask the RM to set the shift start time on the placement.`,
    );
  }
  return out;
}
