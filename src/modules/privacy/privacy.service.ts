import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';

/**
 * Account deletion (QA R42, WP1.12, decision D10; Play Store requirement).
 *
 * A staff member or family asks for deletion from the app (signed in), or from
 * the website's /delete-account form (phone + OTP). The office (Admin / HR) sees
 * the queue and completes or rejects each request.
 *
 * Completing removes the personal profile and keeps the records the law needs:
 *   removed  login (phone, email, password, sessions, phone push), contact
 *            details, home address and location, Aadhaar number, emergency
 *            contact, uploaded document links
 *   kept     name and staff code on salary, attendance and invoice records;
 *            date of birth for statutory filings; GST/PAN on invoices
 * The person can no longer sign in to the old account. The number is freed, so a
 * later sign-up with it starts a brand-new account.
 */

const APP_ROLES = ['CLIENT', 'STAFF'];
const ACTIVE_PLACEMENT = ['TRIAL', 'CONFIRMED'];
const OPEN = 'PENDING';

type Actor = { id: string; role: string };

@Injectable()
export class PrivacyService {
  private readonly logger = new Logger(PrivacyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  private view(r: Prisma.AccountDeletionRequestGetPayload<object> | null) {
    if (!r) return null;
    return {
      id: r.id,
      status: r.status,
      role: r.role,
      phone: r.phone,
      full_name: r.fullName,
      reason: r.reason,
      source: r.source,
      requested_at: r.createdAt,
      decided_at: r.decidedAt,
      decision_note: r.decisionNote,
      summary: r.summary,
    };
  }

  // ── the person ────────────────────────────────────────────────────────────

  async mine(user: Actor) {
    const r = await this.prisma.accountDeletionRequest.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    return { request: this.view(r) };
  }

  /** From the app. One open request at a time: asking again returns the open one. */
  async request(user: Actor, body: { reason?: unknown }) {
    if (!APP_ROLES.includes(user.role)) throw new BadRequestException('Office accounts are closed by an administrator, not from the app.');
    const u = await this.prisma.user.findUnique({ where: { id: user.id }, select: { id: true, role: true, phone: true, fullName: true } });
    if (!u) throw new NotFoundException('Account not found.');
    return { request: this.view(await this.open(u, this.reason(body.reason), 'APP')) };
  }

  /** The person changed their mind before the office acted. */
  async cancel(user: Actor) {
    const r = await this.prisma.accountDeletionRequest.updateMany({
      where: { userId: user.id, status: OPEN },
      data: { status: 'CANCELLED', decidedAt: new Date(), decisionNote: 'Cancelled by the account holder' },
    });
    if (!r.count) throw new NotFoundException('There is no open deletion request.');
    return this.mine(user);
  }

  /**
   * From the website form: the OTP proves the number. The answer is the same
   * whether or not the number has an account, so the form cannot be used to
   * find out who is a HomeGenny customer.
   */
  async publicRequest(body: { phone?: unknown; otp?: unknown; reason?: unknown }) {
    const phone = this.auth.consumeLoginOtp(String(body.phone ?? ''), String(body.otp ?? ''));
    const u = await this.prisma.user.findFirst({
      where: { phone: { in: [phone, `+91${phone}`, `91${phone}`] } },
      select: { id: true, role: true, phone: true, fullName: true, isActive: true },
    });
    if (u && u.isActive && APP_ROLES.includes(u.role)) await this.open(u, this.reason(body.reason), 'WEB');
    return {
      received: true,
      message: 'If this number has a HomeGenny account, the request has been received. Our team will contact you on this number within 7 working days.',
    };
  }

  private reason(raw: unknown) {
    const r = String(raw ?? '').trim();
    return r ? r.slice(0, 1000) : null;
  }

  private async open(u: { id: string; role: string; phone: string; fullName: string }, reason: string | null, source: 'APP' | 'WEB') {
    const existing = await this.prisma.accountDeletionRequest.findFirst({ where: { userId: u.id, status: OPEN } });
    if (existing) return existing;
    const created = await this.prisma.accountDeletionRequest.create({
      data: { userId: u.id, role: u.role, phone: u.phone, fullName: u.fullName, reason, source },
    });
    // Admin and HR see notifications with no user (NotificationsService.audience).
    await this.prisma.notification
      .create({
        data: {
          userId: null,
          channel: 'IN_APP',
          title: 'Account deletion request',
          body: `${u.fullName || u.phone} (${u.role === 'STAFF' ? 'staff' : 'family'}) asked to delete their account.`,
          template: 'ACCOUNT_DELETION_REQUESTED',
          payload: { request_id: created.id },
          status: 'SENT',
          sentAt: new Date(),
        },
      })
      .catch((e) => this.logger.warn(`deletion notice: ${(e as Error).message}`));
    return created;
  }

  // ── the office ────────────────────────────────────────────────────────────

  async list(status?: string) {
    const st = String(status ?? '').toUpperCase();
    const rows = await this.prisma.accountDeletionRequest.findMany({
      where: st && st !== 'ALL' ? { status: st } : {},
      orderBy: [{ createdAt: 'desc' }],
      take: 200,
    });
    const counts = await this.prisma.accountDeletionRequest.groupBy({ by: ['status'], _count: { _all: true } });
    return {
      requests: rows.map((r) => this.view(r)),
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
    };
  }

  async reject(id: string, actor: Actor, body: { note?: unknown }) {
    const note = String(body.note ?? '').trim();
    if (note.length < 5) throw new BadRequestException('Write the reason for rejecting (at least 5 characters); the person is told.');
    const r = await this.prisma.accountDeletionRequest.updateMany({
      where: { id, status: OPEN },
      data: { status: 'REJECTED', decidedBy: actor.id, decidedAt: new Date(), decisionNote: note.slice(0, 1000) },
    });
    if (!r.count) throw new ConflictException('This request is not open any more.');
    const req = await this.prisma.accountDeletionRequest.findUnique({ where: { id } });
    if (req?.userId) {
      await this.prisma.notification
        .create({
          data: {
            userId: req.userId, channel: 'IN_APP', title: 'Account deletion request', body: `Your request could not be completed: ${note}`,
            template: 'ACCOUNT_DELETION_REJECTED', payload: { request_id: id }, status: 'SENT', sentAt: new Date(),
          },
        })
        .catch(() => undefined);
    }
    return { request: this.view(req) };
  }

  /** Removes the personal profile and keeps the legal records (D10). */
  async complete(id: string, actor: Actor, body: { note?: unknown }) {
    const req = await this.prisma.accountDeletionRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found.');
    if (req.status !== OPEN) throw new ConflictException('This request is not open any more.');
    if (!req.userId) throw new BadRequestException('This request has no account linked to it.');
    const userId = req.userId;

    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId }, select: { id: true } });
    const customer = await this.prisma.financeCustomer.findFirst({ where: { userId }, select: { id: true } });
    const active = await this.prisma.placement.count({
      where: {
        status: { in: ACTIVE_PLACEMENT as never },
        OR: [...(staff ? [{ staffId: staff.id }] : []), ...(customer ? [{ clientId: customer.id }] : [])],
      },
    });
    if ((staff || customer) && active) {
      throw new ConflictException(`This person still has ${active} active placement(s). End them first, then complete the deletion.`);
    }

    const now = new Date();
    const tomb = `del_${userId.replace(/-/g, '').slice(0, 12)}`;
    const mark = { deleted: { at: now.toISOString(), request_id: id, by: actor.id } };
    const summary = await this.prisma.$transaction(async (tx) => {
      const done: string[] = [];
      await tx.$executeRaw`
        UPDATE users SET is_active = false, phone = ${tomb}, email = NULL, password_hash = NULL,
               refresh_token_hash = NULL, active_session_id = NULL,
               metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(mark)}::jsonb, updated_at = now()
         WHERE id = ${userId}::uuid`;
      done.push('login: phone, email and password removed; account switched off');
      const s = await tx.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
      done.push(`${s.count} signed-in session(s) ended`);
      const d = await tx.deviceToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
      done.push(`${d.count} phone(s) removed from push`);
      if (staff) {
        await tx.$executeRaw`
          UPDATE staff_applicants SET mobile = ${tomb}, email = NULL, aadhaar_number = NULL, address = NULL,
                 emergency_contact_name = NULL, emergency_contact_mobile = NULL, verified_docs = '{}'::jsonb,
                 metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(mark)}::jsonb, updated_at = now()
           WHERE id = ${staff.id}::uuid`;
        done.push('staff profile: mobile, email, Aadhaar number, address, emergency contact and document links removed');
      }
      if (customer) {
        await tx.$executeRaw`
          UPDATE finance_customers SET address = NULL, pincode = NULL, lat = NULL, lng = NULL, status = 'INACTIVE',
                 metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(mark)}::jsonb, updated_at = now()
           WHERE id = ${customer.id}::uuid`;
        done.push('family profile: home address and location removed; customer closed');
      }
      const kept = ['name and staff code on salary, attendance and invoice records', 'date of birth for statutory filings', 'GST / PAN on invoices'];
      const out = { removed: done, kept, note: String(body.note ?? '').trim().slice(0, 1000) || null };
      await tx.accountDeletionRequest.update({
        where: { id },
        data: { status: 'COMPLETED', decidedBy: actor.id, decidedAt: now, decisionNote: out.note, summary: out as Prisma.InputJsonValue },
      });
      return out;
    });
    this.logger.log(`account deletion ${id} completed by ${actor.id}`);
    return { request: this.view(await this.prisma.accountDeletionRequest.findUnique({ where: { id } })), summary };
  }
}
