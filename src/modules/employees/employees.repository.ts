import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '@prisma/client';

@Injectable()
export class EmployeesRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(params: {
    page?: number;
    limit?: number;
    search?: string;
    branchId?: string;
    categoryId?: string;
    status?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) {
    const page = Number(params.page ?? 1);
    const limit = Number(params.limit ?? 20);
    const skip = (page - 1) * limit;

    const where: Prisma.EmployeeWhereInput = {
      deletedAt: null,
    };

    if (params.search) {
      where.OR = [
        { fullName: { contains: params.search, mode: 'insensitive' } },
        { employeeId: { contains: params.search, mode: 'insensitive' } },
        { mobile: { contains: params.search } },
        { email: { contains: params.search, mode: 'insensitive' } },
        { department: { contains: params.search, mode: 'insensitive' } },
        { designation: { contains: params.search, mode: 'insensitive' } },
      ];
    }

    if (params.branchId) {
      where.branchId = params.branchId;
    }

    if (params.categoryId) {
      where.categoryId = params.categoryId;
    }

    if (params.status) {
      where.status = params.status;
    }

    const sortBy = params.sortBy ?? 'createdAt';
    const sortOrder = params.sortOrder ?? 'desc';
    const orderBy: Prisma.EmployeeOrderByWithRelationInput = {
      [sortBy]: sortOrder,
    };

    const [items, total] = await Promise.all([
      this.prisma.employee.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          category: true,
          branch: true,
          // For the one job title (WP3.12).
          staffApplicant: { select: { series: true } },
        },
      }),
      this.prisma.employee.count({ where }),
    ]);

    return { items, total, page, limit };
  }

  async findById(id: string) {
    return this.prisma.employee.findFirst({
      where: { id, deletedAt: null },
      include: {
        category: true,
        branch: true,
        documents: true,
        // Present only for employees onboarded out of the RM pipeline. Carries
        // the staff code, series and stage the HR profile page shows.
        staffApplicant: {
          select: {
            id: true,
            staffCode: true,
            series: true,
            languageTier: true,
            pipelineStage: true,
            pvStatus: true,
            currentScenarioCode: true,
            assignedRmId: true,
          },
        },
      },
    });
  }

  async findByEmployeeId(employeeId: string) {
    return this.prisma.employee.findFirst({
      where: { employeeId, deletedAt: null },
    });
  }

  async findExistingIdsStartingWith(prefix: string, excludeId?: string) {
    // Find all employee IDs that start with the prefix (case-insensitive)
    // Exclude the employee being updated (if any) so they don't collide with themselves
    const employees = await this.prisma.employee.findMany({
      where: {
        employeeId: {
          startsWith: prefix,
          mode: 'insensitive',
        },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { employeeId: true },
    });
    return employees.map((e) => e.employeeId);
  }

  async create(data: Prisma.EmployeeCreateInput) {
    const emp = await this.prisma.employee.create({
      data,
      include: {
        category: true,
        branch: true,
      },
    });
    return emp;
  }

  async update(id: string, data: Prisma.EmployeeUpdateInput) {
    const emp = await this.prisma.employee.update({
      where: { id },
      data,
      include: {
        category: true,
        branch: true,
      },
    });
    return emp;
  }

  async softDelete(id: string) {
    return this.prisma.employee.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        status: 'Inactive',
      },
    });
  }

  async getBranches() {
    return this.prisma.branch.findMany({
      orderBy: { name: 'asc' },
    });
  }

  async ensureValidBranch(branchId?: string): Promise<string> {
    if (branchId) {
      const b = await this.prisma.branch.findUnique({ where: { id: branchId } });
      if (b) return b.id;
    }
    const first = await this.prisma.branch.findFirst();
    if (first) return first.id;
    const created = await this.prisma.branch.create({
      data: {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Corporate HQ',
        city: 'New Delhi',
        state: 'Delhi',
      },
    });
    return created.id;
  }

  async ensureValidCategory(categoryId?: string): Promise<string> {
    if (categoryId) {
      const c = await this.prisma.employeeCategory.findUnique({ where: { id: categoryId } });
      if (c) return c.id;
    }
    const first = await this.prisma.employeeCategory.findFirst();
    if (first) return first.id;
    const created = await this.prisma.employeeCategory.create({
      data: {
        name: 'Operations',
      },
    });
    return created.id;
  }
}
