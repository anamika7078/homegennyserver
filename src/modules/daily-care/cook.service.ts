import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, forwardRef, Inject } from '@nestjs/common';
import { FoodProfile, MealLog, MenuPlan, Prisma, StaffSeries } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import {
  ACTIVE_PLACEMENT,
  CareAccessService,
  PlacementCtx,
  addDays,
  assertLoggableDate,
  dateStr,
  dbDate,
  istNow,
  parseDate,
  stableJson,
} from './care-access.service';
import { CareFilesService } from './care-files.service';
import { MenuCatalogService, dietsAllowed } from './menu-catalog.service';
import { CareSettingsService } from './care-settings.service';
import { CarePlanService } from './care-plan.service';

const DOWS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
export interface TemplateItem {
  dow: string;
  meal: string;
  dishes: { name: string; notes?: string; dish_id?: string; diet?: string; jain_ok?: boolean; category?: string }[];
  dish_ids: string[];
  meal_time: string | null;
  special_instruction: string | null;
  servings: number | null;
}

/**
 * Phase D — the household's food profile, the week's menu, what the cook made,
 * and how the family liked it.
 *
 * The food profile belongs to the client, not the placement, so a new cook
 * inherits it. Menu rows are one per placement/date/meal: the client sets
 * them (PLANNED), or the cook proposes (SUGGESTED) and the client approves or
 * rejects. Ratings feed the cook's score and, when one complaint keeps coming
 * back, a suggestion to the client to change the profile — never a silent edit.
 */

export const MEALS = ['BREAKFAST', 'LUNCH', 'SNACKS', 'DINNER'];
const DIETS = ['VEG', 'EGG', 'NON_VEG', 'JAIN', 'VEGAN'];
const LOW_NORMAL = ['LOW', 'NORMAL'];
export const FEEDBACK_TAGS = ['PERFECT', 'TOO_SPICY', 'LESS_SPICY', 'TOO_SALTY', 'LESS_SALT', 'OILY', 'UNDERCOOKED', 'OVERCOOKED', 'COLD', 'SMALL_PORTION'];
/** Same tag this many times in the last 14 days → suggest a profile change. */
const REPEAT_TAG_THRESHOLD = 3;
/** 7-day average under this → the RM is told. */
const LOW_RATING = 3;
/**
 * Words that clash with a health condition. Only a warning on the menu — a
 * family may well choose to have gulab jamun on a birthday.
 */
export const HEALTH_CLASHES: Record<string, string[]> = {
  DIABETIC: ['sweet', 'halwa', 'kheer', 'gulab jamun', 'jalebi', 'ladoo', 'laddu', 'barfi', 'rasgulla', 'cake', 'sugar', 'mithai', 'payasam'],
  LOW_SODIUM: ['pickle', 'achar', 'papad', 'chips', 'namkeen'],
  LOW_FAT: ['fried', 'pakora', 'pakoda', 'puri', 'poori', 'bhatura', 'samosa', 'kachori', 'butter', 'malai'],
  NO_ONION_GARLIC: ['onion', 'garlic', 'pyaz', 'pyaaz', 'lehsun', 'lahsun'],
};

export const TEXTURES = ['REGULAR', 'SOFT', 'MASHED', 'PUREED', 'LIQUID'];
const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const truthy = (v: unknown) => v === true || v === 'true' || v === 1 || v === '1';
const words = (k: string) => k.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/**
 * The staff food chart (D13): RED = never serve (allergies, intolerances,
 * food–medicine interactions); AMBER = limit (restricted items, and the dish
 * words that clash with a health condition).
 */
export function foodChart(p: FoodProfile | null) {
  if (!p) return { version: null, red: [], amber: [], allergies_declared: false, no_known_allergies: false, texture: null, diet_type: null, medical_diet_notes: null };
  const red = [
    ...((p.allergies as string[]) ?? []).map((item) => ({ label: 'Allergy', item })),
    ...((p.intolerances as string[]) ?? []).map((item) => ({ label: 'Intolerance', item })),
    ...((p.foodMedInteractions as string[]) ?? []).map((item) => ({ label: 'With medicine', item })),
  ];
  const amber = [
    ...((p.restricted as string[]) ?? []).map((item) => ({ label: 'Restricted', item })),
    ...((p.healthConditions as string[]) ?? [])
      .filter((c) => HEALTH_CLASHES[c])
      .map((c) => ({ label: words(c), item: `avoid ${HEALTH_CLASHES[c].slice(0, 6).join(', ')}` })),
  ];
  return {
    version: p.version,
    red,
    amber,
    allergies_declared: p.noKnownAllergies || ((p.allergies as string[]) ?? []).length > 0,
    no_known_allergies: p.noKnownAllergies,
    texture: p.texture,
    diet_type: p.dietType,
    medical_diet_notes: p.medicalDietNotes,
  };
}
const upperList = (v: unknown) =>
  [...new Set((Array.isArray(v) ? v : v ? String(v).split(',') : []).map((x) => String(x).trim().toUpperCase().replace(/\s+/g, '_')).filter(Boolean))];
const textList = (v: unknown) => [...new Set((Array.isArray(v) ? v : v ? String(v).split(',') : []).map((x) => String(x).trim()).filter(Boolean))];

function mealOf(v: unknown): string {
  const m = s(v).toUpperCase();
  if (!MEALS.includes(m)) throw new BadRequestException(`meal must be one of ${MEALS.join(', ')}.`);
  return m;
}

/** "2026-W42" or a date → the Monday..Sunday it covers (IST). */
function weekRange(week?: string): { start: string; end: string } {
  let anchor = istNow().date;
  if (week) {
    const m = /^(\d{4})-W(\d{2})$/.exec(week);
    if (m) {
      // ISO week: the week with Jan 4th is week 1.
      const jan4 = Date.UTC(Number(m[1]), 0, 4);
      const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
      anchor = new Date(jan4 - jan4Dow * 86_400_000 + (Number(m[2]) - 1) * 7 * 86_400_000).toISOString().slice(0, 10);
    } else anchor = parseDate(week, 'week');
  }
  const dow = (new Date(`${anchor}T00:00:00Z`).getUTCDay() + 6) % 7;
  const start = addDays(anchor, -dow);
  return { start, end: addDays(start, 6) };
}

