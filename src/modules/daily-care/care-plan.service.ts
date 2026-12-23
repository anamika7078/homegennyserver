import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { scoreOf } from './care-score.util';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CarePlan, CareTask, Prisma, StaffSeries } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import {
  ACTIVE_PLACEMENT,
  CareAccessService,
  CARE_SERIES,
  PlacementCtx,
  addDays,
  assertLoggableDate,
  dateStr,
  dbDate,
  hhmmToMinutes,
  istNow,
  parseDate,
  parseTimes,
  stableJson,
} from './care-access.service';
import { CareFilesService } from './care-files.service';
import { CareEventsService } from './care-events.service';
import { CareSettingsService, Window } from './care-settings.service';
import { NIGHT_SLOTS, Rule, computeWindow, coversNight, istInstant, mergeFlags, missingProof, proofTypeOf, tagWords, windowOf, withOverrides } from './proof-rules';
import { MEALS, foodChart } from './cook.service';
import { PushService } from '../push/push.service';

/**
 * Phase C — the client's care plan for a caretaker, and the caretaker's day.
 *
 * The plan is versioned: every edit is a new ACTIVE row, the old one turns
 * SUPERSEDED, and `changes` says what moved (the staff app highlights it).
 * Each day's checklist (care_tasks) is generated from the active plan — for
 * today only, on first read or by the hourly sweep — so a plan written today
 * never produces a backlog of "missed" doses for days it didn't exist.
 *
 * A dose not ticked `care.missed_after_min` (30) after its time is MISSED; any
 * other task when its proof window closes. The RM is told once, and the client
 * too when the task type's proof rule says alert_client. Due medicines and
 * vitals push a reminder to the caretaker every `care.reminder_every_min` until
 * acknowledged or missed. A vital outside its range raises an escalation at once.
 */

const ROUTES = ['ORAL', 'INJECTION', 'DROPS', 'INHALER', 'TOPICAL', 'OTHER'];
const FOOD = ['BEFORE', 'AFTER', 'WITH', 'ANY'];
const ACTIVITY_TYPES = ['EXERCISE', 'PHYSIO', 'WALK', 'BATH', 'POSITION_CHANGE', 'OTHER'];
/**
 * How long after its time a dose may still be ticked before it counts as missed
 * (D2). The live value is the Admin setting `care.missed_after_min`; this is its
 * default, for screens that only estimate (the staff snapshot).
 */
export const MISSED_AFTER_MIN = 30;
/** A task is "due soon" this many minutes before its time. */
const DUE_SOON_MIN = 15;
const FREQUENCIES = ['DAILY', 'ALTERNATE', 'WEEKLY'];
const DAY_NAMES = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** ISO weekday of a YYYY-MM-DD: Mon = 1 … Sun = 7. */
const isoDay = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
/** Does this medicine fall on `date`? Daily unless it says otherwise. */
export function medOnDate(m: { start_date?: string; end_date?: string; frequency?: string; days_of_week?: number[] }, date: string) {
  if ((m.start_date && date < m.start_date) || (m.end_date && date > m.end_date)) return false;
  if (m.frequency === 'ALTERNATE' && m.start_date) {
    const days = Math.round((Date.parse(date) - Date.parse(m.start_date)) / 86_400_000);
    return days % 2 === 0;
  }
  if (m.frequency === 'WEEKLY') return (m.days_of_week ?? []).includes(isoDay(date));
  return true;
}
const freqText = (m: { frequency?: string; days_of_week?: number[] }) =>
  m.frequency === 'ALTERNATE' ? ' · every other day' : m.frequency === 'WEEKLY' ? ` · ${(m.days_of_week ?? []).map((d) => DAY_NAMES[d]).join(', ')}` : '';
/** Who may write the plan (D1: the RM side too). */
const PLAN_WRITERS = ['CLIENT', 'RM', 'BM', 'ADMIN'];
const CONSUMPTION = ['FULL', 'PARTIAL', 'NOT_CONSUMED'];
const NOT_CONSUMED_REASONS = ['NAUSEA', 'REFUSED', 'FASTING', 'OTHER'];
const mealWord = (m: string) => m.charAt(0) + m.slice(1).toLowerCase();

interface VitalDef { label: string; unit: string; min?: number; max?: number; bp?: boolean }
const VITAL_DEFS: Record<string, VitalDef> = {
  BP: { label: 'Blood pressure', unit: 'mmHg', bp: true },
  SUGAR_FASTING: { label: 'Sugar (fasting)', unit: 'mg/dL', min: 70, max: 130 },
  SUGAR_PP: { label: 'Sugar (after meal)', unit: 'mg/dL', min: 70, max: 180 },
  SUGAR_RANDOM: { label: 'Sugar (random)', unit: 'mg/dL', min: 70, max: 200 },
  TEMP: { label: 'Temperature', unit: '°F', min: 97, max: 99.5 },
  SPO2: { label: 'Oxygen (SpO2)', unit: '%', min: 94, max: 100 },
  PULSE: { label: 'Pulse', unit: 'bpm', min: 60, max: 100 },
  WEIGHT: { label: 'Weight', unit: 'kg' },
};
const BP_DEFAULT = { systolic_min: 90, systolic_max: 140, diastolic_min: 60, diastolic_max: 90 };

/**
 * Readings a person can actually have (QA R40, R55, WP2.4). Outside these a
 * reading is refused as a typing mistake, so it never sets off an alarm;
 * inside them but outside the plan's range it is saved and alerts as before.
 * Temperature is in °F, as the plan stores it (86–113 °F = 30–45 °C).
 */
export const VITAL_HARD_LIMITS: Record<string, { min: number; max: number; unit: string }> = {
  SUGAR_FASTING: { min: 20, max: 600, unit: 'mg/dL' },
  SUGAR_PP: { min: 20, max: 600, unit: 'mg/dL' },
  SUGAR_RANDOM: { min: 20, max: 600, unit: 'mg/dL' },
  TEMP: { min: 86, max: 113, unit: '°F' },
  SPO2: { min: 50, max: 100, unit: '%' },
  PULSE: { min: 20, max: 250, unit: 'bpm' },
  WEIGHT: { min: 2, max: 250, unit: 'kg' },
};
export const BP_HARD_LIMITS = { systolic: { min: 50, max: 260 }, diastolic: { min: 30, max: 160 } };

/** Refuses a reading no person can have, with the limits in the message. */
function assertPossible(type: string, n: number, label: string) {
  const lim = VITAL_HARD_LIMITS[type];
  if (lim && (n < lim.min || n > lim.max)) {
    const hint = type === 'TEMP' ? ' (30–45 °C). Enter it in °F' : '. Check the reading and enter it again';
    throw new BadRequestException(`${label} must be between ${lim.min} and ${lim.max} ${lim.unit}${hint}.`);
  }
}
function assertPossibleBp(sys: number, dia: number) {
  const { systolic: S, diastolic: D } = BP_HARD_LIMITS;
  if (!Number.isFinite(sys) || !Number.isFinite(dia) || sys < S.min || sys > S.max || dia < D.min || dia > D.max) {
    throw new BadRequestException(`Blood pressure must be ${S.min}–${S.max} (upper) over ${D.min}–${D.max} (lower) mmHg. Check the reading and enter it again.`);
  }
  if (dia >= sys) throw new BadRequestException('The lower blood pressure number must be smaller than the upper one.');
}

type Med = { id: string; name: string; dose: string; unit?: string; route: string; times: string[]; food_relation: string; frequency?: 'ALTERNATE' | 'WEEKLY'; days_of_week?: number[]; start_date?: string; end_date?: string; instructions?: string; prescription_file_id?: string };
type Vital = { id: string; type: string; times: string[]; min?: number; max?: number; systolic_min?: number; systolic_max?: number; diastolic_min?: number; diastolic_max?: number };
type Activity = { id: string; type: string; title: string; times: string[]; duration_min?: number; notes?: string };

const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const optNum = (v: unknown, f: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new BadRequestException(`${f} must be a number.`);
  return n;
};
const list = (v: unknown) => (Array.isArray(v) ? v : v ? String(v).split(',') : []).map((x) => String(x).trim()).filter(Boolean);

@Injectable()
export class CarePlanService {
  private readonly logger = new Logger(CarePlanService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly files: CareFilesService,
    private readonly events: CareEventsService,
    private readonly settings: CareSettingsService,
    private readonly push: PushService,
  ) {}

  // ── Plan ──────────────────────────────────────────────────────────────────

