import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SecurityPolicyService } from '../security/security-policy.service';
import { maskValue } from '../security/sensitive-data';
import { cellDate, readCsv, readXlsx, writeCsv, writeXlsx, Cell } from '../../common/xlsx/xlsx';
import { EmployeeMasterService } from './employee-master.service';
import { decryptAadhaar } from './employee-sensitive';
import { ACTIVE_EMPLOYEE_STATUSES } from '../../common/hr/employee-status';

/**
 * HRMS P1 bulk import / export (HRMS-007): an Excel template, row-by-row
 * validation errors, duplicate checks (mobile, PAN, Aadhaar, also between rows
 * of the same file), and an export log. Import is for office staff; field staff
 * come through the pipeline. Nothing is written while any row has an error.
 */
const COLUMNS: { key: string; label: string; required?: boolean; note: string }[] = [
  { key: 'full_name', label: 'full_name', required: true, note: 'As on ID' },
  { key: 'mobile', label: 'mobile', required: true, note: '10 digits, starts 6–9; their app login' },
  { key: 'email', label: 'email', note: 'Work email' },
  { key: 'personal_email', label: 'personal_email', note: '' },
  { key: 'date_of_birth', label: 'date_of_birth', required: true, note: 'YYYY-MM-DD or DD/MM/YYYY' },
  { key: 'gender', label: 'gender', required: true, note: 'Female / Male / Other' },
  { key: 'address', label: 'address', required: true, note: 'Current address' },
  { key: 'city', label: 'city', required: true, note: '' },
  { key: 'state', label: 'state', required: true, note: '' },
  { key: 'pincode', label: 'pincode', required: true, note: '6 digits' },
  { key: 'joining_date', label: 'joining_date', required: true, note: 'YYYY-MM-DD or DD/MM/YYYY' },
  { key: 'category', label: 'category', required: true, note: 'An OFFICE category (see the Lists sheet)' },
  { key: 'branch', label: 'branch', required: true, note: 'Branch name (Lists sheet)' },
  { key: 'department', label: 'department', required: true, note: 'Name or code (Lists sheet)' },
  { key: 'designation', label: 'designation', required: true, note: 'Name or code (Lists sheet)' },
  { key: 'grade', label: 'grade', note: 'Name or code' },
  { key: 'employment_type', label: 'employment_type', required: true, note: 'Permanent / Fixed Term / Contractual / Intern / Consultant' },
  { key: 'work_arrangement', label: 'work_arrangement', note: 'OFFICE / HYBRID / REMOTE' },
  { key: 'reporting_manager_mobile', label: 'reporting_manager_mobile', note: 'Mobile of the manager\'s login' },
  { key: 'probation_months', label: 'probation_months', note: '0–24' },
  { key: 'notice_period_days', label: 'notice_period_days', note: '0–365' },
  { key: 'salary', label: 'salary', note: 'Monthly gross' },
  { key: 'pan', label: 'pan', note: 'ABCDE1234F' },
  { key: 'aadhaar', label: 'aadhaar', note: '12 digits (stored encrypted)' },
  { key: 'uan', label: 'uan', note: '12 digits' },
  { key: 'esic_number', label: 'esic_number', note: '10–17 digits' },
  { key: 'emergency_name', label: 'emergency_name', note: '' },
  { key: 'emergency_relation', label: 'emergency_relation', note: '' },
  { key: 'emergency_mobile', label: 'emergency_mobile', note: '10 digits' },
];
const MAX_ROWS = 1000;

type Actor = { id: string; role: string };

