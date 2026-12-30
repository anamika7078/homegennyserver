import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma, UserRole as DbRole } from '@prisma/client';
import { AnyAuthenticatedRole, Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ALL_ROLES, APP_LOGIN_ROLES, SecurityPolicyService, TWO_FA_ELIGIBLE_ROLES } from './security-policy.service';
import { SENSITIVE_CATEGORIES } from './sensitive-data';

type Actor = { user: { id: string; role: string } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const page = (p?: string) => Math.max(1, parseInt(p ?? '1', 10) || 1);
const limitOf = (l?: string, max = 100) => Math.min(max, Math.max(1, parseInt(l ?? '50', 10) || 50));
function dateOf(v: string | undefined, name: string): Date | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${name} must be a date (YYYY-MM-DD).`);
  // A bare date as "to" means the whole of that day.
  if (name === 'to' && /^\d{4}-\d{2}-\d{2}$/.test(v)) d.setUTCHours(23, 59, 59, 999);
  return d;
}

/**
 * HRMS P0: Admin → Security (policy), Admin → Login History, and Reset 2FA.
 * Every change is audited.
 */
@ApiTags('Security')
@ApiBearerAuth()
@Controller({ path: 'security', version: '1' })
export class SecurityController {
  constructor(
    private readonly policy: SecurityPolicyService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('policy')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Current security policy, plus the role lists the Admin screen offers' })
  async getPolicy() {
    return {
      policy: await this.policy.get(),
      roles: ALL_ROLES,
      two_fa_eligible_roles: TWO_FA_ELIGIBLE_ROLES,
      sensitive_categories: SENSITIVE_CATEGORIES,
      locked: { always_2fa: ['ADMIN'], always_short_session: ['ADMIN'], always_full_access: ['ADMIN'] },
      // Shown on the screen: these roles sign in to the mobile app, which has
      // no authenticator step yet, so they cannot be made to use 2FA.
      app_roles: APP_LOGIN_ROLES,
    };
  }

  @Put('policy')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Change the security policy (partial). Logged as SECURITY_POLICY_CHANGE with old and new values.',
    description:
      'Body: any of mandatory_2fa_roles, short_session_roles, short_session_hours, sensitive_full_access, plus a reason. ' +
      'ADMIN always stays in the 2FA and short-session lists and always has full access. STAFF, CLIENT and RM cannot be made to use 2FA ' +
      '(they sign in to the mobile app, which has no authenticator step yet). Roles added to the 2FA list are shown a QR code at their next web login.',
  })
  async putPolicy(@Request() req: Actor, @Body() body: Record<string, unknown>) {
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 5) throw new BadRequestException('Write a reason for this change (at least 5 characters).');
    return { policy: await this.policy.update(req.user, body ?? {}, reason) };
  }

  @Get('policy/history')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Every change to the security policy, newest first' })
  policyHistory(@Query('page') p?: string, @Query('limit') l?: string) {
    return this.audit.findMany({ event: 'SECURITY_POLICY_CHANGE', page: page(p), limit: limitOf(l) });
  }

  @Get('login-history')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'All sign-ins and failed sign-in attempts, newest first, with filters' })
  async loginHistory(
    @Query('userId') userId?: string,
    @Query('role') role?: string,
    @Query('success') success?: string,
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') p?: string,
    @Query('limit') l?: string,
  ) {
    const where: Prisma.LoginAuditWhereInput = {};
    if (userId) {
      if (!UUID.test(userId)) throw new BadRequestException('userId must be a UUID.');
      where.userId = userId;
    }
    if (success === 'true' || success === 'false') where.success = success === 'true';
    const fromD = dateOf(from, 'from');
    const toD = dateOf(to, 'to');
    if (fromD || toD) where.createdAt = { ...(fromD ? { gte: fromD } : {}), ...(toD ? { lte: toD } : {}) };

    // login_audits has no relation to users in the schema, so filter users first.
    if (role || q?.trim()) {
      const r = role?.toUpperCase();
      if (r && !ALL_ROLES.includes(r as DbRole)) throw new BadRequestException(`Unknown role ${role}.`);
      const text = q?.trim();
      const users = await this.prisma.user.findMany({
        where: {
          ...(r ? { role: r as DbRole } : {}),
          ...(text
            ? { OR: [{ fullName: { contains: text, mode: 'insensitive' } }, { phone: { contains: text } }, { email: { contains: text, mode: 'insensitive' } }] }
            : {}),
        },
        select: { id: true },
        take: 2000,
      });
      const ids = users.map((u) => u.id);
      where.userId = userId ? (ids.includes(userId) ? userId : '00000000-0000-0000-0000-000000000000') : { in: ids };
    }

    const pg = page(p);
    const lim = limitOf(l);
    const [rows, total] = await Promise.all([
      this.prisma.loginAudit.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (pg - 1) * lim, take: lim }),
      this.prisma.loginAudit.count({ where }),
    ]);
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
      select: { id: true, fullName: true, phone: true, role: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      items: rows.map((r) => {
        const u = byId.get(r.userId);
        return {
          id: r.id,
          at: r.createdAt,
          success: r.success,
          fail_reason: r.failReason,
          ip_address: r.ipAddress,
          user_agent: r.userAgent,
          device_id: r.deviceId,
          user: { id: r.userId, full_name: u?.fullName ?? null, phone: u?.phone ?? null, role: u?.role ?? null },
        };
      }),
      total,
      page: pg,
      limit: lim,
    };
  }

  @Get('my-login-history')
  @AnyAuthenticatedRole()
  @ApiOperation({ summary: 'My own last sign-ins and failed attempts (web and app)' })
  async myLoginHistory(@Request() req: Actor, @Query('limit') l?: string) {
    const rows = await this.prisma.loginAudit.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      take: limitOf(l ?? '20', 50),
    });
    return {
      items: rows.map((r) => ({
        id: r.id,
        at: r.createdAt,
        success: r.success,
        fail_reason: r.failReason,
        ip_address: r.ipAddress,
        user_agent: r.userAgent,
        device_id: r.deviceId,
      })),
    };
  }

  @Post('users/:id/reset-2fa')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: "Clear a user's authenticator (lost or new phone). They set it up again at their next web login.",
    description: 'Requires a reason. Logged as TWO_FA_RESET. Does not sign the user out.',
  })
  async reset2fa(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: { reason?: string }) {
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 5) throw new BadRequestException('Write a reason for the reset (at least 5 characters).');
    const user = await this.prisma.user.findUnique({ where: { id }, select: { id: true, metadata: true, role: true } });
    if (!user) throw new NotFoundException('User not found');
    const meta = { ...((user.metadata as Record<string, unknown> | null) ?? {}) };
    const had = meta.totp_enabled === true || typeof meta.totp_secret === 'string';
    delete meta.totp_secret;
    delete meta.totp_enabled;
    await this.prisma.user.update({ where: { id }, data: { metadata: meta as Prisma.InputJsonValue } });
    await this.audit.log({
      actorId: req.user.id,
      event: 'TWO_FA_RESET',
      entityType: 'users',
      entityId: id,
      before: { two_factor_enabled: had },
      after: { two_factor_enabled: false },
      metadata: { reason, source: 'WEB', target_role: user.role },
    });
    return { success: true, had_two_factor: had };
  }
}
