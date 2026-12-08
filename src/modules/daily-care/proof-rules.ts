import { CarePlan, CareTask } from '@prisma/client';
import { Window } from './care-settings.service';
import { dateStr } from './care-access.service';

/**
 * Pure helpers for care task proof (CARE_PROOF_PLAN.md §3.2–3.3): which rule a
 * task falls under, and the time window its proof must be taken in.
 */

/** The key of `care.windows` / `care.proof_rules` for a task. A BATH activity has its own rule. */
export function proofTypeOf(task: Pick<CareTask, 'sourceType' | 'sourceId'>, plan?: Pick<CarePlan, 'activities'> | null): string {
  if (task.sourceType !== 'ACTIVITY') return task.sourceType;
  const a = ((plan?.activities ?? []) as { id: string; type: string }[]).find((x) => x.id === task.sourceId);
  return a?.type === 'BATH' ? 'BATH' : 'ACTIVITY';
}

/** The activity's own length, which is its window for mobility/exercise. */
export function activityDuration(task: Pick<CareTask, 'sourceType' | 'sourceId'>, plan?: Pick<CarePlan, 'activities'> | null): number | undefined {
  if (task.sourceType !== 'ACTIVITY') return undefined;
  const a = ((plan?.activities ?? []) as { id: string; duration_min?: number }[]).find((x) => x.id === task.sourceId);
  return a?.duration_min;
}

/** `YYYY-MM-DD` + `HH:MM` IST → the instant. */
export function istInstant(date: string, hhmm: string): Date {
  return new Date(`${date}T${hhmm}:00+05:30`);
}

export function computeWindow(
  type: string,
  date: string,
  hhmm: string,
  windows: Record<string, Window>,
  durationMin?: number,
): { start: Date; end: Date } {
  const at = istInstant(date, hhmm).getTime();
  const w = windows[type] ?? windows.MEDICATION ?? { before: 30, after: 30 };
  const after = type === 'ACTIVITY' && durationMin ? durationMin : w.after;
  return { start: new Date(at - w.before * 60_000), end: new Date(at + after * 60_000) };
}

/** The stored window if the task has one, else computed from its time. */
export function windowOf(
  task: Pick<CareTask, 'sourceType' | 'sourceId' | 'taskDate' | 'scheduledTime' | 'windowStart' | 'windowEnd'>,
  plan: Pick<CarePlan, 'activities'> | null | undefined,
  windows: Record<string, Window>,
): { start: Date; end: Date } {
  if (task.windowStart && task.windowEnd) return { start: task.windowStart, end: task.windowEnd };
  return computeWindow(proofTypeOf(task, plan), dateStr(task.taskDate), task.scheduledTime, windows, activityDuration(task, plan));
}

/** HH:MM IST of an instant, for messages. */
export function istHhmm(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(11, 16);
}

/** YYYY-MM-DD IST of an instant. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** Adds flags to a task's list without duplicates. */
export function mergeFlags(current: unknown, add: string[]): string[] {
  const cur = Array.isArray(current) ? current.map(String) : [];
  return [...new Set([...cur, ...add])];
}

/** JPEG starts FF D8 FF; MP4 has "ftyp" at byte 4. */
export function looksLikeJpeg(buf: Buffer): boolean {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}
export function looksLikeMp4(buf: Buffer): boolean {
  return buf.length > 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
}

/** A proof file as the rule sees it. */
export interface ProofFile { kind: string; tag: string | null }

/**
 * What the task's proof rule asks for that its own uploads do not cover yet,
 * one entry per missing photo (two MOBILITY photos → two entries). One video
 * covers a rule with `video_instead`.
 */
export function missingProof(rule: { photos: string[]; video_instead?: boolean } | undefined, files: ProofFile[]): string[] {
  if (!rule) return [];
  if (rule.video_instead && files.some((f) => f.kind === 'VIDEO')) return [];
  const have = new Map<string, number>();
  for (const f of files) if (f.tag) have.set(f.tag, (have.get(f.tag) ?? 0) + 1);
  const missing: string[] = [];
  for (const tag of rule.photos) {
    const n = have.get(tag) ?? 0;
    if (n > 0) have.set(tag, n - 1);
    else missing.push(tag);
  }
  return missing;
}

/** "MEAL_AFTER" → "meal after" for messages. */
export const tagWords = (t: string) => t.replace(/_/g, ' ').toLowerCase();

export type Rule = { photos: string[]; video_instead?: boolean; alert_client?: boolean };

/**
 * The rule with this placement's RM overrides: each override asks for extra
 * photos of the rule's first tag (e.g. a second MEDICINE photo for a patient
 * on many tablets). Overrides only add; they never lower the rule.
 */
export function withOverrides(rules: Record<string, Rule>, overrides: { taskType: string; extraPhotos: number }[]): Record<string, Rule> {
  const out: Record<string, Rule> = {};
  for (const [type, rule] of Object.entries(rules)) {
    const extra = overrides.filter((o) => o.taskType === type).reduce((n, o) => n + o.extraPhotos, 0);
    out[type] = extra > 0 && rule.photos.length ? { ...rule, photos: [...rule.photos, ...Array(extra).fill(rule.photos[0])] } : rule;
  }
  return out;
}

/** Night check slots (D9). The early ones belong to the calendar day they fall on. */
export const NIGHT_SLOTS = ['00:00', '02:00', '04:00', '06:00', '22:00'];

/** A 24-hour duty, or a shift that covers 22:00–06:00, gets night checks by default. */
export function coversNight(p: { shiftHours: unknown; shiftStart: string | null; rateBasis?: string | null }): boolean {
  const hours = Number(p.shiftHours ?? 0);
  if (hours >= 24 || p.rateBasis === 'PER_DUTY') return true;
  if (!p.shiftStart || !/^\d{2}:\d{2}$/.test(p.shiftStart)) return false;
  const start = Number(p.shiftStart.slice(0, 2)) * 60 + Number(p.shiftStart.slice(3));
  return start <= 22 * 60 && start + hours * 60 >= 30 * 60;
}