@Injectable()
export class EmployeeBulkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly master: EmployeeMasterService,
    private readonly policy: SecurityPolicyService,
  ) {}

  private async lists() {
    const [cats, branches, depts, desigs, grades] = await Promise.all([
      this.prisma.employeeCategory.findMany({ where: { kind: 'OFFICE' }, orderBy: { name: 'asc' } }),
      this.prisma.branch.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.department.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } }),
      this.prisma.designation.findMany({ where: { isActive: true, staffSeries: null }, orderBy: { name: 'asc' } }),
      this.prisma.grade.findMany({ where: { isActive: true }, orderBy: { level: 'asc' } }),
    ]);
    return { cats, branches, depts, desigs, grades };
  }

  async template(): Promise<Buffer> {
    const defs = await this.prisma.employeeCustomFieldDef.findMany({ where: { isActive: true, appliesTo: { in: ['ALL', 'OFFICE'] } }, orderBy: { sortOrder: 'asc' } });
    const header = [...COLUMNS.map((c) => c.label), ...defs.map((d) => `cf_${d.key}`)];
    const notes = [...COLUMNS.map((c) => `${c.required ? 'REQUIRED. ' : ''}${c.note}`), ...defs.map((d) => `${d.required ? 'REQUIRED. ' : ''}${d.label} (${d.type}${d.type === 'select' ? ': ' + (d.options as string[]).join(' / ') : ''})`)];
    const l = await this.lists();
    const n = Math.max(l.cats.length, l.branches.length, l.depts.length, l.desigs.length, l.grades.length);
    const listRows: Cell[][] = [['office category', 'branch', 'department (code)', 'designation (code)', 'grade (code)']];
    for (let i = 0; i < n; i++) {
      listRows.push([
        l.cats[i]?.name, l.branches[i]?.name,
        l.depts[i] ? `${l.depts[i].name} (${l.depts[i].code})` : null,
        l.desigs[i] ? `${l.desigs[i].name} (${l.desigs[i].code})` : null,
        l.grades[i] ? `${l.grades[i].name} (${l.grades[i].code})` : null,
      ]);
    }
    return writeXlsx([
      { name: 'Employees', rows: [header], widths: header.map(() => 20) },
      { name: 'How to fill', rows: [['column', 'what to write'], ...header.map((h, i) => [h, notes[i]]), [''], ['Rules', 'One row per office employee. Field staff (caretaker, cook, maid, driver) are not uploaded: they come through the pipeline.'], ['', 'Upload once to check: every error is listed by row. Nothing is saved until the whole file is clean.']], widths: [26, 90] },
      { name: 'Lists', rows: listRows, widths: [24, 24, 36, 36, 24] },
    ]);
  }

  private matchRef<T extends { id: string; name: string; code?: string }>(rows: T[], v: string): T | undefined {
    const t = v.trim().toLowerCase();
    const code = /\(([^)]+)\)\s*$/.exec(v)?.[1]?.toLowerCase();
    return rows.find((r) => r.name.toLowerCase() === t || r.code?.toLowerCase() === t || (code && r.code?.toLowerCase() === code));
  }

  /** Reads the uploaded file into bodies for EmployeeMasterService.create, with per-row errors. */
  async parse(file: { originalname?: string; buffer: Buffer }) {
    if (!file?.buffer?.length) throw new BadRequestException('Attach the filled template (.xlsx or .csv) as "file".');
    const isCsv = /\.csv$/i.test(file.originalname ?? '');
    let table: string[][];
    try {
      table = isCsv ? readCsv(file.buffer.toString('utf8')) : readXlsx(file.buffer);
    } catch (e) {
      throw new BadRequestException(`Could not read the file: ${(e as Error).message}`);
    }
    const header = (table[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
    const missing = COLUMNS.filter((c) => c.required && !header.includes(c.label));
    if (missing.length) throw new BadRequestException(`The first row must be the template's header. Missing: ${missing.map((c) => c.label).join(', ')}.`);
    const dataRows = table.slice(1).map((r, i) => ({ row: i + 2, cells: r })).filter((r) => r.cells.some((c) => String(c ?? '').trim()));
    if (!dataRows.length) throw new BadRequestException('The file has no employee rows.');
    if (dataRows.length > MAX_ROWS) throw new BadRequestException(`At most ${MAX_ROWS} rows per file.`);
    const l = await this.lists();
    const allCats = await this.prisma.employeeCategory.findMany();
    const managers = await this.prisma.user.findMany({ where: { isActive: true, role: { not: 'CLIENT' } }, select: { id: true, phone: true } });

    const seen = { mobile: new Map<string, number>(), pan: new Map<string, number>(), aadhaar: new Map<string, number>() };
    const rows = dataRows.map(({ row, cells }) => {
      const v = (k: string) => String(cells[header.indexOf(k)] ?? '').trim();
      const errors: string[] = [];
      const body: Record<string, unknown> = {
        fullName: v('full_name'), mobile: v('mobile').replace(/\D/g, '').slice(-10), email: v('email') || undefined,
        personalEmail: v('personal_email') || undefined, gender: v('gender'), address: v('address'), city: v('city'),
        state: v('state'), pincode: v('pincode'), employmentType: v('employment_type'),
        workArrangement: v('work_arrangement') || undefined, salary: v('salary') ? Number(v('salary').replace(/,/g, '')) : undefined,
        panNumber: v('pan') || undefined, aadhaarNumber: v('aadhaar') || undefined, uan: v('uan') || undefined, esicNumber: v('esic_number') || undefined,
        probationMonths: v('probation_months') ? Number(v('probation_months')) : undefined,
        noticePeriodDays: v('notice_period_days') ? Number(v('notice_period_days')) : undefined,
      };
      for (const [k, col] of [['dateOfBirth', 'date_of_birth'], ['joiningDate', 'joining_date']] as const) {
        const d = cellDate(v(col));
        if (v(col) && !d) errors.push(`${col}: not a date`);
        body[k] = d ?? '';
      }
      const cat = allCats.find((c) => c.name.toLowerCase() === v('category').toLowerCase());
      if (!cat) errors.push(`category: "${v('category')}" not found`);
      else if (cat.kind !== 'OFFICE') errors.push(`category: ${cat.name} is a field category (field staff come through the pipeline)`);
      else body.categoryId = cat.id;
      const br = l.branches.find((b) => b.name.toLowerCase() === v('branch').toLowerCase());
      if (!br) errors.push(`branch: "${v('branch')}" not found`); else body.branchId = br.id;
      const dp = v('department') ? this.matchRef(l.depts, v('department')) : undefined;
      if (!dp) errors.push(`department: "${v('department')}" not found`); else body.departmentId = dp.id;
      const dg = v('designation') ? this.matchRef(l.desigs, v('designation')) : undefined;
      if (!dg) errors.push(`designation: "${v('designation')}" not found (office designations only)`); else body.designationId = dg.id;
      if (v('grade')) { const g = this.matchRef(l.grades, v('grade')); if (!g) errors.push(`grade: "${v('grade')}" not found`); else body.gradeId = g.id; }
      if (v('reporting_manager_mobile')) {
        const m = managers.find((u) => u.phone === v('reporting_manager_mobile').replace(/\D/g, '').slice(-10));
        if (!m) errors.push('reporting_manager_mobile: no active login with that mobile'); else body.reportingManagerId = m.id;
      }
      if (v('emergency_name') || v('emergency_mobile')) body.emergencyContacts = [{ name: v('emergency_name'), relation: v('emergency_relation') || null, mobile: v('emergency_mobile').replace(/\D/g, '') }];
      const cf: Record<string, unknown> = {};
      header.forEach((h, i) => { if (h.startsWith('cf_') && String(cells[i] ?? '').trim()) cf[h.slice(3)] = String(cells[i]).trim(); });
      if (Object.keys(cf).length) body.customFields = cf;
      // duplicates inside the file
      for (const [k, val] of [['mobile', body.mobile], ['pan', String(body.panNumber ?? '').toUpperCase()], ['aadhaar', String(body.aadhaarNumber ?? '').replace(/\D/g, '')]] as const) {
        if (!val) continue;
        const first = seen[k].get(val as string);
        if (first) errors.push(`${k}: same as row ${first}`); else seen[k].set(val as string, row);
      }
      return { row, name: body.fullName as string, body, errors };
    });
    return rows;
  }

  async preview(file: { originalname?: string; buffer: Buffer }) {
    const rows = await this.parse(file);
    for (const r of rows) {
      if (r.errors.length) continue;
      try { await this.master.validateCreate(r.body); } catch (e) { r.errors.push(this.msg(e)); }
    }
    const bad = rows.filter((r) => r.errors.length);
    return { total: rows.length, ok: rows.length - bad.length, errors: bad.length, rows: rows.map(({ body, ...r }) => r) };
  }

  async commit(actor: Actor, file: { originalname?: string; buffer: Buffer }) {
    const check = await this.preview(file);
    if (check.errors) return { committed: false, ...check, message: `Fix the ${check.errors} row(s) with errors and upload again. Nothing was saved.` };
    const rows = await this.parse(file);
    const results: { row: number; name: string; employee_id?: string; pending?: boolean; error?: string }[] = [];
    for (const r of rows) {
      try {
        const res: any = await this.master.create(actor, r.body);
        results.push({ row: r.row, name: r.name, employee_id: res.employee?.employeeId, pending: !!res.pending_approval });
      } catch (e) {
        results.push({ row: r.row, name: r.name, error: this.msg(e) });
      }
    }
    await this.audit.log({ actorId: actor.id, event: 'EMPLOYEE_IMPORT', entityType: 'employees', metadata: { rows: rows.length, created: results.filter((x) => x.employee_id).length, pending: results.filter((x) => x.pending).length, failed: results.filter((x) => x.error).length, file: file.originalname ?? null, source: 'WEB' } });
    return { committed: true, total: rows.length, created: results.filter((x) => x.employee_id).length, pending: results.filter((x) => x.pending).length, failed: results.filter((x) => x.error).length, results };
  }

  private msg(e: unknown) {
    const r = (e as { response?: { message?: unknown } })?.response?.message;
    return typeof r === 'string' ? r : (r as { message?: string })?.message ?? (e as Error).message;
  }

  /** The employee list as a file; identity and bank numbers masked unless the role has full access. Logged. */
  async export(actor: Actor, q: { format?: string; status?: string; kind?: string; departmentId?: string }) {
    const allowed = await this.policy.fullAccessCategories(actor.role);
    const where: Prisma.EmployeeWhereInput = { deletedAt: null };
    if (q.status === 'working') where.status = { in: ACTIVE_EMPLOYEE_STATUSES };
    else if (q.status) where.status = q.status;
    if (q.kind === 'OFFICE' || q.kind === 'FIELD') where.category = { kind: q.kind };
    if (q.departmentId) where.departmentId = q.departmentId;
    const rows = await this.prisma.employee.findMany({
      where, orderBy: { employeeId: 'asc' }, take: 10000,
      include: { category: true, branch: true, departmentRef: true, designationRef: true, grade: true, reportingManagerUser: { select: { fullName: true } }, staffApplicant: { select: { aadhaarNumber: true, staffCode: true } } },
    });
    const banks = await this.prisma.employeeBankHistory.findMany({ where: { employeeId: { in: rows.map((r) => r.id) }, isCurrent: true } });
    const m = (cat: 'aadhaar' | 'pan' | 'bank_account', v: string | null | undefined) => (!v ? '' : allowed.has(cat) ? v : maskValue(cat, v));
    const header = ['employee_id', 'full_name', 'mobile', 'email', 'category', 'kind', 'status', 'joining_date', 'branch', 'department', 'designation', 'grade', 'employment_type', 'work_arrangement', 'reporting_manager', 'salary', 'pan', 'aadhaar', 'uan', 'esic_number', 'bank_account', 'ifsc', 'staff_code'];
    const data: Cell[][] = rows.map((e) => {
      const b = banks.find((x) => x.employeeId === e.id);
      return [
        e.employeeId, e.fullName, e.mobile, e.email, e.category?.name, e.category?.kind, e.status, e.joiningDate.toISOString().slice(0, 10),
        e.branch?.name, e.departmentRef?.name ?? e.department, e.designationRef?.name ?? e.designation, e.grade?.name, e.employmentType,
        e.workArrangement, e.reportingManagerUser?.fullName ?? e.reportingManager, Number(e.salary),
        m('pan', e.panNumber), m('aadhaar', decryptAadhaar(e.aadhaarEnc) ?? e.staffApplicant?.aadhaarNumber ?? null), e.uan, e.esicNumber,
        m('bank_account', b?.accountNumber ?? null), b?.ifsc, e.staffApplicant?.staffCode,
      ];
    });
    const masked = !(allowed.has('aadhaar') && allowed.has('pan') && allowed.has('bank_account'));
    await this.prisma.employeeExportLog.create({ data: { exportedBy: actor.id, role: actor.role, filters: q as Prisma.InputJsonValue, rowCount: data.length, masked } });
    await this.audit.log({ actorId: actor.id, event: 'EMPLOYEE_EXPORT', entityType: 'employees', metadata: { rows: data.length, filters: q, masked, source: 'WEB' } });
    const csv = q.format === 'csv';
    return {
      buffer: csv ? writeCsv([header, ...data]) : writeXlsx([{ name: 'Employees', rows: [header, ...data], widths: header.map(() => 18) }]),
      filename: `employees_${new Date().toISOString().slice(0, 10)}.${csv ? 'csv' : 'xlsx'}`,
      contentType: csv ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  exportLogs() {
    return this.prisma.employeeExportLog.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  }
}
