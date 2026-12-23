import {
  Controller, Get, Post, Put, Body, Param, Req, Res, Query,
  BadRequestException, ForbiddenException, UseInterceptors, UploadedFile,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiBody, ApiQuery, ApiConsumes } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { Response } from 'express';
import { sendStoredFile } from '../../common/storage/send-file.util';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { EmployeePayslipService } from '../employees/employee-payslip.service';
import { DocumentsService, MAX_DOCUMENT_BYTES, REJECTED, normalizeStaffDocumentType } from '../documents/documents.service';
import { isStage25Enabled } from '../../common/config/active-series';
import { TrackingService } from '../tracking/tracking.service';
import { visitsOf, workedMsOf } from '../tracking/shift-visits';

const PIPELINE_STAGE_LABELS: Record<string, string> = {
  S1_INTAKE: 'Stage 1 - Intake',
  S2_VERIFY: 'Stage 2 - Verification',
  S2_5_ASSESS: 'Stage 2.5 - Practical Assessment',
  S3_TRAIN: 'Stage 3 - Training & Certification',
  S4_AGREEMENTS: 'Stage 4 - Agreements',
  S5_DEPLOY: 'Stage 5 - Deployment',
  DEFERRED: 'Deferred',
  TERMINAL: 'Terminal',
};

/** The 6 forward stages of the FSM — DEFERRED/TERMINAL are exception states, handled separately. */
const STAGE_ORDER = ['S1_INTAKE', 'S2_VERIFY', 'S2_5_ASSESS', 'S3_TRAIN', 'S4_AGREEMENTS', 'S5_DEPLOY'];

/**
 * The stages this staff member actually goes through. S2.5 is the Driver
 * practical test, so it shows only for a Driver while Stage 2.5 is running,
 * or for anyone whose history already passed through it.
 */
function stageOrderFor(series: string | undefined, touchedS25: boolean): string[] {
  const keep = touchedS25 || (series === 'DRIVER' && isStage25Enabled());
  return keep ? STAGE_ORDER : STAGE_ORDER.filter((s) => s !== 'S2_5_ASSESS');
}

const STAGE_DESCRIPTIONS: Record<string, string> = {
  S1_INTAKE: 'Restricted-list check, personal details, and deposit collection',
  S2_VERIFY: 'Aadhaar eKYC, police verification, and medical checks',
  S2_5_ASSESS: 'Practical/road test (Driver series only)',
  S3_TRAIN: 'Series-specific training modules and video self-certification',
  S4_AGREEMENTS: 'Employment contract, scope of work, and client indemnity sign-off',
  S5_DEPLOY: 'Trial period, shift attendance, and confirmed placement',
};

/**
 * Verification tracks (beyond Police Verification, tracked separately via pvStatus)
 * required per series before S2 is considered complete. Keyed by the StaffSeries enum
 * values stored on staff.series (MAID/SKILLED_CARE/UNSKILLED_CARE/DRIVER) — NOT the
 * DR/SC/UC short codes the mobile app displays. Keying this by the short codes
 * previously made every lookup below miss for non-MAID series, silently returning
 * `requiredTracks: []` and making `tracksClear`/`isVerified` vacuously true.
 */
const REQUIRED_VERIFICATION_TRACKS: Record<string, string[]> = {
  DRIVER: ['AADHAAR_EKYC', 'SARATHI_API', 'ECHALLAN_API', 'HEALTH_SCREENING'],
  SKILLED_CARE: ['AADHAAR_EKYC', 'HEALTH_SCREENING'],
  UNSKILLED_CARE: ['AADHAAR_EKYC'],
  MAID: ['AADHAAR_EKYC'],
  // A cook handles the household's food, so health screening is required.
  COOK: ['AADHAAR_EKYC', 'HEALTH_SCREENING'],
};

/**
 * How many RM-approved prompts each series needs, and the short code the
 * deployment gate keys them by. Both mirror pipeline-fsm.service.ts, whose
 * copies are file-local and not exported; if that gate's numbers change, this
 * has to change with it or the app will show a completion the gate disagrees
 * with.
 */
const REQUIRED_VIDEO_PROMPTS: Record<string, number> = { MAID: 9, SC: 10, UC: 10, DR: 12, CK: 9 };
const STAFF_SERIES_SHORT: Record<string, string> = {
  MAID: 'MAID',
  SKILLED_CARE: 'SC',
  UNSKILLED_CARE: 'UC',
  DRIVER: 'DR',
  COOK: 'CK',
};

/** "1 day", not "1 days" — this text is read by the staff member, not a log. */
function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** MAID may proceed with PV still pending (only an adverse result blocks); every other series needs a CLEAR result. */
function isPvClear(seriesShort: string, pvStatus: string): boolean {
  if (seriesShort === 'MAID') return pvStatus !== 'ADVERSE';
  return pvStatus === 'CLEAR';
}

