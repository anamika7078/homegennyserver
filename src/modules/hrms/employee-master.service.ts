import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { UserProvisioningService } from '../auth/user-provisioning.service';
import { jobTitleFor } from '../../common/finance/service-lines.util';
import { ACTIVE_EMPLOYEE_STATUSES, SETTABLE_EMPLOYEE_STATUSES } from '../../common/hr/employee-status';
import { HrmsSettingsService } from './hrms-settings.service';
import { EmployeeIdService } from './employee-id.service';
import { aadhaarHash, decryptAadhaar, encryptAadhaar, normaliseAadhaar, normalisePan } from './employee-sensitive';

/**
 * HRMS P1, Employee Master 2.0 (BRD §3, HRMS-009…018).
 *
 * One record per person: office staff are created here directly; field staff
 * come through the pipeline (onboard-from-pipeline), and a direct field create
 * needs an override reason, which is audited. Every change to an employment
 * field writes employee_job_history (old → new, effective date, reason, who),
 * so nothing is overwritten silently. With maker-checker on, a create or change
 * waits for a second HR user. The text department / designation columns are
 * kept filled from the new references, so invoices, payslips and every older
 * screen read the same values as before.
 */

type Actor = { id: string; role: string };
type Body = Record<string, unknown>;

export const EMPLOYMENT_TYPES = ['Permanent', 'Fixed Term', 'Contractual', 'Intern', 'Consultant', 'Full Time', 'Part Time'];
export const WORK_ARRANGEMENTS = ['OFFICE', 'HYBRID', 'REMOTE', 'FIELD'];
export const FAMILY_RELATIONS = ['SPOUSE', 'CHILD', 'FATHER', 'MOTHER', 'SIBLING', 'OTHER'];
export const CONTRACT_TYPES = ['PERMANENT', 'FIXED_TERM', 'CONTRACT', 'INTERNSHIP', 'CONSULTING'];

/** Fields that write a job-history row when they change. */
const TRACKED: Record<string, { label: string; ref?: 'department' | 'designation' | 'grade' | 'user' | 'branch' | 'entity' | 'bu' | 'category' }> = {
  departmentId: { label: 'department', ref: 'department' },
  designationId: { label: 'designation', ref: 'designation' },
  gradeId: { label: 'grade', ref: 'grade' },
  reportingManagerId: { label: 'reporting_manager', ref: 'user' },
  functionalManagerId: { label: 'functional_manager', ref: 'user' },
  hrbpId: { label: 'hrbp', ref: 'user' },
  branchId: { label: 'location', ref: 'branch' },
  legalEntityId: { label: 'entity', ref: 'entity' },
  businessUnitId: { label: 'business_unit', ref: 'bu' },
  categoryId: { label: 'category', ref: 'category' },
  salary: { label: 'salary' },
  status: { label: 'status' },
  employmentType: { label: 'employment_type' },
  workArrangement: { label: 'work_arrangement' },
};

const s = (v: unknown) => (v === undefined ? undefined : v === null ? null : String(v).trim());
const dateOf = (v: unknown, name: string): Date | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const str = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str) || Number.isNaN(Date.parse(str))) throw new BadRequestException(`${name} must be a date (YYYY-MM-DD).`);
  return new Date(`${str}T00:00:00Z`);
};
const todayIso = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const MOBILE = /^[6-9]\d{9}$/;

@Injectable()
export class EmployeeMasterService {
  private readonly logger = new Logger(EmployeeMasterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: HrmsSettingsService,
    private readonly ids: EmployeeIdService,
    private readonly users: UserProvisioningService,
  ) {}

  // ── reading ───────────────────────────────────────────────────────────────

  private readonly profileInclude = {
    category: true,
    branch: { select: { id: true, name: true, city: true, state: true } },
    legalEntity: { select: { id: true, code: true, name: true } },
    businessUnit: { select: { id: true, code: true, name: true } },
    departmentRef: { select: { id: true, code: true, name: true } },
    designationRef: { select: { id: true, code: true, name: true, staffSeries: true } },
    grade: { select: { id: true, code: true, name: true, level: true } },
    reportingManagerUser: { select: { id: true, fullName: true, phone: true, role: true } },
    functionalManagerUser: { select: { id: true, fullName: true, phone: true, role: true } },
    hrbpUser: { select: { id: true, fullName: true, phone: true, role: true } },
    staffApplicant: { select: { id: true, staffCode: true, series: true, aadhaarNumber: true, assignedRmId: true } },
    familyMembers: { orderBy: { createdAt: 'asc' as const } },
  } satisfies Prisma.EmployeeInclude;