  private async parsePlan(
    target: { series: StaffSeries; placementId: string | null },
    body: Record<string, unknown>,
    previous: CarePlan | null,
    opts: { allowEmpty?: boolean } = {},
  ) {
    const prevIds = new Set<string>([
      ...((previous?.medications as Med[]) ?? []).map((m) => m.id),
      ...((previous?.vitals as Vital[]) ?? []).map((v) => v.id),
      ...((previous?.activities as Activity[]) ?? []).map((a) => a.id),
    ]);
    // An item keeps its id across versions when the client sends it back, so
    // today's ticks stay attached to "the same medicine".
    const idFor = (raw: unknown) => {
      const id = s(raw);
      return id && prevIds.has(id) ? id : randomUUID();
    };

    const isUc = target.series === StaffSeries.UNSKILLED_CARE;
    const medsIn = Array.isArray(body.medications) ? (body.medications as Record<string, unknown>[]) : [];
    const vitalsIn = Array.isArray(body.vitals) ? (body.vitals as Record<string, unknown>[]) : [];
    // Same scope rule as the staff request: a UC may not give medicines or take vitals.
    if (isUc && (medsIn.length || vitalsIn.length)) {
      throw new BadRequestException(
        'An Unskilled Caretaker cannot give medicines or take vitals. Keep those with the family or a nurse, or ask your RM for a Skilled Caretaker (SC).',
      );
    }

    const medications: Med[] = [];
    for (const [i, m] of medsIn.entries()) {
      const f = `medications[${i}]`;
      const name = s(m.name);
      const dose = s(m.dose);
      if (!name) throw new BadRequestException(`${f}.name is required.`);
      if (!dose) throw new BadRequestException(`${f}.dose is required (e.g. "500 mg", "1 tablet").`);
      const route = (s(m.route) || 'ORAL').toUpperCase();
      if (!ROUTES.includes(route)) throw new BadRequestException(`${f}.route must be one of ${ROUTES.join(', ')}.`);
      const food = (s(m.food_relation) || 'ANY').toUpperCase();
      if (!FOOD.includes(food)) throw new BadRequestException(`${f}.food_relation must be one of ${FOOD.join(', ')}.`);
      const start = m.start_date ? parseDate(m.start_date, `${f}.start_date`) : undefined;
      const end = m.end_date ? parseDate(m.end_date, `${f}.end_date`) : undefined;
      if (start && end && end < start) {
        throw new BadRequestException(`${name || 'A medicine'}: the last day (${end}) is before the first day (${start}). Fix the dates and save again.`);
      }
      const frequency = (s(m.frequency) || 'DAILY').toUpperCase();
      if (!FREQUENCIES.includes(frequency)) throw new BadRequestException(`${f}.frequency must be one of ${FREQUENCIES.join(', ')}.`);
      let days: number[] = [];
      if (frequency === 'WEEKLY') {
        const raw = Array.isArray(m.days_of_week) ? m.days_of_week : list(m.days_of_week);
        days = [...new Set(raw.map(Number))].sort((a, b) => a - b);
        if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
          throw new BadRequestException(`${f}.days_of_week: pick the days, 1 = Monday … 7 = Sunday.`);
        }
      }
      if (frequency === 'ALTERNATE' && !start) throw new BadRequestException(`${f}: every-other-day medicine needs start_date (the first day it is given).`);
      if (m.prescription_file_id && !target.placementId) {
        throw new BadRequestException(`${f}: attach the prescription after the booking is confirmed.`);
      }
      const [rx] = m.prescription_file_id && target.placementId
        ? await this.files.assertOwned(target.placementId, m.prescription_file_id, 'PRESCRIPTION')
        : [undefined];
      medications.push({
        id: idFor(m.id),
        name,
        dose,
        ...(s(m.unit) ? { unit: s(m.unit) } : {}),
        route,
        times: parseTimes(m.times, `${f}.times`),
        food_relation: food,
        // Daily is left unstored, so plans written before frequency existed do not read as changed.
        ...(frequency !== 'DAILY' ? { frequency: frequency as 'ALTERNATE' | 'WEEKLY' } : {}),
        ...(frequency === 'WEEKLY' ? { days_of_week: days } : {}),
        ...(start ? { start_date: start } : {}),
        ...(end ? { end_date: end } : {}),
        ...(s(m.instructions) ? { instructions: s(m.instructions) } : {}),
        ...(rx ? { prescription_file_id: rx } : {}),
      });
    }

