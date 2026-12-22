import {
  Controller, Get, Post, Patch, Param, Query, Body, Res, UseInterceptors, Req,
  UploadedFiles, BadRequestException, ForbiddenException,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiBody, ApiConsumes, ApiQuery } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { IncidentsService, MAX_COMPLAINT_PHOTOS, MAX_COMPLAINT_PHOTO_BYTES } from '../incidents/incidents.service';
import { AttendanceApprovalService } from '../attendance-approval/attendance-approval.service';
import { TrackingService } from '../tracking/tracking.service';
import { sendStoredFile } from '../../common/storage/send-file.util';
import { FinanceInvoiceService } from '../finance/invoice/invoice.service';
import { FinanceCustomerService } from '../finance/customer/customer.service';
import { parseClientProfileBody } from '../../common/utils/client-profile.util';
import { activeServiceableCities } from '../staff/staff-profile.rules';
import { CLIENT_VISIBLE_INVOICE_STATUSES } from '../../common/finance/invoice-status';
import { buildServiceLines, periodRange } from '../../common/finance/service-lines.util';

// ⚠️ IncidentType enum currently only has 6 values (CLIENT_COMPLAINT, STAFF_MISCONDUCT,
// SAFETY_ISSUE, ATTENDANCE_FRAUD, DRIVING_VIOLATION, LATE_EXIT) — a migration to add
// SCOPE_VIOLATION/ABSENTEEISM/CONDUCT/PROPERTY_DAMAGE/INVOICE_DISPUTE (matching the
// spec's client-complaint categories) is prepared at
// prisma/migrations/20260813000000_extend_incident_type/migration.sql but NOT applied
// yet — this DB user isn't the owner of the incident_type Postgres enum, needs a
// superuser/owner credential to run `ALTER TYPE incident_type ADD VALUE ...`. Until
// then, only the existing 6 values are accepted here.
const CLIENT_INCIDENT_TYPES = [
  'CLIENT_COMPLAINT', 'STAFF_MISCONDUCT', 'SAFETY_ISSUE', 'ATTENDANCE_FRAUD', 'DRIVING_VIOLATION', 'LATE_EXIT',
] as const;

