import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CareRoutine, Prisma, StaffSeries } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { CareAccessService } from './care-access.service';
import { CarePlanService } from './care-plan.service';

/**
 * The routine library (CARE_ROUTINES_PLAN.md R4).
 *
 * Admin keeps ready-made task lists ("Bed-ridden patient", "Diabetic elder").
 * The family or the office picks one or more while writing a care plan: the
 * routine's checks and activities drop into a DRAFT of the plan, which they
 * change and then save with the normal PUT plan. What goes into the plan is a
 * copy — editing a routine later never touches a plan (D7). Families see only
 * active routines; seeded ones start inactive until checked (D8).
 */

type RoutineItems = Awaited<ReturnType<CarePlanService['parseRoutineItems']>>;
type Vital = { id?: string; type: string; times: string[]; sections?: Record<string, string>; [k: string]: unknown };
type Activity = { id?: string; type: string; title: string; times: string[]; sections?: Record<string, string>; [k: string]: unknown };
const PLAN_WRITERS = ['CLIENT', 'RM', 'BM', 'ADMIN'];
const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

@Injectable()
export class RoutinesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly care: CarePlanService,
  ) {}

  /** How many homes have a current plan built from each routine. */
  private async usage(): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT r->>'id' AS id, COUNT(DISTINCT c.client_id)::int AS n
        FROM care_plans c, jsonb_array_elements(COALESCE(c.metadata->'applied_routines', '[]'::jsonb)) r
       WHERE c.status = 'ACTIVE'
       GROUP BY 1`;
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  private dto(r: CareRoutine, used?: number) {
    const items = (r.items ?? {}) as Partial<RoutineItems>;
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      suits: r.suits,
      active: r.active,
      version: r.version,
      items,
      counts: { checks: (items.vitals ?? []).length, activities: (items.activities ?? []).length },
      ...(used !== undefined ? { used_by_homes: used } : {}),
      created_at: r.createdAt,
      updated_at: r.updatedAt,
    };
  }

  private async fields(body: Record<string, unknown>, cur?: CareRoutine) {
    const name = has(body, 'name') ? s(body.name) : cur?.name ?? '';
    if (!name) throw new BadRequestException('Give the routine a name.');
    if (name.length > 120) throw new BadRequestException('The name is at most 120 characters.');
    const dupe = await this.prisma.careRoutine.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, ...(cur ? { id: { not: cur.id } } : {}) }, select: { id: true } });
    if (dupe) throw new BadRequestException(`A routine called "${name}" already exists.`);
    const suits = has(body, 'suits') ? s(body.suits) || null : cur?.suits ?? null;
    if (suits && suits.length > 255) throw new BadRequestException('"Suits" is at most 255 characters.');
    const items = has(body, 'items') ? await this.care.parseRoutineItems((body.items ?? {}) as Record<string, unknown>) : (cur?.items as RoutineItems | undefined);
    if (!items) throw new BadRequestException('A routine needs items: checks and/or activities.');
    if (!items.vitals.length && !items.activities.length) throw new BadRequestException('A routine needs at least one check or activity.');
    return {
      name,
      description: has(body, 'description') ? s(body.description) || null : cur?.description ?? null,
      suits,
      items,
      active: has(body, 'active') ? body.active === true : cur?.active ?? false,
    };
  }

  private async snapshot(tx: Prisma.TransactionClient, r: CareRoutine, by: string) {
    await tx.careRoutineVersion.create({
      data: { routineId: r.id, version: r.version, name: r.name, description: r.description, suits: r.suits, items: r.items as Prisma.InputJsonValue, active: r.active, changedBy: by },
    });
  }

  // ── Admin ────────────────────────────────────────────────────────────────

  async adminList() {
    const [rows, used] = await Promise.all([this.prisma.careRoutine.findMany({ orderBy: [{ active: 'desc' }, { name: 'asc' }] }), this.usage()]);
    return { count: rows.length, items: rows.map((r) => this.dto(r, used.get(r.id) ?? 0)) };
  }

  async adminGet(id: string) {
    const r = await this.prisma.careRoutine.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Routine not found.');
    const [versions, used] = await Promise.all([
      this.prisma.careRoutineVersion.findMany({ where: { routineId: id }, orderBy: { version: 'desc' } }),
      this.usage(),
    ]);
    const names = new Map(
      (await this.prisma.user.findMany({ where: { id: { in: versions.map((v) => v.changedBy).filter((x): x is string => !!x) } }, select: { id: true, fullName: true } }))
        .map((u) => [u.id, u.fullName]),
    );
    return {
      ...this.dto(r, used.get(id) ?? 0),
      versions: versions.map((v) => ({ version: v.version, name: v.name, active: v.active, items: v.items, changed_by: v.changedBy ? names.get(v.changedBy) ?? null : null, changed_at: v.changedAt })),
    };
  }

  async create(user: AuthUser, body: Record<string, unknown>) {
    const f = await this.fields(body ?? {});
    const r = await this.prisma.$transaction(async (tx) => {
      const row = await tx.careRoutine.create({ data: { ...f, items: f.items as Prisma.InputJsonValue, version: 1, createdBy: user.id, updatedBy: user.id } });
      await this.snapshot(tx, row, user.id);
      return row;
    });
    return this.adminGet(r.id);
  }

  /** Every change is a new version; plans built from the old one are not touched (D7). */
  async update(user: AuthUser, id: string, body: Record<string, unknown>) {
    const cur = await this.prisma.careRoutine.findUnique({ where: { id } });
    if (!cur) throw new NotFoundException('Routine not found.');
    const f = await this.fields(body ?? {}, cur);
    const same = cur.name === f.name && cur.description === f.description && cur.suits === f.suits && cur.active === f.active
      && JSON.stringify(cur.items) === JSON.stringify(f.items);
    if (same) return this.adminGet(id);
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.careRoutine.update({
        where: { id },
        data: { ...f, items: f.items as Prisma.InputJsonValue, version: cur.version + 1, updatedBy: user.id, updatedAt: new Date() },
      });
      await this.snapshot(tx, row, user.id);
    });
    return this.adminGet(id);
  }

  async setActive(user: AuthUser, id: string, active: unknown) {
    if (typeof active !== 'boolean') throw new BadRequestException('active must be true or false.');
    return this.update(user, id, { active });
  }

  // ── Family and office ─────────────────────────────────────────────────────

  /** Active routines, for the "Add from a routine" picker. */
  async listActive() {
    const rows = await this.prisma.careRoutine.findMany({ where: { active: true }, orderBy: { name: 'asc' } });
    return { count: rows.length, items: rows.map((r) => this.dto(r)) };
  }

  /**
   * The plan as it would be with these routines added — NOT saved. The editor
   * shows it; the family changes it and saves with PUT plan, sending
   * `applied_routines` so the plan remembers where it came from.
   *
   * `base` (optional) is the editor's unsaved plan; without it the saved plan is used.
   *
   * Merging: a check of a type the plan already has gains the routine's times;
   * an activity with the same type and title gains its times; anything else is
   * added. Dos/don'ts lines are appended unless already there.
   */
  async draft(user: AuthUser, placementId: string, body: Record<string, unknown>) {
    const ctx = await this.access.resolve(user, placementId, { write: true });
    this.access.assertCare(ctx);
    if (!PLAN_WRITERS.includes(ctx.role)) throw new ForbiddenException('Only the family or the office writes the care plan.');
    const ids = (Array.isArray(body?.routine_ids) ? body.routine_ids : []).map((x) => s(x)).filter(Boolean);
    if (!ids.length) throw new BadRequestException('Pick at least one routine (routine_ids).');
    const routines = await this.prisma.careRoutine.findMany({ where: { id: { in: ids } } });
    const missing = ids.filter((id) => !routines.some((r) => r.id === id));
    if (missing.length) throw new NotFoundException(`Routine not found: ${missing.join(', ')}`);
    const inactive = routines.filter((r) => !r.active);
    if (inactive.length) throw new BadRequestException(`Not available yet: ${inactive.map((r) => r.name).join(', ')}.`);

    // `base`: the editor's unsaved plan, so picking a routine keeps what was typed; else the saved plan.
    const sentBase = body?.base && typeof body.base === 'object' && !Array.isArray(body.base) ? (body.base as Record<string, unknown>) : null;
    const base = sentBase ?? (((await this.care.getPlan(user, placementId)).plan ?? {}) as Record<string, unknown>);
    const home = await this.care.homeCaregivers(ctx.client.id);
    const canTakeReadings = home.some((c) => c.series === StaffSeries.SKILLED_CARE);
    // Strip what only the server adds (labels, slots, remarks), so the draft saves as-is.
    const clean = <T extends Record<string, unknown>>(x: T) => {
      const { slots, remarks, label, unit, ...rest } = x as Record<string, unknown>;
      return rest as T;
    };
    const vitals: Vital[] = ((base.vitals as Vital[]) ?? []).map((v) => clean(v));
    const activities: Activity[] = ((base.activities as Activity[]) ?? []).map((a) => clean(a));
    let dos = s(base.dos);
    let donts = s(base.donts);
    let nightChecks = (base.night_checks ?? null) as boolean | null;
    const added: { kind: string; text: string; routine: string }[] = [];
    const warnings: string[] = [];
    const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
    const appendLines = (cur: string, add: string | null | undefined) => {
      const lines = s(add).split(/\n+/).map((l) => l.trim()).filter(Boolean);
      const out = cur ? cur.split(/\n+/) : [];
      for (const l of lines) if (!out.some((x) => x.trim().toLowerCase() === l.toLowerCase())) out.push(l);
      return out.join('\n');
    };

    for (const r of routines.sort((a, z) => ids.indexOf(a.id) - ids.indexOf(z.id))) {
      const items = r.items as unknown as RoutineItems;
      if ((items.vitals ?? []).length && !canTakeReadings) {
        warnings.push(`${r.name}: its checks (${items.vitals.map((v) => v.type).join(', ')}) were left out — readings are taken by a Skilled Caretaker, and this home has none.`);
      } else {
        for (const v of items.vitals ?? []) {
          const { id, ...rest } = v as Vital;
          const same = vitals.find((x) => x.type === v.type);
          if (same) {
            const before = same.times.length;
            same.times = union(same.times, v.times);
            if (v.sections) same.sections = { ...(v.sections as Record<string, string>), ...(same.sections ?? {}) };
            if (same.times.length > before) added.push({ kind: 'VITAL', text: `${v.type}: more times ${v.times.join(', ')}`, routine: r.name });
          } else {
            vitals.push({ ...(rest as Vital) });
            added.push({ kind: 'VITAL', text: `${v.type} at ${v.times.join(', ')}`, routine: r.name });
          }
        }
      }
      for (const a of items.activities ?? []) {
        const { id, ...rest } = a as Activity;
        const same = activities.find((x) => x.type === a.type && s(x.title).toLowerCase() === s(a.title).toLowerCase());
        if (same) {
          const before = same.times.length;
          same.times = union(same.times, a.times);
          if (a.sections) same.sections = { ...(a.sections as Record<string, string>), ...(same.sections ?? {}) };
          if (same.times.length > before) added.push({ kind: 'ACTIVITY', text: `${a.title}: more times ${a.times.join(', ')}`, routine: r.name });
        } else {
          activities.push({ ...(rest as Activity) });
          added.push({ kind: 'ACTIVITY', text: `${a.title} at ${a.times.join(', ')}`, routine: r.name });
        }
      }
      dos = appendLines(dos, items.dos);
      donts = appendLines(donts, items.donts);
      if (items.night_checks === true && nightChecks !== false) nightChecks = true;
    }

    return {
      placement_id: placementId,
      saved: false,
      draft: {
        patient: base.patient ?? {},
        medications: ((base.medications as Record<string, unknown>[]) ?? []).map((m) => clean(m)),
        vitals,
        activities,
        diet_notes: base.diet_notes ?? null,
        dos: dos || null,
        donts: donts || null,
        night_checks: nightChecks,
        applied_routines: routines.map((r) => ({ id: r.id, version: r.version, name: r.name })),
      },
      added,
      warnings,
      note: 'Nothing is saved yet. Change anything you need, then save the plan (PUT plan with this draft).',
    };
  }
}

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o ?? {}, k);
