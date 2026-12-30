import { Injectable, Logger, ConflictException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { hashPassword } from '../../common/utils/password.util';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Temporary default password assigned whenever a creator (Finance/HR/Admin)
 * doesn't supply one explicitly. Accounts created this way are flagged
 * `mustChangePassword` so the app can force a change after first login.
 */
export const DEFAULT_PASSWORD = 'HomeGenny@2024';

interface CreateUserRowParams {
  phone: string;
  fullName: string;
  email?: string | null;
  role: 'CLIENT' | 'STAFF' | 'RM' | 'EMPLOYEE';
  branchId?: string | null;
  password?: string | null;
  /**
   * Signs in with a mobile OTP and has no password. Gets an unguessable random
   * one so the account is never on DEFAULT_PASSWORD, and is not asked to
   * change it (there is nothing to change).
   */
  otpOnly?: boolean;
}

/**
 * Central place for "creating a person also creates a login". Every business
 * flow that onboards a Client, Staff member, or RM (Finance, HR, Admin) links
 * into here (after creating its own business record) so the resulting
 * account always follows the same default-password / mustChangePassword
 * rule. Deliberately has no dependency on FinanceCustomerService/
 * EmployeesService — those live in modules AuthModule already imports, and
 * this service is imported back by them, so it stays a leaf (Prisma-only)
 * to avoid a module import cycle.
 */
@Injectable()
export class UserProvisioningService {
  private readonly logger = new Logger(UserProvisioningService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Checks phone (and email, if given) aren't already taken by another login.
   * Callers should run this BEFORE creating the business record (finance
   * customer / employee / staff applicant) so a conflict never leaves an
   * orphaned business row with no linked login — surfaces a clean 409 instead.
   */
  async assertPhoneAvailable(phone: string, email?: string | null): Promise<void> {
    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ phone }, ...(email ? [{ email }] : [])] },
      select: { id: true, phone: true, email: true },
    });
    if (existing) {
      const field = existing.phone === phone ? 'phone' : 'email';
      throw new ConflictException(`An account with this ${field} already exists`);
    }
  }

  /** Creates the `users` row only. Callers link it to a business record afterward. */
  async createUserRow(params: CreateUserRowParams) {
    const otpOnly = !params.password && params.otpOnly === true;
    const usedDefaultPassword = !params.password && !otpOnly;
    const passwordHash = await hashPassword(
      params.password || (otpOnly ? randomBytes(32).toString('base64url') : DEFAULT_PASSWORD),
    );
    return this.prisma.user.create({
      data: {
        role: params.role,
        fullName: params.fullName,
        phone: params.phone,
        email: params.email ?? null,
        branchId: params.branchId ?? null,
        passwordHash,
        isActive: true,
        metadata: { mustChangePassword: usedDefaultPassword, ...(otpOnly ? { otp_only: true } : {}) },
      },
    });
  }

  /**
   * Links a login-capable CLIENT user to an already-created finance_customers
   * row. If no phone is supplied there's nothing unique to log in with, so
   * this is a no-op (caller keeps the customer, just without a login).
   */
  async linkClientAccount(params: {
    financeCustomerId: string;
    fullName: string;
    phone?: string;
    email?: string;
    password?: string;
    otpOnly?: boolean;
  }) {
    if (!params.phone) {
      this.logger.warn(
        `[PROVISION] finance_customers ${params.financeCustomerId} has no phone — no login account provisioned.`,
      );
      return null;
    }
    const user = await this.createUserRow({
      phone: params.phone,
      fullName: params.fullName,
      email: params.email,
      role: 'CLIENT',
      password: params.password,
      otpOnly: params.otpOnly,
    });
    try {
      await this.prisma.financeCustomer.update({
        where: { id: params.financeCustomerId },
        data: { userId: user.id },
      });
    } catch (err) {
      await this.prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw err;
    }
    return user;
  }

  /**
   * Links a login-capable STAFF user to an already-created `employees` row,
   * and to its originating `staff_applicants` pipeline row when the caller
   * names one.
   *
   * This used to find the pipeline row by `findFirst({ where: { mobile } })`.
   * Phone numbers are not unique in `staff_applicants` (families share
   * handsets, and numbers get recycled between candidates), so that lookup
   * could stamp this employee's login onto a completely different candidate —
   * and from there onto their attendance and payroll. The link is now explicit:
   * EmployeeOnboardingService passes the id it just converted, and a direct HR
   * hire passes nothing and links to nothing.
   */
  async linkStaffAccount(params: {
    employeeId: string;
    staffApplicantId?: string | null;
    mobile: string;
    fullName: string;
    email?: string;
    branchId?: string | null;
    password?: string;
  }) {
    const user = await this.createUserRow({
      phone: params.mobile,
      fullName: params.fullName,
      email: params.email,
      role: 'STAFF',
      branchId: params.branchId,
      password: params.password,
    });
    try {
      await this.prisma.employee.update({
        where: { id: params.employeeId },
        data: { userId: user.id },
      });
      if (params.staffApplicantId) {
        await this.prisma.staffApplicant.update({
          where: { id: params.staffApplicantId },
          data: { userId: user.id },
        });
      }
    } catch (err) {
      await this.prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw err;
    }
    return user;
  }

  /**
   * Links a login-capable STAFF user to an already-created lightweight
   * `staff_applicants` row (Admin's quick-add path — no payroll-grade
   * `employees` record, since that form doesn't collect the full HR data).
   */
  /**
   * HRMS P1: the login for an office employee. A person who already has an
   * account on this number (an RM, an accountant who is also an employee) is
   * linked to it and keeps their role; ESS access comes from having an
   * employee row. Otherwise a new EMPLOYEE account is made that signs in to
   * the app by OTP (no password is set).
   */
  async linkEmployeeAccount(params: { employeeId: string; mobile: string; fullName: string; email?: string | null; branchId?: string | null }) {
    const existing = await this.prisma.user.findFirst({ where: { phone: params.mobile }, select: { id: true, role: true } });
    if (existing) {
      if (existing.role === 'CLIENT') {
        throw new ConflictException('This mobile number belongs to a client account and cannot be used for an employee.');
      }
      const other = await this.prisma.employee.findFirst({ where: { userId: existing.id, NOT: { id: params.employeeId } }, select: { employeeId: true } });
      if (other) throw new ConflictException(`This mobile number already belongs to employee ${other.employeeId}.`);
      await this.prisma.employee.update({ where: { id: params.employeeId }, data: { userId: existing.id } });
      return { id: existing.id, role: existing.role, linked_existing: true };
    }
    const user = await this.createUserRow({
      phone: params.mobile, fullName: params.fullName, email: params.email ?? null,
      role: 'EMPLOYEE', branchId: params.branchId, otpOnly: true,
    });
    try {
      await this.prisma.employee.update({ where: { id: params.employeeId }, data: { userId: user.id } });
    } catch (err) {
      await this.prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw err;
    }
    return { id: user.id, role: user.role, linked_existing: false };
  }

  async linkLightweightStaffAccount(params: {
    staffApplicantId: string;
    phone: string;
    fullName: string;
    email?: string;
    branchId?: string | null;
    password?: string;
    otpOnly?: boolean;
  }) {
    const user = await this.createUserRow({
      phone: params.phone,
      fullName: params.fullName,
      email: params.email,
      role: 'STAFF',
      branchId: params.branchId,
      password: params.password,
      otpOnly: params.otpOnly,
    });
    try {
      await this.prisma.staffApplicant.update({
        where: { id: params.staffApplicantId },
        data: { userId: user.id },
      });
    } catch (err) {
      await this.prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw err;
    }
    return user;
  }

  /** RM has no dedicated profile table — just a bare login-capable users row. */
  async provisionRmAccount(params: {
    fullName: string;
    phone: string;
    email?: string;
    branchId?: string | null;
    password?: string;
  }) {
    return this.createUserRow({
      phone: params.phone,
      fullName: params.fullName,
      email: params.email,
      role: 'RM',
      branchId: params.branchId,
      password: params.password,
    });
  }
}
