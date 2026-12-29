import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';

/**
 * The care.* rows of `system_settings` (CARE_PROOF_PLAN.md §3.1): the two
 * rollout flags and the numbers behind proof, reminders, windows and scores.
 *
 * Read with a short cache, because the every-minute crons and every task call
 * read them. Admin changes them from the web (Admin → Care settings); each
 * change is written to the append-only care_settings_log.
 */

export type Window = { before: number; after: number };
export type ProofRule = { photos: string[]; video_instead?: boolean; alert_client: boolean };

export interface CareSettings {
  proof_required: boolean;
  allergy_required: boolean;
  missed_after_min: number;
  reminder_every_min: number;
  gps_radius_m: number;
  clock_skew_max_min: number;
  windows: Record<string, Window>;
  proof_rules: Record<string, ProofRule>;
  score_escalate_below: number;
  score_escalate_days: number;
  client_summary_time: string;
  client_gallery_days: number;
  /** Day section starts (IST), CARE_ROUTINES_PLAN.md D1. */
  day_starts: string;
  /** Night section starts (IST). */
  night_starts: string;
  /** Give each task to the caregiver on duty at its time (R2). Off = every caregiver gets every task, as before. */
  route_by_duty: boolean;
}

export const PROOF_TAGS = ['MEDICINE', 'PATIENT', 'MEAL_BEFORE', 'MEAL_AFTER', 'READING', 'SETUP', 'MOBILITY', 'NIGHT', 'CHECKIN'];
/** Keys of `windows` and `proof_rules`. BATH is the ACTIVITY of type BATH; every other activity is ACTIVITY. */
export const PROOF_TASK_TYPES = ['MEDICATION', 'MEAL', 'BATH', 'ACTIVITY', 'VITAL', 'PATIENT_CHECKIN', 'NIGHT_CHECK'];

/** Defaults: the same values the migration inserts, used if a row is missing. */
export const CARE_DEFAULTS: CareSettings = {
  proof_required: false,
  allergy_required: false,
  missed_after_min: 30,
  reminder_every_min: 5,
  gps_radius_m: 200,
  clock_skew_max_min: 5,
  windows: {
    MEDICATION: { before: 30, after: 30 },
    MEAL: { before: 45, after: 45 },
    BATH: { before: 60, after: 60 },
    ACTIVITY: { before: 0, after: 30 },
    VITAL: { before: 20, after: 20 },
    PATIENT_CHECKIN: { before: 0, after: 30 },
    NIGHT_CHECK: { before: 15, after: 15 },
  },
  proof_rules: {
    MEDICATION: { photos: ['MEDICINE'], alert_client: true },
    MEAL: { photos: ['MEAL_BEFORE', 'MEAL_AFTER'], alert_client: false },
    BATH: { photos: ['SETUP'], alert_client: false },
    ACTIVITY: { photos: ['MOBILITY', 'MOBILITY'], video_instead: true, alert_client: false },
    VITAL: { photos: ['READING'], alert_client: true },
    PATIENT_CHECKIN: { photos: ['PATIENT'], alert_client: false },
    NIGHT_CHECK: { photos: ['NIGHT'], alert_client: true },
  },
  score_escalate_below: 80,
  score_escalate_days: 3,
  client_summary_time: '21:00',
  client_gallery_days: 90,
  day_starts: '08:00',
  night_starts: '20:00',
  route_by_duty: true,
};

type Field = keyof CareSettings;
const KEY = (f: Field) => `care.${f}`;

const intIn = (min: number, max: number) => (f: string, v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new BadRequestException(`${f} must be a whole number from ${min} to ${max}.`);
  return n;
};
const bool = (f: string, v: unknown) => {
  if (typeof v !== 'boolean') throw new BadRequestException(`${f} must be true or false.`);
  return v;
};
const hhmm = (f: string, v: unknown) => {
  const s = String(v ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new BadRequestException(`${f} must be a time like 21:00.`);
  return s;
};
const windows = (f: string, v: unknown) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequestException(`${f} must be an object per task type.`);
  const out: Record<string, Window> = {};
  for (const t of PROOF_TASK_TYPES) {
    const w = (v as Record<string, unknown>)[t] as Record<string, unknown> | undefined;
    if (!w) throw new BadRequestException(`${f}.${t} is missing.`);
    out[t] = { before: intIn(0, 240)(`${f}.${t}.before`, w.before), after: intIn(0, 240)(`${f}.${t}.after`, w.after) };
  }
  return out;
};
const proofRules = (f: string, v: unknown) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequestException(`${f} must be an object per task type.`);
  const out: Record<string, ProofRule> = {};
  for (const t of PROOF_TASK_TYPES) {
    const r = (v as Record<string, unknown>)[t] as Record<string, unknown> | undefined;
    if (!r) throw new BadRequestException(`${f}.${t} is missing.`);
    const photos = Array.isArray(r.photos) ? r.photos.map((x) => String(x).toUpperCase()) : null;
    if (!photos || !photos.length || photos.length > 5) throw new BadRequestException(`${f}.${t}.photos must list 1 to 5 tags.`);
    const bad = photos.filter((p) => !PROOF_TAGS.includes(p));
    if (bad.length) throw new BadRequestException(`${f}.${t}.photos: unknown tag ${bad.join(', ')} (allowed: ${PROOF_TAGS.join(', ')}).`);
    out[t] = {
      photos,
      ...(r.video_instead ? { video_instead: true } : {}),
      alert_client: r.alert_client === true,
    };
  }
  return out;
};

