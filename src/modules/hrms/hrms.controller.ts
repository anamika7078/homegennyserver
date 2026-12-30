import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Request, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { EmployeeBulkService } from './employee-bulk.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AnyAuthenticatedRole, Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { EmployeeOnboardingService } from '../employees/employee-onboarding.service';
import { EmployeeMasterService, CONTRACT_TYPES, EMPLOYMENT_TYPES, FAMILY_RELATIONS, WORK_ARRANGEMENTS } from './employee-master.service';
import { HrmsSettingsService } from './hrms-settings.service';
import { EMPLOYEE_STATUSES, SETTABLE_EMPLOYEE_STATUSES } from '../../common/hr/employee-status';
import { aadhaarStorageReady } from './employee-sensitive';

type Actor = { user: { id: string; role: string } };
const READ = [UserRole.HR, UserRole.ADMIN, UserRole.BM, UserRole.FINANCE];

/**
 * HRMS P1 endpoints. Per-employee parts live under /employees/:id/…; anything
 * that is not one employee lives under /hrms/… (so it can never be read as an
 * :id by the older /employees/:id route).
 */
@ApiTags('HRMS — Employee Master')
@ApiBearerAuth()
@Controller({ version: '1' })
export class HrmsController {
  constructor(
    private readonly master: EmployeeMasterService,
    private readonly settings: HrmsSettingsService,
    private readonly onboarding: EmployeeOnboardingService,
    private readonly prisma: PrismaService,
    private readonly bulk: EmployeeBulkService,
  ) {}