  /** The full profile HR sees (and, through /me, the employee). */
  async profile(id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, deletedAt: null }, include: this.profileInclude });
    if (!e) throw new NotFoundException('Employee not found');
    return this.shape(e);
  }

  private async shape(e: Prisma.EmployeeGetPayload<{ include: EmployeeMasterService['profileInclude'] }>) {
    const { aadhaarEnc, aadhaarHash: _h, staffApplicant, ...rest } = e;
    const bank = await this.currentBank(e.id, e.staffApplicantId);
    const defs = await this.prisma.employeeCustomFieldDef.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }] });
    const pending = await this.prisma.employeeChangeRequest.count({ where: { employeeId: e.id, status: 'PENDING' } });
    const kind = e.category?.kind === 'OFFICE' ? 'OFFICE' : 'FIELD';
    // Aadhaar: the employee record's own (encrypted), else the pipeline's.
    // Sent as aadhaar_number, so the P0 interceptor masks it for roles without access.
    const aadhaar = decryptAadhaar(aadhaarEnc) ?? staffApplicant?.aadhaarNumber ?? null;
    return {
      ...rest,
      kind,
      job_title: jobTitleFor(staffApplicant?.series, e.designationRef?.name ?? e.designation),
      pipeline: staffApplicant ? { id: staffApplicant.id, staff_code: staffApplicant.staffCode, series: staffApplicant.series } : null,
      statutory: {
        pan_number: e.panNumber,
        aadhaar_number: aadhaar,
        aadhaar_on_file: !!(aadhaar || e.aadhaarLast4),
        aadhaar_last4: e.aadhaarLast4 ?? (aadhaar ? aadhaar.slice(-4) : null),
        uan: e.uan,
        esic_number: e.esicNumber,
        pt_applicable: e.ptApplicable,
      },
      bank,
      custom_field_defs: defs,
      pending_change_requests: pending,
      is_working: ACTIVE_EMPLOYEE_STATUSES.includes(e.status),
    };
  }

  /** Current bank account: the employee's own history, else (field staff) the staff record's. */
  private async currentBank(employeeId: string, staffApplicantId: string | null) {
    const row = await this.prisma.employeeBankHistory.findFirst({ where: { employeeId, isCurrent: true }, orderBy: { createdAt: 'desc' } });
    if (row) return { source: 'EMPLOYEE', account_holder_name: row.accountHolderName, account_number: row.accountNumber, ifsc: row.ifsc, bank_name: row.bankName, effective_from: row.effectiveFrom, verified: !!row.verifiedAt, id: row.id };
    if (!staffApplicantId) return null;
    const sb = await this.prisma.staffBankAccount.findUnique({ where: { staffId: staffApplicantId } });
    return sb ? { source: 'STAFF', account_holder_name: sb.accountHolderName, account_number: sb.accountNumber, ifsc: sb.ifsc, bank_name: sb.bankName, effective_from: null, verified: sb.isVerified, id: null } : null;
  }

  async myEmployeeId(userId: string): Promise<string | null> {
    const e = await this.prisma.employee.findFirst({
      where: { deletedAt: null, OR: [{ userId }, { staffApplicant: { userId } }] },
      select: { id: true },
    });
    return e?.id ?? null;
  }

  async jobHistory(employeeId: string) {
    const rows = await this.prisma.employeeJobHistory.findMany({
      where: { employeeId },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
    const userIds = [...new Set(rows.map((r) => r.changedBy).filter(Boolean) as string[])];
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } });
    return rows.map((r) => ({ ...r, changed_by_name: users.find((u) => u.id === r.changedBy)?.fullName ?? null }));
  }

  // ── validation helpers ────────────────────────────────────────────────────

  private async refName(kind: string, id: string | null): Promise<string | null> {
    if (!id) return null;
    const q: Record<string, () => Promise<{ name?: string; fullName?: string } | null>> = {
      department: () => this.prisma.department.findUnique({ where: { id }, select: { name: true } }),
      designation: () => this.prisma.designation.findUnique({ where: { id }, select: { name: true } }),
      grade: () => this.prisma.grade.findUnique({ where: { id }, select: { name: true } }),
      user: () => this.prisma.user.findUnique({ where: { id }, select: { fullName: true } }),
      branch: () => this.prisma.branch.findUnique({ where: { id }, select: { name: true } }),
      entity: () => this.prisma.legalEntity.findUnique({ where: { id }, select: { name: true } }),
      bu: () => this.prisma.businessUnit.findUnique({ where: { id }, select: { name: true } }),
      category: () => this.prisma.employeeCategory.findUnique({ where: { id }, select: { name: true } }),
    };
    const r = await q[kind]?.().catch(() => null);
    return r?.name ?? r?.fullName ?? null;
  }

  private async activeRef(model: any, id: unknown, name: string): Promise<string | null | undefined> {
    if (id === undefined) return undefined;
    if (id === null || id === '') return null;
    const row = await model.findUnique({ where: { id: String(id) } }).catch(() => null);
    if (!row) throw new BadRequestException(`${name}: not found.`);
    if (row.isActive === false) throw new BadRequestException(`${name}: that one is closed.`);
    return row.id;
  }

  private async userRef(id: unknown, name: string): Promise<string | null | undefined> {
    if (id === undefined) return undefined;
    if (id === null || id === '') return null;
    const u = await this.prisma.user.findUnique({ where: { id: String(id) }, select: { id: true, isActive: true, role: true } }).catch(() => null);
    if (!u || !u.isActive) throw new BadRequestException(`${name}: no active user with that id.`);
    if (u.role === 'CLIENT') throw new BadRequestException(`${name}: a client cannot be a manager.`);
    return u.id;
  }

  /** Custom field values checked against their definitions; returns the merged map. */
  private async customFields(input: unknown, current: Record<string, unknown>, kind: 'FIELD' | 'OFFICE', creating: boolean) {
    const defs = await this.prisma.employeeCustomFieldDef.findMany({ where: { isActive: true } });
    const out = { ...current };
    const given = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    for (const k of Object.keys(given)) if (!defs.some((d) => d.key === k)) throw new BadRequestException(`Unknown custom field ${k}.`);
    for (const d of defs) {
      if (d.appliesTo !== 'ALL' && d.appliesTo !== kind) continue;
      const v = given[d.key];
      if (v === undefined) {
        if (creating && d.required && (out[d.key] === undefined || out[d.key] === '')) throw new BadRequestException(`${d.label} is required.`);
        continue;
      }
      if (v === null || v === '') {
        if (d.required) throw new BadRequestException(`${d.label} is required.`);
        delete out[d.key];
        continue;
      }
      if (d.type === 'number') {
        if (Number.isNaN(Number(v))) throw new BadRequestException(`${d.label} must be a number.`);
        out[d.key] = Number(v);
      } else if (d.type === 'date') {
        out[d.key] = dateOf(v, d.label)!.toISOString().slice(0, 10);
      } else if (d.type === 'select') {
        const opts = (Array.isArray(d.options) ? d.options : []) as string[];
        if (!opts.includes(String(v))) throw new BadRequestException(`${d.label} must be one of ${opts.join(', ')}.`);
        out[d.key] = String(v);
      } else {
        const str = String(v).trim();
        if (str.length > 500) throw new BadRequestException(`${d.label} is too long (500 characters at most).`);
        out[d.key] = str;
      }
    }
    return out;
  }

  /** Duplicate mobile / PAN / Aadhaar against other employees (HRMS-007, UAT-001). */
  private async assertNoDuplicates(p: { mobile?: string | null; pan?: string | null; aadhaarHash?: string | null }, excludeId?: string) {
    const not = excludeId ? { NOT: { id: excludeId } } : {};
    if (p.mobile) {
      const m = await this.prisma.employee.findFirst({ where: { mobile: p.mobile, deletedAt: null, ...not }, select: { employeeId: true } });
      if (m) throw new ConflictException(`Mobile ${p.mobile} already belongs to employee ${m.employeeId}.`);
    }
    if (p.pan) {
      const m = await this.prisma.employee.findFirst({ where: { panNumber: p.pan, deletedAt: null, ...not }, select: { employeeId: true } });
      if (m) throw new ConflictException(`This PAN already belongs to employee ${m.employeeId}.`);
    }
    if (p.aadhaarHash) {
      const m = await this.prisma.employee.findFirst({ where: { aadhaarHash: p.aadhaarHash, deletedAt: null, ...not }, select: { employeeId: true } });
      if (m) throw new ConflictException(`This Aadhaar already belongs to employee ${m.employeeId}.`);
    }
  }

  /**
   * Turns a request body into Prisma data. Shared by create and update, so both
   * apply the same rules. `current` is null on create.
   */
  private async parse(body: Body, current: ({ id: string; customFields: unknown; staffApplicantId: string | null } & Record<string, any>) | null, kind: 'FIELD' | 'OFFICE') {
    const creating = !current;
    // On an update, a value sent back unchanged is not re-validated (older
    // records hold placeholders such as pincode NOT_SET from onboarding).
    const same = (k: string, v: unknown) => !!current && JSON.stringify(current[k] ?? null) === JSON.stringify(v ?? null);
    const d: Record<string, unknown> = {};
    const str = (k: string, max = 200, required = false) => {
      const v = s(body[k]);
      if (v === undefined) {
        if (required && creating) throw new BadRequestException(`${k} is required.`);
        return;
      }
      if (required && !v) throw new BadRequestException(`${k} is required.`);
      if (v && v.length > max) throw new BadRequestException(`${k} is too long (${max} characters at most).`);
      d[k] = v || (required ? v : null);
    };
    str('fullName', 200, true);
    if (d.fullName !== undefined && String(d.fullName).length < 2) throw new BadRequestException('fullName must be at least 2 characters.');
    const mobile = s(body.mobile);
    if (mobile !== undefined) {
      if (!mobile || (!same('mobile', mobile) && !MOBILE.test(mobile))) throw new BadRequestException('mobile must be a 10-digit Indian mobile number.');
      d.mobile = mobile;
    } else if (creating) throw new BadRequestException('mobile is required.');
    str('alternateMobile', 20);
    str('email', 200);
    str('personalEmail', 200);
    for (const k of ['email', 'personalEmail']) {
      if (d[k] && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(d[k]))) throw new BadRequestException(`${k} is not a valid email.`);
    }
    const dob = dateOf(body.dateOfBirth, 'dateOfBirth');
    if (dob !== undefined) {
      if (!dob) throw new BadRequestException('dateOfBirth is required.');
      const age = (Date.now() - dob.getTime()) / (365.25 * 86_400_000);
      if (!same('dateOfBirth', dob) && (age < 18 || age > 80)) throw new BadRequestException('dateOfBirth: the employee must be 18–80 years old.');
      d.dateOfBirth = dob;
    } else if (creating) throw new BadRequestException('dateOfBirth is required.');
    str('gender', 20, true);
    str('bloodGroup', 10);
    str('maritalStatus', 20);
    str('address', 500, true);
    str('city', 100, true);
    str('state', 100, true);
    str('pincode', 20, true);
    if (d.pincode && !same('pincode', d.pincode) && !/^\d{6}$/.test(String(d.pincode))) throw new BadRequestException('pincode must be 6 digits.');
    if (body.permanentAddress !== undefined) {
      const pa = body.permanentAddress as Record<string, unknown> | null;
      if (pa !== null && (typeof pa !== 'object' || Array.isArray(pa))) throw new BadRequestException('permanentAddress must be { line, city, state, pincode }.');
      d.permanentAddress = pa === null ? Prisma.DbNull : { line: s(pa.line) ?? '', city: s(pa.city) ?? '', state: s(pa.state) ?? '', pincode: s(pa.pincode) ?? '', same_as_current: pa.same_as_current === true };
    }
    if (body.emergencyContacts !== undefined) {
      if (!Array.isArray(body.emergencyContacts)) throw new BadRequestException('emergencyContacts must be a list.');
      if (body.emergencyContacts.length > 5) throw new BadRequestException('At most 5 emergency contacts.');
      d.emergencyContacts = body.emergencyContacts.map((c: any, i: number) => {
        const name = s(c?.name); const m = s(c?.mobile);
        if (!name || !m) throw new BadRequestException(`Emergency contact ${i + 1}: name and mobile are required.`);
        if (!/^\d{10}$/.test(m)) throw new BadRequestException(`Emergency contact ${i + 1}: mobile must be 10 digits.`);
        return { name, relation: s(c?.relation) ?? null, mobile: m };
      });
    }
    const join = dateOf(body.joiningDate, 'joiningDate');
    if (join !== undefined) {
      if (!join) throw new BadRequestException('joiningDate is required.');
      d.joiningDate = join;
    } else if (creating) throw new BadRequestException('joiningDate is required.');

    // employment
    if (body.employmentType !== undefined || creating) {
      const t = s(body.employmentType);
      if (!t || (!EMPLOYMENT_TYPES.includes(t) && !same('employmentType', t))) throw new BadRequestException(`employmentType must be one of ${EMPLOYMENT_TYPES.join(', ')}.`);
      d.employmentType = t;
    }
    if (body.workArrangement !== undefined) {
      const w = s(body.workArrangement)?.toUpperCase() || null;
      if (w && !WORK_ARRANGEMENTS.includes(w)) throw new BadRequestException(`workArrangement must be one of ${WORK_ARRANGEMENTS.join(', ')}.`);
      d.workArrangement = w;
    } else if (creating) d.workArrangement = kind === 'FIELD' ? 'FIELD' : 'OFFICE';
    const branchId = await this.activeRef(this.prisma.branch, body.branchId, 'branchId');
    if (branchId !== undefined) {
      if (!branchId) throw new BadRequestException('branchId is required.');
      d.branchId = branchId;
    } else if (creating) throw new BadRequestException('branchId is required.');
    // Older screens send the department / designation by name.
    for (const [idKey, textKey, model, label] of [
      ['departmentId', 'department', this.prisma.department, 'Department'],
      ['designationId', 'designation', this.prisma.designation, 'Designation'],
    ] as const) {
      if (body[idKey] !== undefined || typeof body[textKey] !== 'string' || !String(body[textKey]).trim()) continue;
      const nm = String(body[textKey]).trim();
      const row = await (model as any).findFirst({ where: { name: { equals: nm, mode: 'insensitive' }, isActive: true }, select: { id: true } });
      if (!row) throw new BadRequestException(`${label} "${nm}" is not set up. Add it on HR → Organisation first.`);
      body[idKey] = row.id;
    }
    for (const [k, model, name] of [
      ['legalEntityId', this.prisma.legalEntity, 'legal entity'],
      ['businessUnitId', this.prisma.businessUnit, 'business unit'],
      ['departmentId', this.prisma.department, 'department'],
      ['designationId', this.prisma.designation, 'designation'],
      ['gradeId', this.prisma.grade, 'grade'],
    ] as const) {
      const v = await this.activeRef(model, body[k], name);
      if (v !== undefined) d[k] = v;
    }
    if (creating && !d.departmentId) throw new BadRequestException('departmentId is required.');
    if (creating && !d.designationId) throw new BadRequestException('designationId is required.');
    if (creating && !d.legalEntityId) {
      const le = await this.prisma.legalEntity.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
      d.legalEntityId = le?.id ?? null;
    }
    // Dual write: the text columns every older screen, invoice and payslip reads.
    if (d.departmentId) d.department = await this.refName('department', d.departmentId as string);
    if (d.designationId) d.designation = await this.refName('designation', d.designationId as string);
    for (const k of ['reportingManagerId', 'functionalManagerId', 'hrbpId']) {
      const v = await this.userRef(body[k], k);
      if (v !== undefined) d[k] = v;
    }
    if (d.reportingManagerId !== undefined) d.reportingManager = await this.refName('user', d.reportingManagerId as string | null);

    for (const k of ['probationMonths', 'noticePeriodDays']) {
      if (body[k] === undefined) continue;
      if (body[k] === null || body[k] === '') { d[k] = null; continue; }
      const n = Number(body[k]);
      const max = k === 'probationMonths' ? 24 : 365;
      if (!Number.isInteger(n) || n < 0 || n > max) throw new BadRequestException(`${k} must be a whole number 0–${max}.`);
      d[k] = n;
    }
    for (const k of ['probationEndDate', 'confirmationDate', 'contractStart', 'contractEnd']) {
      const v = dateOf(body[k], k);
      if (v !== undefined) d[k] = v;
    }
    if (d.probationMonths && !d.probationEndDate && (d.joiningDate || creating)) {
      const j = (d.joiningDate as Date) ?? null;
      if (j) { const e = new Date(j); e.setUTCMonth(e.getUTCMonth() + Number(d.probationMonths)); d.probationEndDate = e; }
    }
    if (body.contractType !== undefined) {
      const c = s(body.contractType)?.toUpperCase() || null;
      if (c && !CONTRACT_TYPES.includes(c)) throw new BadRequestException(`contractType must be one of ${CONTRACT_TYPES.join(', ')}.`);
      d.contractType = c;
    }
    if (d.contractStart && d.contractEnd && (d.contractEnd as Date) < (d.contractStart as Date)) throw new BadRequestException('contractEnd is before contractStart.');
    if (body.contractDocumentId !== undefined) d.contractDocumentId = s(body.contractDocumentId) || null;

    if (body.salary !== undefined) {
      const n = Number(body.salary);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new BadRequestException('salary must be a number from 0.');
      d.salary = new Prisma.Decimal(n);
    } else if (creating) d.salary = new Prisma.Decimal(0);

    if (body.status !== undefined) {
      const st = s(body.status) ?? '';
      if (!SETTABLE_EMPLOYEE_STATUSES.includes(st)) throw new BadRequestException(`status must be one of ${SETTABLE_EMPLOYEE_STATUSES.join(', ')} (Exited only through the exit flow).`);
      d.status = st;
    } else if (creating) d.status = d.probationMonths ? 'Probation' : 'Active';

    // statutory
    let dupPan: string | null = null;
    let dupAadhaar: string | null = null;
    if (body.panNumber !== undefined) { d.panNumber = normalisePan(body.panNumber); dupPan = d.panNumber as string | null; }
    if (body.aadhaarNumber !== undefined) {
      const a = normaliseAadhaar(body.aadhaarNumber);
      if (a) {
        if (current?.staffApplicantId) throw new BadRequestException('Field staff Aadhaar is kept on the pipeline record (verified by eKYC); change it there.');
        const enc = encryptAadhaar(a);
        d.aadhaarEnc = enc.enc; d.aadhaarLast4 = enc.last4; d.aadhaarHash = enc.hash; dupAadhaar = enc.hash;
      } else { d.aadhaarEnc = null; d.aadhaarLast4 = null; d.aadhaarHash = null; }
    }
    if (body.uan !== undefined) {
      const u = s(body.uan) || null;
      if (u && !/^\d{12}$/.test(u)) throw new BadRequestException('uan must be 12 digits.');
      d.uan = u;
    }
    if (body.esicNumber !== undefined) {
      const e = s(body.esicNumber) || null;
      if (e && !/^\d{10,17}$/.test(e)) throw new BadRequestException('esicNumber must be 10–17 digits.');
      d.esicNumber = e;
    }
    if (body.ptApplicable !== undefined) d.ptApplicable = body.ptApplicable === null ? null : body.ptApplicable === true;
    if (body.customFields !== undefined || creating) {
      d.customFields = await this.customFields(body.customFields, (current?.customFields ?? {}) as Record<string, unknown>, kind, creating);
    }
    await this.assertNoDuplicates({ mobile: same('mobile', d.mobile) ? undefined : (d.mobile as string | undefined), pan: dupPan, aadhaarHash: dupAadhaar }, current?.id);
    return d;
  }

  private async kindOfCategory(categoryId: unknown): Promise<{ id: string; kind: 'FIELD' | 'OFFICE'; name: string }> {
    if (!categoryId) throw new BadRequestException('categoryId is required.');
    const c = await this.prisma.employeeCategory.findUnique({ where: { id: String(categoryId) } }).catch(() => null);
    if (!c) throw new BadRequestException('categoryId: not found.');
    return { id: c.id, kind: c.kind === 'OFFICE' ? 'OFFICE' : 'FIELD', name: c.name };
  }

  // ── create ────────────────────────────────────────────────────────────────

  /**
   * Direct create (HRMS-009). OFFICE categories: here. FIELD categories come
   * through the pipeline; a direct field create needs overrideReason
   * (10+ characters), and the override is audited.
   */
  async create(actor: Actor, body: Body, opts: { approved?: { by: string; requestId: string } } = {}) {
    const cat = await this.kindOfCategory(body.categoryId);
    if (body.staffApplicantId) {
      throw new BadRequestException('A pipeline candidate is onboarded with POST /employees/onboard-from-pipeline (HR → Pending Onboarding).');
    }
    const override = s(body.overrideReason) ?? '';
    if (cat.kind === 'FIELD' && override.length < 10) {
      throw new BadRequestException({
        statusCode: 400, error: 'FIELD_NEEDS_PIPELINE',
        message: `${cat.name} is a field category: field staff come through the pipeline (verification, agreement, training). ` +
          'Onboard them from HR → Pending Onboarding, or give overrideReason (at least 10 characters) to create directly; the override is recorded.',
      });
    }
    const data = await this.parse(body, null, cat.kind);
    if (!opts.approved && (await this.settings.get()).employee_maker_checker) {
      return this.request(actor, 'CREATE', null, body, null);
    }

    const employeeId = await this.ids.next(cat.kind);
    const created = await this.prisma.employee.create({
      data: {
        ...(data as any),
        employeeId,
        categoryId: cat.id,
        emergencyContact: (data.emergencyContacts as unknown[] | undefined)?.[0] ?? {},
        createdBy: actor.id,
      },
    });
    const effective = (data.joiningDate as Date) ?? new Date(`${todayIso()}T00:00:00Z`);
    await this.prisma.employeeJobHistory.create({
      data: {
        employeeId: created.id, field: 'joined', newValue: `${data.designation ?? ''} · ${data.department ?? ''}`.trim(),
        newRefId: (data.designationId as string) ?? null, effectiveFrom: effective,
        reason: cat.kind === 'FIELD' ? `Direct create (override): ${override}` : 'Created by HR',
        changedBy: actor.id, source: 'WEB',
      },
    });
    let login: unknown = null;
    try {
      login = cat.kind === 'OFFICE'
        ? await this.users.linkEmployeeAccount({ employeeId: created.id, mobile: created.mobile, fullName: created.fullName, email: created.email, branchId: created.branchId })
        : await this.users.linkStaffAccount({ employeeId: created.id, mobile: created.mobile, fullName: created.fullName, email: created.email ?? undefined, branchId: created.branchId });
    } catch (e) {
      this.logger.warn(`[HRMS] employee ${created.employeeId} created without a login: ${(e as Error).message}`);
      login = { error: (e as Error).message };
    }
    await this.audit.change({
      actorId: opts.approved?.by ?? actor.id, event: 'EMPLOYEE_CREATED', entityType: 'employee', entityId: created.id,
      before: {}, after: { employee_id: employeeId, full_name: created.fullName, category: cat.name, kind: cat.kind, department: created.department, designation: created.designation },
      reason: cat.kind === 'FIELD' ? override : undefined,
      metadata: { requested_by: actor.id, ...(opts.approved ? { approved_by: opts.approved.by, request_id: opts.approved.requestId } : {}) },
    });
    if (cat.kind === 'FIELD') {
      await this.audit.log({
        actorId: actor.id, event: 'EMPLOYEE_DIRECT_CREATE_OVERRIDE', entityType: 'employee', entityId: created.id,
        metadata: { reason: override, category: cat.name, source: 'WEB' },
      });
    }
    return { pending_approval: false, employee: await this.profile(created.id), login };
  }

  /** Every check a create makes, without writing anything (bulk import's preview). */
  async validateCreate(body: Body): Promise<void> {
    const cat = await this.kindOfCategory(body.categoryId);
    if (cat.kind === 'FIELD') {
      throw new BadRequestException(`${cat.name} is a field category: field staff come through the pipeline, not a bulk upload.`);
    }
    await this.parse(body, null, cat.kind);
  }

  // ── update ────────────────────────────────────────────────────────────────

  /**
   * Change an employee. Employment fields write job history with
   * effectiveFrom (today by default; not in the future: that is a transfer,
   * P10) and a reason (required for salary and status).
   */
  async update(actor: Actor, id: string, body: Body, opts: { approved?: { by: string; requestId: string } } = {}) {
    const current = await this.prisma.employee.findFirst({ where: { id, deletedAt: null }, include: { category: true } });
    if (!current) throw new NotFoundException('Employee not found');
    if (['Exited', 'Resigned'].includes(current.status)) throw new BadRequestException('This employee has exited; the record is read-only.');
    let kind: 'FIELD' | 'OFFICE' = current.category?.kind === 'OFFICE' ? 'OFFICE' : 'FIELD';
    if (body.categoryId !== undefined && body.categoryId !== current.categoryId) {
      const cat = await this.kindOfCategory(body.categoryId);
      if (current.staffApplicantId && cat.kind === 'OFFICE') throw new BadRequestException('A pipeline (field) employee cannot move to an office category here.');
      kind = cat.kind;
    }
    // Field staff: their name and mobile belong to the pipeline record and the login.
    if (current.staffApplicantId && (body.mobile !== undefined && body.mobile !== current.mobile)) {
      throw new BadRequestException('A field employee\'s mobile is their login: change it on the staff record.');
    }
    const data = await this.parse(body, current, kind);
    if (body.categoryId !== undefined) data.categoryId = String(body.categoryId);
    const effectiveStr = s(body.effectiveFrom) || todayIso();
    const effective = dateOf(effectiveStr, 'effectiveFrom')!;
    if (effectiveStr > todayIso()) throw new BadRequestException('effectiveFrom cannot be in the future (future-dated moves come with transfers).');
    const changed = Object.keys(data).filter((k) => JSON.stringify((current as any)[k] ?? null) !== JSON.stringify(data[k] ?? null));
    if (!changed.length) return { pending_approval: false, employee: await this.profile(id), changed: [] };
    const reason = s(body.reason) ?? null;
    const tracked = changed.filter((k) => TRACKED[k]);
    if (tracked.some((k) => k === 'salary' || k === 'status') && (!reason || reason.length < 5)) {
      throw new BadRequestException('A salary or status change needs a reason (at least 5 characters).');
    }
    if (!opts.approved && (await this.settings.get()).employee_maker_checker) {
      const before = Object.fromEntries(changed.map((k) => [k, (current as any)[k] ?? null]));
      return this.request(actor, 'UPDATE', id, body, before);
    }

    const rows: Prisma.EmployeeJobHistoryCreateManyInput[] = [];
    for (const k of tracked) {
      const t = TRACKED[k];
      const oldV = (current as any)[k] ?? null;
      const newV = data[k] ?? null;
      rows.push({
        employeeId: id, field: t.label,
        oldValue: t.ref ? await this.refName(t.ref, oldV) : oldV === null ? null : String(oldV),
        newValue: t.ref ? await this.refName(t.ref, newV as string | null) : newV === null ? null : String(newV),
        oldRefId: t.ref ? oldV : null, newRefId: t.ref ? (newV as string | null) : null,
        effectiveFrom: effective, reason, changedBy: opts.approved?.by ?? actor.id, source: 'WEB',
      });
    }
    await this.prisma.$transaction([
      this.prisma.employee.update({ where: { id }, data: data as Prisma.EmployeeUncheckedUpdateInput }),
      ...(rows.length ? [this.prisma.employeeJobHistory.createMany({ data: rows })] : []),
    ]);
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const k of changed) {
      if (k === 'aadhaarEnc' || k === 'aadhaarHash') continue;
      before[k] = (current as any)[k] ?? null;
      after[k] = data[k] ?? null;
    }
    if (changed.includes('aadhaarEnc')) { before.aadhaar_number = current.aadhaarLast4 ? `XXXXXXXX${current.aadhaarLast4}` : null; after.aadhaar_number = data.aadhaarLast4 ? `XXXXXXXX${data.aadhaarLast4}` : null; }
    await this.audit.change({
      actorId: opts.approved?.by ?? actor.id, event: 'EMPLOYEE_UPDATED', entityType: 'employee', entityId: id,
      before, after, reason: reason ?? undefined,
      metadata: { requested_by: actor.id, effective_from: effectiveStr, ...(opts.approved ? { approved_by: opts.approved.by, request_id: opts.approved.requestId } : {}) },
    });
    return { pending_approval: false, employee: await this.profile(id), changed: changed.filter((k) => !['aadhaarEnc', 'aadhaarHash', 'department', 'designation', 'reportingManager'].includes(k)) };
  }

  // ── maker-checker ─────────────────────────────────────────────────────────

  private async request(actor: Actor, action: 'CREATE' | 'UPDATE', employeeId: string | null, body: Body, before: Record<string, unknown> | null) {
    const safe = { ...body };
    if (safe.aadhaarNumber) safe.aadhaarNumber = encryptAadhaar(normaliseAadhaar(safe.aadhaarNumber)!).enc; // never plain in the queue
    const req = await this.prisma.employeeChangeRequest.create({
      data: {
        employeeId, action, payload: JSON.parse(JSON.stringify(safe)), before: before ? JSON.parse(JSON.stringify(before)) : undefined,
        reason: s(body.reason) ?? s(body.overrideReason) ?? null, requestedBy: actor.id,
      },
    });
    await this.audit.log({ actorId: actor.id, event: 'EMPLOYEE_CHANGE_REQUESTED', entityType: 'employee_change_requests', entityId: req.id, metadata: { action, employee_id: employeeId, source: 'WEB' } });
    return { pending_approval: true, request: { id: req.id, action, status: req.status }, message: 'Saved for approval: a second HR user must approve it before it applies.' };
  }

  async listRequests(status?: string) {
    const st = String(status ?? 'PENDING').toUpperCase();
    const rows = await this.prisma.employeeChangeRequest.findMany({
      where: st === 'ALL' ? {} : { status: st }, orderBy: { createdAt: 'desc' }, take: 200,
      include: { employee: { select: { id: true, employeeId: true, fullName: true } } },
    });
    const ids = [...new Set(rows.flatMap((r) => [r.requestedBy, r.decidedBy]).filter(Boolean) as string[])];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
    const name = (u: string | null) => users.find((x) => x.id === u)?.fullName ?? null;
    return rows.map((r) => {
      const p = { ...(r.payload as Record<string, unknown>) };
      if (p.aadhaarNumber) p.aadhaarNumber = 'XXXX-XXXX-····';
      return { ...r, payload: p, requested_by_name: name(r.requestedBy), decided_by_name: name(r.decidedBy) };
    });
  }

  async decide(actor: Actor, requestId: string, approve: boolean, note?: string) {
    const req = await this.prisma.employeeChangeRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new NotFoundException('No such request.');
    if (req.status !== 'PENDING') throw new BadRequestException(`This request is already ${req.status.toLowerCase()}.`);
    if (req.requestedBy === actor.id) throw new ForbiddenException('Maker-checker: you cannot approve your own entry. Another HR user must.');
    if (!approve && (!note || note.trim().length < 5)) throw new BadRequestException('Write why it is rejected (at least 5 characters).');
    let result: any = null;
    if (approve) {
      const body = { ...(req.payload as Record<string, unknown>) };
      if (typeof body.aadhaarNumber === 'string' && body.aadhaarNumber.startsWith('v1:')) body.aadhaarNumber = decryptAadhaar(body.aadhaarNumber);
      const requester = { id: req.requestedBy ?? actor.id, role: 'HR' };
      result = req.action === 'CREATE'
        ? await this.create(requester, body, { approved: { by: actor.id, requestId } })
        : await this.update(requester, req.employeeId!, body, { approved: { by: actor.id, requestId } });
    }
    const done = await this.prisma.employeeChangeRequest.update({
      where: { id: requestId },
      data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: actor.id, decidedAt: new Date(), decisionNote: note?.trim() || null, resultEmployeeId: result?.employee?.id ?? req.employeeId },
    });
    await this.audit.log({ actorId: actor.id, event: approve ? 'EMPLOYEE_CHANGE_APPROVED' : 'EMPLOYEE_CHANGE_REJECTED', entityType: 'employee_change_requests', entityId: requestId, metadata: { action: req.action, note: note?.trim() || null, source: 'WEB' } });
    return { request: done, employee: result?.employee ?? null };
  }

  // ── status and exit ──────────────────────────────────────────────────────

  async setStatus(actor: Actor, id: string, status: string, reason: string | undefined, effectiveFrom?: string) {
    return this.update(actor, id, { status, reason, effectiveFrom });
  }

  // ── family and nominees ───────────────────────────────────────────────────

  private async familyBody(body: Body) {
    const name = s(body.name);
    if (!name || name.length < 2) throw new BadRequestException('name is required.');
    const relation = s(body.relation)?.toUpperCase() ?? '';
    if (!FAMILY_RELATIONS.includes(relation)) throw new BadRequestException(`relation must be one of ${FAMILY_RELATIONS.join(', ')}.`);
    const share = body.nomineeSharePct === undefined || body.nomineeSharePct === null || body.nomineeSharePct === '' ? null : Number(body.nomineeSharePct);
    if (share !== null && (!Number.isFinite(share) || share <= 0 || share > 100)) throw new BadRequestException('nomineeSharePct must be 1–100.');
    const mobile = s(body.mobile) || null;
    if (mobile && !/^\d{10}$/.test(mobile)) throw new BadRequestException('mobile must be 10 digits.');
    return {
      name, relation, dateOfBirth: dateOf(body.dateOfBirth, 'dateOfBirth') ?? null, gender: s(body.gender) || null, mobile,
      isDependent: body.isDependent === true, isNominee: body.isNominee === true || share !== null,
      nomineeSharePct: share === null ? null : new Prisma.Decimal(share), insuranceEligible: body.insuranceEligible === true,
    };
  }

  private async assertShares(employeeId: string, exceptId?: string, adding = 0) {
    const rows = await this.prisma.employeeFamilyMember.findMany({ where: { employeeId, isNominee: true, ...(exceptId ? { NOT: { id: exceptId } } : {}) } });
    const total = rows.reduce((a, r) => a + Number(r.nomineeSharePct ?? 0), 0) + adding;
    if (total > 100.001) throw new BadRequestException(`Nominee shares would add up to ${total}%; they cannot pass 100%.`);
  }

  async addFamily(actor: Actor, employeeId: string, body: Body) {
    await this.mustExist(employeeId);
    const d = await this.familyBody(body);
    await this.assertShares(employeeId, undefined, Number(d.nomineeSharePct ?? 0));
    const row = await this.prisma.employeeFamilyMember.create({ data: { ...d, employeeId } });
    await this.audit.change({ actorId: actor.id, event: 'EMPLOYEE_FAMILY_CHANGE', entityType: 'employee', entityId: employeeId, before: {}, after: { member: `${row.name} (${row.relation})`, nominee: row.isNominee, share: row.nomineeSharePct?.toString() ?? null } });
    return row;
  }

  async updateFamily(actor: Actor, employeeId: string, memberId: string, body: Body) {
    const cur = await this.prisma.employeeFamilyMember.findFirst({ where: { id: memberId, employeeId } });
    if (!cur) throw new NotFoundException('Family member not found.');
    const d = await this.familyBody({ ...cur, nomineeSharePct: cur.nomineeSharePct?.toString(), dateOfBirth: cur.dateOfBirth?.toISOString().slice(0, 10), ...body });
    await this.assertShares(employeeId, memberId, Number(d.nomineeSharePct ?? 0));
    const row = await this.prisma.employeeFamilyMember.update({ where: { id: memberId }, data: d });
    await this.audit.change({ actorId: actor.id, event: 'EMPLOYEE_FAMILY_CHANGE', entityType: 'employee', entityId: employeeId, before: { member: `${cur.name} (${cur.relation})`, nominee: cur.isNominee, share: cur.nomineeSharePct?.toString() ?? null }, after: { member: `${row.name} (${row.relation})`, nominee: row.isNominee, share: row.nomineeSharePct?.toString() ?? null } });
    return row;
  }

  async removeFamily(actor: Actor, employeeId: string, memberId: string) {
    const cur = await this.prisma.employeeFamilyMember.findFirst({ where: { id: memberId, employeeId } });
    if (!cur) throw new NotFoundException('Family member not found.');
    await this.prisma.employeeFamilyMember.delete({ where: { id: memberId } });
    await this.audit.change({ actorId: actor.id, event: 'EMPLOYEE_FAMILY_CHANGE', entityType: 'employee', entityId: employeeId, before: { member: `${cur.name} (${cur.relation})` }, after: { member: null } });
    return { removed: true };
  }

  // ── bank, with history (HRMS-013) ────────────────────────────────────────

  async bankHistory(employeeId: string) {
    const e = await this.mustExist(employeeId);
    const rows = await this.prisma.employeeBankHistory.findMany({ where: { employeeId }, orderBy: { createdAt: 'desc' } });
    return { current: await this.currentBank(employeeId, e.staffApplicantId), history: rows };
  }

  /**
   * A new bank account becomes current; the old one is kept in history.
   * Needs a reason; unverified until Finance (or an Admin) checks it. A field
   * employee's account is also written to the staff record payroll reads.
   */
  async changeBank(actor: Actor, employeeId: string, body: Body) {
    const e = await this.mustExist(employeeId);
    const holder = s(body.accountHolderName);
    const number = String(body.accountNumber ?? '').replace(/\s/g, '');
    const ifsc = s(body.ifsc)?.toUpperCase() ?? '';
    const reason = s(body.reason) ?? '';
    if (!holder || holder.length < 2) throw new BadRequestException('accountHolderName is required.');
    if (!/^\d{6,20}$/.test(number)) throw new BadRequestException('accountNumber must be 6–20 digits.');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new BadRequestException('ifsc must look like HDFC0001234.');
    if (reason.length < 5) throw new BadRequestException('A bank change needs a reason (at least 5 characters).');
    const effective = dateOf(body.effectiveFrom, 'effectiveFrom') ?? new Date(`${todayIso()}T00:00:00Z`);
    const before = await this.currentBank(employeeId, e.staffApplicantId);
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.employeeBankHistory.updateMany({ where: { employeeId, isCurrent: true }, data: { isCurrent: false } });
      const r = await tx.employeeBankHistory.create({
        data: { employeeId, accountHolderName: holder, accountNumber: number, ifsc, bankName: s(body.bankName) || null, effectiveFrom: effective, proofDocumentId: s(body.proofDocumentId) || null, reason, changedBy: actor.id },
      });
      if (e.staffApplicantId) {
        await tx.staffBankAccount.upsert({
          where: { staffId: e.staffApplicantId },
          create: { staffId: e.staffApplicantId, accountHolderName: holder, accountNumber: number, ifsc, bankName: s(body.bankName) || null, isVerified: false, createdBy: actor.id },
          update: { accountHolderName: holder, accountNumber: number, ifsc, bankName: s(body.bankName) || null, isVerified: false, verifiedAt: null },
        });
      }
      return r;
    });
    await this.audit.change({
      actorId: actor.id, event: 'EMPLOYEE_BANK_CHANGE', entityType: 'employee', entityId: employeeId,
      before: before ? { account_number: before.account_number, ifsc: before.ifsc, holder: before.account_holder_name } : {},
      after: { account_number: number, ifsc, holder }, reason,
    });
    return row;
  }

  async verifyBank(actor: Actor, employeeId: string, rowId: string) {
    const row = await this.prisma.employeeBankHistory.findFirst({ where: { id: rowId, employeeId } });
    if (!row) throw new NotFoundException('Bank record not found.');
    if (row.verifiedAt) throw new BadRequestException('Already verified.');
    if (row.changedBy === actor.id) throw new ForbiddenException('The person who entered the account cannot verify it.');
    const e = await this.mustExist(employeeId);
    const done = await this.prisma.employeeBankHistory.update({ where: { id: rowId }, data: { verifiedBy: actor.id, verifiedAt: new Date() } });
    if (e.staffApplicantId && row.isCurrent) {
      await this.prisma.staffBankAccount.updateMany({ where: { staffId: e.staffApplicantId, accountNumber: row.accountNumber }, data: { isVerified: true, verifiedAt: new Date() } });
    }
    await this.audit.log({ actorId: actor.id, event: 'EMPLOYEE_BANK_VERIFIED', entityType: 'employee', entityId: employeeId, metadata: { bank_row: rowId, source: 'WEB' } });
    return done;
  }

  private async mustExist(id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, deletedAt: null }, select: { id: true, staffApplicantId: true, status: true } });
    if (!e) throw new NotFoundException('Employee not found');
    return e;
  }

  // ── custom field definitions (bounded, §5.6) ─────────────────────────────

  listCustomFieldDefs() {
    return this.prisma.employeeCustomFieldDef.findMany({ orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { label: 'asc' }] });
  }

  async saveCustomFieldDef(actor: Actor, body: Body, id?: string) {
    const key = s(body.key)?.toLowerCase();
    const label = s(body.label);
    const type = s(body.type)?.toLowerCase();
    const data: Record<string, unknown> = {};
    if (!id || key !== undefined) {
      if (!key || !/^[a-z][a-z0-9_]{1,49}$/.test(key)) throw new BadRequestException('key: 2–50 characters, a–z, 0–9 and _, starting with a letter.');
      const clash = await this.prisma.employeeCustomFieldDef.findFirst({ where: { key, ...(id ? { NOT: { id } } : {}) } });
      if (clash) throw new ConflictException(`A custom field ${key} already exists.`);
      data.key = key;
    }
    if (!id || label !== undefined) { if (!label) throw new BadRequestException('label is required.'); data.label = label; }
    if (!id || type !== undefined) {
      if (!['text', 'number', 'date', 'select'].includes(type ?? '')) throw new BadRequestException('type must be text, number, date or select.');
      data.type = type;
    }
    if (body.options !== undefined) {
      if (!Array.isArray(body.options) || body.options.some((o) => typeof o !== 'string' || !o.trim())) throw new BadRequestException('options must be a list of words.');
      data.options = body.options.map((o: string) => o.trim());
    }
    const finalType = (data.type as string) ?? (id ? (await this.prisma.employeeCustomFieldDef.findUnique({ where: { id } }))?.type : undefined);
    if (finalType === 'select' && !id && !(data.options as unknown[] | undefined)?.length) throw new BadRequestException('A select field needs options.');
    if (body.required !== undefined) data.required = body.required === true;
    if (body.appliesTo !== undefined) {
      const a = s(body.appliesTo)?.toUpperCase();
      if (!['ALL', 'FIELD', 'OFFICE'].includes(a ?? '')) throw new BadRequestException('appliesTo must be ALL, FIELD or OFFICE.');
      data.appliesTo = a;
    }
    if (body.sortOrder !== undefined) data.sortOrder = Number(body.sortOrder) || 0;
    if (body.isActive !== undefined) data.isActive = body.isActive === true;
    if (!id) {
      const count = await this.prisma.employeeCustomFieldDef.count({ where: { isActive: true } });
      if (count >= 30) throw new BadRequestException('At most 30 active custom fields.');
    }
    const row = id
      ? await this.prisma.employeeCustomFieldDef.update({ where: { id }, data })
      : await this.prisma.employeeCustomFieldDef.create({ data: { ...(data as any), createdBy: actor.id } });
    await this.audit.change({ actorId: actor.id, event: 'EMPLOYEE_CUSTOM_FIELD_CHANGE', entityType: 'employee_custom_field_defs', entityId: row.id, before: {}, after: data });
    return row;
  }

  // ── backfill: every deployed field staff member gets an employee record ──

  /** Who would be onboarded, without doing it. */
  async backfillCandidates() {
    return this.prisma.$queryRawUnsafe<{ id: string; staff_code: string; full_name: string; series: string; assigned_rm_id: string | null }[]>(
      `SELECT sa.id, sa.staff_code, sa.full_name, sa.series::text AS series, sa.assigned_rm_id
         FROM staff_applicants sa
        WHERE sa.deleted_at IS NULL AND sa.terminal_outcome IS NULL
          AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.staff_applicant_id = sa.id)
          AND EXISTS (SELECT 1 FROM placements p WHERE p.staff_id = sa.id AND p.status IN ('CONFIRMED', 'TRIAL'))
        ORDER BY sa.full_name`,
    );
  }
}