@Injectable()
export class CookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly files: CareFilesService,
    private readonly catalog: MenuCatalogService,
    private readonly settings: CareSettingsService,
    @Inject(forwardRef(() => CarePlanService)) private readonly care: CarePlanService,
  ) {}

  // ── Food profile ──────────────────────────────────────────────────────────

  private profileFields(p: FoodProfile | null) {
    if (!p) return null;
    return {
      diet_type: p.dietType,
      allergies: p.allergies,
      spice_level: p.spiceLevel,
      salt: p.salt,
      oil: p.oil,
      health_conditions: p.healthConditions,
      cuisines: p.cuisines,
      dislikes: p.dislikes,
      family_size: p.familySize,
      notes: p.notes,
      meal_times: p.mealTimes,
      texture: p.texture,
      intolerances: p.intolerances,
      food_med_interactions: p.foodMedInteractions,
      restricted: p.restricted,
      medical_diet_notes: p.medicalDietNotes,
      no_known_allergies: p.noKnownAllergies,
    };
  }

  profileDto(p: FoodProfile | null) {
    if (!p) return null;
    return {
      id: p.id,
      version: p.version,
      ...this.profileFields(p),
      allergies_declared_at: p.allergiesDeclaredAt,
      changes: this.profileChanges(p),
      updated_at: p.updatedAt,
      updated_by_role: p.updatedByRole,
    };
  }

  /** What differs from the version before, in words. */
  private profileChanges(p: FoodProfile): string[] {
    const prev = p.previous as Record<string, unknown> | null;
    if (!prev) return p.version === 1 ? ['New food profile'] : [];
    const cur = this.profileFields(p)!;
    const label: Record<string, string> = {
      diet_type: 'Diet', allergies: 'Allergies', spice_level: 'Spice level', salt: 'Salt', oil: 'Oil',
      health_conditions: 'Health', cuisines: 'Cuisines', dislikes: 'Dislikes', family_size: 'People', notes: 'Notes',
      meal_times: 'Meal times', texture: 'Texture', intolerances: 'Intolerances', food_med_interactions: 'With medicine',
      restricted: 'Restricted', medical_diet_notes: 'Medical diet', no_known_allergies: 'No known allergies',
    };
    const show = (v: unknown) =>
      Array.isArray(v) ? (v.length ? v.join(', ') : '—')
      : v && typeof v === 'object' ? Object.entries(v as Record<string, string>).map(([k, t]) => `${k.toLowerCase()} ${t}`).join(', ') || '—'
      : v === null || v === undefined || v === '' ? '—' : String(v);
    return Object.keys(label)
      .filter((k) => stableJson(prev[k] ?? null) !== stableJson((cur as Record<string, unknown>)[k] ?? null))
      .map((k) => `${label[k]}: ${show(prev[k])} → ${show((cur as Record<string, unknown>)[k])}`);
  }

  async getProfileForClient(userId: string) {
    const customer = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true } });
    if (!customer) throw new BadRequestException('No client account is linked to this login.');
    const p = await this.prisma.foodProfile.findUnique({ where: { clientId: customer.id } });
    return { profile: this.profileDto(p), feedback_suggestions: await this.suggestions(customer.id) };
  }

  /** The client writes their own household's profile. */
  async saveProfile(userId: string, body: Record<string, unknown>) {
    const customer = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true } });
    if (!customer) throw new BadRequestException('No client account is linked to this login.');
    await this.saveProfileFor(customer.id, { id: userId, role: 'CLIENT' }, body);
    return this.getProfileForClient(userId);
  }

  /** RM / BM / Admin write a household's profile (D1). The family is told. */
  async saveProfileForRm(user: AuthUser, clientId: string, body: Record<string, unknown>) {
    await this.access.assertClientScope(user, clientId);
    const row = await this.saveProfileFor(clientId, { id: user.id, role: user.role }, body);
    return { client_id: clientId, profile: this.profileDto(row), food_chart: foodChart(row) };
  }

  /**
   * One profile per household; every change is a new version, so the staff
   * must acknowledge the allergies again (care_allergy_acks is per version).
   * Fields added for the food chart keep their value when the body leaves them
   * out, so an older app saving the profile does not wipe what the RM set.
   */
  private async saveProfileFor(clientId: string, actor: { id: string; role: string }, body: Record<string, unknown>) {
    const diet = s(body.diet_type).toUpperCase();
    if (!DIETS.includes(diet)) throw new BadRequestException(`diet_type is required — one of ${DIETS.join(', ')}.`);
    const spice = body.spice_level === undefined || body.spice_level === null || body.spice_level === '' ? null : Number(body.spice_level);
    if (spice !== null && (!Number.isInteger(spice) || spice < 1 || spice > 5)) throw new BadRequestException('spice_level must be 1 (mild) to 5 (very spicy).');
    const salt = s(body.salt).toUpperCase() || null;
    const oil = s(body.oil).toUpperCase() || null;
    if (salt && !LOW_NORMAL.includes(salt)) throw new BadRequestException('salt must be LOW or NORMAL.');
    if (oil && !LOW_NORMAL.includes(oil)) throw new BadRequestException('oil must be LOW or NORMAL.');
    const family = body.family_size === undefined || body.family_size === '' || body.family_size === null ? null : Number(body.family_size);
    if (family !== null && (!Number.isInteger(family) || family < 1 || family > 50)) throw new BadRequestException('family_size must be a whole number.');

    const mealTimes: Record<string, string> = {};
    const mt = (body.meal_times ?? {}) as Record<string, unknown>;
    if (typeof mt !== 'object' || Array.isArray(mt)) throw new BadRequestException('meal_times must be { BREAKFAST: "08:30", ... }.');
    for (const [k, v] of Object.entries(mt)) {
      const meal = k.toUpperCase();
      if (!MEALS.includes(meal)) throw new BadRequestException(`meal_times: ${k} is not one of ${MEALS.join(', ')}.`);
      const t = this.parseTime(v, `meal_times.${meal}`);
      if (t) mealTimes[meal] = t;
    }
    const cur = await this.prisma.foodProfile.findUnique({ where: { clientId } });
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
    const texture = has('texture') ? s(body.texture).toUpperCase() || null : cur?.texture ?? null;
    if (texture && !TEXTURES.includes(texture)) throw new BadRequestException(`texture must be one of ${TEXTURES.join(', ')}.`);
    const allergies = textList(body.allergies);
    const nka = has('no_known_allergies') ? truthy(body.no_known_allergies) : (cur?.noKnownAllergies ?? false) && !allergies.length;
    if (nka && allergies.length) throw new BadRequestException('List the allergies or tick "No known allergies", not both.');
    if (!nka && !allergies.length && (await this.settings.get('allergy_required'))) {
      throw new BadRequestException('Allergies are required: list them, or tick "No known allergies".');
    }
    const data = {
      mealTimes: mealTimes as Prisma.InputJsonValue,
      dietType: diet,
      allergies: allergies as Prisma.InputJsonValue,
      spiceLevel: spice,
      salt,
      oil,
      healthConditions: upperList(body.health_conditions) as Prisma.InputJsonValue,
      cuisines: textList(body.cuisines) as Prisma.InputJsonValue,
      dislikes: s(body.dislikes) || null,
      familySize: family,
      notes: s(body.notes) || null,
      texture,
      intolerances: (has('intolerances') ? textList(body.intolerances) : (cur?.intolerances ?? [])) as Prisma.InputJsonValue,
      foodMedInteractions: (has('food_med_interactions') ? textList(body.food_med_interactions) : (cur?.foodMedInteractions ?? [])) as Prisma.InputJsonValue,
      restricted: (has('restricted') ? textList(body.restricted) : (cur?.restricted ?? [])) as Prisma.InputJsonValue,
      medicalDietNotes: has('medical_diet_notes') ? s(body.medical_diet_notes) || null : cur?.medicalDietNotes ?? null,
      noKnownAllergies: nka,
    };
    // When the allergies were last declared: set on any change to them, cleared when undeclared.
    const declared = nka || allergies.length > 0;
    const allergyChanged = !cur || stableJson(cur.allergies) !== stableJson(allergies) || cur.noKnownAllergies !== nka;
    const allergiesDeclaredAt = !declared ? null : allergyChanged ? new Date() : cur?.allergiesDeclaredAt ?? new Date();

    let row: FoodProfile;
    if (!cur) {
      row = await this.prisma.foodProfile.create({
        data: { ...data, clientId, version: 1, updatedBy: actor.id, updatedByRole: actor.role, allergiesDeclaredAt },
      });
    } else {
      const before = this.profileFields(cur);
      const after = this.profileFields({ ...cur, ...data } as FoodProfile);
      if (stableJson(before) === stableJson(after)) return cur;
      row = await this.prisma.foodProfile.update({
        where: { id: cur.id },
        data: {
          ...data, version: cur.version + 1, previous: before as Prisma.InputJsonValue,
          updatedBy: actor.id, updatedByRole: actor.role, allergiesDeclaredAt, updatedAt: new Date(),
        },
      });
    }
    // Everyone cooking or caring here is told; they must read the chart again.
    const changes = this.profileChanges(row).slice(0, 3).join(' · ') || 'Updated';
    const staff = await this.access.householdStaffUsers(clientId);
    await this.access.notify(staff, 'Food chart updated — please read', changes, 'FOOD_PROFILE_UPDATED', { food_profile_id: row.id, version: row.version, by_role: actor.role });
    if (actor.role !== 'CLIENT') {
      const client = await this.prisma.financeCustomer.findUnique({ where: { id: clientId }, select: { userId: true } });
      await this.access.notify([client?.userId], 'Your food profile was updated by HomeGenny', changes, 'FOOD_PROFILE_UPDATED', { food_profile_id: row.id, version: row.version, by_role: actor.role });
    }
    // Meal times drive the caretaker's meal tasks.
    await this.care.refreshMealTasks(clientId, actor).catch(() => undefined);
    return row;
  }

  private async activeCookUsers(clientId: string): Promise<string[]> {
    const ps = await this.prisma.placement.findMany({
      where: { clientId, status: { in: ACTIVE_PLACEMENT as never } },
      select: { staffId: true },
    });
    const staff = await this.prisma.staffApplicant.findMany({
      where: { id: { in: ps.map((p) => p.staffId) }, series: StaffSeries.COOK },
      select: { userId: true },
    });
    return staff.map((x) => x.userId).filter((x): x is string => !!x);
  }

  /** The cook, caretaker or RM reads the household profile and food chart through the placement. */
  async getProfileForPlacement(user: AuthUser, placementId: string) {
    const ctx = await this.access.resolve(user, placementId);
    if (ctx.staff.series !== StaffSeries.COOK) this.access.assertCare(ctx);
    const p = await this.prisma.foodProfile.findUnique({ where: { clientId: ctx.client.id } });
    return {
      placement_id: placementId,
      series: ctx.staff.series,
      client: { id: ctx.client.id, name: ctx.client.customerName },
      profile: this.profileDto(p),
      food_chart: foodChart(p),
      allergy_ack_today: await this.allergyAckedToday(placementId, ctx.staff.id, p),
    };
  }

  /** Did this staff member acknowledge the current food chart today? Nothing to acknowledge → true. */
  async allergyAckedToday(placementId: string, staffId: string, p: FoodProfile | null) {
    if (!p) return true;
    const ack = await this.prisma.careAllergyAck.findFirst({
      where: { placementId, staffId, ackDate: dbDate(istNow().date), profileVersion: p.version },
      select: { id: true },
    });
    return !!ack;
  }

  /**
   * The caretaker or cook confirms they read today's food chart (allergies
   * first). Once a day, and again whenever the profile gets a new version.
   */
  async acknowledgeAllergies(user: AuthUser, body: Record<string, unknown>) {
    const placementId = s(body.placement_id);
    if (!placementId) throw new BadRequestException('placement_id is required.');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new BadRequestException('Only the caretaker or cook acknowledges the food chart.');
    if (ctx.staff.series !== StaffSeries.COOK) this.access.assertCare(ctx);
    const p = await this.prisma.foodProfile.findUnique({ where: { clientId: ctx.client.id } });
    if (!p) throw new BadRequestException('This household has no food profile yet.');
    const version = Number(body.profile_version);
    if (version !== p.version) throw new ConflictException(`The food chart changed (now version ${p.version}). Read it again and acknowledge that version.`);
    const ackDate = dbDate(istNow().date);
    await this.prisma.careAllergyAck.upsert({
      where: { placementId_staffId_ackDate_profileVersion: { placementId, staffId: ctx.staff.id, ackDate, profileVersion: version } },
      update: {},
      create: { placementId, staffId: ctx.staff.id, ackDate, profileVersion: version },
    });
    return { placement_id: placementId, profile_version: version, ack_date: istNow().date, acknowledged: true, food_chart: foodChart(p) };
  }

  // ── Menu ──────────────────────────────────────────────────────────────────
  // Only the client writes the menu (docs/MENU_TRACKING_REQUEST_CHANGES_PLAN.md):
  // dishes picked from the list or typed, a time per meal, a note and photos for
  // the cook, and a weekly template that fills the slots they leave empty.

  /** Warnings for one slot: a dish against the profile's diet, or against a health condition. */
  private slotWarnings(dishes: { name: string; diet?: string; jain_ok?: boolean }[], profile: FoodProfile | null): string[] {
    const out: string[] = [];
    const diet = (profile?.dietType ?? '').toUpperCase();
    const { diets, jainOnly } = dietsAllowed(diet);
    for (const d of dishes) {
      if (d.diet && !diets.includes(d.diet)) out.push(`${d.name} is ${d.diet === 'EGG' ? 'egg' : 'non-veg'} — the profile says ${diet.toLowerCase()}`);
      else if (jainOnly && d.diet && d.jain_ok === false) out.push(`${d.name} may not be Jain`);
    }
    const names = dishes.map((d) => d.name.toLowerCase()).join(' ');
    for (const hc of (profile?.healthConditions as string[]) ?? []) {
      const hits = (HEALTH_CLASHES[hc] ?? []).filter((w) => names.includes(w));
      if (hits.length) out.push(`${hc.replace(/_/g, ' ').toLowerCase()}: ${hits.join(', ')}`);
    }
    return out;
  }

  menuDto(m: MenuPlan, profile: FoodProfile | null = null) {
    const dishes = (m.dishes as { name: string; diet?: string; jain_ok?: boolean }[]) ?? [];
    const prev = m.previous as { dishes?: { name: string }[]; special_instruction?: string; meal_time?: string } | null;
    const changes: string[] = [];
    if (prev) {
      const a = (prev.dishes ?? []).map((d) => d.name).join(', ');
      const b = dishes.map((d) => d.name).join(', ');
      if (a !== b) changes.push(`${a || '—'} → ${b || '—'}`);
      if ((prev.special_instruction ?? '') !== (m.specialInstruction ?? '')) changes.push(`Note: ${m.specialInstruction ?? '—'}`);
      if ((prev.meal_time ?? '') !== (m.mealTime ?? '')) changes.push(`Time: ${prev.meal_time ?? '—'} → ${m.mealTime ?? '—'}`);
    }
    const defaultTime = ((profile?.mealTimes ?? {}) as Record<string, string>)[m.meal] ?? null;
    return {
      id: m.id,
      date: dateStr(m.menuDate),
      meal: m.meal,
      // The time this slot should be ready: its own, else the profile default.
      meal_time: m.mealTime ?? defaultTime,
      meal_time_is_default: !m.mealTime && !!defaultTime,
      dishes,
      dish_ids: m.dishIds,
      special_instruction: m.specialInstruction,
      servings: m.servings,
      photo_file_ids: m.photoFileIds,
      source: m.source,
      status: m.status,
      version: m.version,
      reject_reason: m.rejectReason,
      suggested_by_cook: m.createdByRole === 'STAFF',
      changes,
      health_warnings: this.slotWarnings(dishes, profile),
      updated_at: m.updatedAt,
    };
  }

  private parseTime(v: unknown, field: string): string | null {
    const t = s(v);
    if (!t) return null;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new BadRequestException(`${field} must be HH:MM (24-hour).`);
    return t;
  }

  /**
   * Brings the TEMPLATE rows of a date range in line with the client's weekly
   * template: fills empty slots, updates stale template rows, removes template
   * rows the template no longer has. Never touches a slot the client set (or
   * cleared) by hand. Only today and later.
   */
  async syncTemplate(placementId: string, clientId: string, from: string, to: string) {
    const today = istNow().date;
    const start = from < today ? today : from;
    if (start > to) return;
    const tpl = await this.prisma.menuTemplate.findUnique({ where: { clientId } });
    const items = tpl?.active ? ((tpl.items as unknown as TemplateItem[]) ?? []) : [];
    const rows = await this.prisma.menuPlan.findMany({ where: { placementId, menuDate: { gte: dbDate(start), lte: dbDate(to) } } });
    for (let d = start; d <= to; d = addDays(d, 1)) {
      const dow = DOWS[(new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7];
      for (const meal of MEALS) {
        const want = items.find((t) => t.dow === dow && t.meal === meal);
        const row = rows.find((r) => dateStr(r.menuDate) === d && r.meal === meal);
        if (row && row.source !== 'TEMPLATE') continue;
        if (!want) {
          if (row) await this.prisma.menuPlan.delete({ where: { id: row.id } });
          continue;
        }
        const data = {
          dishes: want.dishes as unknown as Prisma.InputJsonValue,
          dishIds: want.dish_ids as unknown as Prisma.InputJsonValue,
          mealTime: want.meal_time ?? null,
          specialInstruction: want.special_instruction ?? null,
          servings: want.servings ?? null,
        };
        if (!row) {
          await this.prisma.menuPlan.create({
            data: { ...data, placementId, menuDate: dbDate(d), meal, status: 'PLANNED', source: 'TEMPLATE', createdBy: tpl?.updatedBy, createdByRole: 'CLIENT' },
          });
        } else if (
          stableJson(row.dishes) !== stableJson(want.dishes) ||
          (row.mealTime ?? null) !== (want.meal_time ?? null) ||
          (row.specialInstruction ?? null) !== (want.special_instruction ?? null) ||
          (row.servings ?? null) !== (want.servings ?? null)
        ) {
          await this.prisma.menuPlan.update({
            where: { id: row.id },
            data: {
              ...data,
              version: row.version + 1,
              previous: { dishes: row.dishes, special_instruction: row.specialInstruction, meal_time: row.mealTime } as Prisma.InputJsonValue,
              updatedAt: new Date(),
            },
          });
        }
      }
    }
  }

  async getMenu(user: AuthUser, placementId: string, week?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCook(ctx);
    const { start, end } = weekRange(week);
    if (ctx.active) await this.syncTemplate(placementId, ctx.client.id, start, end);
    const [rows, profile] = await Promise.all([
      this.prisma.menuPlan.findMany({
        where: { placementId, menuDate: { gte: dbDate(start), lte: dbDate(end) } },
        orderBy: [{ menuDate: 'asc' }, { meal: 'asc' }],
      }),
      this.prisma.foodProfile.findUnique({ where: { clientId: ctx.client.id } }),
    ]);
    const order = (m: string) => MEALS.indexOf(m);
    return {
      placement_id: placementId,
      week_start: start,
      week_end: end,
      meal_times: (profile?.mealTimes ?? {}) as Record<string, string>,
      // A slot the client cleared by hand is kept (so the template doesn't refill
      // it) but has no dishes; it isn't part of the menu.
      items: rows
        .filter((m) => ((m.dishes as unknown[]) ?? []).length > 0)
        .sort((a, b) => a.menuDate.getTime() - b.menuDate.getTime() || order(a.meal) - order(b.meal))
        .map((m) => this.menuDto(m, profile)),
    };
  }

  /**
   * The client sets any number of slots at once:
   * `items: [{ date, meal, dish_ids?: [..], dishes?: ["Dal", {name, notes}], meal_time?, special_instruction?, servings?, photo_file_ids? }]`.
   * `dish_ids: [], dishes: []` clears a slot — and keeps it clear, even if the template has it.
   */
  async saveMenu(user: AuthUser, placementId: string, body: Record<string, unknown>) {
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'CLIENT') throw new BadRequestException('Only the client sets the menu.');
    this.access.assertCook(ctx);
    const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
    if (!items.length) throw new BadRequestException('items is required — [{ date, meal, dish_ids or dishes }].');
    const today = istNow().date;
    const touched: string[] = [];
    for (const [i, it] of items.entries()) {
      const f = `items[${i}]`;
      const date = parseDate(it.date, `${f}.date`);
      if (date < today) throw new BadRequestException(`${f}: ${date} is in the past.`);
      const meal = mealOf(it.meal);
      const { dishes, dishIds } = await this.catalog.resolveSlotDishes(ctx.client.id, it, f);
      const clearing = dishes.length === 0;
      if (clearing && !Array.isArray(it.dishes) && !Array.isArray(it.dish_ids)) {
        throw new BadRequestException(`${f} needs dish_ids or dishes (send both empty to clear the slot).`);
      }
      const mealTime = this.parseTime(it.meal_time, `${f}.meal_time`);
      const photos = clearing ? [] : await this.files.assertOwned(placementId, it.photo_file_ids, 'PHOTO');
      if (photos.length > 5) throw new BadRequestException(`${f}: at most 5 photos per meal.`);
      const servings = it.servings === undefined || it.servings === '' || it.servings === null ? null : Number(it.servings) || null;
      const key = { placementId_menuDate_meal: { placementId, menuDate: dbDate(date), meal } };
      const cur = await this.prisma.menuPlan.findUnique({ where: key });
      const data = {
        dishes: dishes as unknown as Prisma.InputJsonValue,
        dishIds: dishIds as Prisma.InputJsonValue,
        mealTime: clearing ? null : mealTime,
        specialInstruction: clearing ? null : s(it.special_instruction) || null,
        servings: clearing ? null : servings,
        photoFileIds: photos as Prisma.InputJsonValue,
        status: 'PLANNED',
        source: 'CLIENT',
        rejectReason: null,
        createdBy: user.id,
        createdByRole: 'CLIENT',
        updatedAt: new Date(),
      };
      if (cur) {
        const same =
          stableJson(cur.dishes) === stableJson(dishes) &&
          (cur.mealTime ?? null) === data.mealTime &&
          (cur.specialInstruction ?? null) === data.specialInstruction &&
          cur.servings === data.servings &&
          stableJson(cur.photoFileIds) === stableJson(photos) &&
          cur.status === 'PLANNED' &&
          cur.source === 'CLIENT';
        if (same) continue;
        await this.prisma.menuPlan.update({
          where: { id: cur.id },
          data: {
            ...data,
            version: cur.version + 1,
            previous: { dishes: cur.dishes, special_instruction: cur.specialInstruction, meal_time: cur.mealTime } as Prisma.InputJsonValue,
          },
        });
      } else if (!clearing) {
        await this.prisma.menuPlan.create({ data: { ...data, placementId, menuDate: dbDate(date), meal } });
      } else {
        // Clearing an empty slot: remember it, so the template doesn't fill it.
        await this.prisma.menuPlan.create({ data: { ...data, placementId, menuDate: dbDate(date), meal } });
      }
      touched.push(`${date} ${meal.toLowerCase()}: ${clearing ? 'cleared' : dishes.map((d) => d.name).join(', ')}`);
    }
    if (touched.length) {
      await this.access.notify([ctx.staff.userId], 'Menu updated by the family', touched.slice(0, 3).join(' · ') + (touched.length > 3 ? ` · +${touched.length - 3} more` : ''), 'MENU_UPDATED', { placement_id: placementId });
    }
    return this.getMenu(user, placementId, body.week ? String(body.week) : (items[0]?.date as string));
  }

  /** "Same as last week": copies one week's slots onto another. The client's own slots there stay unless overwrite. */
  async copyWeek(user: AuthUser, placementId: string, body: Record<string, unknown>) {
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'CLIENT') throw new BadRequestException('Only the client sets the menu.');
    this.access.assertCook(ctx);
    const from = weekRange(s(body.from_week) || undefined);
    const to = weekRange(s(body.to_week) || addDays(from.start, 7));
    if (from.start === to.start) throw new BadRequestException('from_week and to_week are the same week.');
    const overwrite = body.overwrite === true || body.overwrite === 'true';
    const shift = Math.round((Date.parse(to.start) - Date.parse(from.start)) / 86_400_000);
    const today = istNow().date;
    const src = await this.prisma.menuPlan.findMany({ where: { placementId, menuDate: { gte: dbDate(from.start), lte: dbDate(from.end) } } });
    let copied = 0;
    let kept = 0;
    for (const r of src) {
      if (!((r.dishes as unknown[]) ?? []).length) continue;
      const date = addDays(dateStr(r.menuDate), shift);
      if (date < today) continue;
      const key = { placementId_menuDate_meal: { placementId, menuDate: dbDate(date), meal: r.meal } };
      const cur = await this.prisma.menuPlan.findUnique({ where: key });
      if (cur && cur.source === 'CLIENT' && ((cur.dishes as unknown[]) ?? []).length && !overwrite) { kept++; continue; }
      const data = {
        dishes: r.dishes as Prisma.InputJsonValue,
        dishIds: r.dishIds as Prisma.InputJsonValue,
        mealTime: r.mealTime,
        specialInstruction: r.specialInstruction,
        servings: r.servings,
        photoFileIds: r.photoFileIds as Prisma.InputJsonValue,
        status: 'PLANNED',
        source: 'CLIENT',
        rejectReason: null,
        createdBy: user.id,
        createdByRole: 'CLIENT',
        updatedAt: new Date(),
      };
      if (cur) {
        await this.prisma.menuPlan.update({
          where: { id: cur.id },
          data: { ...data, version: cur.version + 1, previous: { dishes: cur.dishes, special_instruction: cur.specialInstruction, meal_time: cur.mealTime } as Prisma.InputJsonValue },
        });
      } else {
        await this.prisma.menuPlan.create({ data: { ...data, placementId, menuDate: dbDate(date), meal: r.meal } });
      }
      copied++;
    }
    if (copied) {
      await this.access.notify([ctx.staff.userId], 'Menu updated by the family', `${copied} meal${copied === 1 ? '' : 's'} set for the week of ${to.start}.`, 'MENU_UPDATED', { placement_id: placementId });
    }
    return { copied, kept_existing: kept, menu: await this.getMenu(user, placementId, to.start) };
  }

  // ── Weekly template ───────────────────────────────────────────────────────

  async getTemplate(userId: string) {
    const customer = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true } });
    if (!customer) throw new BadRequestException('No client account is linked to this login.');
    const t = await this.prisma.menuTemplate.findUnique({ where: { clientId: customer.id } });
    return { active: t?.active ?? false, items: (t?.items as unknown as TemplateItem[]) ?? [], updated_at: t?.updatedAt ?? null };
  }

  /**
   * One week's pattern: `items: [{ dow: MON..SUN, meal, dish_ids?, dishes?, meal_time?, special_instruction?, servings? }]`.
   * It fills the empty slots of every cook placement of this client, from today on.
   */
  async saveTemplate(userId: string, body: Record<string, unknown>) {
    const customer = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true } });
    if (!customer) throw new BadRequestException('No client account is linked to this login.');
    const items = await this.parseTemplateItems(customer.id, body.items, 'items');
    const active = body.active === undefined ? true : body.active === true || body.active === 'true';
    await this.prisma.menuTemplate.upsert({
      where: { clientId: customer.id },
      update: { items: items as unknown as Prisma.InputJsonValue, active, updatedBy: userId, updatedAt: new Date() },
      create: { clientId: customer.id, items: items as unknown as Prisma.InputJsonValue, active, updatedBy: userId },
    });
    await this.applyTemplateNow(customer.id);
    return this.getTemplate(userId);
  }

  /** Weekly-pattern items, checked: [{ dow, meal, dish_ids?, dishes?, meal_time?, special_instruction?, servings? }]. */
  async parseTemplateItems(clientId: string, raw: unknown, field: string): Promise<TemplateItem[]> {
    const list = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
    const items: TemplateItem[] = [];
    for (const [i, it] of list.entries()) {
      const f = `${field}[${i}]`;
      const dow = s(it.dow).toUpperCase();
      if (!DOWS.includes(dow)) throw new BadRequestException(`${f}.dow must be one of ${DOWS.join(', ')}.`);
      const meal = mealOf(it.meal);
      if (items.some((x) => x.dow === dow && x.meal === meal)) throw new BadRequestException(`${f}: ${dow} ${meal} appears twice.`);
      const { dishes, dishIds } = await this.catalog.resolveSlotDishes(clientId, it, f);
      if (!dishes.length) continue;
      const servings = it.servings === undefined || it.servings === '' || it.servings === null ? null : Number(it.servings) || null;
      items.push({
        dow,
        meal,
        dishes,
        dish_ids: dishIds,
        meal_time: this.parseTime(it.meal_time, `${f}.meal_time`),
        special_instruction: s(it.special_instruction) || null,
        servings,
      });
    }
    return items;
  }

  /** Applies the client's template to every cook placement of theirs for the next two weeks, and tells the cooks. */
  private async applyTemplateNow(clientId: string) {
    const customer = { id: clientId };
    const tpl = await this.prisma.menuTemplate.findUnique({ where: { clientId } });
    const items = (tpl?.items as unknown as TemplateItem[]) ?? [];
    // Apply it now for the next two weeks, so the cook sees it straight away.
    const today = istNow().date;
    const placements = await this.prisma.placement.findMany({
      where: { clientId: customer.id, status: { in: ACTIVE_PLACEMENT as never } },
      select: { id: true, staffId: true },
    });
    const cooks = await this.prisma.staffApplicant.findMany({
      where: { id: { in: placements.map((p) => p.staffId) }, series: StaffSeries.COOK },
      select: { id: true, userId: true },
    });
    for (const p of placements.filter((x) => cooks.some((c) => c.id === x.staffId))) {
      await this.syncTemplate(p.id, customer.id, today, addDays(today, 13));
    }
    await this.access.notify(cooks.map((c) => c.userId), 'Weekly menu updated', `${items.length} meal${items.length === 1 ? '' : 's'} a week from the family's template.`, 'MENU_UPDATED', {});
  }

  // ── Menu from a staff request (docs/REQUEST_BOOKING_FLOW_PLAN.md) ─────────

  /** How many dishes fit a one-time visit of this length. */
  static dishCap(durationMin: number): number {
    return durationMin <= 60 ? 3 : durationMin <= 90 ? 4 : durationMin <= 120 ? 5 : 7;
  }

  /** The meal a visit starting at HH:MM is most likely for. */
  static mealForTime(t: string): string {
    const h = Number(t.slice(0, 2));
    return h < 11 ? 'BREAKFAST' : h < 16 ? 'LUNCH' : h < 19 ? 'SNACKS' : 'DINNER';
  }

  /**
   * Checks the menu sent with a cook request.
   *   ONE_TIME: { meal?, meal_time?, dish_ids?, dishes?, special_instruction? } — at least one dish, capped by duration
   *   REGULAR:  { items: [weekly-pattern items] } — optional
   * clientId null = a lead: only the common dish list.
   */
  async parseRequestMenu(
    clientId: string | null,
    visitType: 'ONE_TIME' | 'REGULAR',
    raw: unknown,
    opts: { durationMin: number | null; startTime: string | null },
  ): Promise<Record<string, unknown> | null> {
    const cid = clientId ?? '00000000-0000-0000-0000-000000000000';
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (visitType === 'REGULAR') {
      if (raw === undefined || raw === null) return null;
      const items = await this.parseTemplateItems(cid, body.items, 'menu.items');
      return items.length ? { items } : null;
    }
    const { dishes, dishIds } = await this.catalog.resolveSlotDishes(cid, body, 'menu');
    if (!dishes.length) throw new BadRequestException('menu needs at least one dish for a one-time cook visit.');
    const cap = CookService.dishCap(opts.durationMin ?? 60);
    if (dishes.length > cap) {
      throw new BadRequestException(`${opts.durationMin} minutes covers up to ${cap} dishes — pick fewer dishes or a longer visit.`);
    }
    const mealTime = this.parseTime(body.meal_time, 'menu.meal_time') ?? opts.startTime;
    const meal = body.meal ? mealOf(body.meal) : CookService.mealForTime(mealTime ?? '12:00');
    return { meal, meal_time: mealTime, dishes, dish_ids: dishIds, special_instruction: s(body.special_instruction) || null };
  }

  /**
   * After the RM places a cook from a request: a one-time visit's dishes become
   * that day's menu slot; a regular booking's weekly menu becomes the client's
   * template if they don't have one yet. The cook is told either way.
   */
  async applyRequestMenu(placementId: string, clientId: string, visitType: string, startDate: string | null, menu: Record<string, unknown> | null, actorId: string | null) {
    if (!menu) return;
    if (visitType === 'ONE_TIME') {
      if (!startDate) return;
      const meal = String(menu.meal);
      const key = { placementId_menuDate_meal: { placementId, menuDate: dbDate(startDate), meal } };
      const cur = await this.prisma.menuPlan.findUnique({ where: key });
      if (cur && cur.source === 'CLIENT' && ((cur.dishes as unknown[]) ?? []).length) return;
      const data = {
        dishes: menu.dishes as Prisma.InputJsonValue,
        dishIds: (menu.dish_ids ?? []) as Prisma.InputJsonValue,
        mealTime: (menu.meal_time as string | null) ?? null,
        specialInstruction: (menu.special_instruction as string | null) ?? null,
        status: 'PLANNED',
        source: 'CLIENT',
        createdBy: actorId,
        createdByRole: 'CLIENT',
        updatedAt: new Date(),
      };
      if (cur) await this.prisma.menuPlan.update({ where: { id: cur.id }, data: { ...data, version: cur.version + 1 } });
      else await this.prisma.menuPlan.create({ data: { ...data, placementId, menuDate: dbDate(startDate), meal } });
      const ctx = await this.access.resolve({ id: '', role: 'ADMIN' }, placementId);
      await this.access.notify([ctx.staff.userId], 'Menu for your visit', `${startDate} ${meal.toLowerCase()}: ${(menu.dishes as { name: string }[]).map((d) => d.name).join(', ')}`, 'MENU_UPDATED', { placement_id: placementId });
      return;
    }
    const items = (menu.items as TemplateItem[]) ?? [];
    if (!items.length) return;
    const tpl = await this.prisma.menuTemplate.findUnique({ where: { clientId } });
    if (!tpl) {
      await this.prisma.menuTemplate.create({ data: { clientId, items: items as unknown as Prisma.InputJsonValue, active: true, updatedBy: actorId } });
    }
    await this.applyTemplateNow(clientId);
  }

  /** Cook suggestions are switched off: only the family sets the menu. */
  async suggestMenu() {
    throw new ForbiddenException('Only the family sets the menu — menu suggestions are switched off.');
  }

  async decideSuggestion(user: AuthUser, menuId: string, approve: boolean, reason?: string) {
    const m = await this.prisma.menuPlan.findUnique({ where: { id: menuId } });
    if (!m) throw new NotFoundException('Menu item not found.');
    const ctx = await this.access.resolve(user, m.placementId, { write: true });
    if (ctx.role !== 'CLIENT') throw new BadRequestException('Only the client approves a suggestion.');
    if (m.status !== 'SUGGESTED') throw new BadRequestException(`This menu item is ${m.status}, not a suggestion.`);
    if (!approve && !s(reason)) throw new BadRequestException('Say why — the cook will see it.');
    const row = await this.prisma.menuPlan.update({
      where: { id: menuId },
      data: { status: approve ? 'APPROVED' : 'REJECTED', rejectReason: approve ? null : s(reason), version: m.version + 1, updatedAt: new Date() },
    });
    await this.access.notify(
      [ctx.staff.userId],
      approve ? 'Menu approved' : 'Menu suggestion declined',
      `${dateStr(m.menuDate)} ${m.meal.toLowerCase()}${approve ? '' : `: ${s(reason)}`}`,
      approve ? 'MENU_APPROVED' : 'MENU_REJECTED',
      { placement_id: m.placementId, menu_id: m.id },
    );
    return this.menuDto(row);
  }

  // ── Meal log + feedback ───────────────────────────────────────────────────

  private mealDto(l: MealLog & { feedback?: { rating: number; tags: Prisma.JsonValue; comment: string | null; createdAt: Date } | null }) {
    return {
      id: l.id,
      date: dateStr(l.mealDate),
      meal: l.meal,
      menu_plan_id: l.menuPlanId,
      dishes: l.dishes,
      servings: l.servings,
      cooked_at: l.cookedAt,
      notes: l.notes,
      feedback: l.feedback ? { rating: l.feedback.rating, tags: l.feedback.tags, comment: l.feedback.comment, at: l.feedback.createdAt } : null,
    };
  }

  /**
   * What the cook made: `{ placement_id, date?, meal, dishes: [{ name, spice_level?, photo_file_id? }], servings?, notes? }`.
   * Photos are optional (uploaded first through POST /care-files).
   */
  async logMeal(user: AuthUser, body: Record<string, unknown>) {
    const placementId = s(body.placement_id);
    if (!placementId) throw new BadRequestException('placement_id is required.');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new BadRequestException('Only the cook logs a meal.');
    this.access.assertCook(ctx);
    if (await this.settings.get('allergy_required')) {
      const p = await this.prisma.foodProfile.findUnique({ where: { clientId: ctx.client.id } });
      if (!(await this.allergyAckedToday(placementId, ctx.staff.id, p))) {
        throw new BadRequestException("Read today's food chart and acknowledge the allergies first.");
      }
    }
    const date = body.date ? parseDate(body.date) : istNow().date;
    assertLoggableDate(date);
    await this.access.assertOnDuty(ctx, date);
    const meal = mealOf(body.meal);
    const raw = Array.isArray(body.dishes) ? (body.dishes as Record<string, unknown>[]) : [];
    const dishes: { name: string; spice_level?: number; photo_file_id?: string }[] = [];
    for (const [i, d] of raw.entries()) {
      const name = typeof d === 'string' ? String(d).trim() : s(d.name);
      if (!name) continue;
      const spice = typeof d === 'object' && d.spice_level !== undefined && d.spice_level !== '' ? Number(d.spice_level) : undefined;
      if (spice !== undefined && (!Number.isInteger(spice) || spice < 1 || spice > 5)) throw new BadRequestException(`dishes[${i}].spice_level must be 1–5.`);
      const [photo] = typeof d === 'object' && d.photo_file_id ? await this.files.assertOwned(placementId, d.photo_file_id, 'PHOTO') : [undefined];
      dishes.push({ name, ...(spice ? { spice_level: spice } : {}), ...(photo ? { photo_file_id: photo } : {}) });
    }
    if (!dishes.length) throw new BadRequestException('dishes needs at least one dish.');
    const plan = await this.prisma.menuPlan.findUnique({ where: { placementId_menuDate_meal: { placementId, menuDate: dbDate(date), meal } } });
    const data = {
      staffId: ctx.staff.id,
      menuPlanId: plan?.id ?? null,
      dishes: dishes as Prisma.InputJsonValue,
      servings: body.servings === undefined || body.servings === '' ? null : Number(body.servings) || null,
      notes: s(body.notes) || null,
      cookedAt: new Date(),
      updatedAt: new Date(),
    };
    const row = await this.prisma.mealLog.upsert({
      where: { placementId_mealDate_meal: { placementId, mealDate: dbDate(date), meal } },
      update: data,
      create: { ...data, placementId, mealDate: dbDate(date), meal },
      include: { feedback: true },
    });
    await this.access.notify([ctx.client.userId], `${meal.charAt(0) + meal.slice(1).toLowerCase()} is ready`, dishes.map((d) => d.name).join(', '), 'MEAL_LOGGED', { placement_id: placementId, meal_log_id: row.id });
    return this.mealDto(row);
  }

  async listMeals(user: AuthUser, placementId: string, from?: string, to?: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCook(ctx);
    const end = to ? parseDate(to, 'to') : istNow().date;
    const start = from ? parseDate(from, 'from') : end;
    if (start > end) throw new BadRequestException('from is after to.');
    const rows = await this.prisma.mealLog.findMany({
      where: { placementId, mealDate: { gte: dbDate(start), lte: dbDate(end) } },
      orderBy: [{ mealDate: 'desc' }, { cookedAt: 'desc' }],
      include: { feedback: true },
    });
    return { placement_id: placementId, from: start, to: end, items: rows.map((r) => this.mealDto(r)), rating: await this.ratingStats(placementId) };
  }

  async feedback(user: AuthUser, mealLogId: string, body: Record<string, unknown>) {
    const log = await this.prisma.mealLog.findUnique({ where: { id: mealLogId } });
    if (!log) throw new NotFoundException('Meal not found.');
    const ctx = await this.access.resolve(user, log.placementId);
    if (ctx.role !== 'CLIENT') throw new BadRequestException('Only the client rates a meal.');
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new BadRequestException('rating must be 1 to 5.');
    const tags = upperList(body.tags);
    const bad = tags.filter((t) => !FEEDBACK_TAGS.includes(t));
    if (bad.length) throw new BadRequestException(`Unknown tag(s): ${bad.join(', ')}. Use: ${FEEDBACK_TAGS.join(', ')}.`);
    const data = { rating, tags: tags as Prisma.InputJsonValue, comment: s(body.comment) || null, createdBy: user.id, updatedAt: new Date() };
    await this.prisma.mealFeedback.upsert({ where: { mealLogId }, update: data, create: { ...data, mealLogId } });
    await this.access.notify([ctx.staff.userId], `Family rated your ${log.meal.toLowerCase()} ${rating}/5`, [tags.map((t) => t.replace(/_/g, ' ').toLowerCase()).join(', '), s(body.comment)].filter(Boolean).join(' — ') || '—', 'MEAL_FEEDBACK', { placement_id: log.placementId, meal_log_id: log.id });

    const stats = await this.ratingStats(log.placementId);
    if (stats.avg_7d !== null && stats.avg_7d < LOW_RATING && stats.count_7d >= 3) {
      const already = await this.prisma.notification.findFirst({
        where: { template: 'COOK_LOW_RATING', createdAt: { gt: new Date(Date.now() - 7 * 86_400_000) }, payload: { path: ['placement_id'], equals: log.placementId } },
      });
      if (!already) {
        await this.access.notify([await this.access.rmOf(ctx)], 'Cook rating is low', `${ctx.staff.fullName} at ${ctx.client.customerName}: ${stats.avg_7d}/5 over the last 7 days.`, 'COOK_LOW_RATING', { placement_id: log.placementId });
      }
    }
    const full = await this.prisma.mealLog.findUniqueOrThrow({ where: { id: mealLogId }, include: { feedback: true } });
    return { meal: this.mealDto(full), rating: stats, suggestions: await this.suggestions(ctx.client.id) };
  }

  async ratingStats(placementId: string) {
    const since7 = new Date(Date.now() - 7 * 86_400_000);
    const since30 = new Date(Date.now() - 30 * 86_400_000);
    const rows = await this.prisma.mealFeedback.findMany({
      where: { mealLog: { placementId }, createdAt: { gt: since30 } },
      select: { rating: true, createdAt: true },
    });
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
    const r7 = rows.filter((r) => r.createdAt > since7).map((r) => r.rating);
    return { avg_7d: avg(r7), count_7d: r7.length, avg_30d: avg(rows.map((r) => r.rating)), count_30d: rows.length };
  }

  /** "Too spicy" three times in two weeks → offer to lower the profile's spice level. */
  private async suggestions(clientId: string) {
    const rows = await this.prisma.mealFeedback.findMany({
      where: { createdAt: { gt: new Date(Date.now() - 14 * 86_400_000) }, mealLog: { placement: { clientId } } },
      select: { tags: true },
    });
    const count = new Map<string, number>();
    for (const r of rows) for (const t of (r.tags as string[]) ?? []) count.set(t, (count.get(t) ?? 0) + 1);
    const profile = await this.prisma.foodProfile.findUnique({ where: { clientId } });
    const out: { tag: string; times: number; suggestion: string }[] = [];
    const add = (tag: string, suggestion: string) => {
      const n = count.get(tag) ?? 0;
      if (n >= REPEAT_TAG_THRESHOLD) out.push({ tag, times: n, suggestion });
    };
    const lvl = profile?.spiceLevel ?? null;
    if (lvl && lvl > 1) add('TOO_SPICY', `Lower spice level from ${lvl} to ${lvl - 1}?`);
    if (lvl && lvl < 5) add('LESS_SPICY', `Raise spice level from ${lvl} to ${lvl + 1}?`);
    if (profile?.salt !== 'LOW') add('TOO_SALTY', 'Set salt to LOW?');
    if (profile?.oil !== 'LOW') add('OILY', 'Set oil to LOW?');
    return out;
  }

  // ── Cook's day ────────────────────────────────────────────────────────────

  async cookToday(user: AuthUser) {
    const staff = await this.access.staffForUser(user.id);
    const today = istNow().date;
    if (staff.series !== StaffSeries.COOK) return { date: today, placements: [] };
    const placements = await this.access.activePlacementsForStaff(staff.id);
    const out: Record<string, unknown>[] = [];
    for (const { placement, client } of placements) {
      await this.syncTemplate(placement.id, placement.clientId, today, today);
      const [menu, logs, profile] = await Promise.all([
        this.prisma.menuPlan.findMany({ where: { placementId: placement.id, menuDate: dbDate(today) } }),
        this.prisma.mealLog.findMany({ where: { placementId: placement.id, mealDate: dbDate(today) }, include: { feedback: true } }),
        this.prisma.foodProfile.findUnique({ where: { clientId: placement.clientId } }),
      ]);
      out.push({
        placement_id: placement.id,
        client: { id: placement.clientId, name: client?.customerName ?? null, address: client?.address ?? null },
        food_profile: this.profileDto(profile),
        food_chart: foodChart(profile),
        allergy_ack_required: !(await this.allergyAckedToday(placement.id, staff.id, profile)),
        // In meal order, each with its time; a slot cleared by the client counts as no menu.
        meals: MEALS.map((meal) => {
          const m = menu.find((x) => x.meal === meal && ((x.dishes as unknown[]) ?? []).length > 0);
          const l = logs.find((x) => x.meal === meal);
          return { meal, menu: m ? this.menuDto(m, profile) : null, log: l ? this.mealDto(l) : null };
        }).filter((x) => x.menu || x.log),
        rating: await this.ratingStats(placement.id),
      });
    }
    return { date: today, placements: out };
  }
}