  // ── bulk import / export (HRMS-007) ───────────────────────────────────────
  @Get('hrms/employees/import-template')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'The Excel template for a bulk upload of office employees (with a "How to fill" and a "Lists" sheet)' })
  async template(@Res() res: Response) {
    const buf = await this.bulk.template();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="employee_import_template.xlsx"');
    res.end(buf);
  }

  @Post('hrms/employees/import')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  @ApiOperation({
    summary: 'Bulk upload: mode=check (default) lists every error by row; mode=commit saves, only when the file has no errors',
  })
  importFile(@Request() req: Actor, @UploadedFile() file: { originalname?: string; buffer: Buffer }, @Query('mode') mode?: string) {
    return mode === 'commit' ? this.bulk.commit(req.user, file) : this.bulk.preview(file);
  }

  @Get('hrms/employees/export')
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Download the employee list (xlsx, or format=csv); filters status (or "working"), kind, departmentId. Masked by role; logged.' })
  async exportFile(@Request() req: Actor, @Res() res: Response, @Query() q: { format?: string; status?: string; kind?: string; departmentId?: string }) {
    const f = await this.bulk.export(req.user, q);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.end(f.buffer);
  }

  @Get('hrms/employees/export-logs')
  @Roles(UserRole.HR, UserRole.ADMIN)
  exportLogs() {
    return this.bulk.exportLogs();
  }

  // ── one employee ──────────────────────────────────────────────────────────
  @Get('employees/:id/profile')
  @Roles(...READ, UserRole.RM)
  @ApiOperation({ summary: 'The full employee record: personal, employment, statutory (masked by role), bank, family, custom fields' })
  profile(@Param('id', ParseUUIDPipe) id: string) {
    return this.master.profile(id);
  }

  @Get('employees/:id/job-history')
  @Roles(...READ, UserRole.RM)
  @ApiOperation({ summary: 'Effective-dated history of department, designation, grade, manager, location, entity, category, salary and status' })
  history(@Param('id', ParseUUIDPipe) id: string) {
    return this.master.jobHistory(id);
  }

  @Get('employees/:id/family')
  @Roles(...READ)
  family(@Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.employeeFamilyMember.findMany({ where: { employeeId: id }, orderBy: { createdAt: 'asc' } });
  }

  @Post('employees/:id/family')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Add a family member / dependent / nominee (nominee shares cannot pass 100%)' })
  addFamily(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.master.addFamily(req.user, id, body ?? {});
  }

  @Put('employees/:id/family/:memberId')
  @Roles(UserRole.HR, UserRole.ADMIN)
  updateFamily(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('memberId', ParseUUIDPipe) memberId: string, @Body() body: Record<string, unknown>) {
    return this.master.updateFamily(req.user, id, memberId, body ?? {});
  }

  @Delete('employees/:id/family/:memberId')
  @Roles(UserRole.HR, UserRole.ADMIN)
  removeFamily(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('memberId', ParseUUIDPipe) memberId: string) {
    return this.master.removeFamily(req.user, id, memberId);
  }

  @Get('employees/:id/bank')
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.FINANCE)
  @ApiOperation({ summary: 'Current bank account and every earlier one (numbers masked unless the role has full access)' })
  bank(@Param('id', ParseUUIDPipe) id: string) {
    return this.master.bankHistory(id);
  }

  @Post('employees/:id/bank')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Change the bank account (reason required; the old one stays in history; unverified until Finance checks it)' })
  changeBank(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.master.changeBank(req.user, id, body ?? {});
  }

  @Post('employees/:id/bank/:rowId/verify')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Finance / Admin: mark a bank account verified (not by the person who entered it)' })
  verifyBank(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('rowId', ParseUUIDPipe) rowId: string) {
    return this.master.verifyBank(req.user, id, rowId);
  }

  // ── me (ESS "My Profile", app and web) ────────────────────────────────────
  @Get('me/profile')
  @AnyAuthenticatedRole()
  @ApiOperation({ summary: 'My own employee record (any signed-in user who has one); identity and bank numbers masked' })
  async myProfile(@Request() req: Actor) {
    const id = await this.master.myEmployeeId(req.user.id);
    if (!id) throw new NotFoundException('No employee record is linked to this account.');
    const p = await this.master.profile(id);
    // ESS shows the record; HR-only parts stay out.
    const { custom_field_defs, pending_change_requests, createdBy, ...rest } = p as Record<string, unknown>;
    return rest;
  }

  @Get('me/job-history')
  @AnyAuthenticatedRole()
  async myHistory(@Request() req: Actor) {
    const id = await this.master.myEmployeeId(req.user.id);
    if (!id) throw new NotFoundException('No employee record is linked to this account.');
    return (await this.master.jobHistory(id)).map(({ changedBy, changed_by_name, ...r }) => r);
  }

  // ── HRMS settings, reference lists ────────────────────────────────────────
  @Get('hrms/settings')
  @Roles(UserRole.HR, UserRole.ADMIN)
  async getSettings() {
    return { ...(await this.settings.get()), aadhaar_storage_ready: aadhaarStorageReady() };
  }

  @Put('hrms/settings')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Maker-checker on/off and the employee ID format (reason required, audited)' })
  putSettings(@Request() req: Actor, @Body() body: Record<string, unknown>) {
    return this.settings.update(req.user, body ?? {});
  }

  @Get('hrms/reference')
  @Roles(...READ, UserRole.RM)
  @ApiOperation({ summary: 'Lists the employee forms need: categories (with kind), people who can be managers, and the allowed values' })
  async reference() {
    const [categories, managers, branches] = await Promise.all([
      this.prisma.employeeCategory.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, kind: true } }),
      this.prisma.user.findMany({
        where: { isActive: true, role: { in: ['ADMIN', 'HR', 'BM', 'RM', 'FINANCE', 'SUPPORT', 'TRAINER', 'ASSESSOR', 'EMPLOYEE'] } },
        select: { id: true, fullName: true, role: true, phone: true },
        orderBy: { fullName: 'asc' },
      }),
      this.prisma.branch.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    ]);
    return {
      categories, managers, branches,
      employment_types: EMPLOYMENT_TYPES, work_arrangements: WORK_ARRANGEMENTS, contract_types: CONTRACT_TYPES,
      family_relations: FAMILY_RELATIONS, statuses: EMPLOYEE_STATUSES, settable_statuses: SETTABLE_EMPLOYEE_STATUSES,
      aadhaar_storage_ready: aadhaarStorageReady(),
    };
  }

  // ── custom fields ─────────────────────────────────────────────────────────
  @Get('hrms/custom-fields')
  @Roles(...READ)
  customFields() {
    return this.master.listCustomFieldDefs();
  }

  @Post('hrms/custom-fields')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Add a custom employee field (text, number, date or select; at most 30 active)' })
  addCustomField(@Request() req: Actor, @Body() body: Record<string, unknown>) {
    return this.master.saveCustomFieldDef(req.user, body ?? {});
  }

  @Put('hrms/custom-fields/:id')
  @Roles(UserRole.HR, UserRole.ADMIN)
  updateCustomField(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.master.saveCustomFieldDef(req.user, body ?? {}, id);
  }

  // ── maker-checker queue ───────────────────────────────────────────────────
  @Get('hrms/employee-change-requests')
  @Roles(UserRole.HR, UserRole.ADMIN)
  requests(@Query('status') status?: string) {
    return this.master.listRequests(status);
  }

  @Post('hrms/employee-change-requests/:id/approve')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Approve and apply a pending create / change (not your own)' })
  approve(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: { note?: string }) {
    return this.master.decide(req.user, id, true, body?.note);
  }

  @Post('hrms/employee-change-requests/:id/reject')
  @Roles(UserRole.HR, UserRole.ADMIN)
  reject(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: { note?: string }) {
    return this.master.decide(req.user, id, false, body?.note);
  }

  // ── backfill: an employee record for every deployed field staff member ───
  @Get('hrms/backfill-field-staff')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Preview: placed field staff who have no employee record yet' })
  async backfillPreview() {
    const items = await this.master.backfillCandidates();
    return { count: items.length, items };
  }

  @Post('hrms/backfill-field-staff')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Create the employee records for placed field staff (designation from their series, reporting manager = their RM)',
    description: 'Each one goes through the same onboarding as HR → Pending Onboarding. Field staff stay paid by their placement (the enterprise batch skips them).',
  })
  async backfillRun(@Request() req: Actor, @Body() body: { staff_ids?: string[] }) {
    const all = await this.master.backfillCandidates();
    const pick = Array.isArray(body?.staff_ids) && body.staff_ids.length ? all.filter((c) => body.staff_ids!.includes(c.id)) : all;
    if (!pick.length) return { created: 0, failed: 0, results: [] };
    const results: { staff_id: string; staff_code: string; ok: boolean; employee_id?: string; error?: string }[] = [];
    for (const c of pick) {
      try {
        const dto = await this.backfillDto(c.id, c.series);
        const r: any = await this.onboarding.onboardFromPipeline(dto as any, req.user.id);
        const emp = r?.employee ?? r;
        results.push({ staff_id: c.id, staff_code: c.staff_code, ok: true, employee_id: emp?.employeeId ?? emp?.employee_id });
      } catch (e) {
        results.push({ staff_id: c.id, staff_code: c.staff_code, ok: false, error: (e as Error).message });
      }
    }
    return { created: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }

  /** The HR fields onboarding needs, worked out from the staff record and their series. */
  private async backfillDto(staffId: string, series: string) {
    const sa = await this.prisma.staffApplicant.findUnique({ where: { id: staffId }, select: { metadata: true, dateOfBirth: true, address: true } });
    const desig = await this.prisma.designation.findFirst({ where: { staffSeries: series, isActive: true }, include: { department: true } });
    if (!desig) throw new BadRequestException(`No designation is set up for series ${series} (HR → Organisation).`);
    const catName = { MAID: 'Maid', COOK: 'Cook', DRIVER: 'Driver', UNSKILLED_CARE: 'Caretaker', SKILLED_CARE: 'Caretaker' }[series] ?? 'Caretaker';
    const cat = await this.prisma.employeeCategory.findFirst({ where: { name: { equals: catName, mode: 'insensitive' } } })
      ?? (await this.prisma.employeeCategory.findFirst({ where: { kind: 'FIELD' } }));
    if (!cat) throw new BadRequestException('No field employee category is set up.');
    const first = await this.prisma.placement.findFirst({ where: { staffId, status: { in: ['CONFIRMED', 'TRIAL'] } }, orderBy: { createdAt: 'asc' }, select: { trialStartDate: true, confirmedAt: true, createdAt: true } });
    const join = (first?.trialStartDate ?? first?.confirmedAt ?? first?.createdAt ?? new Date()).toISOString().slice(0, 10);
    const m = (sa?.metadata && typeof sa.metadata === 'object' ? sa.metadata : {}) as Record<string, unknown>;
    const g = String(m.gender ?? '').toUpperCase();
    return {
      staffApplicantId: staffId,
      department: desig.department?.name ?? 'Care Services',
      designation: desig.name,
      categoryId: cat.id,
      employmentType: 'Contractual',
      joiningDate: join,
      gender: g === 'FEMALE' ? 'Female' : g === 'MALE' ? 'Male' : g ? 'Other' : 'Not stated',
      city: typeof m.city === 'string' ? m.city : undefined,
      state: typeof m.state === 'string' ? m.state : undefined,
      pincode: typeof m.pincode === 'string' ? m.pincode : undefined,
    };
  }
}