    const vitals: Vital[] = [];
    for (const [i, v] of vitalsIn.entries()) {
      const f = `vitals[${i}]`;
      const type = s(v.type).toUpperCase();
      const def = VITAL_DEFS[type];
      if (!def) throw new BadRequestException(`${f}.type must be one of ${Object.keys(VITAL_DEFS).join(', ')}.`);
      const times = parseTimes(v.times, `${f}.times`);
      if (def.bp) {
        const r = {
          systolic_min: optNum(v.systolic_min, `${f}.systolic_min`) ?? BP_DEFAULT.systolic_min,
          systolic_max: optNum(v.systolic_max, `${f}.systolic_max`) ?? BP_DEFAULT.systolic_max,
          diastolic_min: optNum(v.diastolic_min, `${f}.diastolic_min`) ?? BP_DEFAULT.diastolic_min,
          diastolic_max: optNum(v.diastolic_max, `${f}.diastolic_max`) ?? BP_DEFAULT.diastolic_max,
        };
        if (r.systolic_min >= r.systolic_max || r.diastolic_min >= r.diastolic_max) throw new BadRequestException(`${f}: each min must be below its max.`);
        const { systolic: S, diastolic: D } = BP_HARD_LIMITS;
        if (r.systolic_min < S.min || r.systolic_max > S.max || r.diastolic_min < D.min || r.diastolic_max > D.max) {
          throw new BadRequestException(`Blood pressure safe range must stay within ${S.min}–${S.max} over ${D.min}–${D.max} mmHg.`);
        }
        vitals.push({ id: idFor(v.id), type, times, ...r });
      } else {
        const min = optNum(v.min, `${f}.min`) ?? def.min;
        const max = optNum(v.max, `${f}.max`) ?? def.max;
        if (min !== undefined && max !== undefined && min >= max) throw new BadRequestException(`${f}: min must be below max.`);
        // The plan's safe range must itself be a possible reading (R55).
        const lim = VITAL_HARD_LIMITS[type];
        if (lim && ((min !== undefined && (min < lim.min || min > lim.max)) || (max !== undefined && (max < lim.min || max > lim.max)))) {
          throw new BadRequestException(`${def.label} safe range must stay within ${lim.min}–${lim.max} ${lim.unit}.`);
        }
        vitals.push({ id: idFor(v.id), type, times, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
      }
    }

    const activities: Activity[] = [];
    for (const [i, a] of (Array.isArray(body.activities) ? (body.activities as Record<string, unknown>[]) : []).entries()) {
      const f = `activities[${i}]`;
      const type = (s(a.type) || 'OTHER').toUpperCase();
      if (!ACTIVITY_TYPES.includes(type)) throw new BadRequestException(`${f}.type must be one of ${ACTIVITY_TYPES.join(', ')}.`);
      const title = s(a.title) || type.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
      const dur = optNum(a.duration_min, `${f}.duration_min`);
      activities.push({
        id: idFor(a.id),
        type,
        title,
        times: parseTimes(a.times, `${f}.times`),
        ...(dur ? { duration_min: dur } : {}),
        ...(s(a.notes) ? { notes: s(a.notes) } : {}),
      });
    }

    const p = (body.patient ?? {}) as Record<string, unknown>;
    const patient = {
      ...(s(p.name) ? { name: s(p.name) } : {}),
      ...(optNum(p.age, 'patient.age') !== undefined ? { age: optNum(p.age, 'patient.age') } : {}),
      ...(s(p.gender) ? { gender: s(p.gender).toUpperCase() } : {}),
      conditions: list(p.conditions),
      allergies: list(p.allergies),
      ...(s(p.mobility) ? { mobility: s(p.mobility).toUpperCase() } : {}),
      ...(s(p.doctor_name) ? { doctor_name: s(p.doctor_name) } : {}),
      ...(s(p.doctor_phone) ? { doctor_phone: s(p.doctor_phone) } : {}),
      ...(s(p.emergency_contact_name) ? { emergency_contact_name: s(p.emergency_contact_name) } : {}),
      ...(s(p.emergency_contact_phone) ? { emergency_contact_phone: s(p.emergency_contact_phone) } : {}),
    };

    // Night checks (D9): true / false, or null = automatic from the shift. Not sent → as before.
    const prevNight = ((previous?.metadata ?? {}) as Record<string, unknown>).night_checks;
    let nightChecks: boolean | null = typeof prevNight === 'boolean' ? prevNight : null;
    if (Object.prototype.hasOwnProperty.call(body, 'night_checks')) {
      const v = body.night_checks;
      nightChecks = v === null || v === '' || String(v).toUpperCase() === 'AUTO' ? null : v === true || v === 'true' ? true : v === false || v === 'false' ? false : (() => {
        throw new BadRequestException('night_checks must be true, false or "AUTO".');
      })();
    }

    const empty = !medications.length && !vitals.length && !activities.length && !s(body.diet_notes) && !s(body.dos) && !s(body.donts);
    // A booking may carry patient details only (QA D15: care needs are optional);
    // the family fills the plan in later. A care plan saved on its own still needs content.
    if (empty && !opts.allowEmpty) {
      throw new BadRequestException('A care plan needs at least one medicine, vital, activity, or a note.');
    }
    return {
      empty,
      patient,
      medications,
      vitals,
      activities,
      dietNotes: s(body.diet_notes) || null,
      dos: s(body.dos) || null,
      donts: s(body.donts) || null,
      nightChecks,
    };
  }

  /** What changed from `prev` to `next`, in words the staff app can show as-is. */
  private diff(prev: CarePlan | null, next: Awaited<ReturnType<CarePlanService['parsePlan']>>) {
    if (!prev) return [{ type: 'CREATED', text: 'New care plan' }];
    const out: { type: string; text: string; medical?: boolean }[] = [];
    const medText = (m: Med) => `${m.name} ${m.dose}${m.unit ? ` ${m.unit}` : ''} at ${m.times.join(', ')}${freqText(m)}`;
    const cmp = <T extends { id: string }>(a: T[], b: T[], kind: string, label: (x: T) => string, medical: boolean) => {
      const before = new Map(a.map((x) => [x.id, x]));
      const after = new Map(b.map((x) => [x.id, x]));
      for (const [id, x] of after) {
        const old = before.get(id);
        if (!old) out.push({ type: `${kind}_ADDED`, text: `${titleKind(kind)} added: ${label(x)}`, medical });
        else if (stableJson(old) !== stableJson(x)) out.push({ type: `${kind}_CHANGED`, text: `${titleKind(kind)} changed: ${label(old)} → ${label(x)}`, medical });
      }
      for (const [id, x] of before) if (!after.has(id)) out.push({ type: `${kind}_REMOVED`, text: `${titleKind(kind)} stopped: ${label(x)}`, medical });
    };
    const titleKind = (k: string) => ({ MEDICATION: 'Medicine', VITAL: 'Check', ACTIVITY: 'Activity' })[k] ?? k;
    cmp(prev.medications as Med[], next.medications, 'MEDICATION', medText, true);
    cmp(prev.vitals as Vital[], next.vitals, 'VITAL', (v) => `${VITAL_DEFS[v.type]?.label ?? v.type} at ${v.times.join(', ')}`, true);
    cmp(prev.activities as Activity[], next.activities, 'ACTIVITY', (a) => `${a.title} at ${a.times.join(', ')}`, false);
    if ((prev.dietNotes ?? '') !== (next.dietNotes ?? '')) out.push({ type: 'DIET_CHANGED', text: `Diet: ${next.dietNotes ?? '(removed)'}` });
    if ((prev.dos ?? '') !== (next.dos ?? '')) out.push({ type: 'DOS_CHANGED', text: `Do: ${next.dos ?? '(removed)'}` });
    if ((prev.donts ?? '') !== (next.donts ?? '')) out.push({ type: 'DONTS_CHANGED', text: `Don't: ${next.donts ?? '(removed)'}` });
    if (stableJson(prev.patient) !== stableJson(next.patient)) out.push({ type: 'PATIENT_CHANGED', text: 'Patient details updated' });
    const prevNight = ((prev.metadata ?? {}) as Record<string, unknown>).night_checks;
    const nightWord = (v: unknown) => (v === true ? 'on' : v === false ? 'off' : 'automatic');
    if ((typeof prevNight === 'boolean' ? prevNight : null) !== next.nightChecks) {
      out.push({ type: 'NIGHT_CHECKS_CHANGED', text: `Night checks: ${nightWord(prevNight)} → ${nightWord(next.nightChecks)}` });
    }
    return out;
  }

  async getPlan(user: AuthUser, placementId: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const [active, versions] = await Promise.all([
      this.prisma.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } }),
      this.prisma.carePlan.findMany({
        where: { placementId },
        orderBy: { version: 'desc' },
        select: { id: true, version: true, status: true, createdAt: true, changes: true, createdBy: true, createdByRole: true },
      }),
    ]);
    const editorIds = [...new Set(versions.map((v) => v.createdBy).filter((x): x is string => !!x))];
    const editors = new Map(
      (editorIds.length ? await this.prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, fullName: true } }) : []).map((u) => [u.id, u.fullName]),
    );
    let ack: { acknowledged_at: Date | null; seen_at: Date | null } | null = null;
    if (active) {
      const a = await this.prisma.clientInputAck.findFirst({
        where: { staffId: ctx.staff.id, inputType: 'CARE_PLAN', inputId: active.id, version: active.version },
      });
      ack = { acknowledged_at: a?.acknowledgedAt ?? null, seen_at: a?.seenAt ?? null };
    }
    return {
      placement_id: placementId,
      staff: { id: ctx.staff.id, name: ctx.staff.fullName, series: ctx.staff.series },
      client: { id: ctx.client.id, name: ctx.client.customerName },
      plan: active ? { ...this.planDto(active), created_by_name: active.createdBy ? editors.get(active.createdBy) ?? null : null } : null,
      staff_acknowledged_at: ack?.acknowledged_at ?? null,
      versions: versions.map((v) => ({
        id: v.id, version: v.version, status: v.status, created_at: v.createdAt, changes: v.changes,
        created_by_role: v.createdByRole, created_by_name: v.createdBy ? editors.get(v.createdBy) ?? null : null,
      })),
      vital_types: Object.entries(VITAL_DEFS).map(([k, d]) => ({
        type: k, label: d.label, unit: d.unit, default_min: d.min, default_max: d.max, ...(d.bp ? BP_DEFAULT : {}),
        // What a reading may be at all (WP2.4); the app checks the same before sending.
        ...(VITAL_HARD_LIMITS[k] ? { hard_min: VITAL_HARD_LIMITS[k].min, hard_max: VITAL_HARD_LIMITS[k].max } : {}),
        ...(d.bp ? { hard: BP_HARD_LIMITS } : {}),
      })),
    };
  }

  planDto(p: CarePlan) {
    return {
      id: p.id,
      version: p.version,
      status: p.status,
      patient: p.patient,
      medications: p.medications,
      vitals: (p.vitals as Vital[]).map((v) => ({ ...v, label: VITAL_DEFS[v.type]?.label, unit: VITAL_DEFS[v.type]?.unit })),
      activities: p.activities,
      diet_notes: p.dietNotes,
      dos: p.dos,
      donts: p.donts,
      changes: p.changes,
      created_at: p.createdAt,
      created_by_role: p.createdByRole,
      // true / false set on the plan, null = automatic from the shift (24-hour or overnight → on).
      night_checks: typeof ((p.metadata ?? {}) as Record<string, unknown>).night_checks === 'boolean' ? ((p.metadata as Record<string, unknown>).night_checks as boolean) : null,
    };
  }

  /** The client, or the RM / BM / Admin (D1), writes the plan. Always a new version. */
  async savePlan(user: AuthUser, placementId: string, body: Record<string, unknown>) {
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (!PLAN_WRITERS.includes(ctx.role)) throw new BadRequestException('Only the client or the RM writes the care plan.');
    this.access.assertCare(ctx);

    const prev = await this.prisma.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } });
    const parsed = await this.parsePlan({ series: ctx.staff.series, placementId }, body, prev);
    const changes = this.diff(prev, parsed);
    if (prev && !changes.length) return this.getPlan(user, placementId);
    await this.writeVersion(ctx, parsed, changes, user.id, ctx.role);
    return this.getPlan(user, placementId);
  }

  /**
   * Checks care needs sent with a staff request, before there is a placement —
   * the same rules as the care plan (UC: no medicines or vitals).
   */
  async validateCareNeeds(series: StaffSeries, body: Record<string, unknown>) {
    return this.parsePlan({ series, placementId: null }, body, null, { allowEmpty: true });
  }

  /**
   * The care needs from the request become care plan v1 when the RM places the
   * staff — unless the placement already has a plan.
   */
  async createFromRequest(placementId: string, careNeeds: Record<string, unknown>, actorId: string | null) {
    const ctx = await this.access.resolve({ id: '', role: 'ADMIN' }, placementId);
    if (!CARE_SERIES.includes(ctx.staff.series)) return null;
    const existing = await this.prisma.carePlan.findFirst({ where: { placementId }, select: { id: true } });
    if (existing) return null;
    const parsed = await this.parsePlan({ series: ctx.staff.series, placementId }, careNeeds, null, { allowEmpty: true });
    // Patient details only: nothing for the staff to do yet, so no plan; the details stay on the booking.
    if (parsed.empty) return null;
    const changes = [{ type: 'CREATED', text: 'Care plan from your booking' }];
    // The care needs are the client's own words from the booking.
    return this.writeVersion(ctx, parsed, changes, actorId, 'CLIENT');
  }

  private async writeVersion(
    ctx: PlacementCtx,
    parsed: Awaited<ReturnType<CarePlanService['parsePlan']>>,
    changes: { type: string; text: string; medical?: boolean }[],
    actorId: string | null,
    actorRole: string,
  ) {
    const placementId = ctx.placement.id;
    const created = await this.prisma.$transaction(async (tx) => {
      // One writer at a time per placement, so two saves can't both become ACTIVE.
      await tx.$queryRaw`SELECT id FROM placements WHERE id = ${placementId}::uuid FOR UPDATE`;
      const cur = await tx.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } });
      const last = await tx.carePlan.findFirst({ where: { placementId }, orderBy: { version: 'desc' }, select: { version: true } });
      if (cur) await tx.carePlan.update({ where: { id: cur.id }, data: { status: 'SUPERSEDED', supersededAt: new Date() } });
      return tx.carePlan.create({
        data: {
          placementId,
          clientId: ctx.client.id,
          version: (last?.version ?? 0) + 1,
          status: 'ACTIVE',
          patient: parsed.patient as Prisma.InputJsonValue,
          medications: parsed.medications as unknown as Prisma.InputJsonValue,
          vitals: parsed.vitals as unknown as Prisma.InputJsonValue,
          activities: parsed.activities as unknown as Prisma.InputJsonValue,
          dietNotes: parsed.dietNotes,
          dos: parsed.dos,
          donts: parsed.donts,
          changes: changes as unknown as Prisma.InputJsonValue,
          createdBy: actorId,
          createdByRole: actorRole,
          metadata: {
            medical_change: changes.some((c) => c.medical),
            ...(parsed.nightChecks !== null ? { night_checks: parsed.nightChecks } : {}),
          } as Prisma.InputJsonValue,
        },
      });
    });

    // Today's not-yet-done ticks move to the new plan; done ones stay as they were.
    // A pending tick that already has proof uploaded keeps its id (proof files
    // are append-only and point at it) when the new plan still has it.
    const today = istNow().date;
    const stale = await this.prisma.careTask.findMany({
      where: { placementId, taskDate: { gte: dbDate(today) }, status: 'PENDING', planId: { not: created.id } },
      select: { id: true, title: true, scheduledTime: true, sourceType: true, sourceId: true },
    });
    const withProof = new Set(
      stale.length
        ? (await this.prisma.careFile.findMany({ where: { taskId: { in: stale.map((t) => t.id) } }, select: { taskId: true } })).map((f) => f.taskId!)
        : [],
    );
    const fresh = new Map(
      (await this.rowsFor(created, today)).map((r) => [`${r.sourceType}|${r.sourceId}|${r.scheduledTime}`, r]),
    );
    const moved: typeof stale = [];
    const removed: typeof stale = [];
    for (const t of stale) {
      const next = fresh.get(`${t.sourceType}|${t.sourceId}|${t.scheduledTime}`);
      if (withProof.has(t.id) && next) {
        await this.prisma.careTask.update({
          where: { id: t.id },
          data: { planId: created.id, title: next.title, windowStart: next.windowStart, windowEnd: next.windowEnd, updatedAt: new Date() },
        });
        moved.push(t);
      } else {
        removed.push(t);
      }
    }
    await this.prisma.careTask.deleteMany({ where: { id: { in: removed.map((t) => t.id) } } });
    await this.events.logMany([
      ...removed.map((t) => ({
        taskId: t.id, placementId, event: 'REMOVED' as const, actorId, actorRole,
        payload: { reason: 'PLAN_CHANGED', new_plan_version: created.version, title: t.title, time: t.scheduledTime },
      })),
      ...moved.map((t) => ({
        taskId: t.id, placementId, event: 'MOVED' as const, actorId, actorRole,
        payload: { reason: 'PLAN_CHANGED_PROOF_KEPT', new_plan_version: created.version, title: t.title, time: t.scheduledTime },
      })),
    ]);
    await this.ensureTasks(created, today);

    const summary = changes.slice(0, 3).map((c) => c.text).join(' · ') + (changes.length > 3 ? ` · +${changes.length - 3} more` : '');
    const byFamily = actorRole === 'CLIENT';
    await this.access.notify(
      [ctx.staff.userId],
      created.version === 1 ? (byFamily ? 'Care plan from the family' : 'Care plan from your RM') : 'Care plan changed — please read',
      summary,
      'CARE_PLAN_UPDATED',
      { placement_id: placementId, plan_id: created.id, version: created.version, by_role: actorRole },
    );
    // The family must know when someone else changes their plan.
    if (!byFamily) {
      await this.access.notify(
        [ctx.client.userId],
        'Your care plan was updated by HomeGenny',
        summary,
        'CARE_PLAN_UPDATED',
        { placement_id: placementId, plan_id: created.id, version: created.version, by_role: actorRole },
      );
    }
    return created;
  }

  // ── Daily checklist ───────────────────────────────────────────────────────

  /** The tasks a plan schedules on `date`, each with its proof window. */
  private async rowsFor(plan: CarePlan, date: string) {
    const windows = await this.settings.get('windows');
    const rows: (Prisma.CareTaskCreateManyInput & { windowStart: Date; windowEnd: Date })[] = [];
    const base = { placementId: plan.placementId, planId: plan.id, taskDate: dbDate(date) };
    const push = (r: Omit<Prisma.CareTaskCreateManyInput, 'placementId' | 'planId' | 'taskDate'>, type: string, duration?: number) => {
      const w = computeWindow(type, date, r.scheduledTime, windows as Record<string, Window>, duration);
      rows.push({ ...base, ...r, windowStart: w.start, windowEnd: w.end });
    };
    for (const m of plan.medications as Med[]) {
      if (!medOnDate(m, date)) continue;
      const food = m.food_relation && m.food_relation !== 'ANY' ? ` · ${m.food_relation.toLowerCase()} food` : '';
      for (const t of m.times) push({ sourceType: 'MEDICATION', sourceId: m.id, scheduledTime: t, title: `${m.name} ${m.dose}${m.unit ? ` ${m.unit}` : ''}${food}`.slice(0, 255) }, 'MEDICATION');
    }
    for (const v of plan.vitals as Vital[]) {
      for (const t of v.times) push({ sourceType: 'VITAL', sourceId: v.id, scheduledTime: t, title: `Check ${VITAL_DEFS[v.type]?.label ?? v.type}` }, 'VITAL');
    }
    for (const a of plan.activities as Activity[]) {
      for (const t of a.times) {
        push(
          { sourceType: 'ACTIVITY', sourceId: a.id, scheduledTime: t, title: `${a.title}${a.duration_min ? ` (${a.duration_min} min)` : ''}`.slice(0, 255) },
          a.type === 'BATH' ? 'BATH' : 'ACTIVITY',
          a.duration_min,
        );
      }
    }
    // Night checks (D9): on a 24-hour or overnight duty unless the plan says otherwise.
    const nightSetting = ((plan.metadata ?? {}) as Record<string, unknown>).night_checks;
    let night = nightSetting === true;
    if (typeof nightSetting !== 'boolean') {
      const pl = await this.prisma.placement.findUnique({ where: { id: plan.placementId }, select: { shiftHours: true, shiftStart: true, rateBasis: true } });
      night = !!pl && coversNight(pl);
    }
    if (night) for (const t of NIGHT_SLOTS) push({ sourceType: 'NIGHT_CHECK', sourceId: 'NIGHT', scheduledTime: t, title: 'Night check' }, 'NIGHT_CHECK');

    // Meals: one task per meal time the household set, named with the cook's dishes when there is a menu.
    const profile = await this.prisma.foodProfile.findUnique({ where: { clientId: plan.clientId }, select: { mealTimes: true } });
    const times = (profile?.mealTimes ?? {}) as Record<string, string>;
    const meals = MEALS.filter((m) => times[m]);
    if (meals.length) {
      const menu = await this.prisma.menuPlan.findMany({
        where: { menuDate: dbDate(date), meal: { in: meals }, placement: { clientId: plan.clientId } },
        select: { meal: true, dishes: true },
      });
      for (const m of meals) {
        const dishes = menu.filter((x) => x.meal === m).flatMap((x) => ((x.dishes as { name: string }[]) ?? []).map((d) => d.name));
        push({ sourceType: 'MEAL', sourceId: m, scheduledTime: times[m], title: `${mealWord(m)}${dishes.length ? ` · ${dishes.join(', ')}` : ''}`.slice(0, 255) }, 'MEAL');
      }
    }
    return rows;
  }

  /** Creates the plan's tasks for `date` if they don't exist yet. Idempotent. */
  /**
   * When care at this placement starts (QA R27, WP2.6): its start day at the
   * shift start, or the moment it was created when that is later. Nothing
   * before it is ever due.
   */
  async careStartOf(placementId: string): Promise<number> {
    const p = await this.prisma.placement.findUnique({ where: { id: placementId }, select: { trialStartDate: true, shiftStart: true, createdAt: true } });
    if (!p) return 0;
    const day = p.trialStartDate ? dateStr(p.trialStartDate) : new Date(p.createdAt.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    const hhmm = p.shiftStart && /^\d{2}:\d{2}$/.test(p.shiftStart) ? p.shiftStart : '00:00';
    return Math.max(istInstant(day, hhmm).getTime(), p.createdAt.getTime());
  }

  /**
   * Tasks that were never the staff member's to do — over before the
   * placement started, or before their first check-in of the day — are taken
   * off the count: SKIPPED with the reason, and an Exception (out of the
   * score). Only tasks with nothing recorded on them. QA R27, WP2.6.
   */
  private async notCounted(where: Prisma.Sql, reason: string) {
    const rows = await this.prisma.$queryRaw<{ id: string; placement_id: string }[]>`
      UPDATE care_tasks t
         SET status = 'SKIPPED', skip_reason = ${reason}, review_status = 'EXCEPTION',
             review_note = ${`Not counted: ${reason.toLowerCase()}`}, reviewed_at = NOW(), updated_at = NOW(),
             flags = COALESCE((SELECT jsonb_agg(f) FROM jsonb_array_elements(COALESCE(t.flags, '[]'::jsonb)) f WHERE f <> '"MISSED"'::jsonb), '[]'::jsonb)
       WHERE t.status IN ('PENDING', 'MISSED') AND t.done_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM care_files f WHERE f.task_id = t.id)
         ${where}
       RETURNING t.id, t.placement_id`;
    await this.events.logMany(rows.map((r) => ({
      taskId: r.id, placementId: r.placement_id, event: 'REVIEWED' as const, actorRole: 'SYSTEM',
      payload: { action: 'NOT_COUNTED', reason },
    })));
    return rows.length;
  }

  /** The staff member's first check-in of the day: what was over before it is not theirs (WP2.6). */
  async excuseBeforeCheckIn(placementId: string, checkInAt: Date) {
    const today = istNow().date;
    return this.notCounted(
      Prisma.sql`AND t.placement_id = ${placementId}::uuid AND t.task_date = ${dbDate(today)}::date AND t.window_end IS NOT NULL AND t.window_end < ${checkInAt}`,
      `Before the first check-in (${new Date(checkInAt.getTime() + 330 * 60_000).toISOString().slice(11, 16)})`,
    );
  }

  private async ensureTasks(plan: CarePlan, date: string) {
    // Meals and night checks whose window already closed are not created: a
    // plan written at noon (or the deploy) must not raise missed alerts for 02:00.
    // Nothing that is over before the placement starts is created (WP2.6).
    const now = Date.now();
    const careStart = await this.careStartOf(plan.placementId);
    const rows = (await this.rowsFor(plan, date)).filter(
      (r) => r.windowEnd.getTime() > careStart && (!['MEAL', 'NIGHT_CHECK'].includes(r.sourceType) || r.windowEnd.getTime() > now),
    );
    if (!rows.length) return;
    const made = await this.prisma.careTask.createManyAndReturn({ data: rows, skipDuplicates: true, select: { id: true, sourceType: true, scheduledTime: true } });
    await this.events.logMany(made.map((t) => ({
      taskId: t.id, placementId: plan.placementId, event: 'CREATED' as const, actorRole: 'SYSTEM',
      payload: { source_type: t.sourceType, time: t.scheduledTime, plan_version: plan.version },
    })));
  }

  /**
   * The household's meal times changed: today's pending meal tasks follow, for
   * every active care placement there. A pending meal task that already has
   * proof is kept (its proof points at it).
   */
  async refreshMealTasks(clientId: string, actor: { id: string | null; role: string }) {
    const today = istNow().date;
    const plans = await this.prisma.carePlan.findMany({
      where: { clientId, status: 'ACTIVE', placement: { status: { in: ACTIVE_PLACEMENT as never } } },
    });
    for (const plan of plans) {
      const want = new Set((await this.rowsFor(plan, today)).filter((r) => r.sourceType === 'MEAL').map((r) => `${r.sourceId}|${r.scheduledTime}|${r.title}`));
      const pending = await this.prisma.careTask.findMany({
        where: { placementId: plan.placementId, taskDate: dbDate(today), sourceType: 'MEAL', status: 'PENDING' },
        select: { id: true, sourceId: true, scheduledTime: true, title: true },
      });
      const stale = pending.filter((t) => !want.has(`${t.sourceId}|${t.scheduledTime}|${t.title}`));
      if (stale.length) {
        const withProof = new Set((await this.prisma.careFile.findMany({ where: { taskId: { in: stale.map((t) => t.id) } }, select: { taskId: true } })).map((x) => x.taskId));
        const gone = stale.filter((t) => !withProof.has(t.id));
        await this.prisma.careTask.deleteMany({ where: { id: { in: gone.map((t) => t.id) } } });
        await this.events.logMany(gone.map((t) => ({
          taskId: t.id, placementId: plan.placementId, event: 'REMOVED' as const, actorId: actor.id, actorRole: actor.role,
          payload: { reason: 'FOOD_PROFILE_CHANGED', title: t.title, time: t.scheduledTime },
        })));
      }
      await this.ensureTasks(plan, today);
    }
  }

  /**
   * PENDING past its time → MISSED, with the MISSED flag and an RM review.
   * A medicine at scheduled time + `care.missed_after_min` (D2); anything else
   * when its proof window closes (scheduled + 60 for rows made before windows).
   */
  private async markMissed(placementId?: string) {
    const graceMin = await this.settings.get('missed_after_min');
    const where = placementId ? Prisma.sql`AND placement_id = ${placementId}::uuid` : Prisma.empty;
    // Over before the placement started: never due, so never missed (WP2.6).
    await this.notCounted(
      Prisma.sql`${placementId ? Prisma.sql`AND t.placement_id = ${placementId}::uuid` : Prisma.empty}
        AND EXISTS (
          SELECT 1 FROM placements p
           WHERE p.id = t.placement_id
             AND COALESCE(t.window_end, ((t.task_date + t.scheduled_time::time) AT TIME ZONE 'Asia/Kolkata') + interval '60 minutes')
                 <= GREATEST(
                      ((COALESCE(p.trial_start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)
                        + (CASE WHEN p.shift_start ~ '^[0-9]{2}:[0-9]{2}$' THEN p.shift_start ELSE '00:00' END)::time) AT TIME ZONE 'Asia/Kolkata'),
                      p.created_at))`,
      'Before the placement started',
    ).catch((e) => this.logger.warn(`not-counted (placement start) failed: ${(e as Error).message}`));
    const missed = await this.prisma.$queryRaw<{ id: string; placement_id: string; scheduled_time: string; source_type: string }[]>`
      UPDATE care_tasks
         SET status = 'MISSED',
             updated_at = NOW(),
             flags = CASE WHEN COALESCE(flags, '[]'::jsonb) ? 'MISSED' THEN flags ELSE COALESCE(flags, '[]'::jsonb) || '["MISSED"]'::jsonb END,
             review_status = CASE WHEN review_status IN ('NONE') OR review_status IS NULL THEN 'PENDING' ELSE review_status END
       WHERE status = 'PENDING' ${where}
         AND task_date <= ${dbDate(istNow().date)}::date
         AND NOW() > CASE
               WHEN source_type = 'MEDICATION'
                 THEN ((task_date + scheduled_time::time) AT TIME ZONE 'Asia/Kolkata') + make_interval(mins => ${graceMin}::int)
               ELSE COALESCE(window_end, ((task_date + scheduled_time::time) AT TIME ZONE 'Asia/Kolkata') + interval '60 minutes')
             END
       RETURNING id, placement_id, scheduled_time, source_type`;
    await this.events.logMany(missed.map((t) => ({
      taskId: t.id, placementId: t.placement_id, event: 'MISSED' as const, actorRole: 'SYSTEM',
      payload: { time: t.scheduled_time, ...(t.source_type === 'MEDICATION' ? { grace_min: graceMin } : { rule: 'WINDOW_CLOSED' }) },
    })));
    return missed.length;
  }

  private taskDto(t: CareTask, plan?: CarePlan | null, proof?: { rules: Record<string, { photos: string[]; video_instead?: boolean }>; files: { kind: string; tag: string | null }[] }) {
    let target: Record<string, unknown> | undefined;
    if (t.sourceType === 'VITAL' && plan) {
      const v = (plan.vitals as Vital[]).find((x) => x.id === t.sourceId);
      if (v) target = { type: v.type, unit: VITAL_DEFS[v.type]?.unit, min: v.min, max: v.max, systolic_min: v.systolic_min, systolic_max: v.systolic_max, diastolic_min: v.diastolic_min, diastolic_max: v.diastolic_max };
    }
    if (t.sourceType === 'MEDICATION' && plan) {
      const m = (plan.medications as Med[]).find((x) => x.id === t.sourceId);
      if (m) target = { route: m.route, food_relation: m.food_relation, instructions: m.instructions, prescription_file_id: m.prescription_file_id };
    }
    return {
      id: t.id,
      date: dateStr(t.taskDate),
      type: t.sourceType,
      item_id: t.sourceId,
      title: t.title,
      time: t.scheduledTime,
      status: t.status,
      value: t.value,
      out_of_range: t.outOfRange,
      skip_reason: t.skipReason,
      notes: t.notes,
      photo_file_ids: t.photoFileIds,
      done_at: t.doneAt,
      window_start: t.windowStart,
      window_end: t.windowEnd,
      flags: t.flags,
      review_status: t.reviewStatus,
      // The RM's reason, for the caretaker when the proof is rejected (WP2.3).
      review_note: t.reviewNote,
      acknowledged_at: t.acknowledgedAt,
      reminder_count: t.reminderCount,
      due_soon: this.dueSoon(t),
      consumption: t.consumption,
      not_consumed_reason: t.notConsumedReason,
      ...(proof ? { proof: this.proofDto(t, plan, proof.rules, proof.files) } : {}),
      ...(target ? { target } : {}),
    };
  }

  /** The proof rules for one placement: the Admin settings plus the RM's overrides. */
  async rulesFor(placementId: string): Promise<Record<string, Rule>> {
    const [rules, overrides] = await Promise.all([
      this.settings.get('proof_rules'),
      this.prisma.careProofOverride.findMany({ where: { placementId, active: true }, select: { taskType: true, extraPhotos: true } }),
    ]);
    return withOverrides(rules as unknown as Record<string, Rule>, overrides);
  }

  /**
   * The caretaker checked in: today's "patient check-in" photo task, due now
   * (window 0/+30). Once a day per placement; never blocks the check-in.
   */
  async onCheckIn(placementId: string) {
    const plan = await this.prisma.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } });
    if (!plan) return null;
    const now = istNow();
    const exists = await this.prisma.careTask.findFirst({ where: { placementId, taskDate: dbDate(now.date), sourceType: 'PATIENT_CHECKIN' }, select: { id: true } });
    if (exists) return exists.id;
    const w = computeWindow('PATIENT_CHECKIN', now.date, now.hhmm, (await this.settings.get('windows')) as Record<string, Window>);
    const t = await this.prisma.careTask.create({
      data: {
        placementId, planId: plan.id, taskDate: dbDate(now.date), sourceType: 'PATIENT_CHECKIN', sourceId: 'CHECKIN',
        title: 'Patient check-in photo', scheduledTime: now.hhmm, windowStart: w.start, windowEnd: w.end,
      },
    });
    await this.events.log({ taskId: t.id, placementId, event: 'CREATED', actorRole: 'SYSTEM', payload: { source_type: 'PATIENT_CHECKIN', time: now.hhmm, reason: 'CHECK_IN' } });
    return t.id;
  }

  /** What the app must collect for this task, and what it already has. */
  private proofDto(t: CareTask, plan: CarePlan | null | undefined, rules: Record<string, { photos: string[]; video_instead?: boolean }>, files: { kind: string; tag: string | null }[]) {
    const type = proofTypeOf(t, plan);
    const rule = rules[type];
    return {
      type,
      required: rule?.photos ?? [],
      video_instead: !!rule?.video_instead,
      uploaded: files.map((f) => f.tag ?? f.kind),
      missing: missingProof(rule, files),
    };
  }

  /** PENDING and its time is within the next DUE_SOON_MIN minutes. */
  private dueSoon(t: CareTask) {
    if (t.status !== 'PENDING') return false;
    const left = istInstant(dateStr(t.taskDate), t.scheduledTime).getTime() - Date.now();
    return left >= 0 && left <= DUE_SOON_MIN * 60_000;
  }

  /** The checklist and report for one day — what the client and RM look at. */
  async getDay(user: AuthUser, placementId: string, date?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const d = date ? parseDate(date) : istNow().date;
    const plan = await this.prisma.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } });
    if (plan && ctx.active && d === istNow().date) await this.ensureTasks(plan, d);
    await this.markMissed(placementId);
    const [tasks, report] = await Promise.all([
      this.prisma.careTask.findMany({ where: { placementId, taskDate: dbDate(d) }, orderBy: [{ scheduledTime: 'asc' }, { sourceType: 'asc' }] }),
      this.prisma.dailyCareReport.findUnique({ where: { placementId_reportDate: { placementId, reportDate: dbDate(d) } } }),
    ]);
    const plans = new Map<string, CarePlan>();
    for (const id of new Set(tasks.map((t) => t.planId).filter((x): x is string => !!x))) {
      const p = id === plan?.id ? plan : await this.prisma.carePlan.findUnique({ where: { id } });
      if (p) plans.set(id, p);
    }
    const rules = await this.rulesFor(placementId);
    const proofFiles = tasks.length
      ? await this.prisma.careFile.findMany({ where: { taskId: { in: tasks.map((t) => t.id) } }, select: { taskId: true, kind: true, tag: true } })
      : [];
    const filesOf = (id: string) => proofFiles.filter((f) => f.taskId === id);
    const count = (st: string) => tasks.filter((t) => t.status === st).length;
    const due = tasks.filter((t) => t.status !== 'PENDING').length;
    const dueCounted = tasks.filter((t) => t.status !== 'PENDING' && t.reviewStatus !== 'EXCEPTION').length;
    return {
      placement_id: placementId,
      date: d,
      plan_version: plan?.version ?? null,
      summary: {
        total: tasks.length,
        done: count('DONE'),
        pending: count('PENDING'),
        missed: count('MISSED'),
        // Not the staff member's to do (before the placement or the day's first check-in): shown apart, never as missed (WP2.6).
        skipped: tasks.filter((t) => t.status === 'SKIPPED' && t.reviewStatus !== 'EXCEPTION').length,
        not_counted: tasks.filter((t) => t.reviewStatus === 'EXCEPTION').length,
        out_of_range: tasks.filter((t) => t.outOfRange).length,
        adherence_pct: dueCounted ? Math.round((count('DONE') / dueCounted) * 100) : null,
      },
      tasks: tasks.map((t) => {
        const dto = this.taskDto(t, t.planId ? plans.get(t.planId) : null, { rules, files: filesOf(t.id) });
        // Proof the RM rejected is not shown to the family (QA R36, WP2.3).
        return ctx.role === 'CLIENT' ? { ...dto, review_note: null, ...(t.reviewStatus === 'REJECTED' ? { photo_file_ids: [] } : {}) } : dto;
      }),
      report: report ? this.reportDto(report) : null,
    };
  }

  /** Per-day adherence and every vital reading, for the client's history screen and the monthly report. */
  async history(user: AuthUser, placementId: string, from?: string, to?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const end = to ? parseDate(to, 'to') : istNow().date;
    const start = from ? parseDate(from, 'from') : addDays(end, -6);
    if (start > end) throw new BadRequestException('from is after to.');
    if (Date.parse(end) - Date.parse(start) > 92 * 86_400_000) throw new BadRequestException('At most 92 days at a time.');
    await this.markMissed(placementId);
    const tasks = await this.prisma.careTask.findMany({
      where: { placementId, taskDate: { gte: dbDate(start), lte: dbDate(end) } },
      orderBy: [{ taskDate: 'asc' }, { scheduledTime: 'asc' }],
    });
    const days = new Map<string, CareTask[]>();
    for (const t of tasks) days.set(dateStr(t.taskDate), [...(days.get(dateStr(t.taskDate)) ?? []), t]);
    const meds = tasks.filter((t) => t.sourceType === 'MEDICATION' && t.status !== 'PENDING');
    return {
      placement_id: placementId,
      from: start,
      to: end,
      medication_adherence_pct: meds.length ? Math.round((meds.filter((t) => t.status === 'DONE').length / meds.length) * 100) : null,
      missed_doses: meds.filter((t) => t.status === 'MISSED').length,
      days: [...days.entries()].map(([date, ts]) => {
        const due = ts.filter((t) => t.status !== 'PENDING' && t.reviewStatus !== 'EXCEPTION');
        return {
          date,
          total: ts.length,
          done: ts.filter((t) => t.status === 'DONE').length,
          missed: ts.filter((t) => t.status === 'MISSED').length,
          skipped: ts.filter((t) => t.status === 'SKIPPED' && t.reviewStatus !== 'EXCEPTION').length,
          not_counted: ts.filter((t) => t.reviewStatus === 'EXCEPTION').length,
          // WP4.3: the same score as Daily care (done with proof ÷ counted tasks).
          adherence_pct: due.length ? (() => { const sc = scoreOf(ts).score; return sc === null ? null : Math.round(sc); })() : null,
        };
      }),
      vitals: tasks
        .filter((t) => t.sourceType === 'VITAL' && t.status === 'DONE')
        .map((t) => ({ date: dateStr(t.taskDate), time: t.scheduledTime, title: t.title, value: t.value, out_of_range: t.outOfRange })),
    };
  }

  // ── Staff actions ─────────────────────────────────────────────────────────

  private async taskForStaff(user: AuthUser, taskId: string) {
    const task = await this.prisma.careTask.findUnique({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task not found.');
    const ctx = await this.access.resolve(user, task.placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new BadRequestException('Only the caretaker ticks the checklist.');
    assertLoggableDate(dateStr(task.taskDate));
    await this.access.assertOnDuty(ctx, dateStr(task.taskDate));
    return { task, ctx };
  }

  /** Did it. A vital needs its reading; a reading outside the range raises an alert at once. */
  async markDone(user: AuthUser, taskId: string, body: Record<string, unknown>) {
    const { task, ctx } = await this.taskForStaff(user, taskId);
    if (task.status === 'DONE') throw new BadRequestException('Already done.');
    const listed = await this.files.assertOwned(ctx.placement.id, body.photo_file_ids, ['PHOTO', 'VIDEO']);
    // Proof uploaded with task_id belongs to that task only, and counts here even if not listed.
    const linked = await this.prisma.careFile.findMany({
      where: { placementId: ctx.placement.id, OR: [{ id: { in: listed } }, { taskId: task.id }] },
      select: { id: true, taskId: true },
    });
    const foreign = linked.filter((f) => f.taskId && f.taskId !== task.id).map((f) => f.id);
    if (foreign.length) throw new BadRequestException(`These files are proof of another task: ${foreign.join(', ')}`);
    const photos = [...new Set([...listed, ...linked.filter((f) => f.taskId === task.id).map((f) => f.id)])];
    const plan = task.planId ? await this.prisma.carePlan.findUnique({ where: { id: task.planId } }) : null;
    const cfg = await this.settings.all();

    // Meals: how much was eaten. Not eaten needs a reason, and no photos are required then.
    let consumption: string | null = null;
    let notConsumedReason: string | null = null;
    if (task.sourceType === 'MEAL') {
      consumption = (s(body.consumption) || 'FULL').toUpperCase();
      if (!CONSUMPTION.includes(consumption)) throw new BadRequestException(`consumption must be one of ${CONSUMPTION.join(', ')}.`);
      if (consumption === 'NOT_CONSUMED') {
        notConsumedReason = s(body.reason ?? body.not_consumed_reason).toUpperCase();
        if (!NOT_CONSUMED_REASONS.includes(notConsumedReason)) throw new BadRequestException(`Say why it was not eaten: ${NOT_CONSUMED_REASONS.join(', ')}.`);
        if (notConsumedReason === 'OTHER' && !s(body.notes)) throw new BadRequestException('With reason OTHER, write what happened in notes.');
      }
      if (cfg.allergy_required) {
        const fp = await this.prisma.foodProfile.findUnique({ where: { clientId: ctx.client.id }, select: { version: true } });
        const acked = !fp || !!(await this.prisma.careAllergyAck.findFirst({
          where: { placementId: ctx.placement.id, staffId: ctx.staff.id, ackDate: dbDate(istNow().date), profileVersion: fp.version },
        }));
        if (!acked) throw new BadRequestException("Read today's food chart and acknowledge the allergies first.");
      }
    }

    // Proof (§3.2): the task's own tagged uploads against its rule.
    const proofFiles = await this.prisma.careFile.findMany({ where: { taskId: task.id }, select: { kind: true, tag: true } });
    const rules = await this.rulesFor(ctx.placement.id);
    const rule = rules[proofTypeOf(task, plan)];
    const missing = consumption === 'NOT_CONSUMED' ? [] : missingProof(rule, proofFiles);
    if (missing.length && cfg.proof_required) {
      throw new BadRequestException(`Proof missing: ${missing.map((t) => `${tagWords(t)} photo`).join(', ')}${rule?.video_instead ? ' (or one video)' : ''}. Upload it with this task, then mark done.`);
    }
    const added: string[] = [];
    if (missing.length) added.push('PARTIAL_PROOF');
    if (Date.now() > windowOf(task, plan, cfg.windows as Record<string, Window>).end.getTime()) added.push('LATE');
    // A flag goes to the RM's review once proof is expected: the rule is on, or
    // the app sent proof. Ticks from the old app (no proof at all) stay out of it.
    const toReview = added.length > 0 && (cfg.proof_required || proofFiles.length > 0) && (task.reviewStatus === 'NONE' || !task.reviewStatus);

    let value: Record<string, unknown> | null = null;
    let outOfRange = false;
    let critical = false;
    let readingText = '';
    if (task.sourceType === 'VITAL') {
      const v = (plan?.vitals as Vital[] | undefined)?.find((x) => x.id === task.sourceId);
      const raw = (typeof body.value === 'string' ? JSON.parse(body.value) : body.value ?? {}) as Record<string, unknown>;
      if (v?.type === 'BP') {
        const sys = Number(raw.systolic);
        const dia = Number(raw.diastolic);
        if (!(sys > 0) || !(dia > 0)) throw new BadRequestException('Blood pressure needs value.systolic and value.diastolic.');
        assertPossibleBp(sys, dia);
        value = { systolic: sys, diastolic: dia, unit: 'mmHg' };
        readingText = `${sys}/${dia} mmHg`;
        outOfRange = sys < v.systolic_min! || sys > v.systolic_max! || dia < v.diastolic_min! || dia > v.diastolic_max!;
        critical = sys >= 180 || sys < 80 || dia >= 120 || dia < 50;
      } else {
        const n = Number(raw.value);
        if (!Number.isFinite(n)) throw new BadRequestException('This check needs value.value (a number).');
        assertPossible(v?.type ?? '', n, VITAL_DEFS[v?.type ?? '']?.label ?? 'The reading');
        const unit = VITAL_DEFS[v?.type ?? '']?.unit;
        value = { value: n, unit };
        readingText = `${n} ${unit ?? ''}`.trim();
        if (v?.min !== undefined && n < v.min) outOfRange = true;
        if (v?.max !== undefined && n > v.max) outOfRange = true;
        // Far outside: 20% beyond the range, or SpO2 under 90.
        if (v?.min !== undefined && n < v.min * 0.8) critical = true;
        if (v?.max !== undefined && n > v.max * 1.2) critical = true;
        if (v?.type === 'SPO2' && n < 90) critical = true;
      }
    }

    const late = task.status === 'MISSED';
    // Only from the status it was read in (QA R63, WP3.9): a done and a skip
    // sent together, or a double tap, leave one result and one alert.
    const claimed = await this.prisma.careTask.updateMany({
      where: { id: task.id, status: task.status },
      data: { status: 'DONE', updatedAt: new Date() },
    });
    if (!claimed.count) throw new ConflictException('This task was just updated — refresh to see it.');
    const updated = await this.prisma.careTask.update({
      where: { id: task.id },
      data: {
        status: 'DONE',
        doneAt: new Date(),
        doneBy: ctx.staff.id,
        value: (value ?? (late ? { late: true } : undefined)) as Prisma.InputJsonValue | undefined,
        outOfRange,
        notes: String(body.notes ?? '').trim() || null,
        photoFileIds: photos as Prisma.InputJsonValue,
        submittedAt: new Date(),
        consumption,
        notConsumedReason,
        flags: mergeFlags(task.flags, added) as Prisma.InputJsonValue,
        ...(toReview ? { reviewStatus: 'PENDING' } : {}),
        updatedAt: new Date(),
      },
    });

    if (outOfRange) {
      const severity = critical ? 'CRITICAL' : 'HIGH';
      await this.prisma.escalationLog.create({
        data: {
          staffId: ctx.staff.id,
          clientId: ctx.client.id,
          severity,
          title: `${task.title}: ${readingText} is outside the safe range`,
          description: `Recorded by ${ctx.staff.fullName} at ${istNow().hhmm} IST for ${ctx.client.customerName}.`,
          metadata: { placement_id: ctx.placement.id, care_task_id: task.id, value } as Prisma.InputJsonValue,
        },
      });
      const rm = await this.access.rmOf(ctx);
      const who = [ctx.client.userId, rm, ...(critical ? await this.access.bmsOf(ctx.placement.branchId) : [])];
      await this.access.notify(
        who,
        critical ? '⚠ Urgent: reading far out of range' : 'Reading out of range',
        `${task.title}: ${readingText} (${ctx.client.customerName}).`,
        'CARE_VITAL_ALERT',
        { placement_id: ctx.placement.id, task_id: task.id, severity },
      );
    }
    await this.events.log({
      taskId: task.id, placementId: ctx.placement.id, event: 'DONE', actorId: user.id, actorRole: 'STAFF',
      payload: {
        photo_file_ids: photos, late, out_of_range: outOfRange, ...(value ? { value } : {}),
        ...(consumption ? { consumption } : {}), ...(notConsumedReason ? { reason: notConsumedReason } : {}),
        ...(added.length ? { flags_added: added } : {}), ...(missing.length ? { proof_missing: missing } : {}),
      },
    });
    if (consumption === 'NOT_CONSUMED') {
      await this.access.notify(
        [ctx.client.userId],
        `${task.title.split(' · ')[0]} not eaten`,
        `Reason: ${notConsumedReason!.toLowerCase()}${s(body.notes) ? ` — ${s(body.notes)}` : ''} (${ctx.staff.fullName}).`,
        'CARE_MEAL_NOT_CONSUMED',
        { placement_id: ctx.placement.id, task_id: task.id, reason: notConsumedReason },
      );
    }
    return this.taskDto(updated, plan, { rules, files: proofFiles });
  }

  /** A meal the patient did not eat: reason required (NAUSEA, REFUSED, FASTING, OTHER + notes); a photo is optional. */
  async notConsumed(user: AuthUser, taskId: string, body: Record<string, unknown>) {
    const task = await this.prisma.careTask.findUnique({ where: { id: taskId }, select: { sourceType: true } });
    if (!task) throw new NotFoundException('Task not found.');
    if (task.sourceType !== 'MEAL') throw new BadRequestException('Only a meal can be marked not eaten.');
    return this.markDone(user, taskId, { ...body, consumption: 'NOT_CONSUMED' });
  }

  async skip(user: AuthUser, taskId: string, body: Record<string, unknown>) {
    const { task, ctx } = await this.taskForStaff(user, taskId);
    if (task.status === 'DONE') throw new BadRequestException('Already done.');
    const reason = String(body.reason ?? '').trim();
    if (!reason) throw new BadRequestException('Say why it was skipped — the family sees this.');
    // Guarded like done (WP3.9): the second of two actions is refused.
    const claimed = await this.prisma.careTask.updateMany({
      where: { id: task.id, status: task.status },
      // D6: every skip goes to the RM, who decides Exception (off the score) or not.
      data: { status: 'SKIPPED', skipReason: reason, ...(task.reviewStatus === 'NONE' || !task.reviewStatus ? { reviewStatus: 'PENDING' } : {}), updatedAt: new Date() },
    });
    if (!claimed.count) throw new ConflictException('This task was just updated — refresh to see it.');
    const updated = (await this.prisma.careTask.findUnique({ where: { id: task.id } }))!;
    await this.events.log({
      taskId: task.id, placementId: ctx.placement.id, event: 'SKIPPED', actorId: user.id, actorRole: 'STAFF',
      payload: { reason, previous_status: task.status },
    });
    return this.fullDto(updated);
  }

  /** The caretaker saw the reminder: reminders for this task stop. */
  async acknowledge(user: AuthUser, taskId: string) {
    const { task, ctx } = await this.taskForStaff(user, taskId);
    if (task.status !== 'PENDING') throw new BadRequestException(`This task is already ${task.status.toLowerCase()}.`);
    if (task.acknowledgedAt) return this.fullDto(task);
    const updated = await this.prisma.careTask.update({ where: { id: task.id }, data: { acknowledgedAt: new Date(), updatedAt: new Date() } });
    await this.events.log({
      taskId: task.id, placementId: ctx.placement.id, event: 'ACKED', actorId: user.id, actorRole: 'STAFF',
      payload: { reminders_sent: task.reminderCount },
    });
    return this.fullDto(updated);
  }

  /** One task as the day view shows it (target and proof included), so the app can swap its card for the answer. */
  private async fullDto(t: CareTask) {
    const [plan, rules, files] = await Promise.all([
      t.planId ? this.prisma.carePlan.findUnique({ where: { id: t.planId } }) : null,
      this.rulesFor(t.placementId),
      this.prisma.careFile.findMany({ where: { taskId: t.id }, select: { taskId: true, kind: true, tag: true } }),
    ]);
    return this.taskDto(t, plan, { rules, files });
  }

  /** The caretaker's own view: every active care placement, today's list, today's report. */
  async staffToday(user: AuthUser) {
    const staff = await this.access.staffForUser(user.id);
    if (!staff.series || !CARE_SERIES.includes(staff.series)) return { date: istNow().date, placements: [] };
    const placements = await this.access.activePlacementsForStaff(staff.id);
    const out: Record<string, unknown>[] = [];
    for (const { placement, client } of placements) {
      const day = await this.getDay(user, placement.id);
      const plan = await this.prisma.carePlan.findFirst({ where: { placementId: placement.id, status: 'ACTIVE' }, select: { id: true, version: true, changes: true } });
      const ack = plan
        ? await this.prisma.clientInputAck.findFirst({ where: { staffId: staff.id, inputType: 'CARE_PLAN', inputId: plan.id, version: plan.version } })
        : null;
      const fp = await this.prisma.foodProfile.findUnique({ where: { clientId: placement.clientId } });
      const foodAck = fp
        ? await this.prisma.careAllergyAck.findFirst({ where: { placementId: placement.id, staffId: staff.id, ackDate: dbDate(istNow().date), profileVersion: fp.version }, select: { id: true } })
        : null;
      out.push({
        placement_id: placement.id,
        client: { id: placement.clientId, name: client?.customerName ?? null, address: client?.address ?? null },
        plan: plan ? { id: plan.id, version: plan.version, acknowledged: !!ack?.acknowledgedAt, changes: ack?.acknowledgedAt ? [] : plan.changes } : null,
        food_chart: foodChart(fp),
        // Until acknowledged for today and the current version (POST /staff/care/allergy-ack).
        allergy_ack_required: !!fp && !foodAck,
        summary: day.summary,
        tasks: day.tasks,
        report: day.report,
      });
    }
    return { date: istNow().date, placements: out };
  }

  // ── Daily report ──────────────────────────────────────────────────────────

  reportDto(r: { id: string; reportDate: Date; meals: Prisma.JsonValue; fluidIntakeMl: number | null; sleep: string | null; mood: string | null; hygiene: Prisma.JsonValue; notes: string | null; photoFileIds: Prisma.JsonValue; submittedAt: Date; updatedAt: Date }) {
    return {
      id: r.id,
      date: dateStr(r.reportDate),
      meals: r.meals,
      fluid_intake_ml: r.fluidIntakeMl,
      sleep: r.sleep,
      mood: r.mood,
      hygiene: r.hygiene,
      notes: r.notes,
      photo_file_ids: r.photoFileIds,
      submitted_at: r.submittedAt,
      updated_at: r.updatedAt,
    };
  }

  async saveReport(user: AuthUser, body: Record<string, unknown>) {
    const placementId = String(body.placement_id ?? '');
    if (!placementId) throw new BadRequestException('placement_id is required.');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new BadRequestException('Only the caretaker writes the daily report.');
    this.access.assertCare(ctx);
    const date = body.date ? parseDate(body.date) : istNow().date;
    assertLoggableDate(date);
    const photos = await this.files.assertOwned(placementId, body.photo_file_ids, 'PHOTO');
    const meals = Array.isArray(body.meals)
      ? (body.meals as Record<string, unknown>[]).map((m) => ({ meal: s(m.meal).toUpperCase(), description: s(m.description), quantity: s(m.quantity) || undefined }))
      : [];
    const fluid = optNum(body.fluid_intake_ml, 'fluid_intake_ml');
    // WP4.4: no negative or impossible amounts (the app checks too).
    if (fluid !== undefined && (fluid < 0 || fluid > 10_000)) {
      throw new BadRequestException('Fluid intake must be between 0 and 10,000 ml.');
    }
    const data = {
      staffId: ctx.staff.id,
      meals: meals as Prisma.InputJsonValue,
      fluidIntakeMl: fluid !== undefined ? Math.round(fluid) : null,
      sleep: s(body.sleep) || null,
      mood: s(body.mood) || null,
      hygiene: ((body.hygiene && typeof body.hygiene === 'object') ? body.hygiene : {}) as Prisma.InputJsonValue,
      notes: s(body.notes) || null,
      photoFileIds: photos as Prisma.InputJsonValue,
      updatedAt: new Date(),
    };
    const row = await this.prisma.dailyCareReport.upsert({
      where: { placementId_reportDate: { placementId, reportDate: dbDate(date) } },
      update: data,
      create: { ...data, placementId, reportDate: dbDate(date) },
    });
    return this.reportDto(row);
  }

  // ── Crons ─────────────────────────────────────────────────────────────────

  /** Hourly: make today's checklist for every active care plan, then a tick. */
  @Cron(CronExpression.EVERY_HOUR)
  async sweep() {
    const today = istNow().date;
    const plans = await this.prisma.carePlan.findMany({
      where: { status: 'ACTIVE', placement: { status: { in: ACTIVE_PLACEMENT as never } } },
    });
    for (const p of plans) await this.ensureTasks(p, today).catch((e) => this.logger.warn(`ensureTasks ${p.id}: ${e.message}`));
    const t = await this.tick();
    return { plans: plans.length, ...t };
  }

  private ticking = false;

  /**
   * Every minute: close what is overdue, tell the RM (and the client where the
   * proof rule says so) once per missed task, and remind the caretaker about
   * due medicines and vitals. Safe to run twice; a tick still running skips the next.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async tick() {
    if (this.ticking) return { missed: 0, missed_notified: 0, reminded: 0, skipped: true };
    this.ticking = true;
    try {
      const missed = await this.markMissed();
      const missedNotified = await this.notifyMissed();
      const reminded = await this.remind();
      return { missed, missed_notified: missedNotified, reminded };
    } catch (e) {
      this.logger.warn(`care tick: ${(e as Error).message}`);
      return { missed: 0, missed_notified: 0, reminded: 0, error: (e as Error).message };
    } finally {
      this.ticking = false;
    }
  }

  /** One alert per missed task from today or yesterday, claimed through notified_at. */
  private async notifyMissed() {
    const today = istNow().date;
    const rules = await this.settings.get('proof_rules');
    const missed = await this.prisma.careTask.findMany({
      where: { status: 'MISSED', notifiedAt: null, taskDate: { gte: dbDate(addDays(today, -1)) } },
      orderBy: { taskDate: 'asc' },
      take: 500,
    });
    let sent = 0;
    for (const t of missed) {
      const claimed = await this.prisma.careTask.updateMany({ where: { id: t.id, notifiedAt: null }, data: { notifiedAt: new Date() } });
      if (!claimed.count) continue;
      const ctx = await this.access.resolve({ id: '', role: 'ADMIN' }, t.placementId).catch(() => null);
      if (!ctx) continue;
      const isMed = t.sourceType === 'MEDICATION';
      const rule = rules[t.sourceType as keyof typeof rules] as { alert_client?: boolean } | undefined;
      const tellClient = isMed || !!rule?.alert_client;
      await this.access.notify(
        [await this.access.rmOf(ctx), tellClient ? ctx.client.userId : null],
        isMed ? 'Medicine dose missed' : 'Care task missed',
        `${t.title} due at ${t.scheduledTime} on ${dateStr(t.taskDate)} was not marked ${isMed ? 'given' : 'done'} (${ctx.client.customerName}, ${ctx.staff.fullName}).`,
        isMed ? 'CARE_DOSE_MISSED' : 'CARE_TASK_MISSED',
        { placement_id: t.placementId, task_id: t.id, type: t.sourceType },
      );
      sent++;
    }
    return sent;
  }

  /**
   * Due medicine or vital, not acknowledged and not yet missed: push the
   * caretaker at its time and every `care.reminder_every_min` after. The first
   * reminder is also an in-app notification; repeats are push only.
   */
  private async remind() {
    const { reminder_every_min: every, missed_after_min: grace } = await this.settings.all();
    const today = istNow().date;
    const due = await this.prisma.$queryRaw<{ id: string; placement_id: string; title: string; scheduled_time: string; source_type: string; reminder_count: number; user_id: string | null }[]>`
      SELECT t.id, t.placement_id, t.title, t.scheduled_time, t.source_type, t.reminder_count, s.user_id
        FROM care_tasks t
        JOIN placements p ON p.id = t.placement_id
        JOIN staff_applicants s ON s.id = p.staff_id
       WHERE t.status = 'PENDING'
         AND t.source_type IN ('MEDICATION', 'VITAL')
         AND t.task_date = ${dbDate(today)}::date
         AND t.acknowledged_at IS NULL
         AND NOW() >= ((t.task_date + t.scheduled_time::time) AT TIME ZONE 'Asia/Kolkata')
         AND NOW() < CASE WHEN t.source_type = 'MEDICATION'
                          THEN ((t.task_date + t.scheduled_time::time) AT TIME ZONE 'Asia/Kolkata') + make_interval(mins => ${grace}::int)
                          ELSE COALESCE(t.window_end, ((t.task_date + t.scheduled_time::time) AT TIME ZONE 'Asia/Kolkata') + interval '60 minutes') END
         AND (t.last_reminded_at IS NULL OR t.last_reminded_at <= NOW() - make_interval(mins => ${every}::int) + interval '10 seconds')
       ORDER BY t.scheduled_time
       LIMIT 500`;
    let sent = 0;
    for (const t of due) {
      // Claim the slot first, so two ticks never send the same reminder.
      const claimed = await this.prisma.careTask.updateMany({
        where: { id: t.id, reminderCount: t.reminder_count, acknowledgedAt: null, status: 'PENDING' },
        data: { reminderCount: { increment: 1 }, lastRemindedAt: new Date() },
      });
      if (!claimed.count) continue;
      const isMed = t.source_type === 'MEDICATION';
      const title = isMed ? `Medicine due: ${t.title}` : `${t.title} due`;
      const body = `${t.scheduled_time} — tap to open the task and add proof.`;
      const data = { placement_id: t.placement_id, task_id: t.id, type: t.source_type, reminder: t.reminder_count + 1 };
      if (t.reminder_count === 0) await this.access.notify([t.user_id], title, body, 'CARE_TASK_REMINDER', data);
      else await this.push.send([t.user_id], title, body, { template: 'CARE_TASK_REMINDER', ...data });
      await this.events.log({
        taskId: t.id, placementId: t.placement_id, event: 'REMINDED', actorRole: 'SYSTEM',
        payload: { reminder: t.reminder_count + 1, channel: t.reminder_count === 0 ? 'IN_APP+PUSH' : 'PUSH' },
      });
      sent++;
    }
    return sent;
  }

  /** Missed doses from today and yesterday still waiting for the RM, in the caller's scope. */
  async alerts(user: AuthUser) {
    const today = istNow().date;
    const scope =
      user.role === 'RM' ? Prisma.sql`AND (p.rm_id = ${user.id}::uuid OR s.assigned_rm_id = ${user.id}::uuid)`
      : user.role === 'BM' && user.branchId ? Prisma.sql`AND p.branch_id = ${user.branchId}::uuid`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ id: string; placement_id: string; title: string; scheduled_time: string; task_date: Date; staff_name: string | null; client_name: string | null; reminder_count: number }[]>`
      SELECT t.id, t.placement_id, t.title, t.scheduled_time, t.task_date, s.full_name AS staff_name, c.customer_name AS client_name, t.reminder_count
        FROM care_tasks t
        JOIN placements p ON p.id = t.placement_id
        JOIN staff_applicants s ON s.id = p.staff_id
        LEFT JOIN finance_customers c ON c.id = p.client_id
       WHERE t.source_type = 'MEDICATION'
         AND t.status = 'MISSED'
         AND t.review_status = 'PENDING'
         AND t.task_date >= ${dbDate(addDays(today, -1))}::date
         ${scope}
       ORDER BY t.task_date DESC, t.scheduled_time DESC
       LIMIT 200`;
    return {
      count: rows.length,
      items: rows.map((r) => ({
        task_id: r.id,
        placement_id: r.placement_id,
        date: dateStr(r.task_date),
        time: r.scheduled_time,
        title: r.title,
        staff_name: r.staff_name,
        client_name: r.client_name,
        reminders_sent: r.reminder_count,
      })),
    };
  }
}