@ApiTags('Staff Mobile App', 'Mobile App RM APIs', 'Mobile App Staff APIs')
@ApiBearerAuth()
@Roles(UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'staff', version: '1' })
export class StaffMobileController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payslips: EmployeePayslipService,
    private readonly documents: DocumentsService,
    private readonly tracking: TrackingService,
  ) {}

  /**
   * Builds the 6-stage progress array (completed/current/pending) from real
   * PipelineEvent history, same table `staff.service.ts`'s admin/RM
   * getTimeline() reads, just staff-scoped and reshaped for the app's
   * List<PipelineStage> model.
   */
  private async buildPipelineProgress(staff: { id: string; pipelineStage: string; series?: string | null } | null) {
    if (!staff) {
      return {
        items: stageOrderFor(undefined, false).map((stage) => ({
          id: stage,
          title: PIPELINE_STAGE_LABELS[stage],
          description: STAGE_DESCRIPTIONS[stage],
          status: 'pending' as const,
          completed_at: null as string | null,
        })),
        overall_status: 'IN_PROGRESS' as const,
        completion_pct: 0,
      };
    }

    const events = await this.prisma.pipelineEvent.findMany({
      where: { staffId: staff.id },
      orderBy: { occurredAt: 'asc' },
    });

    const touchedS25 =
      staff.pipelineStage === 'S2_5_ASSESS' ||
      events.some((e) => e.fromStage === 'S2_5_ASSESS' || e.toStage === 'S2_5_ASSESS');
    const stageOrder = stageOrderFor(staff.series ?? undefined, touchedS25);

    // completedAt per stage = occurredAt of the event whose fromStage was that stage
    // (i.e. the transition that moved the applicant OUT of it).
    const completedAtByStage: Record<string, Date> = {};
    for (const event of events) {
      if (event.fromStage && stageOrder.includes(event.fromStage) && !completedAtByStage[event.fromStage]) {
        completedAtByStage[event.fromStage] = event.occurredAt;
      }
    }

    const isException = staff.pipelineStage === 'DEFERRED' || staff.pipelineStage === 'TERMINAL';
    // If deferred/terminal, "current" for display purposes is the last forward
    // stage actually reached — the most recent event's fromStage — not DEFERRED/TERMINAL itself.
    const displayStage = isException
      ? events[events.length - 1]?.fromStage ?? stageOrder[0]
      : staff.pipelineStage;
    const currentIndex = stageOrder.indexOf(displayStage);

    const items = stageOrder.map((stage, index) => {
      let status: 'completed' | 'current' | 'pending';
      if (index < currentIndex) {
        status = 'completed';
      } else if (index === currentIndex) {
        status = 'current';
      } else {
        status = 'pending';
      }
      return {
        id: stage,
        title: PIPELINE_STAGE_LABELS[stage],
        description: STAGE_DESCRIPTIONS[stage],
        status,
        completed_at: completedAtByStage[stage]?.toISOString() ?? null,
      };
    });

    const completedCount = items.filter((i) => i.status === 'completed').length;
    return {
      items,
      overall_status: isException ? (staff.pipelineStage as 'DEFERRED' | 'TERMINAL') : ('IN_PROGRESS' as const),
      completion_pct: Math.round((completedCount / stageOrder.length) * 100),
    };
  }

  @Get('dashboard')
  @ApiOperation({
    summary: 'Staff home: who I am, my RM, pipeline completion and what I have to do next',
    description:
      'Real values only: a blank field comes back null (no demo fallbacks), assignedRm is null until an RM ' +
      'is assigned, and todayTasks is built from the pipeline (profile, verification tracks, training, ' +
      'agreements) — [] when nothing is pending.',
  })
  async getDashboard(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { userId: req.user.id, deletedAt: null },
      include: { assignedRm: true, verificationTracks: true },
    });
    const progress = await this.buildPipelineProgress(staff);

    return {
      staffCode: staff?.staffCode ?? null,
      fullName: staff?.fullName ?? null,
      series: staff?.series ?? null,
      pipelineStage: staff?.pipelineStage ?? null,
      completionPct: progress.completion_pct,
      profileComplete: !!staff && staff.pipelineStage !== 'S1_INTAKE',
      assignedRm: staff?.assignedRm ? { name: staff.assignedRm.fullName, phone: staff.assignedRm.phone } : null,
      todayTasks: staff ? this.pendingTasks(staff) : [{ id: 'profile', title: 'Complete your profile', done: false }],
    };
  }

  /** What the staff member still has to do, from where they are in the pipeline. */
  private pendingTasks(staff: {
    pipelineStage: string; series: string | null; pvStatus: string;
    verificationTracks: { trackType: string; status: string }[];
  }): { id: string; title: string; done: boolean }[] {
    const TRACK_TITLE: Record<string, string> = {
      AADHAAR_EKYC: 'Verify your Aadhaar',
      HEALTH_SCREENING: 'Upload your health certificate',
      SARATHI_API: 'Verify your driving licence',
      ECHALLAN_API: 'Driving record check',
    };
    switch (staff.pipelineStage) {
      case 'S1_INTAKE':
        return [{ id: 'profile', title: 'Complete your profile', done: false }];
      case 'S2_VERIFY': {
        const tasks = (REQUIRED_VERIFICATION_TRACKS[staff.series ?? ''] ?? []).map((t) => ({
          id: t,
          title: TRACK_TITLE[t] ?? t,
          done: staff.verificationTracks.some((v) => v.trackType === t && v.status === 'CLEAR'),
        }));
        const pvShort = STAFF_SERIES_SHORT[staff.series ?? ''] ?? '';
        tasks.push({ id: 'POLICE_VERIFICATION', title: 'Police verification', done: isPvClear(pvShort, staff.pvStatus) });
        return tasks;
      }
      case 'S3_TRAIN':
        return [{ id: 'training', title: 'Finish your training and video certification', done: false }];
      case 'S4_AGREEMENTS':
        return [{ id: 'agreements', title: 'Sign your agreements', done: false }];
      default:
        return [];
    }
  }

  @Get('pipeline-status')
  @ApiOperation({ summary: 'Fetch current onboarding stage only (see GET /staff/pipeline for full stage-by-stage progress)' })
  async getPipelineStatus(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { userId: req.user.id, deletedAt: null },
      include: { verificationTracks: true },
    });
    if (!staff) return { staffCode: null, pipelineStage: null, series: null, stageName: null, isVerified: false };

    const requiredTracks = REQUIRED_VERIFICATION_TRACKS[staff.series ?? ''] ?? [];
    const tracksClear = requiredTracks.every((trackType) =>
      staff.verificationTracks.some((t) => t.trackType === trackType && t.status === 'CLEAR'),
    );
    const pvClear = isPvClear(STAFF_SERIES_SHORT[staff.series ?? ''] ?? '', staff.pvStatus);

    return {
      staffCode: staff.staffCode,
      pipelineStage: staff.pipelineStage,
      series: staff.series,
      stageName: PIPELINE_STAGE_LABELS[staff.pipelineStage] ?? staff.pipelineStage,
      isVerified: !!staff.series && tracksClear && pvClear,
    };
  }

  @Get('pipeline')
  @ApiOperation({
    summary: 'Full stage-by-stage pipeline progress (read-only) — every stage with completed/current/pending status',
    description:
      'Returns all 6 forward FSM stages built from real PipelineEvent history. Matches the app\'s ' +
      'List<PipelineStage> model exactly (snake_case completed_at) — this is the endpoint the app\'s ' +
      'pipeline-progress timeline screen expects.',
  })
  async getPipeline(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { userId: req.user.id },
    });
    return this.buildPipelineProgress(staff);
  }

  @Get('deployment')
  @ApiOperation({ summary: 'Get assigned client placement details' })
  async getDeployment(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { userId: req.user.id },
    });
    if (!staff) {
      return { hasActivePlacement: false };
    }

    const placement = await this.prisma.placement.findFirst({
      where: { staffId: staff.id },
      orderBy: { createdAt: 'desc' },
      include: { branch: true },
    });
    if (!placement) {
      return { hasActivePlacement: false };
    }

    // Placement.clientId has no declared Prisma relation — assumption: it
    // targets finance_customers (the table Placement/invoicing elsewhere in
    // rm.service.ts treats as "the client"). Falls back gracefully if not found.
    const client = await this.prisma.financeCustomer
      .findUnique({ where: { id: placement.clientId } })
      .catch(() => null);

    return {
      hasActivePlacement: true,
      placementId: placement.id,
      clientName: client?.customerName ?? 'Client',
      clientPhone: null,
      deploymentAddress: client?.address ?? placement.branch?.name ?? null,
      deploymentDate: placement.trialStartDate?.toISOString() ?? placement.createdAt.toISOString(),
      trialStatus: placement.status,
    };
  }

  @Get('placements')
  @ApiOperation({
    summary: 'Where I can check in today — for the check-in picker',
    description:
      'Trial and confirmed placements; a one-time visit only on its day. Each has the client name, address, ' +
      'home pin and today\'s state (NOT_CHECKED_IN | CHECKED_IN | CHECKED_OUT). checked_in_at = the placement ' +
      'with an open shift. location_interval_sec = how often to send the location while checked in.',
  })
  placements(@Req() req: any) {
    return this.tracking.placementsForStaff(req.user.id);
  }

  @Post('attendance/check-in')
  @UseInterceptors(FileInterceptor('selfie', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary: 'Check in with GPS',
    description:
      'Trial and confirmed placements (a one-time visit only on its day). With several houses send placement_id; ' +
      'without it the house nearest to the GPS point is used. One open shift at a time — check out first. ' +
      'Checking in again at the same house the same day reopens the day. Billable at once (staff_daily_attendance). ' +
      'The client is notified. Over 300 m from the home, or with no location, the shift is PENDING: the RM is ' +
      'alerted and approves or rejects it, and the day is billable only once approved (review / review_message ' +
      'in the answer). latitude/longitude must be numbers. Multipart `selfie` = the camera selfie (required when ' +
      'the checkin_selfie switch is on). Start sending POST /staff/attendance/location every location_interval_sec seconds.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        latitude: { type: 'number', example: 28.5355 },
        longitude: { type: 'number', example: 77.391 },
        placement_id: { type: 'string', format: 'uuid', description: 'Which house — required when it can not be told from the GPS point' },
        selfie: { type: 'string', format: 'binary', description: 'Camera selfie (JPEG/PNG/WebP, max 5 MB)' },
      },
    },
  })
  checkIn(@Req() req: any, @Body() body: any, @UploadedFile() selfie?: Express.Multer.File) {
    return this.tracking.checkIn(req.user.id, body ?? {}, selfie);
  }

  @Post('attendance/check-out')
  @UseInterceptors(FileInterceptor('selfie', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary: 'Check out with GPS',
    description:
      'Closes the open shift. An hourly placement gets the hours worked on its attendance day (what it is billed on). ' +
      'The client is notified. Far from the home or with no location, the shift goes back to PENDING for the RM. Stop sending the location.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        latitude: { type: 'number', example: 28.5355 },
        longitude: { type: 'number', example: 77.391 },
        placement_id: { type: 'string', format: 'uuid', description: 'Optional — the open shift is found without it' },
        selfie: { type: 'string', format: 'binary', description: 'Camera selfie (optional)' },
      },
    },
  })
  checkOut(@Req() req: any, @Body() body: any, @UploadedFile() selfie?: Express.Multer.File) {
    return this.tracking.checkOut(req.user.id, body ?? {}, selfie);
  }

  @Post('attendance/location')
  @ApiOperation({
    summary: 'Location while checked in (about every 5 minutes)',
    description:
      'Only while checked in. { points: [{ latitude, longitude, accuracy?, battery?, recorded_at? }] } — up to 50, ' +
      'so points collected offline can be sent together; or one point at the top level. Points closer than 2 minutes ' +
      'apart are dropped. Returns { accepted, dropped, next_in_sec }. Two points in a row over 300 m from the home ' +
      'tell the client and the RM once.',
  })
  location(@Req() req: any, @Body() body: any) {
    return this.tracking.addLocation(req.user.id, body ?? {});
  }

  @Get('attendance/history')
  @ApiOperation({ summary: 'Fetch past attendance history (real ShiftLog records)' })
  async getAttendanceHistory(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId: req.user.id } });
    if (!staff) return { history: [] };

    const shifts = await this.prisma.shiftLog.findMany({
      where: { staffId: staff.id },
      orderBy: { shiftDate: 'desc' },
      take: 30,
    });

    // Whether the client has confirmed each day (or disputed it, and what the
    // RM decided) — the staff member sees why a day may not be paid yet.
    const days = shifts.length
      ? await this.prisma.staffDailyAttendance.findMany({
          where: { staffId: staff.id, attendanceDate: { in: [...new Set(shifts.map((s) => s.shiftDate))] } },
          select: { placementId: true, attendanceDate: true, clientStatus: true, clientNote: true, resolutionNote: true },
        })
      : [];
    const dayOf = (s: { placementId: string | null; shiftDate: Date }) =>
      days.find((d) => d.attendanceDate.getTime() === s.shiftDate.getTime() && (!s.placementId || d.placementId === s.placementId));
    // WP4.4: a staff member working at several homes sees which house each entry is for.
    const pids = [...new Set(shifts.map((s) => s.placementId).filter(Boolean))] as string[];
    const pls = pids.length ? await this.prisma.placement.findMany({ where: { id: { in: pids } }, select: { id: true, clientId: true } }) : [];
    const custs = pls.length
      ? await this.prisma.financeCustomer.findMany({ where: { id: { in: [...new Set(pls.map((p) => p.clientId))] } }, select: { id: true, customerName: true } })
      : [];
    const houseOf = new Map(pls.map((p) => [p.id, custs.find((c) => c.id === p.clientId)?.customerName ?? null]));

    return {
      history: shifts.map((s) => {
        const d = dayOf(s);
        return {
          date: s.shiftDate.toISOString().slice(0, 10),
          placement_id: s.placementId,
          house: s.placementId ? houseOf.get(s.placementId) ?? null : null,
          check_in: s.checkInAt?.toISOString() ?? null,
          check_out: s.checkOutAt?.toISOString() ?? null,
          status: s.checkInAt && s.checkOutAt ? 'present' : s.checkInAt ? 'in_progress' : 'absent',
          /** Every check-in / check-out of the day, and their sum (WP2.2). */
          visits: visitsOf(s).map((v) => ({ check_in: v.in, check_out: v.out })),
          worked_minutes: s.checkInAt ? Math.round(workedMsOf(s) / 60_000) : null,
          /** APPROVED, or PENDING while the RM reviews a far / no-location visit. */
          review: s.status,
          location: s.checkInLat && s.checkInLng ? `${s.checkInLat},${s.checkInLng}` : null,
          /** PENDING | APPROVED | DEEMED | DISPUTED | APPROVED_PAPER | NOT_REQUIRED; null when no attendance day yet. */
          client_status: d?.clientStatus ?? null,
          /** The client's reason, when disputed. */
          client_note: d?.clientStatus === 'DISPUTED' ? d.clientNote : null,
          /** The RM's decision on a dispute. */
          resolution_note: d?.resolutionNote ?? null,
        };
      }),
    };
  }

  /**
   * What this staff member was paid, from `payroll_records` — the one payroll
   * engine, and the same rows the client's invoice is built from. A staff
   * member and their client therefore cannot be shown different numbers.
   *
   * A maid working three houses is paid once, so one month is one figure with
   * the houses named underneath it, not three payslips.
   *
   * Only released rows — those on an invoice Finance has approved. A row on a
   * DRAFT invoice is still a working figure that may be corrected, so it is not
   * shown as a payslip; `pending_houses` says how many of the month's houses
   * are still being checked.
   */
  private async payMonths(staffId: string) {
    const all = await this.prisma.payrollRecord.findMany({
      where: { staffId },
      orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
    });
    const rows = all.filter((r) => r.releasedAt);
    if (!rows.length) return [];
    const heldIn = (m: number, y: number) =>
      all.filter((r) => !r.releasedAt && r.periodMonth === m && r.periodYear === y).length;

    const placementIds = [...new Set(rows.map((r) => r.placementId).filter(Boolean))] as string[];
    const placements = placementIds.length
      ? await this.prisma.placement.findMany({
          where: { id: { in: placementIds } },
          select: { id: true, clientId: true, placementType: true },
        })
      : [];
    const clients = placements.length
      ? await this.prisma.financeCustomer.findMany({
          where: { id: { in: [...new Set(placements.map((p) => p.clientId))] } },
          select: { id: true, customerName: true },
        })
      : [];
    const placementById = new Map(placements.map((p) => [p.id, p]));
    const clientName = new Map(clients.map((c) => [c.id, c.customerName]));

    const byPeriod = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = `${r.periodYear}-${r.periodMonth}`;
      const bucket = byPeriod.get(key);
      if (bucket) bucket.push(r);
      else byPeriod.set(key, [r]);
    }

    return [...byPeriod.values()].map((group) => {
      const num = (v: unknown) => Number(v ?? 0);
      const gross = group.reduce((s, r) => s + num(r.grossSalary), 0);
      const net = group.reduce((s, r) => s + num(r.netSalary), 0);
      const esic = group.reduce((s, r) => s + num(r.esicEmployee), 0);
      const pf = group.reduce((s, r) => s + num(r.pfEmployee), 0);
      // Arrears from a corrected earlier invoice ride on top of the month's net.
      const arrears = group.reduce((s, r) => s + num(r.arrears), 0);
      const incentive = group.reduce((s, r) => s + num(r.incentive), 0);
      const incentiveEsic = group.reduce((s, r) => s + num(r.incentiveEsicEmployee), 0);
      const recovery = group.reduce((s, r) => s + num(r.advanceRecovery), 0);
      const otHours = group.reduce((s, r) => s + num((r as { overtimeHours?: unknown }).overtimeHours), 0);
      const otAmount = group.reduce((s, r) => s + num((r as { overtimeAmount?: unknown }).overtimeAmount), 0);
      const round2 = (n: number) => Math.round(n * 100) / 100;

      return {
        period_month: group[0].periodMonth,
        period_year: group[0].periodYear,
        pending_houses: heldIn(group[0].periodMonth, group[0].periodYear),
        days_worked: group.reduce((s, r) => s + Number(r.shiftDays ?? 0), 0),
        gross_salary: round2(gross),
        /** Overtime (D5, WP3.5): already inside gross_salary, shown on its own line. */
        overtime_hours: round2(otHours),
        overtime_amount: round2(otAmount),
        esic_employee: round2(esic + incentiveEsic),
        pf_employee: round2(pf),
        // ESIC + PF. Read as gross − net, this went negative once arrears
        // were part of the net. Advance recovery is its own line below.
        total_deductions: round2(esic + incentiveEsic + pf),
        arrears: round2(arrears),
        arrears_note: group.map((r) => r.arrearsNote).filter(Boolean).join('; ') || null,
        incentive: round2(incentive),
        incentive_note: group.map((r) => r.incentiveNote).filter(Boolean).join('; ') || null,
        advance_recovery: round2(recovery),
        advance_recovery_note: group.map((r) => r.advanceRecoveryNote).filter(Boolean).join('; ') || null,
        net_salary: round2(net),
        // PENDING until Finance approves it. Saying so stops "why is my money
        // not here yet" being a mystery.
        status: group.every((r) => r.status === 'PAID')
          ? 'PAID'
          : group.every((r) => r.status === 'APPROVED' || r.status === 'PAID')
            ? 'APPROVED'
            : 'PENDING',
        houses: group.map((r) => {
          const p = r.placementId ? placementById.get(r.placementId) : undefined;
          return {
            client_name: p ? clientName.get(p.clientId) ?? 'Client' : 'Client',
            placement_type: p?.placementType ?? 'PERMANENT',
            worked: p?.placementType === 'TEMPORARY'
              ? plural(Number(r.hoursWorked ?? 0), 'hour')
              : plural(Number(r.shiftDays ?? 0), 'day'),
            gross_salary: round2(num(r.grossSalary)),
          };
        }),
      };
    });
  }

  /** Months with pay still being checked by Finance — not payslips yet. */
  private async heldMonths(staffId: string) {
    const rows = await this.prisma.payrollRecord.findMany({
      where: { staffId, releasedAt: null },
      select: { periodMonth: true, periodYear: true },
      orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
    });
    const seen = new Set<string>();
    return rows
      .filter((r) => !seen.has(`${r.periodYear}-${r.periodMonth}`) && seen.add(`${r.periodYear}-${r.periodMonth}`))
      .map((r) => ({ period_month: r.periodMonth, period_year: r.periodYear }));
  }

  @Get('salary')
  @Roles(UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN)
  @ApiOperation({
    summary: 'This month’s pay, and what it is made of',
    description:
      'Reads payroll_records — the same rows the client is invoiced from. Returns the ' +
      'latest month by default; pass month and year for an older one. `houses` names ' +
      'every client the month’s pay came from.',
  })
  async getSalary(
    @Req() req: any,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId: req.user.id } });
    if (!staff) return { salary: null, message: 'No staff record is linked to this login.' };

    const [months, held, settlements] = await Promise.all([this.payMonths(staff.id), this.heldMonths(staff.id), this.finalSettlements(staff.id)]);
    const checking = (m: number, y: number) =>
      `Your salary for ${m}/${y} is being checked by Finance. The slip appears here once it is approved.`;
    const wanted = month && year
      ? months.find((m) => m.period_month === Number(month) && m.period_year === Number(year))
      : months[0];
    if (!wanted) {
      const isHeld = month && year
        ? held.find((h) => h.period_month === Number(month) && h.period_year === Number(year))
        : held[0];
      return {
        salary: null,
        awaiting_approval: held,
        final_settlements: settlements,
        message: isHeld
          ? checking(isHeld.period_month, isHeld.period_year)
          : month && year ? `No payroll for ${month}/${year}.` : 'No payroll has been run for you yet.',
      };
    }

    return { salary: wanted, awaiting_approval: held, final_settlements: settlements };
  }

  /**
   * Final settlements of ended placements (QA WP3.6): what the staff member is
   * owed at exit, once Finance has approved it — the salary screen shows it.
   */
  private async finalSettlements(staffId: string) {
    const rows = await this.prisma.$queryRaw<{
      id: string; exit_date: Date; status: string; net_payable_to_staff: string; settled_at: Date | null;
      customer_name: string | null; breakdown: { staff_side?: { label: string; amount: number }[] } | null;
    }[]>`
      SELECT es.id, es.exit_date, es.status, es.net_payable_to_staff, es.settled_at, fc.customer_name, es.breakdown
        FROM exit_settlements es LEFT JOIN finance_customers fc ON fc.id = es.client_id
       WHERE es.staff_id = ${staffId}::uuid AND es.status IN ('APPROVED','SETTLED')
       ORDER BY es.exit_date DESC`;
    return rows.map((r) => ({
      id: r.id,
      client_name: r.customer_name,
      exit_date: r.exit_date.toISOString().slice(0, 10),
      status: r.status,
      amount: Number(r.net_payable_to_staff),
      settled_at: r.settled_at?.toISOString() ?? null,
      lines: (r.breakdown?.staff_side ?? []).filter((l) => Number(l.amount) !== 0),
    }));
  }

  @Get('payslips')
  @Roles(UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Every month this staff member has been paid for',
    description: 'Newest first. Each entry carries the same shape as GET /staff/salary.',
  })
  async getPayslips(@Req() req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId: req.user.id } });
    if (!staff) return { payslips: [], total: 0, awaiting_approval: [] };
    const [months, held] = await Promise.all([this.payMonths(staff.id), this.heldMonths(staff.id)]);
    return { payslips: months, total: months.length, awaiting_approval: held };
  }

  @Get('payslips/pdf')
  @Roles(UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN)
  @ApiOperation({
    summary: 'One month’s payslip as a PDF',
    description:
      'Renders the same document HR downloads, so a staff member and the office are ' +
      'never looking at two different payslips.',
  })
  async getPayslipPdf(
    @Req() req: any,
    @Res() res: Response,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId: req.user.id } });
    if (!staff) throw new BadRequestException('No staff record is linked to this login.');

    const employee = await this.prisma.employee.findFirst({
      where: { staffApplicantId: staff.id, deletedAt: null },
      select: { id: true },
    });
    if (!employee) {
      throw new BadRequestException(
        'Your employment record is not set up yet, so a payslip cannot be issued. Ask HR to complete onboarding.',
      );
    }

    const slips = await this.payslips.listForEmployee(employee.id);
    const items: { ref: string; periodMonth: number; periodYear: number }[] =
      (slips as any)?.items ?? (Array.isArray(slips) ? slips : []);
    const wanted = month && year
      ? items.find((s) => s.periodMonth === Number(month) && s.periodYear === Number(year))
      : items[0];
    if (!wanted) {
      throw new BadRequestException(
        month && year ? `No payslip for ${month}/${year}.` : 'No payslip has been issued for you yet.',
      );
    }

    const { buffer, filename } = await this.payslips.renderPdf(employee.id, wanted.ref);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  }

  /** The staff record behind the token, or a clear refusal. */
  private async requireStaff(req: any) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { userId: req.user.id } });
    if (!staff) throw new BadRequestException('No staff record is linked to this login.');
    return staff;
  }

  @Get('bank-account')
  @ApiOperation({
    summary: 'Where this staff member is paid',
    description:
      'The account number is masked — the app only needs to show which account it is, ' +
      'and a full number on a phone screen is a liability.',
  })
  async getBankAccount(@Req() req: any) {
    const staff = await this.requireStaff(req);
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT account_holder_name, account_number, ifsc, bank_name, is_verified, verified_at
        FROM staff_bank_accounts WHERE staff_id = ${staff.id}::uuid
       ORDER BY created_at DESC LIMIT 1`;
    if (!rows.length) {
      return { bankAccount: null, message: 'No bank account on record yet. Add one to be paid.' };
    }
    const b = rows[0];
    const acc = String(b.account_number ?? '');
    return {
      bankAccount: {
        accountHolderName: b.account_holder_name,
        accountNumberMasked: acc.length > 4 ? `${'X'.repeat(acc.length - 4)}${acc.slice(-4)}` : acc,
        last4: acc.slice(-4),
        ifsc: b.ifsc,
        bankName: b.bank_name,
        verified: b.is_verified,
        verifiedAt: b.verified_at,
      },
    };
  }

  @Put('bank-account')
  @ApiOperation({
    summary: 'Add or replace the account this staff member is paid into',
    description:
      'Saving a new account clears the verified flag — a changed account has not been ' +
      'checked, and paying into an unverified one on the strength of the old check is ' +
      'how money goes to the wrong place.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['account_holder_name', 'account_number', 'ifsc'],
      properties: {
        account_holder_name: { type: 'string', example: 'Anamika Devi' },
        account_number: { type: 'string', example: '50100123456789' },
        ifsc: { type: 'string', example: 'HDFC0000133' },
        bank_name: { type: 'string', example: 'HDFC Bank' },
      },
    },
  })
  async saveBankAccount(@Req() req: any, @Body() body: any) {
    const staff = await this.requireStaff(req);
    const holder = String(body?.account_holder_name ?? '').trim();
    const account = String(body?.account_number ?? '').replace(/\s+/g, '');
    const ifsc = String(body?.ifsc ?? '').trim().toUpperCase();

    if (!holder) throw new BadRequestException('The account holder’s name is required.');
    if (!/^\d{9,18}$/.test(account)) {
      throw new BadRequestException('An account number is 9 to 18 digits.');
    }
    // The RBI format: four letters, a zero, then the branch code.
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new BadRequestException('That IFSC does not look right — it is 11 characters, like HDFC0000133.');
    }

    await this.prisma.$executeRaw`
      DELETE FROM staff_bank_accounts WHERE staff_id = ${staff.id}::uuid`;
    await this.prisma.$executeRaw`
      INSERT INTO staff_bank_accounts
        (id, staff_id, account_holder_name, account_number, ifsc, bank_name,
         is_verified, created_by, created_at, updated_at)
      VALUES (gen_random_uuid(), ${staff.id}::uuid, ${holder}, ${account}, ${ifsc},
              ${body?.bank_name ?? null}, false, ${req.user.id}::uuid, now(), now())`;

    return {
      saved: true,
      verified: false,
      message: 'Account saved. It has to be verified before a payout can go to it.',
    };
  }

  @Get('agreement')
  @ApiOperation({
    summary: 'This staff member’s agreements',
    description:
      'Read-only. Signing goes through /agreements/:id/sign with its OTP flow — that ' +
      'lives in the agreements module and is not duplicated here.',
  })
  async getAgreements(@Req() req: any) {
    const staff = await this.requireStaff(req);
    const rows = await this.prisma.agreement.findMany({
      where: { staffId: staff.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, type: true, status: true, pdfUrl: true,
        otpVerified: true, createdAt: true, updatedAt: true,
      },
    });
    return {
      agreements: rows.map((a) => ({
        id: a.id,
        type: a.type,
        status: a.status,
        signed: a.status === 'SIGNED',
        pdfUrl: a.pdfUrl,
        otpVerified: a.otpVerified,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      })),
      /** Everything below S5 needs a signed one before deployment. */
      hasSigned: rows.some((a) => a.status === 'SIGNED'),
      signAt: '/agreements/{id}/sign',
    };
  }

  @Get('video-certification')
  @ApiOperation({
    summary: 'This staff member’s video certification, and what is left',
    description:
      'Recording and uploading live in the /video-cert module; this says where they ' +
      'stand, which is what the app’s own screen needs.',
  })
  async getVideoCertification(@Req() req: any) {
    const staff = await this.requireStaff(req);
    const rows = await this.prisma.videoCertification.findMany({
      where: { staffId: staff.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, promptKey: true, reviewStatus: true, attemptNumber: true, createdAt: true, reviewNotes: true },
    });

    const seriesShort = (staff.series && STAFF_SERIES_SHORT[staff.series]) || 'MAID';
    const required = REQUIRED_VIDEO_PROMPTS[seriesShort] ?? 9;
    const approved = new Set(
      rows.filter((r) => r.reviewStatus === 'APPROVED').map((r) => r.promptKey),
    ).size;

    return {
      required,
      approved,
      // WP4.4: Home counts what the staff member has sent, not only what is approved.
      submitted: new Set(rows.map((r) => r.promptKey)).size,
      complete: approved >= required,
      submissions: rows.map((r) => ({
        id: r.id,
        promptKey: r.promptKey,
        reviewStatus: r.reviewStatus,
        attempt: r.attemptNumber,
        submittedAt: r.createdAt,
        // WP4.4: the trainer's reason, shown on a rejected video.
        reviewNote: r.reviewStatus === 'REJECTED' ? r.reviewNotes ?? null : null,
      })),
      recordAt: '/video-cert',
    };
  }

  /**
   * The employee record behind this login, which is where documents hang.
   *
   * Documents belong to an `employees` row (employee_documents.employee_id is
   * NOT NULL), and that row only exists once HR has onboarded the candidate.
   * Before then there is nothing to list, and saying so plainly beats an empty
   * array that reads as "your papers are missing".
   */
  private async requireEmployee(req: any) {
    const staff = await this.requireStaff(req);
    const employee = await this.prisma.employee.findFirst({
      where: { staffApplicantId: staff.id, deletedAt: null },
      select: { id: true },
    });
    if (!employee) {
      throw new BadRequestException(
        'HR is setting up your record. Your documents appear here once HR has finished — your RM can tell you when.',
      );
    }
    return { staff, employee };
  }

  @Get('documents')
  @ApiOperation({
    summary: 'This staff member’s own documents',
    description:
      'The app has been calling this with nothing behind it: the request fell through ' +
      'to the RM controller’s @Get(":id"), whose guard excludes STAFF, so a missing ' +
      'endpoint answered "Role \'STAFF\' is not permitted to access this resource" — a ' +
      'permissions error for something that simply did not exist. Reads the same rows ' +
      'HR sees at /documents/employee/:employeeId, scoped to the caller.',
  })
  async getDocuments(@Req() req: any) {
    const { employee } = await this.requireEmployee(req);
    const docs = (await this.documents.findByEmployee(employee.id)) ?? [];
    return {
      documents: docs.map((d: any) => ({
        id: d.id,
        type: d.type,
        status: d.status,
        docNumber: d.docNumber,
        issuedBy: d.issuedBy,
        issueDate: d.issueDate,
        validTill: d.validTill,
        uploadedAt: d.createdAt,
        uploadedBy: d.metadata?.uploadedBy ?? 'HR',
        // Set when HR rejected the staff member's own upload — shown so they know what to fix.
        rejectionRemark: d.status === REJECTED ? d.metadata?.rejection?.remark ?? null : null,
        // Both go back through this controller, where ownership is checked.
        previewUrl: `/staff/documents/${d.id}/preview`,
        downloadUrl: `/staff/documents/${d.id}/download`,
      })),
      total: docs.length,
    };
  }

  @Post('documents')
  @Roles(UserRole.STAFF)
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload one of my own documents (Aadhaar, PAN, …) — HR verifies it before it counts',
    description:
      'Multipart: `file` (PDF/JPG/PNG, max 5 MB) and the document type in `document_type` ' +
      '(or `name`, which the current app sends). The upload is saved as "Pending Verification" ' +
      'and appears on HR\'s document screen; it does not satisfy onboarding until HR verifies it. ' +
      'A pending or rejected upload of the same type is replaced; one HR already accepted is not (409).',
  })
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: {
    file: { type: 'string', format: 'binary' },
    document_type: { type: 'string', example: 'Aadhaar Card' },
    name: { type: 'string', description: 'Used as the type when document_type is absent' },
  } } })
  async uploadOwnDocument(
    @Req() req: any,
    @UploadedFile() file: Express.Multer.File,
    @Body('document_type') documentType?: string,
    @Body('name') name?: string,
  ) {
    const { employee } = await this.requireEmployee(req);
    const type = normalizeStaffDocumentType(documentType || name);
    if (!type || type.length > 60) throw new BadRequestException('document_type is required (max 60 characters)');
    const doc: any = await this.documents.upload(employee.id, type, file, {}, { by: 'STAFF', userId: req.user.id });
    return { id: doc.id, type: doc.type, status: doc.status, uploadedAt: doc.createdAt };
  }

  /**
   * Ownership, checked before any file is handed over. Without it the id is
   * the only thing between one staff member and everybody else's papers.
   */
  private async ownDocumentOr403(req: any, documentId: string) {
    const { employee } = await this.requireEmployee(req);
    const doc: any = await this.documents.findOne(documentId);
    if (doc.employeeId !== employee.id) {
      throw new ForbiddenException('That document does not belong to you.');
    }
    return doc;
  }

  @Get('documents/:id/preview')
  @ApiOperation({ summary: 'Open one of this staff member’s own documents' })
  async previewDocument(@Req() req: any, @Param('id') id: string, @Res() res: Response) {
    await this.ownDocumentOr403(req, id);
    const { stream, mimeType, originalName } = await this.documents.getFileDetails(id);
    sendStoredFile(res, stream, mimeType, 'inline', originalName);
  }

  @Get('documents/:id/download')
  @ApiOperation({ summary: 'Save one of this staff member’s own documents' })
  async downloadDocument(@Req() req: any, @Param('id') id: string, @Res() res: Response) {
    await this.ownDocumentOr403(req, id);
    const { stream, mimeType, originalName } = await this.documents.getFileDetails(id);
    sendStoredFile(res, stream, mimeType, 'attachment', originalName);
  }

  @Get('notifications')
  @ApiOperation({
    summary: 'This staff member’s in-app notifications',
    description:
      'The same rows /notifications/in-app serves, scoped to the caller, so the app ' +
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
        // e.g. QUIZ_RESCHEDULED / QUIZ_PASSED / QUIZ_FAILED — lets the app deep-link.
        type: n.template ?? null,
        data: (({ push: _push, ...rest }) => rest)((n.payload ?? {}) as Record<string, unknown>),
      })),
      unread: rows.filter((n) => n.readAt === null).length,
    };
  }
}