@ApiTags('Client Mobile App', 'Mobile App Client APIs')
@ApiBearerAuth()
@Roles(UserRole.CLIENT, UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'client', version: '1' })
export class ClientMobileController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly incidents: IncidentsService,
    // The same renderer Finance uses, so the client downloads the very
    // document the office sees rather than a second version of it.
    private readonly financeInvoices: FinanceInvoiceService,
    private readonly tracking: TrackingService,
    private readonly customers: FinanceCustomerService,
    private readonly attendanceApproval: AttendanceApprovalService,
  ) {}

  private async resolveCustomer(userId: string) {
    return this.prisma.financeCustomer.findFirst({ where: { userId } });
  }

  @Get('profile')
  @ApiOperation({
    summary: "Client's own profile — matches the Flutter app's already-wired GET /client/profile call",
    description:
      '⚠️ payment_method/account_last4/upi_id have no backing schema anywhere in the DB — always null. ' +
      'Everything else (name/email/phone/address/city/pincode) is real FinanceCustomer data.',
  })
  async getProfile(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    const user = await this.prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true, phone: true } });
    const missing = customer
      ? FinanceCustomerService.missingProfileFields({
          customer_name: customer.customerName, address: customer.address, city: customer.city,
          pincode: customer.pincode, metadata: customer.metadata,
        })
      : ['name', 'address', 'city', 'pincode'];
    const meta = (customer?.metadata ?? {}) as Record<string, unknown>;
    return {
      // A mobile-only sign-up has a placeholder customer name until they give theirs.
      name: missing.includes('name') ? null : customer?.customerName ?? null,
      email: user?.email ?? null,
      phone: user?.phone ?? req.user.phone,
      address: customer?.address ?? null,
      city: customer?.city ?? null,
      state: customer?.state ?? null,
      pincode: customer?.pincode ?? null,
      lat: customer?.lat != null ? Number(customer.lat) : null,
      lng: customer?.lng != null ? Number(customer.lng) : null,
      pan_card: customer?.panCard ?? null,
      gstn: customer?.gstn ?? null,
      self_registered: meta.self_registered === true,
      /** false → ask for profile_missing before (or with) the first staff request. */
      profile_complete: missing.length === 0,
      profile_missing: missing,
      payment_method: null,
      account_last4: null,
      upi_id: null,
    };
  }

  @Patch('profile')
  @Roles(UserRole.CLIENT)
  @ApiOperation({
    summary: "Fill in or change the client's own profile",
    description:
      'All fields optional; only those sent change. A client who signed up with a mobile number only needs ' +
      "`full_name` and `address` before their first staff request (or can send them in that request's " +
      '`profile` block instead). PAN/GSTN are optional here — the RM or Finance usually collects them. ' +
      'Returns the same shape as GET /client/profile.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        full_name: { type: 'string', example: 'Anita Sharma' },
        email: { type: 'string', example: 'anita@example.com' },
        address: { type: 'string', example: 'B-12, Sector 44, Noida' },
        city: { type: 'string', example: 'Noida' },
        state: { type: 'string', example: 'Uttar Pradesh' },
        pincode: { type: 'string', example: '201301' },
        lat: { type: 'number' },
        lng: { type: 'number' },
        pan_card: { type: 'string', example: 'ABCDE1234F' },
        gstn: { type: 'string' },
      },
    },
  })
  async updateProfile(@Req() req: any, @Body() body: Record<string, unknown>) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new ForbiddenException('No customer account is linked to this login.');
    const p = parseClientProfileBody(body ?? {}, await activeServiceableCities(this.prisma));
    if (p.email !== undefined) {
      const taken = await this.prisma.user.findFirst({ where: { email: p.email, NOT: { id: req.user.id } }, select: { id: true } });
      if (taken) throw new BadRequestException('Another account already uses this email.');
    }
    await this.customers.completeProfile(customer.id, {
      name: p.name, address: p.address, city: p.city, state: p.state, pincode: p.pincode, pan_card: p.pan_card, gstn: p.gstn,
    });
    if (p.lat !== undefined) {
      await this.prisma.financeCustomer.update({ where: { id: customer.id }, data: { lat: p.lat, lng: p.lng } });
    }
    if (p.name !== undefined || p.email !== undefined) {
      await this.prisma.user.update({
        where: { id: req.user.id },
        data: { ...(p.name !== undefined ? { fullName: p.name } : {}), ...(p.email !== undefined ? { email: p.email } : {}) },
      });
    }
    return this.getProfile(req);
  }

  /**
   * The client's current engagement. A live placement wins over a closed one —
   * this used to take the most recent row of any status, so a client with an
   * ended placement and a current one could have a complaint filed against the
   * staff member who already left.
   */
  private async resolveActivePlacement(customerId: string) {
    return (
      (await this.prisma.placement.findFirst({
        where: { clientId: customerId, status: { in: ['TRIAL', 'CONFIRMED'] } },
        orderBy: { createdAt: 'desc' },
      })) ??
      (await this.prisma.placement.findFirst({
        where: { clientId: customerId },
        orderBy: { createdAt: 'desc' },
      }))
    );
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Client overview of attendance, active staff & pending payments' })
  async getDashboard(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) {
      return { customerName: req.user.fullName, activePlacementsCount: 0, todayAttendanceStatus: null, pendingInvoicesCount: 0, totalUnpaidAmount: 0 };
    }

    // 'PENDING' stopped being a status when the invoice state machine went in
    // (F-12) and this query was never updated, so it matched nothing: the
    // client's dashboard showed "0 invoices, ₹0 outstanding" however much they
    // owed. Unpaid means sent and not yet settled — PAID is done and
    // CREDIT_NOTE has been reversed.
    const [placementsCount, unpaidInvoices, placement] = await Promise.all([
      this.prisma.placement.count({ where: { clientId: customer.id, status: 'CONFIRMED' } }),
      this.prisma.invoice.findMany({
        where: {
          clientId: customer.id,
          status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] },
        },
      }),
      this.resolveActivePlacement(customer.id),
    ]);

    const paidRows = unpaidInvoices.length
      ? await this.prisma.$queryRaw<{ invoice_id: string; paid: string }[]>`
          SELECT invoice_id, COALESCE(SUM(amount), 0)::text AS paid FROM invoice_payments
           WHERE status = 'SUCCESS' AND invoice_id = ANY(${unpaidInvoices.map((i) => i.id)}::uuid[])
           GROUP BY invoice_id`
      : [];
    const paidByInvoice = new Map(paidRows.map((r) => [r.invoice_id, Number(r.paid)]));

    let todayAttendanceStatus: string | null = null;
    if (placement) {
      // Counts a live-in stay or night shift that began before midnight.
      todayAttendanceStatus = await this.tracking.dutyStatus(placement.staffId, placement.id);
    }

    return {
      customerName: customer.customerName,
      activePlacementsCount: placementsCount,
      todayAttendanceStatus,
      pendingInvoicesCount: unpaidInvoices.length,
      // What is still owed: each invoice's total less its credit notes and the
      // payments received. It used to add up whole totals, so a part-paid or
      // credited invoice was counted in full.
      totalUnpaidAmount: Math.round(
        unpaidInvoices.reduce(
          (sum, i) => sum + Math.max(0, Number(i.totalAmount) - Number(i.creditedAmount ?? 0) - (paidByInvoice.get(i.id) ?? 0)),
          0,
        ) * 100,
      ) / 100,
    };
  }

  @Get('assigned-staff')
  @ApiOperation({ summary: 'List of staff deployed at client household' })
  async getAssignedStaff(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) return { assignedStaff: [] };

    const placements = await this.prisma.placement.findMany({
      where: { clientId: customer.id, status: { in: ['TRIAL', 'CONFIRMED'] } },
      orderBy: { createdAt: 'desc' },
    });
    const staffIds = placements.map((p) => p.staffId);
    const staffRows = await this.prisma.staffApplicant.findMany({ where: { id: { in: staffIds } } });
    const staffById = new Map(staffRows.map((s) => [s.id, s]));

    return {
      assignedStaff: placements.map((p) => {
        const s = staffById.get(p.staffId);
        const series = s?.series ?? null;
        return {
          // Daily care (care plan, menu, instructions) is addressed by placement.
          placementId: p.id,
          features: {
            care_plan: series === 'SKILLED_CARE' || series === 'UNSKILLED_CARE',
            menu: series === 'COOK',
            instructions: true,
          },
          staffId: p.staffId,
          staffCode: s?.staffCode ?? null,
          fullName: s?.fullName ?? null,
          series,
          deploymentDate: p.trialStartDate?.toISOString() ?? p.createdAt.toISOString(),
          status: p.status === 'CONFIRMED' ? 'ACTIVE_DEPLOYED' : 'ON_TRIAL',
        };
      }),
    };
  }

  @Get('staff/:id/profile')
  @ApiOperation({
    summary: 'Who is working in my home — full profile',
    description:
      'Only staff placed at this home (now or before); 403 otherwise. Photo (photo_url, load with the token), ' +
      'name, phone, age, gender, language tier, city/hometown, experience, emergency contact name, verification ' +
      'badges, the placement and the RM. Never Aadhaar, address, bank or documents.',
  })
  getStaffDetail(@Param('id') id: string, @Req() req: any) {
    return this.tracking.profileForClient(req.user, id);
  }

  @Get('staff/:id/photo')
  @ApiOperation({ summary: "The staff member's photo (image stream). 404 when none is on file — show initials." })
  async getStaffPhoto(@Param('id') id: string, @Req() req: any, @Res() res: Response) {
    const { stream, mimeType, originalName } = await this.tracking.photoForClient(req.user, id);
    sendStoredFile(res, stream, mimeType, 'inline', originalName);
  }

  @Get('staff/:id/location')
  @ApiOperation({
    summary: 'Where the staff member is now (map)',
    description:
      'Only while checked in at this home: last point (at, lat, lng, distance_m, at_home, label, stale), today\'s ' +
      'trail and the home pin. Outside the shift last is null and trail is empty. Refresh every next_refresh_sec.',
  })
  getStaffLocation(@Param('id') id: string, @Req() req: any) {
    return this.tracking.locationForClient(req.user, id);
  }

  @Get('attendance/today')
  @ApiOperation({
    summary: 'Today for every staff member working at my home',
    description:
      'staff[]: one entry per active placement — status (NOT_CHECKED_IN | PRESENT | CHECKED_OUT), check-in/out, ' +
      'last_location. The top-level fields describe the first staff member, as before.',
  })
  getTodayAttendance(@Req() req: any) {
    return this.tracking.todayForClient(req.user);
  }

  @Get('attendance/history')
  @ApiOperation({ summary: 'Days worked at my home (default the last 30). ?staff_id=&from=&to= (YYYY-MM-DD, max 3 months)' })
  @ApiQuery({ name: 'staff_id', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  getAttendanceHistory(@Req() req: any, @Query() q: { staff_id?: string; from?: string; to?: string }) {
    return this.tracking.historyForClient(req.user, q);
  }

  @Post('attendance/raise-issue')
  @ApiOperation({
    summary: 'Dispute an attendance log',
    description:
      'About a day (date, default today): a closed day still waiting on you becomes a dispute in the RM\'s ' +
      'attendance queue (kind LATE | LEFT_EARLY | ABSENT | WRONG_TIME | OTHER, guessed from the message when not sent); ' +
      'a day still running goes to the RM as a note. With no staff-app day it files a CLIENT_COMPLAINT incident. ' +
      'staff_id is optional — defaults to the staff on your current active placement. title defaults to a ' +
      'generic label if omitted, so this also matches the app\'s simpler "raise an issue with a message" shape.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string', example: 'Check-in time does not match actual arrival' },
        staff_id: { type: 'string', description: 'Optional — defaults to your active placement\'s staff' },
        title: { type: 'string', description: 'Optional — defaults to "Attendance dispute"' },
        description: { type: 'string', description: 'Optional — defaults to message' },
      },
    },
  })
  async raiseAttendanceIssue(@Req() req: any, @Body() body: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new BadRequestException('No customer account linked to this login');

    // About a day of attendance: a dispute in the RM's attendance queue, not
    // an "Attendance fraud" incident (QA R22, WP2.7).
    const message = String(body.message ?? body.description ?? '').trim();
    const viaDay = await this.attendanceApproval.reportIssue(req.user, {
      kind: body.kind, message, date: body.date, staff_id: body.staff_id,
    });
    if (viaDay) return { success: true, ticketId: viaDay.day.id, kind: viaDay.kind, message: viaDay.message };

    const placement = await this.resolveActivePlacement(customer.id);
    const staffId = body.staff_id ?? placement?.staffId;
    if (!staffId) throw new BadRequestException('No active placement to raise an attendance issue against');

    const incident = await this.incidents.fileByClient(
      {
        staffId,
        // No staff-app day to attach it to: an ordinary complaint for the RM.
        type: 'CLIENT_COMPLAINT',
        title: body.title ?? 'Attendance dispute',
        description: body.description ?? body.message,
      },
      customer.id,
      req.user.id,
    );
    return { success: true, ticketId: incident.id, message: 'Attendance dispute logged. Relationship Manager notified.' };
  }

  @Get('invoices')
  @ApiOperation({ summary: 'List generated invoices for client' })
  async getInvoices(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) return { invoices: [] };

    // Only what has actually been sent to them. There was no filter here at
    // all, so a DRAFT reached the client's phone the moment Finance created
    // it, and a cancelled one never left. See CLIENT_VISIBLE_INVOICE_STATUSES.
    const invoices = await this.prisma.invoice.findMany({
      where: { clientId: customer.id, status: { in: CLIENT_VISIBLE_INVOICE_STATUSES } },
      orderBy: { dueDate: 'desc' },
    });

    // Employer ESIC/PF are part of what the client is billed, so leaving them
    // out made the four numbers below add up to less than totalAmount — on the
    // screen the paying customer actually looks at. Same defect as F-03 on the
    // Finance console, on a worse surface. See docs/FINANCE_MODULE_AUDIT.md.
    return {
      invoices: invoices.map((i) => ({
        // `id` has always been the invoice number, and the app puts it
        // straight into a URL — but a number looks like HPL-01/202609/0002,
        // so its slashes become path segments and nothing matches. The number
        // stays for display; `invoiceId` is what belongs in a URL.
        id: i.invoiceNumber,
        invoiceId: i.id,
        invoiceNumber: i.invoiceNumber,
        billingMonth: `${i.periodMonth}/${i.periodYear}`,
        // A client can have several invoices in a month now (weekly billing,
        // or one up to the 7th and one for the rest), so each carries its dates.
        periodFrom: i.periodFrom ? i.periodFrom.toISOString().slice(0, 10) : null,
        periodTo: i.periodTo ? i.periodTo.toISOString().slice(0, 10) : null,
        salaryComponent: Number(i.staffSalaryComponent),
        employerEsic: Number(i.esicEmployer),
        employerPf: Number(i.pfEmployer),
        managementFee: Number(i.managementFee),
        gstAmount: Number(i.gstAmount),
        totalAmount: Number(i.totalAmount),
        // Credit notes against it (corrections); 0 when none.
        creditedAmount: Number(i.creditedAmount ?? 0),
        status: i.status,
        dueDate: i.dueDate.toISOString(),
      })),
    };
  }

  @Post('complaints')
  @UseInterceptors(AnyFilesInterceptor({
    storage: memoryStorage(),
    // Enforced while reading, so an oversized upload never sits in memory whole.
    limits: { fileSize: MAX_COMPLAINT_PHOTO_BYTES, files: MAX_COMPLAINT_PHOTOS, fields: 30 },
  }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Raise a client complaint',
    description:
      'Files a real Incident against the deployed staff — visible to RM/BM review queues. ' +
      'Multipart form — matches the Flutter app\'s exact ClientRemoteDataSource.raiseComplaint() shape: ' +
      'subject + description (+ optional images[]). staff_id/type/title are optional overrides for direct ' +
      'API testing — staff_id defaults to your active placement\'s staff, title defaults to subject, ' +
      'type defaults to CLIENT_COMPLAINT. ' +
      'Photos: up to 5, JPG/PNG/WebP, max 5 MB each, in fields named `images` or `images[0]`, `images[1]`, …. ' +
      'They are stored privately and returned on GET /incidents/:id as `photos[]` URLs that re-check access.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['subject', 'description'],
      properties: {
        subject: { type: 'string', example: 'Staff arrived 2 hours late without notice' },
        description: { type: 'string' },
        images: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
          nullable: true,
          description: 'Optional. Up to 5 JPG/PNG/WebP photos, 5 MB each.',
        },
        staff_id: { type: 'string', description: 'Optional — defaults to your active placement\'s staff' },
        type: { type: 'string', enum: CLIENT_INCIDENT_TYPES as unknown as string[], example: 'CLIENT_COMPLAINT', description: 'Optional — defaults to CLIENT_COMPLAINT' },
        title: { type: 'string', description: 'Optional — defaults to subject' },
        evidence_urls: { type: 'array', items: { type: 'string' } },
      },
    },
  })
  async raiseComplaint(@Req() req: any, @UploadedFiles() files: any[] = [], @Body() body: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new BadRequestException('No customer account linked to this login');

    const placement = await this.resolveActivePlacement(customer.id);
    const staffId = body.staff_id ?? placement?.staffId;
    if (!staffId) throw new BadRequestException('No active placement to file a complaint against');

    const type = CLIENT_INCIDENT_TYPES.includes(body.type) ? body.type : 'CLIENT_COMPLAINT';
    const title = body.title ?? body.subject ?? 'Client complaint';
    const evidenceUrls = Array.isArray(body.evidence_urls) ? body.evidence_urls : undefined;
    const photos = this.incidents.pickComplaintPhotos(files);

    const incident = await this.incidents.fileByClient(
      { staffId, type, title, description: body.description, evidenceUrls },
      customer.id,
      req.user.id,
    );
    const imagesStored = await this.incidents.attachPhotos(incident.id, photos);

    return {
      success: true,
      ticketNumber: incident.id,
      status: incident.status,
      imagesReceived: photos.length,
      imagesStored,
      ...(imagesStored < photos.length
        ? { warning: `${photos.length - imagesStored} photo(s) could not be saved — the complaint was filed without them.` }
        : {}),
      message: 'Complaint submitted to RM and Branch Manager.',
    };
  }

  @Post('replacements')
  @ApiOperation({
    summary: 'Request that a staff member be replaced',
    description:
      'Recorded against the client and, where given, the placement — so the RM has ' +
      'something to work from and the client can look it up again. This used to return ' +
      'a made-up ticket number and write nothing anywhere.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: { type: 'string', example: 'Frequently late, and the work is not to standard' },
        placement_id: { type: 'string', description: 'Which placement — required once more than one staff member is placed' },
        preferred_date: { type: 'string', example: '2026-10-01', description: 'When they would like the change' },
      },
    },
  })
  async requestReplacement(@Req() req: any, @Body() body: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new BadRequestException('No client account is linked to this login.');

    const reason = String(body?.reason ?? '').trim();
    if (!reason) throw new BadRequestException('Tell us why — the RM needs a reason to act on.');

    const active = await this.prisma.placement.findMany({
      where: { clientId: customer.id, status: { in: ['CONFIRMED', 'TRIAL'] } },
      select: { id: true, staffId: true, branchId: true, rmId: true },
    });
    if (!active.length) {
      throw new BadRequestException('Nobody is placed with you right now, so there is nobody to replace.');
    }

    // Naming the placement matters once more than one person works here —
    // otherwise the RM cannot tell who is being complained about.
    let placement = active.length === 1 ? active[0] : undefined;
    if (body?.placement_id) {
      placement = active.find((p) => p.id === body.placement_id);
      if (!placement) throw new BadRequestException('That placement is not one of yours.');
    }
    if (!placement) {
      throw new BadRequestException(
        `${active.length} staff are placed with you — send placement_id to say which one.`,
      );
    }

    const [row] = await this.prisma.$queryRaw<{ id: string; status: string; created_at: Date }[]>`
      INSERT INTO replacement_requests
        (client_id, placement_id, staff_id, branch_id, rm_id, reason, preferred_date, raised_by)
      VALUES (${customer.id}::uuid, ${placement.id}::uuid, ${placement.staffId}::uuid,
              ${placement.branchId}::uuid, ${placement.rmId ?? null}::uuid, ${reason},
              ${body?.preferred_date ? new Date(body.preferred_date) : null}::date,
              ${req.user.id}::uuid)
      RETURNING id, status, created_at`;

    // QA R11 / WP1.9: tell the RM (or the branch's BMs when the placement has
    // no RM) — before this nobody in the office heard about it.
    const notifyIds = placement.rmId
      ? [placement.rmId]
      : (
          await this.prisma.user.findMany({
            where: { role: 'BM', isActive: true, ...(placement.branchId ? { branchId: placement.branchId } : {}) },
            select: { id: true },
          })
        ).map((u) => u.id);
    if (notifyIds.length) {
      const staff = await this.prisma.staffApplicant.findUnique({ where: { id: placement.staffId }, select: { fullName: true } });
      await this.prisma.notification
        .createMany({
          data: notifyIds.map((userId) => ({
            userId,
            title: 'Family asked to replace staff',
            body: `${customer.customerName ?? 'A family'} wants ${staff?.fullName ?? 'their staff member'} replaced: ${reason.slice(0, 140)}`,
            template: 'REPLACEMENT_REQUESTED',
            payload: { replacement_id: row.id, placement_id: placement.id, client_id: customer.id } as Prisma.InputJsonValue,
            channel: 'IN_APP' as const,
            status: 'SENT',
            sentAt: new Date(),
          })),
        })
        .catch(() => undefined);
    }

    return {
      success: true,
      requestId: row.id,
      status: row.status,
      raisedAt: row.created_at,
      message: 'Replacement request recorded. Your RM can see it and will be in touch.',
    };
  }

  @Get('replacements')
  @ApiOperation({ summary: 'Replacement requests this client has raised, newest first' })
  async listReplacements(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) return { requests: [], total: 0 };

    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT rr.id, rr.reason, rr.status, rr.preferred_date, rr.resolution,
             rr.resolved_at, rr.created_at, sa.full_name AS staff_name, sa.staff_code
        FROM replacement_requests rr
        LEFT JOIN staff_applicants sa ON sa.id = rr.staff_id
       WHERE rr.client_id = ${customer.id}::uuid
       ORDER BY rr.created_at DESC`;

    return {
      requests: rows.map((r) => ({
        id: r.id,
        staffName: r.staff_name,
        staffCode: r.staff_code,
        reason: r.reason,
        status: r.status,
        preferredDate: r.preferred_date,
        resolution: r.resolution,
        resolvedAt: r.resolved_at,
        raisedAt: r.created_at,
      })),
      total: rows.length,
    };
  }

  @Get('complaints')
  @ApiOperation({
    summary: 'Complaints this client has raised, newest first',
    description:
      'A complaint is filed as an Incident, so this reads them back from there. ' +
      'The client could raise one and never see it again.',
  })
  async listComplaints(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) return { complaints: [], total: 0 };

    const rows = await this.prisma.incident.findMany({
      where: { clientId: customer.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, type: true, status: true, title: true, description: true,
        resolution: true, resolvedAt: true, createdAt: true,
        staff: { select: { fullName: true, staffCode: true } },
      },
    });

    return {
      complaints: rows.map((r) => ({
        ticketNumber: r.id,
        type: r.type,
        status: r.status,
        title: r.title,
        description: r.description,
        staffName: r.staff?.fullName ?? null,
        staffCode: r.staff?.staffCode ?? null,
        resolution: r.resolution,
        resolvedAt: r.resolvedAt,
        raisedAt: r.createdAt,
      })),
      total: rows.length,
    };
  }

  /**
   * One invoice that belongs to this client and has actually been sent to
   * them — by UUID or by invoice number, whichever the caller has.
   *
   * Detail and download both go through here so they can never disagree about
   * who may see what: without the status rule, knowing a number would open a
   * draft the client was never meant to see.
   */
  private async resolveOwnInvoice(req: any, idOrNumber: string) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new BadRequestException('No client account is linked to this login.');

    const key = String(idOrNumber ?? '').trim();
    if (!key) throw new BadRequestException('Which invoice? Pass id or number.');

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
    const invoice = await this.prisma.invoice.findFirst({
      where: {
        clientId: customer.id,
        status: { in: CLIENT_VISIBLE_INVOICE_STATUSES },
        ...(isUuid ? { id: key } : { invoiceNumber: key }),
      },
    });
    if (!invoice) throw new BadRequestException(`No invoice ${key} on your account.`);
    return invoice;
  }

  /**
   * The invoice as a document, for the client's own records.
   *
   * Declared above `invoices/:id` because a literal path after a parameter
   * route is swallowed by it.
   *
   * It takes the number in a query string rather than the path because an
   * invoice number contains slashes — HPL-01/202609/0002 — so putting one in a
   * path turns it into three segments and nothing matches. That is exactly how
   * the app's download button was 404ing. Pass `id` (the UUID) or `number`;
   * both work, and neither has to be escaped.
   */
  @Get('invoices/download')
  @ApiOperation({
    summary: 'Download one of this client’s invoices',
    description:
      'Pass ?id=<uuid> or ?number=<invoice number>. The number is accepted in a query ' +
      'string because it contains slashes and cannot live in a path segment. Renders the ' +
      'same document Finance sees — a second renderer would mean two versions of one bill.',
  })
  @ApiQuery({ name: 'id', required: false })
  @ApiQuery({ name: 'number', required: false })
  async downloadInvoice(
    @Req() req: any,
    @Res() res: Response,
    @Query('id') id?: string,
    @Query('number') number?: string,
  ) {
    const invoice = await this.resolveOwnInvoice(req, id ?? number ?? '');
    const html = await this.financeInvoices.generateInvoiceHtml(invoice.id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${invoice.invoiceNumber.replace(/\//g, '-')}.html"`,
    );
    res.send(html);
  }

  @Get('invoices/:id')
  @ApiOperation({
    summary: 'One invoice, with the line items behind the total',
    description:
      'Takes the invoice number the list returns (or the id). A client could see what ' +
      'they owed but never what it was made of.',
  })
  async getInvoiceDetail(@Req() req: any, @Param('id') id: string) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) throw new BadRequestException('No client account is linked to this login.');

    // The list hands out invoice_number as the id, so accept either — and scope
    // to this customer, so one client can never read another's bill.
    const invoice = await this.resolveOwnInvoice(req, id);

    // What the client is charged for, one line per kind of staff — strength,
    // duties, the all-in rate. The salary / employer ESIC / employer PF /
    // management fee split behind it is how HomeGenny builds the rate, not
    // something the client contracted for, and it used to be sent here in
    // full. It stays on invoice_items, where Finance and the statutory
    // filings read it.
    const billed = await this.prisma.$queryRaw<any[]>`
      SELECT sa.full_name AS staff_name, sa.series::text AS series,
             pr.placement_type, pr.shift_days, pr.hours_worked, pr.hourly_rate,
             pr.rate_basis, pr.duties, pr.duty_billing_rate,
             p.shift_hours,
             (SELECT COALESCE(SUM(ii.amount), 0) FROM invoice_items ii
               WHERE ii.invoice_id = ${invoice.id}::uuid AND ii.staff_id = pr.staff_id) AS amount
        FROM payroll_records pr
        JOIN placements p ON p.id = pr.placement_id
        JOIN staff_applicants sa ON sa.id = pr.staff_id
       WHERE pr.client_invoice_id = ${invoice.id}::uuid
       ORDER BY sa.staff_code`;

    const period = periodRange(invoice.periodMonth, invoice.periodYear);
    const serviceLines = buildServiceLines(
      billed.map((r) => ({
        staff_name: r.staff_name,
        series: r.series,
        placement_type: r.placement_type,
        shift_days: Number(r.shift_days ?? 0),
        hours_worked: r.hours_worked == null ? null : Number(r.hours_worked),
        rate_basis: r.rate_basis ?? null,
        duties: r.duties == null ? null : Number(r.duties),
        duty_billing_rate: r.duty_billing_rate == null ? null : Number(r.duty_billing_rate),
        hourly_rate: r.hourly_rate == null ? null : Number(r.hourly_rate),
        shift_hours: r.shift_hours == null ? null : Number(r.shift_hours),
        amount: Number(r.amount ?? 0),
      })),
      period.days,
    );

    const paid = await this.prisma.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(amount), 0)::text AS total
        FROM invoice_payments WHERE invoice_id = ${invoice.id}::uuid AND status = 'SUCCESS'`;
    const paidTotal = Number(paid[0]?.total ?? 0);

    const cgst = Number((invoice as any).cgstAmount ?? 0);
    const sgst = Number((invoice as any).sgstAmount ?? 0);
    const igst = Number((invoice as any).igstAmount ?? 0);
    const totalAmount = Number(invoice.totalAmount);
    const taxableValue = Number((invoice as any).taxableValue ?? 0)
      || Math.round((totalAmount - Number(invoice.gstAmount)) * 100) / 100;

    return {
      id: invoice.invoiceNumber,
      invoiceId: invoice.id,
      documentType: invoice.documentType,
      billingMonth: `${invoice.periodMonth}/${invoice.periodYear}`,
      // The invoice's own dates — it can be one part of a month now.
      periodFrom: ((invoice as any).periodFrom as Date | null)?.toISOString().slice(0, 10) ?? period.from.toISOString().slice(0, 10),
      periodTo: ((invoice as any).periodTo as Date | null)?.toISOString().slice(0, 10) ?? period.to.toISOString().slice(0, 10),
      status: invoice.status,
      dueDate: invoice.dueDate,
      placeOfSupply: (invoice as any).placeOfSupply ?? null,
      sacCode: (invoice as any).sacCode ?? null,
      staffCount: billed.length,
      // A supplementary invoice (the correction of an earlier one) bills no
      // payroll of its own — its lines are the differences it charges.
      serviceLines: serviceLines.length
        ? serviceLines.map((l) => ({
            strength: l.strength,
            description: l.description,
            amount: l.amount,
          }))
        : (await this.prisma.$queryRaw<{ description: string; amount: string }[]>`
            SELECT description, amount FROM invoice_items
             WHERE invoice_id = ${invoice.id}::uuid AND is_taxable = true
             ORDER BY sort_order NULLS LAST, created_at`).map((i) => ({
            strength: null,
            description: i.description,
            amount: Number(i.amount),
          })),
      taxableValue,
      cgst,
      sgst,
      igst,
      gstAmount: Number(invoice.gstAmount),
      totalAmount,
      // A credit note (a correction of this invoice) reduces what is owed. It
      // was ignored, so a credited invoice still showed its full total as due.
      creditedAmount: Number(invoice.creditedAmount ?? 0),
      amountPaid: paidTotal,
      amountDue: Math.max(0, Math.round((totalAmount - Number(invoice.creditedAmount ?? 0) - paidTotal) * 100) / 100),
    };
  }

  @Get('payments/history')
  @ApiOperation({ summary: 'Payments this client has made, newest first' })
  async getPaymentHistory(@Req() req: any) {
    const customer = await this.resolveCustomer(req.user.id);
    if (!customer) return { payments: [], total: 0, totalPaid: 0 };

    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT ip.id, ip.amount, ip.payment_date, ip.payment_method, ip.transaction_id,
             ip.status, ci.invoice_number, ci.period_month, ci.period_year
        FROM invoice_payments ip
        JOIN client_invoices ci ON ci.id = ip.invoice_id
       WHERE ci.client_id = ${customer.id}::uuid
       ORDER BY ip.payment_date DESC`;

    return {
      payments: rows.map((r) => ({
        id: r.id,
        invoiceNumber: r.invoice_number,
        billingMonth: `${r.period_month}/${r.period_year}`,
        amount: Number(r.amount),
        paidOn: r.payment_date,
        method: r.payment_method,
        reference: r.transaction_id,
        status: r.status,
      })),
      total: rows.length,
      totalPaid: rows
        .filter((r) => r.status === 'SUCCESS')
        .reduce((s, r) => s + Number(r.amount), 0),
    };
  }

  @Get('notifications')
  @ApiOperation({
    summary: 'This client’s in-app notifications',
    description:
      'The same rows /notifications/in-app serves, scoped to the caller — so the app ' +
      'does not have to know about a second module.',
  })
  async getNotifications(@Req() req: any) {
    const rows = await this.prisma.notification.findMany({
      where: { userId: req.user.id, channel: 'IN_APP' },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return {
      notifications: rows.map((n) => ({
        id: n.id,
        title: n.title,
        body: n.body,
        read: n.readAt !== null,
        sentAt: n.sentAt ?? n.createdAt,
        // The app opens the related screen from these (QA R1); `push` is the relay's own note.
        type: n.template ?? null,
        data: (({ push: _push, ...rest }) => rest)((n.payload ?? {}) as Record<string, unknown>),
      })),
      unread: rows.filter((n) => n.readAt === null).length,
    };
  }
}
