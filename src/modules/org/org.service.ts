import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

/**
 * HRMS P1: the organisation (HRMS-001). Legal entity → business units →
 * departments; designations and grades beside them. Effective-dated: nothing
 * is deleted, a unit is closed from a date. Structural changes (an entity, a
 * business unit, a department or a grade created, changed or closed) apply at
 * once when an Admin makes them; HR's wait for an Admin as a change request.
 * Designations are HR's to manage directly. Every change is audited.
 */
export type OrgType = 'entities' | 'business-units' | 'departments' | 'designations' | 'grades';
export const ORG_TYPES: OrgType[] = ['entities', 'business-units', 'departments', 'designations', 'grades'];
const STRUCTURAL: OrgType[] = ['entities', 'business-units', 'departments', 'grades'];
const LABEL: Record<OrgType, string> = {
  entities: 'legal entity', 'business-units': 'business unit', departments: 'department', designations: 'designation', grades: 'grade',
};
export const FIELD_SERIES = ['MAID', 'UNSKILLED_CARE', 'SKILLED_CARE', 'DRIVER', 'COOK'];

type Actor = { id: string; role: string };
type Row = Record<string, unknown> & { id: string };

const CODE = /^[A-Z0-9_]{2,30}$/;
const isoDate = (v: unknown, name: string): Date | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new BadRequestException(`${name} must be a date (YYYY-MM-DD).`);
  return new Date(`${s}T00:00:00Z`);
};
const text = (v: unknown) => (v === undefined || v === null ? undefined : String(v).trim());