const PARSERS: Record<Field, (f: string, v: unknown) => unknown> = {
  proof_required: bool,
  allergy_required: bool,
  missed_after_min: intIn(5, 240),
  reminder_every_min: intIn(1, 60),
  gps_radius_m: intIn(50, 5000),
  clock_skew_max_min: intIn(1, 120),
  windows,
  proof_rules: proofRules,
  score_escalate_below: intIn(1, 100),
  score_escalate_days: intIn(1, 30),
  client_summary_time: hhmm,
  client_gallery_days: intIn(7, 365),
  day_starts: hhmm,
  night_starts: hhmm,
  route_by_duty: bool,
};

const LABELS: Record<Field, string> = {
  proof_required: 'Proof photos required to mark a task done',
  allergy_required: 'Allergy declaration and daily acknowledgement required',
  missed_after_min: 'Medicine dose missed after (minutes)',
  reminder_every_min: 'Repeat medicine reminder every (minutes)',
  gps_radius_m: 'GPS radius for proof photos (metres)',
  clock_skew_max_min: 'Photo time may differ from server time by (minutes)',
  windows: 'Time window per task type',
  proof_rules: 'Proof required per task type',
  score_escalate_below: 'Escalate when the daily score is below (%)',
  score_escalate_days: 'Escalate after this many low days in a row',
  client_summary_time: 'Client daily summary time (IST)',
  client_gallery_days: 'Days of photos the client can browse',
  day_starts: 'Day section of the task list starts at (IST)',
  night_starts: 'Night section of the task list starts at (IST)',
  route_by_duty: 'Give each task to the caregiver on duty at its time',
};

const CACHE_MS = 30_000;

@Injectable()
export class CareSettingsService {
  private cache: { at: number; value: CareSettings } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** All care settings, missing or broken rows replaced by the default. */
  async all(): Promise<CareSettings> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { startsWith: 'care.' } } });
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    const value = { ...CARE_DEFAULTS } as Record<Field, unknown>;
    for (const f of Object.keys(CARE_DEFAULTS) as Field[]) {
      if (!byKey.has(KEY(f))) continue;
      try {
        value[f] = PARSERS[f](f, byKey.get(KEY(f)));
      } catch {
        // A hand-edited row that no longer parses must not take the crons down.
      }
    }
    this.cache = { at: Date.now(), value: value as unknown as CareSettings };
    return this.cache.value;
  }

  async get<F extends Field>(f: F): Promise<CareSettings[F]> {
    return (await this.all())[f];
  }

  /** For the Admin screen: each setting with its label, value and default, plus recent changes. */
  async forAdmin() {
    const cur = await this.all();
    // The same log also records app.* changes (AppConfigService); show only the care ones here.
    const log = await this.prisma.careSettingsLog.findMany({ where: { key: { startsWith: 'care.' } }, orderBy: { changedAt: 'desc' }, take: 50 });
    const userIds = [...new Set(log.map((l) => l.changedBy).filter((x): x is string => !!x))];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } })
      : [];
    const nameOf = new Map(users.map((u) => [u.id, u.fullName]));
    return {
      settings: (Object.keys(CARE_DEFAULTS) as Field[]).map((f) => ({
        key: f,
        label: LABELS[f],
        value: cur[f],
        default: CARE_DEFAULTS[f],
      })),
      task_types: PROOF_TASK_TYPES,
      proof_tags: PROOF_TAGS,
      history: log.map((l) => ({
        key: l.key.replace(/^care\./, ''),
        old_value: l.oldValue,
        new_value: l.newValue,
        changed_by: l.changedBy ? { id: l.changedBy, name: nameOf.get(l.changedBy) ?? null } : null,
        changed_at: l.changedAt,
      })),
    };
  }

  /** `{ proof_required: true, gps_radius_m: 250, ... }`; only the keys sent change. */
  async update(user: AuthUser, body: Record<string, unknown>) {
    const sent = Object.keys(body ?? {});
    if (!sent.length) throw new BadRequestException('Send at least one setting to change.');
    const unknown = sent.filter((k) => !(k in PARSERS));
    if (unknown.length) throw new BadRequestException(`Unknown setting: ${unknown.join(', ')}.`);
    const parsed = sent.map((k) => [k as Field, PARSERS[k as Field](k, body[k])] as const);

    const cur = await this.all();
    const next = { ...cur, ...Object.fromEntries(parsed) } as CareSettings;
    if (next.day_starts === next.night_starts) throw new BadRequestException('Day and night cannot start at the same time.');
    await this.prisma.$transaction(async (tx) => {
      for (const [f, v] of parsed) {
        if (JSON.stringify(cur[f]) === JSON.stringify(v)) continue;
        await tx.systemSetting.upsert({
          where: { key: KEY(f) },
          update: { value: v as Prisma.InputJsonValue, updatedBy: user.id },
          create: { key: KEY(f), value: v as Prisma.InputJsonValue, updatedBy: user.id, description: LABELS[f] },
        });
        await tx.careSettingsLog.create({
          data: { key: KEY(f), oldValue: cur[f] as Prisma.InputJsonValue, newValue: v as Prisma.InputJsonValue, changedBy: user.id },
        });
      }
    });
    this.cache = null;
    return this.forAdmin();
  }
}
