import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { EmployeesRepository } from './employees.repository';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmployeeIdService } from '../hrms/employee-id.service';
import { LEFT_EMPLOYEE_STATUSES } from '../../common/hr/employee-status';

@Injectable()
export class EmployeesService {
  constructor(
    private readonly repo: EmployeesRepository,
    private readonly ids: EmployeeIdService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * HRMS P1: the org references for a new employee, from the text the pipeline
   * onboarding sends: department by name, designation by the staff's series (else
   * by name), the one legal entity, and the staff member's RM as reporting manager.
   */
  private async orgRefs(dto: any) {
    const sa = dto.staffApplicantId
      ? await this.prisma.staffApplicant.findUnique({ where: { id: dto.staffApplicantId }, select: { series: true, assignedRmId: true } })
      : null;
    const [dept, desigBySeries, desigByName, entity, cat] = await Promise.all([
      dto.department ? this.prisma.department.findFirst({ where: { name: { equals: String(dto.department).trim(), mode: 'insensitive' }, isActive: true }, select: { id: true } }) : null,
      sa?.series ? this.prisma.designation.findFirst({ where: { staffSeries: String(sa.series), isActive: true }, select: { id: true } }) : null,
      dto.designation ? this.prisma.designation.findFirst({ where: { name: { equals: String(dto.designation).trim(), mode: 'insensitive' }, isActive: true }, select: { id: true } }) : null,
      this.prisma.legalEntity.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true } }),
      dto.categoryId ? this.prisma.employeeCategory.findUnique({ where: { id: dto.categoryId }, select: { kind: true } }) : null,
    ]);
    return {
      departmentId: dept?.id ?? null,
      designationId: desigBySeries?.id ?? desigByName?.id ?? null,
      legalEntityId: entity?.id ?? null,
      reportingManagerId: dto.reportingManagerId ?? sa?.assignedRmId ?? null,
      kind: (cat?.kind === 'OFFICE' && !dto.staffApplicantId ? 'OFFICE' : 'FIELD') as 'FIELD' | 'OFFICE',
    };
  }

  async findAll(params: any) {
    return this.repo.findAll(params);
  }

  async findOne(id: string) {
    const employee = await this.repo.findById(id);
    if (!employee) {
      throw new NotFoundException(`Employee with ID ${id} not found`);
    }
    return employee;
  }

  async generateUniqueEmployeeId(fullName: string, excludeId?: string): Promise<string> {
    if (!fullName || !fullName.trim()) {
      throw new ConflictException('Full name is required for ID generation');
    }

    // Use the full first name (letters only) in uppercase as the prefix
    // e.g. "Anamika Sharma" → "ANAMIKA", "Radhey" → "RADHEY"
    const firstName = fullName.trim().split(/\s+/)[0];
    const prefix = firstName.replace(/[^a-zA-Z]/g, '').toUpperCase();

    if (!prefix) {
      throw new BadRequestException(
        'Employee name must contain at least one letter for ID generation',
      );
    }

    // Fetch all existing IDs with this prefix from DB (case-insensitive)
    const existingIds = await this.repo.findExistingIdsStartingWith(prefix, excludeId);

    // Find the next available numeric suffix (001, 002, …)
    let suffix = 1;
    let employeeId = `${prefix}${String(suffix).padStart(3, '0')}`;
    while (existingIds.some((id) => id.toUpperCase() === employeeId)) {
      suffix++;
      employeeId = `${prefix}${String(suffix).padStart(3, '0')}`;
    }

    return employeeId; // e.g. ANAMIKA001, ANAMIKA002 …
  }

  async create(dto: any) {
    const refs = await this.orgRefs(dto);
    // HRMS P1: <prefix><number> from the counter, never reused (was the first name + 001).
    const employeeId = await this.ids.next(refs.kind);

    // Final DB-level duplicate guard (race-condition safety)
    const collision = await this.repo.findByEmployeeId(employeeId);
    if (collision) {
      throw new ConflictException(
        `Employee ID ${employeeId} already exists. Please retry — the system will assign the next available number.`,
      );
    }

    const validBranchId = await this.repo.ensureValidBranch(dto.branchId);
    const validCategoryId = await this.repo.ensureValidCategory(dto.categoryId);

    const createData: Prisma.EmployeeCreateInput = {
      employeeId,
      fullName: dto.fullName,
      profilePhoto: dto.profilePhoto || null,
      mobile: dto.mobile,
      alternateMobile: dto.alternateMobile || null,
      email: dto.email || null,
      dateOfBirth: new Date(dto.dateOfBirth),
      gender: dto.gender,
      bloodGroup: dto.bloodGroup || null,
      maritalStatus: dto.maritalStatus || null,
      address: dto.address,
      city: dto.city,
      state: dto.state,
      pincode: dto.pincode,
      emergencyContact: dto.emergencyContact || {},
      joiningDate: new Date(dto.joiningDate),
      department: dto.department,
      designation: dto.designation,
      reportingManager: dto.reportingManager || null,
      employmentType: dto.employmentType,
      salary: new Prisma.Decimal(dto.salary),
      status: dto.status || 'Active',
      branch: { connect: { id: validBranchId } },
      category: { connect: { id: validCategoryId } },
      // HRMS P1 references, beside the text above.
      ...(refs.departmentId ? { departmentRef: { connect: { id: refs.departmentId } } } : {}),
      ...(refs.designationId ? { designationRef: { connect: { id: refs.designationId } } } : {}),
      ...(refs.legalEntityId ? { legalEntity: { connect: { id: refs.legalEntityId } } } : {}),
      ...(refs.reportingManagerId ? { reportingManagerUser: { connect: { id: refs.reportingManagerId } } } : {}),
      workArrangement: dto.staffApplicantId ? 'FIELD' : (dto.workArrangement ?? null),
      // Always set: every employee is a pipeline candidate converted at
      // S5_DEPLOY. Both callers (EmployeeOnboardingService and the direct
      // POST /employees) now require it — a null here would be an employee
      // belonging to no client, which this business does not have.
      ...(dto.staffApplicantId
        ? { staffApplicant: { connect: { id: dto.staffApplicantId } } }
        : {}),
    };

    return this.repo.create(createData);
  }

  async update(id: string, dto: any) {
    const existing = await this.findOne(id);

    let branchConnect = {};
    if (dto.branchId) {
      const validBranchId = await this.repo.ensureValidBranch(dto.branchId);
      branchConnect = { branch: { connect: { id: validBranchId } } };
    }

    let categoryConnect = {};
    if (dto.categoryId) {
      const validCategoryId = await this.repo.ensureValidCategory(dto.categoryId);
      categoryConnect = { category: { connect: { id: validCategoryId } } };
    }

    const updateData: Prisma.EmployeeUpdateInput = {
      ...(dto.profilePhoto !== undefined ? { profilePhoto: dto.profilePhoto } : {}),
      ...(dto.mobile ? { mobile: dto.mobile } : {}),
      ...(dto.alternateMobile !== undefined ? { alternateMobile: dto.alternateMobile } : {}),
      ...(dto.email !== undefined ? { email: dto.email } : {}),
      ...(dto.dateOfBirth ? { dateOfBirth: new Date(dto.dateOfBirth) } : {}),
      ...(dto.gender ? { gender: dto.gender } : {}),
      ...(dto.bloodGroup !== undefined ? { bloodGroup: dto.bloodGroup } : {}),
      ...(dto.maritalStatus !== undefined ? { maritalStatus: dto.maritalStatus } : {}),
      ...(dto.address ? { address: dto.address } : {}),
      ...(dto.city ? { city: dto.city } : {}),
      ...(dto.state ? { state: dto.state } : {}),
      ...(dto.pincode ? { pincode: dto.pincode } : {}),
      ...(dto.emergencyContact ? { emergencyContact: dto.emergencyContact } : {}),
      ...(dto.joiningDate ? { joiningDate: new Date(dto.joiningDate) } : {}),
      ...(dto.department ? { department: dto.department } : {}),
      ...(dto.designation ? { designation: dto.designation } : {}),
      ...(dto.reportingManager !== undefined ? { reportingManager: dto.reportingManager } : {}),
      ...(dto.employmentType ? { employmentType: dto.employmentType } : {}),
      ...(dto.salary !== undefined ? { salary: new Prisma.Decimal(dto.salary) } : {}),
      ...(dto.status ? { status: dto.status } : {}),
      ...branchConnect,
      ...categoryConnect,
    };

    // HRMS P1: the employee ID no longer changes with the name (it was
    // regenerated from the first name, so payslips and filings lost their key).
    if (dto.fullName && dto.fullName.trim() !== existing.fullName.trim()) {
      updateData.fullName = dto.fullName;
    }

    return this.repo.update(id, updateData);
  }

  async toggleStatus(id: string, status: string) {
    await this.findOne(id);
    return this.repo.update(id, { status });
  }

  async processExit(
    id: string,
    dto: {
      channel: 'ONLINE' | 'OFFLINE';
      reason: string;
      exitDate: string;
      notes?: string;
    },
  ) {
    const employee = await this.findOne(id);

    if (LEFT_EMPLOYEE_STATUSES.includes(employee.status)) {
      throw new ConflictException(`Employee has already left (${employee.status})`);
    }
    if (!dto.reason?.trim()) {
      throw new BadRequestException('Resignation / exit reason is required');
    }
    if (!dto.exitDate) {
      throw new BadRequestException('Exit date is required');
    }
    if (!['ONLINE', 'OFFLINE'].includes(dto.channel)) {
      throw new BadRequestException('Channel must be ONLINE or OFFLINE');
    }

    const contact =
      employee.emergencyContact && typeof employee.emergencyContact === 'object'
        ? (employee.emergencyContact as Record<string, unknown>)
        : {};

    // HRMS P1: Exited (was Resigned), with the date, and a job-history row.
    await this.prisma.employeeJobHistory.create({
      data: {
        employeeId: id, field: 'status', oldValue: employee.status, newValue: 'Exited',
        effectiveFrom: new Date(`${String(dto.exitDate).slice(0, 10)}T00:00:00Z`),
        reason: `${dto.channel === 'ONLINE' ? 'Online' : 'Offline'} exit: ${dto.reason.trim()}`, source: 'WEB',
      },
    });
    return this.repo.update(id, {
      status: 'Exited',
      exitDate: new Date(`${String(dto.exitDate).slice(0, 10)}T00:00:00Z`),
      emergencyContact: {
        ...contact,
        exit: {
          channel: dto.channel,
          reason: dto.reason.trim(),
          exitDate: dto.exitDate,
          notes: dto.notes?.trim() || null,
          processedAt: new Date().toISOString(),
        },
      },
    });
  }

  async delete(id: string) {
    return this.repo.softDelete(id);
  }

  async getBranches() {
    return this.repo.getBranches();
  }
}