@Injectable()
export class OrgService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private delegate(type: OrgType): any {
    return {
      entities: this.prisma.legalEntity,
      'business-units': this.prisma.businessUnit,
      departments: this.prisma.department,
      designations: this.prisma.designation,
      grades: this.prisma.grade,
    }[type];
  }

  assertType(type: string): OrgType {
    if (!ORG_TYPES.includes(type as OrgType)) throw new NotFoundException(`Unknown org type ${type}. Use one of ${ORG_TYPES.join(', ')}.`);
    return type as OrgType;
  }

  /** Everything, active and closed, with how many active employees sit in each. */
  async structure() {
    const [entities, units, departments, designations, grades, counts] = await Promise.all([
      this.prisma.legalEntity.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.businessUnit.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.department.findMany({ orderBy: { name: 'asc' }, include: { head: { select: { id: true, fullName: true } } } }),
      this.prisma.designation.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.grade.findMany({ orderBy: [{ level: 'asc' }, { name: 'asc' }] }),
      this.prisma.$queryRawUnsafe<{ kind: string; ref: string; n: number }[]>(
        `SELECT 'entity' AS kind, legal_entity_id::text AS ref, COUNT(*)::int AS n FROM employees WHERE deleted_at IS NULL AND legal_entity_id IS NOT NULL GROUP BY 2
         UNION ALL SELECT 'bu', business_unit_id::text, COUNT(*)::int FROM employees WHERE deleted_at IS NULL AND business_unit_id IS NOT NULL GROUP BY 2
         UNION ALL SELECT 'dept', department_id::text, COUNT(*)::int FROM employees WHERE deleted_at IS NULL AND department_id IS NOT NULL GROUP BY 2
         UNION ALL SELECT 'desig', designation_id::text, COUNT(*)::int FROM employees WHERE deleted_at IS NULL AND designation_id IS NOT NULL GROUP BY 2
         UNION ALL SELECT 'grade', grade_id::text, COUNT(*)::int FROM employees WHERE deleted_at IS NULL AND grade_id IS NOT NULL GROUP BY 2`,
      ),
    ]);
    const n = (kind: string, id: string) => counts.find((c) => c.kind === kind && c.ref === id)?.n ?? 0;
    return {
      entities: entities.map((e) => ({ ...e, employee_count: n('entity', e.id) })),
      business_units: units.map((e) => ({ ...e, employee_count: n('bu', e.id) })),
      departments: departments.map((e) => ({ ...e, employee_count: n('dept', e.id) })),
      designations: designations.map((e) => ({ ...e, employee_count: n('desig', e.id) })),
      grades: grades.map((e) => ({ ...e, employee_count: n('grade', e.id) })),
      field_series: FIELD_SERIES,
      pending_requests: await this.prisma.orgChangeRequest.count({ where: { status: 'PENDING' } }),
    };
  }

  // ── validation ────────────────────────────────────────────────────────────

  /** Builds the Prisma data for a create or an update, checking every field. */
  private async clean(type: OrgType, body: Record<string, unknown>, creating: boolean, id?: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const name = text(body.name);
    if (creating && !name) throw new BadRequestException(`A ${LABEL[type]} needs a name.`);
    if (name !== undefined) {
      if (name.length < 2 || name.length > 200) throw new BadRequestException('name must be 2–200 characters.');
      out.name = name;
    }
    const code = text(body.code)?.toUpperCase();
    if (creating && !code) throw new BadRequestException(`A ${LABEL[type]} needs a code (A–Z, 0–9, _).`);
    if (code !== undefined) {
      if (!CODE.test(code)) throw new BadRequestException('code must be 2–30 characters of A–Z, 0–9 and _.');
      const clash = await this.delegate(type).findFirst({ where: { code, ...(id ? { NOT: { id } } : {}) }, select: { id: true } });
      if (clash) throw new ConflictException(`Code ${code} is already used by another ${LABEL[type]}.`);
      out.code = code;
    }
    const from = isoDate(body.effective_from, 'effective_from');
    if (from) out.effectiveFrom = from;

    const ref = async (key: string, model: any, label: string, required = false) => {
      const v = body[key];
      if (v === undefined) {
        if (required && creating) throw new BadRequestException(`${key} is required.`);
        return undefined;
      }
      if (v === null || v === '') {
        if (required) throw new BadRequestException(`${key} is required.`);
        return null;
      }
      const row = await model.findUnique({ where: { id: String(v) }, select: { id: true, isActive: true } }).catch(() => null);
      if (!row) throw new BadRequestException(`${key}: no such ${label}.`);
      if (!row.isActive) throw new BadRequestException(`${key}: that ${label} is closed.`);
      return row.id as string;
    };

    if (type === 'entities') {
      for (const k of ['pan', 'gstin', 'address', 'state'] as const) {
        const v = text(body[k]);
        if (v !== undefined) out[k] = v || null;
      }
      if (out.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(String(out.pan).toUpperCase())) throw new BadRequestException('pan is not a valid PAN.');
      if (out.pan) out.pan = String(out.pan).toUpperCase();
    }
    if (type === 'business-units') {
      const le = await ref('legal_entity_id', this.prisma.legalEntity, 'legal entity', true);
      if (le !== undefined) out.legalEntityId = le;
    }
    if (type === 'departments') {
      const le = await ref('legal_entity_id', this.prisma.legalEntity, 'legal entity');
      if (le !== undefined) out.legalEntityId = le;
      const bu = await ref('business_unit_id', this.prisma.businessUnit, 'business unit');
      if (bu !== undefined) out.businessUnitId = bu;
      const parent = await ref('parent_id', this.prisma.department, 'department');
      if (parent !== undefined) {
        if (parent && parent === id) throw new BadRequestException('A department cannot be its own parent.');
        out.parentId = parent;
      }
      if (body.head_user_id !== undefined) {
        const h = body.head_user_id ? await this.prisma.user.findUnique({ where: { id: String(body.head_user_id) }, select: { id: true } }).catch(() => null) : null;
        if (body.head_user_id && !h) throw new BadRequestException('head_user_id: no such user.');
        out.headUserId = h?.id ?? null;
      }
      if (body.is_field !== undefined) out.isField = body.is_field === true;
    }
    if (type === 'designations') {
      const d = await ref('department_id', this.prisma.department, 'department');
      if (d !== undefined) out.departmentId = d;
      const g = await ref('grade_id', this.prisma.grade, 'grade');
      if (g !== undefined) out.gradeId = g;
      if (body.staff_series !== undefined) {
        const s = body.staff_series ? String(body.staff_series).toUpperCase() : null;
        if (s && !FIELD_SERIES.includes(s)) throw new BadRequestException(`staff_series must be one of ${FIELD_SERIES.join(', ')}.`);
        if (s) {
          const clash = await this.prisma.designation.findFirst({ where: { staffSeries: s, ...(id ? { NOT: { id } } : {}) }, select: { name: true } });
          if (clash) throw new ConflictException(`${s} is already the series of "${clash.name}". One designation per series.`);
        }
        out.staffSeries = s;
      }
    }
    if (type === 'grades' && body.level !== undefined) {
      const lv = Number(body.level);
      if (!Number.isInteger(lv) || lv < 0 || lv > 99) throw new BadRequestException('level must be a whole number 0–99.');
      out.level = lv;
    }
    return out;
  }

  /** Active employees still in this unit: a unit with people in it cannot close. */
  private async activeEmployeesIn(type: OrgType, id: string): Promise<number> {
    const col = { entities: 'legal_entity_id', 'business-units': 'business_unit_id', departments: 'department_id', designations: 'designation_id', grades: 'grade_id' }[type];
    const [r] = await this.prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM employees WHERE deleted_at IS NULL AND ${col} = $1::uuid
          AND status NOT IN ('Exited', 'Resigned', 'Inactive')`,
      id,
    );
    return r?.n ?? 0;
  }

  // ── changes ───────────────────────────────────────────────────────────────

  async create(actor: Actor, type: OrgType, body: Record<string, unknown>) {
    const data = await this.clean(type, body, true);
    return this.applyOrRequest(actor, type, 'CREATE', null, data, body);
  }

  async update(actor: Actor, type: OrgType, id: string, body: Record<string, unknown>) {
    const current = await this.delegate(type).findUnique({ where: { id } });
    if (!current) throw new NotFoundException(`No such ${LABEL[type]}.`);
    if (!current.isActive) throw new BadRequestException(`This ${LABEL[type]} is closed; it cannot be changed.`);
    const data = await this.clean(type, body, false, id);
    if (!Object.keys(data).length) throw new BadRequestException('Nothing to change.');
    return this.applyOrRequest(actor, type, 'UPDATE', current, data, body);
  }

  async close(actor: Actor, type: OrgType, id: string, body: Record<string, unknown>) {
    const current = await this.delegate(type).findUnique({ where: { id } });
    if (!current) throw new NotFoundException(`No such ${LABEL[type]}.`);
    if (!current.isActive) throw new BadRequestException(`This ${LABEL[type]} is already closed.`);
    const to = isoDate(body.effective_to, 'effective_to') ?? new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const people = await this.activeEmployeesIn(type, id);
    if (people) {
      throw new BadRequestException(`${people} active employee(s) are still in this ${LABEL[type]}. Move them first, then close it.`);
    }
    return this.applyOrRequest(actor, type, 'CLOSE', current, { isActive: false, effectiveTo: to }, body);
  }

  private async applyOrRequest(actor: Actor, type: OrgType, action: 'CREATE' | 'UPDATE' | 'CLOSE', current: Row | null, data: Record<string, unknown>, body: Record<string, unknown>) {
    const reason = text(body.reason) ?? null;
    if (STRUCTURAL.includes(type) && actor.role !== 'ADMIN') {
      if (!reason || reason.length < 5) throw new BadRequestException(`A ${LABEL[type]} change waits for an Admin: write a reason (at least 5 characters).`);
      const req = await this.prisma.orgChangeRequest.create({
        data: {
          entityType: type, action, targetId: current?.id ?? null,
          payload: JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue,
          reason, requestedBy: actor.id,
        },
      });
      await this.audit.log({
        actorId: actor.id, event: 'ORG_CHANGE_REQUESTED', entityType: 'org_change_requests', entityId: req.id,
        metadata: { type, action, target_id: current?.id ?? null, reason, source: 'WEB' },
      });
      return { pending_approval: true, request: req, message: `Sent to an Admin for approval: ${action.toLowerCase()} ${LABEL[type]}.` };
    }
    const row = await this.write(type, action, current, data);
    await this.audit.change({
      actorId: actor.id, event: 'ORG_CHANGE', entityType: type, entityId: row.id,
      before: current ? this.plain(current) : {}, after: this.plain(row), reason: reason ?? undefined,
      metadata: { action },
    });
    return { pending_approval: false, item: row };
  }

  private async write(type: OrgType, action: string, current: Row | null, data: Record<string, unknown>): Promise<Row> {
    const d = this.delegate(type);
    if (action === 'CREATE') return d.create({ data });
    return d.update({ where: { id: current!.id }, data });
  }

  private plain(r: Row) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'createdAt' || k === 'updatedAt') continue;
      out[k] = v instanceof Date ? v.toISOString().slice(0, 10) : v;
    }
    return out;
  }

  // ── Admin decisions on HR's structural requests ───────────────────────────

  listRequests(status?: string) {
    const s = status ? String(status).toUpperCase() : 'PENDING';
    return this.prisma.orgChangeRequest.findMany({
      where: s === 'ALL' ? {} : { status: s },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }).then(async (rows) => {
      const ids = [...new Set(rows.flatMap((r) => [r.requestedBy, r.decidedBy]).filter(Boolean) as string[])];
      const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
      const name = (id: string | null) => users.find((u) => u.id === id)?.fullName ?? null;
      return rows.map((r) => ({ ...r, requested_by_name: name(r.requestedBy), decided_by_name: name(r.decidedBy) }));
    });
  }

  async decide(actor: Actor, id: string, approve: boolean, note?: string) {
    if (actor.role !== 'ADMIN') throw new ForbiddenException('Only an Admin approves structural changes.');
    const req = await this.prisma.orgChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('No such request.');
    if (req.status !== 'PENDING') throw new BadRequestException(`This request is already ${req.status.toLowerCase()}.`);
    if (req.requestedBy === actor.id) throw new ForbiddenException('You cannot approve your own request.');
    if (!approve && (!note || note.trim().length < 5)) throw new BadRequestException('Write why it is rejected (at least 5 characters).');
    const type = this.assertType(req.entityType);
    let item: Row | null = null;
    if (approve) {
      const current = req.targetId ? await this.delegate(type).findUnique({ where: { id: req.targetId } }) : null;
      if (req.action !== 'CREATE' && !current) throw new BadRequestException('The unit this request was for no longer exists.');
      if (req.action === 'CLOSE' && (await this.activeEmployeesIn(type, req.targetId!))) {
        throw new BadRequestException('Employees moved into this unit since the request was made; it cannot close now.');
      }
      const data = { ...(req.payload as Record<string, unknown>) };
      for (const k of ['effectiveFrom', 'effectiveTo']) if (typeof data[k] === 'string') data[k] = new Date(data[k] as string);
      if (data.code) {
        const clash = await this.delegate(type).findFirst({ where: { code: data.code, ...(current ? { NOT: { id: current.id } } : {}) }, select: { id: true } });
        if (clash) throw new ConflictException(`Code ${data.code} was taken since the request was made.`);
      }
      item = await this.write(type, req.action, current, data);
      await this.audit.change({
        actorId: actor.id, event: 'ORG_CHANGE', entityType: type, entityId: item.id,
        before: current ? this.plain(current) : {}, after: this.plain(item), reason: req.reason ?? undefined,
        metadata: { action: req.action, request_id: req.id, requested_by: req.requestedBy },
      });
    }
    const done = await this.prisma.orgChangeRequest.update({
      where: { id },
      data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: actor.id, decidedAt: new Date(), decisionNote: note?.trim() || null, ...(item && !req.targetId ? { targetId: item.id } : {}) },
    });
    await this.audit.log({
      actorId: actor.id, event: approve ? 'ORG_CHANGE_APPROVED' : 'ORG_CHANGE_REJECTED', entityType: 'org_change_requests', entityId: id,
      metadata: { type, action: req.action, note: note?.trim() || null, source: 'WEB' },
    });
    return { request: done, item };
  }

  /** The designation that stands for a field series, if one is set up. */
  async designationForSeries(series: string | null | undefined) {
    if (!series) return null;
    return this.prisma.designation.findFirst({ where: { staffSeries: String(series).toUpperCase(), isActive: true } });
  }
}
