import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, PipelineStage, UserRole, StaffAttendanceStatus, TerminalOutcome } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PipelineFsmService, PipelineStage as FsmStage } from '../pipeline/pipeline-fsm.service';
import { AuthUser, resolveStaffScope, assertStaffAccess } from '../../common/guards/branch-scope.util';
import { toStaffDto, parseCreateStaffBody, mapSeriesFromShort, mapSeriesToShort } from '../../common/mappers/staff.mapper';
import { StaffService } from '../staff/staff.service';
import { TrackingService } from '../tracking/tracking.service';
import { heldVisit, visitsOf, workedHoursOf } from '../tracking/shift-visits';
import { PayrollService } from '../payroll/payroll.service';
import { UserProvisioningService } from '../auth/user-provisioning.service';
import { FinanceCustomerService } from '../finance/customer/customer.service';
import { parseClientProfileBody } from '../../common/utils/client-profile.util';
import { activeServiceableCities, staffProfileMissing } from '../staff/staff-profile.rules';
import {
  BRANCH_AREA_CONFIG,
  DELHI_BRANCH_ID,
  PUNE_BRANCH_ID,
  MUMBAI_BRANCH_ID,
} from './branch-areas.config';
import * as crypto from 'crypto';
import { isStage25Enabled } from '../../common/config/active-series';
import { alertStaff } from '../../common/notify/office-alert';
import { assertDayOpenForOfficeMark } from '../../common/attendance/office-mark-guard';

// Spec (HomeGenny_StageDescriptions, S1 Series Differences): "branch-configurable
// but typically" these amounts. Keyed on the raw StaffSeries enum, not the
// short RM-facing code, so it works straight off created.series_db.
const SERIES_DEPOSIT_DEFAULTS: Record<string, number> = {
  MAID: 500,
  UNSKILLED_CARE: 1000,
  SKILLED_CARE: 1500,
  DRIVER: 2000,
  COOK: 1000,
};

const KANBAN_STAGES: PipelineStage[] = [
  'S1_INTAKE',
  'S2_VERIFY',
  'S2_5_ASSESS',
  'S3_TRAIN',
  'S4_AGREEMENTS',
  'S5_DEPLOY',
  'DEFERRED',
  'TERMINAL',
];

/**
 * Stage 2.5 runs only while Driver does. A paused 2.5 still gets its column if
 * somebody is sitting in it, so nobody disappears from the board.
 */
function kanbanStages(occupied: (stage: PipelineStage) => boolean): PipelineStage[] {
  return KANBAN_STAGES.filter((s) => s !== 'S2_5_ASSESS' || isStage25Enabled() || occupied(s));
}

/** A HOLD open this long is flagged `overdue` on /rm/holds — surfaced, not acted on. */
const HOLD_OVERDUE_DAYS = 7;

@Injectable()
export class RmService {
  private readonly logger = new Logger(RmService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fsm: PipelineFsmService,
    private readonly staffService: StaffService,
    private readonly events: EventEmitter2,
    private readonly payroll: PayrollService,
    private readonly userProvisioning: UserProvisioningService,
    private readonly customers: FinanceCustomerService,
    private readonly tracking: TrackingService,
  ) {}

  private staffWhere(scope: ReturnType<typeof resolveStaffScope>): Prisma.StaffApplicantWhereInput {
    return {
      deletedAt: null,
      ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
      ...(scope.branchId ? { branchId: scope.branchId } : {}),
    };
  }

  async getDashboard(user: AuthUser) {
    try {
      const scope = resolveStaffScope(user, {});
      const base = this.staffWhere(scope);
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);

      const placementWhere = {
        ...(scope.rmId ? { rmId: scope.rmId } : {}),
        ...(scope.branchId ? { branchId: scope.branchId } : {}),
      };

      const [
        total_staff,
        active_pipeline,
        pending_verification,
        training_queue,
        deployment_queue,
        deferred_cases,
        trial_placements,
        active_placements,
        monthly_placements,
        open_incidents,
        pending_shifts,
        pending_video,
      ] = await Promise.all([
        this.prisma.staffApplicant.count({ where: base }).catch(() => 0),
        this.prisma.staffApplicant.count({
          where: { ...base, pipelineStage: { not: 'TERMINAL' } },
        }).catch(() => 0),
        this.prisma.staffApplicant.count({
          where: { ...base, pipelineStage: 'S2_VERIFY' },
        }).catch(() => 0),
        this.prisma.staffApplicant.count({
          where: { ...base, pipelineStage: 'S3_TRAIN' },
        }).catch(() => 0),
        this.prisma.staffApplicant.count({
          where: { ...base, pipelineStage: 'S4_AGREEMENTS' },
        }).catch(() => 0),
        this.prisma.staffApplicant.count({
          where: { ...base, pipelineStage: 'DEFERRED' },
        }).catch(() => 0),
        this.prisma.placement.count({
          where: { status: 'TRIAL', ...placementWhere },
        }).catch(() => 0),
        this.prisma.placement.count({
          where: { status: { in: ['TRIAL', 'CONFIRMED'] }, ...placementWhere },
        }).catch(() => 0),
        this.prisma.placement.count({
          where: { createdAt: { gte: monthStart }, ...placementWhere },
        }).catch(() => 0),
        this.prisma.incident.count({
          where: {
            status: 'OPEN',
            ...(scope.rmId ? { rmId: scope.rmId } : {}),
          },
        }).catch(() => 0),
        this.prisma.shiftLog.count({
          where: {
            status: 'PENDING',
            staff: scope.rmId
              ? { assignedRmId: scope.rmId }
              : scope.branchId
                ? { branchId: scope.branchId }
                : {},
          },
        }).catch(() => 0),
        this.prisma.videoCertification.count({
          where: {
            reviewStatus: 'PENDING',
            staff: scope.rmId
              ? { assignedRmId: scope.rmId, deletedAt: null }
              : { deletedAt: null },
          },
        }).catch(() => 0),
      ]);

      const row = {
        total_staff,
        active_pipeline,
        pending_verification,
        pending_video,
        trial_placements,
        active_placements,
        training_queue,
        deployment_queue,
        deferred_cases,
        monthly_placements,
        open_incidents,
        pending_shifts,
      };

      const stageCounts = await this.prisma.staffApplicant.groupBy({
        by: ['pipelineStage'],
        where: {
          deletedAt: null,
          ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
          ...(scope.branchId ? { branchId: scope.branchId } : {}),
        },
        _count: true,
      }).catch(() => []);

      const countOf = (stage: PipelineStage) =>
        (stageCounts as { pipelineStage: string; _count: number }[]).find((s) => s.pipelineStage === stage)?._count ?? 0;
      const funnel = kanbanStages((s) => countOf(s) > 0).map((stage) => ({ stage, count: countOf(stage) }));

      const seriesDist = await this.prisma.staffApplicant.groupBy({
        by: ['series'],
        where: {
          deletedAt: null,
          pipelineStage: { not: 'TERMINAL' },
          ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
        },
        _count: true,
      }).catch(() => []);

      return {
        kpis: row,
        funnel,
        seriesDistribution: (seriesDist as { series: string; _count: number }[]).map((s) => ({
          series: s.series,
          count: s._count,
        })),
      };
    } catch {
      return {
        kpis: {
          total_staff: 0, active_pipeline: 0, pending_verification: 0,
          pending_video: 0, trial_placements: 0, active_placements: 0,
          training_queue: 0, deployment_queue: 0, deferred_cases: 0,
          monthly_placements: 0, open_incidents: 0, pending_shifts: 0,
        },
        funnel: [],
        seriesDistribution: [],
      };
    }
  }

  async getKanban(
    user: AuthUser,
    params: { search?: string; series?: string; limit?: number },
  ) {
    const scope = resolveStaffScope(user, {});
    const where: Prisma.StaffApplicantWhereInput = {
      deletedAt: null,
      ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
      ...(scope.branchId ? { branchId: scope.branchId } : {}),
    };
    if (params.series) where.series = mapSeriesFromShort(params.series);
    if (params.search) {
      where.OR = [
        { staffCode: { contains: params.search, mode: 'insensitive' } },
        { fullName: { contains: params.search, mode: 'insensitive' } },
      ];
    }

    const items = await this.prisma.staffApplicant.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: params.limit ?? 500,
      include: {
        assignedRm: { select: { id: true, fullName: true } },
        deposits: { orderBy: { createdAt: 'desc' }, take: 1 },
        stageHolds: { where: { releasedAt: null }, orderBy: { heldAt: 'asc' } },
      },
    });

    const columns = kanbanStages((s) => items.some((i) => i.pipelineStage === s)).reduce(
      (acc, stage) => {
        acc[stage] = items
          .filter((i) => i.pipelineStage === stage)
          .map(toStaffDto);
        return acc;
      },
      {} as Record<string, ReturnType<typeof toStaffDto>[]>,
    );

    return { columns, total: items.length };
  }

  async advanceStage(
    user: AuthUser,
    staffId: string,
    toStage: string,
    reasonCode?: string,
    payload?: Record<string, unknown>,
    terminalOutcome?: string,
  ) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { id: staffId, deletedAt: null },
    });
    if (!staff) throw new NotFoundException(`Staff ${staffId} not found`);
    if (user.role === UserRole.RM && staff.assignedRmId !== user.id) {
      throw new ForbiddenException('Not assigned to this staff member');
    }

    await this.fsm.advanceStage({
      staffId,
      toStage: toStage as FsmStage,
      actorId: user.id,
      reasonCode,
      payload,
      terminalOutcome: terminalOutcome as TerminalOutcome | undefined,
    });

    const updated = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
    this.events.emit('realtime.broadcast', {
      channel: 'pipeline',
      event: 'pipeline.stage_changed',
      data: { staffId, toStage, fromStage: staff.pipelineStage },
    });
    return updated ? toStaffDto(updated) : null;
  }

  async processIntake(user: AuthUser, body: Record<string, unknown>) {
    const aadhaar = String(body.aadhaar_number ?? '');
    const phone = String(body.mobile ?? body.phone ?? '');
    const restricted = await this.staffService.checkRestrictedList(aadhaar, phone);

    const intakeBody = {
      ...body,
      assigned_rm_id: user.role === UserRole.RM ? user.id : body.assigned_rm_id,
      branch_id: user.branchId ?? body.branch_id,
    };

    if (restricted.found) {
      const row = await this.prisma.staffApplicant.create({
        data: {
          ...parseCreateStaffBody(intakeBody),
          pipelineStage: 'TERMINAL',
          restrictedListFlag: true,
          terminalOutcome: 'DENIED',
          currentScenarioCode: 'RESTRICTED',
        },
      });
      await this.prisma.pipelineEvent.create({
        data: {
          staffId: row.id,
          eventType: 'RESTRICTED_LIST_HIT',
          fromStage: 'S1_INTAKE',
          toStage: 'TERMINAL',
          actorId: user.id,
          reasonCode: restricted.reason ?? 'RESTRICTED',
          payload: { aadhaar_hash: crypto.createHash('sha256').update(aadhaar).digest('hex') },
        },
      });
      this.events.emit('scenario.triggered', {
        staffId: row.id,
        code: 'RESTRICTED',
        effect: { notify: 'BM' },
      });
      return { outcome: 'RESTRICTED', staff: toStaffDto(row) };
    }

    if (phone) {
      await this.userProvisioning.assertPhoneAvailable(phone, body.email ? String(body.email) : undefined);
    }

    const created = await this.staffService.create(intakeBody, user.id);
    if (created.mobile) {
      await this.userProvisioning.linkLightweightStaffAccount({
        staffApplicantId: created.id as string,
        phone: created.mobile as string,
        fullName: created.full_name as string,
        email: created.email as string | undefined,
        branchId: created.branch_id as string | null,
      });
    }
    // RM previously had to know/type the correct series-specific deposit
    // figure themselves — nothing defaulted it. Per spec: DR ₹2,000, SC
    // ₹1,500, UC ₹1,000, Maid ₹500 (branch-configurable "typical" amounts).
    // Still opt-in (only creates a Deposit row if the RM signalled one via
    // an explicit amount or `deposit_collected: true`) — this only removes
    // the need to know the right number, it doesn't force a deposit onto
    // every intake.
    const depositAmount = body.deposit_amount != null
      ? Number(body.deposit_amount)
      : (body.deposit_collected ? SERIES_DEPOSIT_DEFAULTS[String(created.series_db)] : undefined);
    if (depositAmount != null) {
      await this.prisma.deposit.create({
        data: {
          staffId: created.id as string,
          amount: depositAmount,
          status: body.deposit_collected ? 'COLLECTED' : 'PENDING',
          collectedAt: body.deposit_collected ? new Date() : undefined,
        },
      });
    }

    if (body.advance_to_verify !== false) {
      await this.advanceStage(user, created.id as string, 'S2_VERIFY', 'INTAKE_COMPLETE', {
        referral_source: body.referral_source,
      });
    }

    const staff = await this.prisma.staffApplicant.findUnique({
      where: { id: created.id as string },
    });
    return { outcome: 'ADVANCE_S2', staff: staff ? toStaffDto(staff) : created };
  }

  /** Active RM users, for non-RM intake callers (HR/BM/ADMIN) to pick an assignee. */
  async listRmUsers() {
    const rows = await this.prisma.user.findMany({
      where: { role: UserRole.RM, isActive: true },
      select: { id: true, fullName: true, branchId: true },
      orderBy: { fullName: 'asc' },
    });
    return rows.map((r) => ({ id: r.id, full_name: r.fullName, branch_id: r.branchId }));
  }

  /**
   * Staff who self-registered from the app: at S1_INTAKE with only a mobile
   * number (since 2026-10-21; earlier sign-ups went straight to S2_VERIFY),
   * and no assignedRmId — there was no RM in that flow to set one. Each row
   * carries intake_complete / intake_missing for the "Complete S1" button. Not scoped by RM
   * or branch (a self-registered row has neither), unlike every other staff
   * list in this service.
   */
  async listUnassignedStaff() {
    const rows = await this.prisma.staffApplicant.findMany({
      where: { assignedRmId: null, deletedAt: null, pipelineStage: { not: 'TERMINAL' } },
      orderBy: { createdAt: 'asc' },
    });
    // profile_missing: every S1 field the staff hasn't filled in yet (the app profile's list).
    return rows.map((r) => ({
      ...toStaffDto(r),
      profile_missing: r.pipelineStage === 'S1_INTAKE' ? staffProfileMissing(r) : [],
    }));
  }

  /**
   * First RM to claim an unassigned (self-registered) staff member gets it.
   * `updateMany`'s WHERE is what makes this safe under a race — Postgres
   * applies it atomically, so two RMs claiming the same staff member at the
   * same instant can't both succeed; whichever loses gets count 0 and a 409,
   * not a stage where both believe they own it.
   *
   * Also fills in the branch, from the claiming RM, since self-registration
   * couldn't set one either — branch-scoped views (BM's filter, attendance)
   * need it from here on.
   */
  async claimStaff(user: AuthUser, staffId: string) {
    const staff = await this.prisma.staffApplicant.findFirst({
      where: { id: staffId, deletedAt: null },
    });
    if (!staff) throw new NotFoundException(`Staff ${staffId} not found`);
    if (staff.assignedRmId) {
      throw new ConflictException(
        staff.assignedRmId === user.id
          ? 'You already claimed this staff member.'
          : 'This staff member has already been claimed by another RM.',
      );
    }

    const { count } = await this.prisma.staffApplicant.updateMany({
      where: { id: staffId, assignedRmId: null },
      data: { assignedRmId: user.id, branchId: staff.branchId ?? user.branchId },
    });
    if (count === 0) {
      throw new ConflictException('This staff member has already been claimed by another RM.');
    }

    await this.prisma.pipelineEvent.create({
      data: {
        staffId,
        eventType: 'STAFF_CLAIMED',
        fromStage: staff.pipelineStage,
        toStage: staff.pipelineStage,
        actorId: user.id,
        payload: { self_registered: Boolean((staff.metadata as Record<string, unknown> | null)?.self_registered) },
      },
    });

    const updated = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
    return toStaffDto(updated!);
  }

  /**
   * "Complete S1" for a staff member who signed up from the app with a mobile
   * number only: the RM calls them and fills in name / DOB / address / series
   * (plus anything else S1 collects). An unclaimed one is claimed by whoever
   * completes it. Then, like an RM intake: a restricted-list hit ends the case
   * (TERMINAL / DENIED), otherwise the staff moves to S2_VERIFY unless
   * advance_to_verify is false.
   */
  async completeIntake(user: AuthUser, staffId: string, body: Record<string, unknown>) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { id: staffId, deletedAt: null } });
    if (!staff) throw new NotFoundException(`Staff ${staffId} not found`);
    if (user.role === UserRole.RM && staff.assignedRmId && staff.assignedRmId !== user.id) {
      throw new ForbiddenException('This staff member belongs to another RM.');
    }

    const { staff: updated, restricted } = await this.staffService.completeIntake(staffId, body, user.id);

    if (!updated.assignedRmId && user.role === UserRole.RM) {
      const { count } = await this.prisma.staffApplicant.updateMany({
        where: { id: staffId, assignedRmId: null },
        data: { assignedRmId: user.id, branchId: updated.branchId ?? user.branchId },
      });
      if (count) {
        await this.prisma.pipelineEvent.create({
          data: {
            staffId,
            eventType: 'STAFF_CLAIMED',
            fromStage: updated.pipelineStage,
            toStage: updated.pipelineStage,
            actorId: user.id,
            payload: { self_registered: true, via: 'complete_intake' },
          },
        });
      }
    }

    if (restricted.found) {
      await this.fsm.advanceStage({
        staffId,
        toStage: 'TERMINAL' as FsmStage,
        actorId: user.id,
        reasonCode: restricted.reason ?? 'RESTRICTED',
        terminalOutcome: 'DENIED' as TerminalOutcome,
      });
      await this.prisma.staffApplicant.update({ where: { id: staffId }, data: { currentScenarioCode: 'RESTRICTED' } });
      this.events.emit('scenario.triggered', { staffId, code: 'RESTRICTED', effect: { notify: 'BM' } });
      const row = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
      return { outcome: 'RESTRICTED', staff: toStaffDto(row!) };
    }

    const depositAmount = body.deposit_amount != null && body.deposit_amount !== ''
      ? Number(body.deposit_amount)
      : (body.deposit_collected ? SERIES_DEPOSIT_DEFAULTS[String(updated.series)] : undefined);
    if (depositAmount != null && Number.isFinite(depositAmount)) {
      await this.prisma.deposit.create({
        data: {
          staffId,
          amount: depositAmount,
          status: body.deposit_collected ? 'COLLECTED' : 'PENDING',
          collectedAt: body.deposit_collected ? new Date() : undefined,
        },
      });
    }

    if (body.advance_to_verify !== false) {
      await this.fsm.advanceStage({
        staffId,
        toStage: 'S2_VERIFY' as FsmStage,
        actorId: user.id,
        reasonCode: 'INTAKE_COMPLETE',
        payload: { referral_source: body.referral_source, self_registered: true },
      });
      this.events.emit('realtime.broadcast', {
        channel: 'pipeline',
        event: 'pipeline.stage_changed',
        data: { staffId, toStage: 'S2_VERIFY', fromStage: 'S1_INTAKE' },
      });
    }
    const row = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
    return { outcome: body.advance_to_verify !== false ? 'ADVANCE_S2' : 'SAVED', staff: toStaffDto(row!) };
  }

  /**
   * Clients who signed up from the app. They have no RM of their own until a
   * request or a placement gives them one, so every RM/BM/Admin sees the same
   * list — newest first, with what is still missing and whether they have
   * asked for staff yet. `?status=pending` keeps only those still missing
   * something or with no request.
   */
  async listClientLeads(status?: string) {
    const rows = await this.prisma.financeCustomer.findMany({
      where: { metadata: { path: ['self_registered'], equals: true } },
      orderBy: { createdAt: 'desc' },
      take: 300,
      include: {
        user: { select: { id: true, phone: true, email: true, fullName: true, lastLoginAt: true } },
        _count: { select: { staffRequests: true } },
        staffRequests: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, requestNo: true, status: true, createdAt: true } },
      },
    });
    const out = rows.map((c) => {
      const missing = FinanceCustomerService.missingProfileFields({
        customer_name: c.customerName, address: c.address, city: c.city, pincode: c.pincode, metadata: c.metadata,
      });
      const meta = (c.metadata ?? {}) as Record<string, unknown>;
      return {
        id: c.id,
        name: missing.includes('name') ? null : c.customerName,
        phone: c.user?.phone ?? null,
        email: c.user?.email ?? null,
        address: c.address,
        city: c.city,
        state: c.state,
        pincode: c.pincode,
        pan_card: c.panCard,
        gstn: c.gstn,
        unit_code: c.unitCode,
        profile_complete: missing.length === 0,
        profile_missing: missing,
        request_count: c._count.staffRequests,
        last_request: c.staffRequests[0]
          ? { id: c.staffRequests[0].id, request_no: c.staffRequests[0].requestNo, status: c.staffRequests[0].status, created_at: c.staffRequests[0].createdAt }
          : null,
        lead_notes: Array.isArray(meta.lead_notes) ? meta.lead_notes : [],
        registered_at: c.createdAt,
        last_login_at: c.user?.lastLoginAt ?? null,
      };
    });
    return status === 'pending' ? out.filter((c) => !c.profile_complete || c.request_count === 0) : out;
  }

  /** The RM fills in a client lead's profile on a call (PAN/GST included), and/or leaves a note. */
  async updateClientLead(user: AuthUser, customerId: string, body: Record<string, unknown>) {
    const c = await this.prisma.financeCustomer.findUnique({ where: { id: customerId } });
    if (!c) throw new NotFoundException('Client not found.');
    const p = parseClientProfileBody(body ?? {}, await activeServiceableCities(this.prisma));
    if (p.email !== undefined && c.userId) {
      const taken = await this.prisma.user.findFirst({ where: { email: p.email, NOT: { id: c.userId } }, select: { id: true } });
      if (taken) throw new BadRequestException('Another account already uses this email.');
    }
    await this.customers.completeProfile(customerId, {
      name: p.name, address: p.address, city: p.city, state: p.state, pincode: p.pincode, pan_card: p.pan_card, gstn: p.gstn,
    });
    if (p.lat !== undefined) {
      await this.prisma.financeCustomer.update({ where: { id: customerId }, data: { lat: p.lat, lng: p.lng } });
    }
    if (c.userId && (p.name !== undefined || p.email !== undefined)) {
      await this.prisma.user.update({
        where: { id: c.userId },
        data: { ...(p.name !== undefined ? { fullName: p.name } : {}), ...(p.email !== undefined ? { email: p.email } : {}) },
      });
    }
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 1000) : '';
    if (note) {
      const fresh = await this.prisma.financeCustomer.findUnique({ where: { id: customerId }, select: { metadata: true } });
      const meta = (fresh?.metadata ?? {}) as Record<string, unknown>;
      const notes = Array.isArray(meta.lead_notes) ? meta.lead_notes : [];
      await this.prisma.financeCustomer.update({
        where: { id: customerId },
        data: {
          metadata: {
            ...meta,
            lead_notes: [...notes, { at: new Date().toISOString(), by: user.id, text: note }].slice(-50),
          } as Prisma.InputJsonValue,
        },
      });
    }
    const leads = await this.listClientLeads();
    return leads.find((l) => l.id === customerId) ?? null;
  }

  async listIncidents(user: AuthUser, status?: string) {
    const scope = resolveStaffScope(user, {});
    return this.prisma.incident.findMany({
      where: {
        ...(scope.rmId ? { rmId: scope.rmId } : {}),
        ...(status ? { status: status as never } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        staff: { select: { id: true, staffCode: true, fullName: true, series: true } },
        _count: { select: { comments: true } },
      },
    });
  }

  async createIncident(user: AuthUser, body: Record<string, unknown>) {
    const staffId = body.staff_id ? String(body.staff_id) : undefined;
    let staff: { assignedRmId: string | null; branchId: string | null } | null = null;
    if (staffId) {
      staff = await this.prisma.staffApplicant.findUnique({
        where: { id: staffId },
        select: { assignedRmId: true, branchId: true },
      });
      if (!staff) throw new NotFoundException('Staff not found');
      if (user.role === UserRole.RM && staff.assignedRmId !== user.id) {
        throw new ForbiddenException('Not assigned to this staff member');
      }
    }

    // Fill in the client/placement the staff member is currently deployed on,
    // so an RM-raised incident carries the same context a client-filed one
    // does — without it the incident cannot be traced back to an engagement.
    let placement: { id: string; clientId: string | null; branchId: string | null; rmId: string | null } | null = null;
    if (staffId && !body.placement_id) {
      placement = await this.prisma.placement.findFirst({
        where: { staffId, status: { in: ['TRIAL', 'CONFIRMED'] } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, clientId: true, branchId: true, rmId: true },
      });
    }

    // rmId is who has to act on this, NOT who typed it in. It was `user.id`,
    // so a BM or Admin raising an incident put it in their own inbox and the
    // staff member's actual RM — the person who has to work it — never saw it.
    const owningRmId =
      (staffId ? staff?.assignedRmId : null) ??
      placement?.rmId ??
      (user.role === UserRole.RM ? user.id : null);

    return this.prisma.incident.create({
      data: {
        staffId,
        type: body.type as never,
        title: String(body.title),
        description: body.description ? String(body.description) : undefined,
        rmId: owningRmId ?? undefined,
        branchId: staff?.branchId ?? placement?.branchId ?? user.branchId ?? undefined,
        clientId: body.client_id ? String(body.client_id) : (placement?.clientId ?? undefined),
        placementId: body.placement_id ? String(body.placement_id) : (placement?.id ?? undefined),
        evidenceUrls: (body.evidence_urls as string[]) ?? [],
      },
    });
  }

  /**
   * Shift logs for the RM's Shifts page (QA_FIX_PLAN WP2.1).
   * status = PENDING | APPROVED | REJECTED | FLAGGED, or HELD for every shift
   * that was away from the house or had no location (whatever its status).
   * Each row carries the client, the distances and the selfie links.
   */
  async listShiftLogs(user: AuthUser, status?: string) {
    const scope = resolveStaffScope(user, {});
    const held = status?.toUpperCase() === 'HELD';
    const wanted = !held && status ? status.toUpperCase() : null;
    if (wanted && !['PENDING', 'APPROVED', 'REJECTED', 'FLAGGED'].includes(wanted)) {
      throw new BadRequestException('status must be PENDING, APPROVED, REJECTED, FLAGGED or HELD.');
    }
    const rows = await this.prisma.shiftLog.findMany({
      where: {
        ...(wanted ? { status: wanted as never } : {}),
        ...(scope.rmId
          ? { staff: { assignedRmId: scope.rmId } }
          : scope.branchId
            ? { staff: { branchId: scope.branchId } }
            : {}),
      },
      orderBy: [{ shiftDate: 'desc' }, { checkInAt: 'desc' }],
      take: held ? 400 : 100,
      include: {
        staff: { select: { staffCode: true, fullName: true, series: true, mobile: true } },
      },
    });
    const m = (r: { metadata: Prisma.JsonValue }) => (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>;
    const list = (held ? rows.filter((r) => heldVisit(r)) : rows).slice(0, 100);
    const placementIds = [...new Set(list.map((r) => r.placementId).filter((x): x is string => !!x))];
    const placements = placementIds.length
      ? await this.prisma.placement.findMany({ where: { id: { in: placementIds } }, select: { id: true, clientId: true } })
      : [];
    const clientIds = [...new Set(placements.map((p) => p.clientId))];
    const clients = clientIds.length
      ? await this.prisma.financeCustomer.findMany({ where: { id: { in: clientIds } }, select: { id: true, customerName: true } })
      : [];
    const clientOf = new Map(placements.map((p) => [p.id, clients.find((c) => c.id === p.clientId)?.customerName ?? null]));
    const file = (v: unknown) => (typeof v === 'string' ? `/api/v1/care-files/${v}` : null);
    const n = (v: unknown) => (typeof v === 'number' ? v : null);
    return list.map((r) => {
      // The visit the RM has to look at: the latest one away from the house or
      // without a location, else the latest visit of the day (WP2.2).
      const visits = visitsOf(r);
      const v = heldVisit(r) ?? visits[visits.length - 1];
      return {
        ...r,
        client_name: r.placementId ? clientOf.get(r.placementId) ?? null : null,
        check_in_distance_m: n(v?.in_distance_m),
        check_out_distance_m: n(v?.out_distance_m),
        check_in_hold: v?.in_hold ?? null,
        check_out_hold: v?.out_hold ?? null,
        selfie_in_url: file(v?.in_selfie_id),
        selfie_out_url: file(v?.out_selfie_id),
        worked_hours: r.checkInAt ? workedHoursOf(r) : null,
        visits: visits.map((x) => ({
          in: x.in, out: x.out, in_distance_m: n(x.in_distance_m), out_distance_m: n(x.out_distance_m),
          in_hold: x.in_hold ?? null, out_hold: x.out_hold ?? null,
          selfie_in_url: file(x.in_selfie_id), selfie_out_url: file(x.out_selfie_id),
        })),
        reviewable: r.status === 'PENDING' || r.status === 'FLAGGED',
      };
    });
  }

  /** The day-end absent job for one finished day (QA WP2.5). */
  async closeNoShowDay(date?: string) {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('date (YYYY-MM-DD) is required.');
    return { date, marked: await this.tracking.markNoShowAbsent(date) };
  }

  /** Today's no-shows in the caller's scope (QA WP2.5). */
  noShows(user: AuthUser) {
    return this.tracking.noShowsForOffice(user);
  }

  async reviewShift(
    user: AuthUser,
    id: string,
    action: 'APPROVED' | 'REJECTED' | 'FLAGGED',
    notes?: string,
  ) {
    if (!['APPROVED', 'REJECTED', 'FLAGGED'].includes(action)) {
      throw new BadRequestException('action must be APPROVED, REJECTED or FLAGGED.');
    }
    const note = typeof notes === 'string' ? notes.trim() : '';
    if (action === 'REJECTED' && note.length < 3) {
      throw new BadRequestException('Say why the shift is rejected (a short note) — the staff member sees it.');
    }
    const log = await this.prisma.shiftLog.findUnique({
      where: { id },
      include: { staff: true },
    });
    if (!log) throw new NotFoundException('Shift log not found');
    if (user.role === UserRole.RM && log.staff.assignedRmId !== user.id) {
      throw new ForbiddenException('Not assigned to this staff member');
    }
    // Only a shift waiting for review, and only once: the second of two
    // clicks (or two RMs) is refused instead of flipping the day back.
    const claimed = await this.prisma.shiftLog.updateMany({
      where: { id, status: { in: ['PENDING', 'FLAGGED'] } },
      data: {
        status: action,
        approvedBy: user.id,
        notes: note || log.notes,
      },
    });
    if (!claimed.count) {
      throw new ConflictException(`This shift was already ${String(log.status).toLowerCase()} — refresh the list.`);
    }
    const updated = (await this.prisma.shiftLog.findUnique({ where: { id } }))!;

    // Approving a shift log (staff's own check-in/check-out) previously had no
    // effect on invoicing at all — GET/POST /rm/attendance/:staffId/invoice-preview
    // and generate-invoice read from StaffDailyAttendance, a completely separate
    // table only ever written by RM's own PUT /rm/attendance. A staff member could
    // check in every day, have every shift approved here, and still show 0
    // billable days on the invoice because nothing ever synced the two. Mirror the
    // approved shift into StaffDailyAttendance (same upsert shape as
    // markAttendance() above) so approval is the single action that makes a day
    // billable — RM no longer has to separately re-enter the same date via
    // PUT /rm/attendance for a day that was already approved here.
    if (action === 'APPROVED' && log.placementId) {
      const placement = await this.prisma.placement.findUnique({ where: { id: log.placementId } });
      if (placement) {
        // Keyed by placement as well as date: the shift log already knows which
        // client it was worked at, and a staff member can now have a second one
        // the same day. See docs/HOURLY_MULTI_CLIENT_PLAN.md §S1.
        // The day's visits added up (WP2.2), not first check-in to last check-out.
        const shiftHours = log.checkInAt && log.checkOutAt ? workedHoursOf(log) : null;

        await this.prisma.staffDailyAttendance.upsert({
          where: {
            staffId_placementId_attendanceDate: {
              staffId: log.staffId,
              placementId: placement.id,
              attendanceDate: log.shiftDate,
            },
          },
          create: {
            staffId: log.staffId,
            placementId: placement.id,
            branchId: placement.branchId,
            attendanceDate: log.shiftDate,
            status: 'PRESENT',
            hoursWorked: shiftHours,
            markedBy: user.id,
            // Still the staff member's own check-in, so the client confirms it.
            source: 'STAFF_APP',
            clientStatus: 'PENDING',
          },
          update: {
            status: 'PRESENT',
            branchId: placement.branchId,
            // The check-in/out times are the staff member's own record of the
            // day, so they win over anything entered from a desk.
            ...(shiftHours != null ? { hoursWorked: shiftHours } : {}),
            markedBy: user.id,
          },
        }).catch((e) => this.logger.warn(`Could not sync shift approval to daily attendance: ${e.message}`));
      }
      // A live-in stay held for review gets its later days now.
      await this.tracking.markLiveInDays(updated, user.id).catch(() => 0);
    } else if (action === 'REJECTED' && log.placementId) {
      // Not worked as recorded: the staff app's day for it is not billable.
      // An HR or RM entry for the same day is left alone.
      await this.prisma.staffDailyAttendance.deleteMany({
        where: { staffId: log.staffId, placementId: log.placementId, attendanceDate: log.shiftDate, source: 'STAFF_APP' },
      }).catch(() => undefined);
    }

    // The staff member hears the decision (FLAGGED keeps it waiting, so no message).
    if (action !== 'FLAGGED' && log.staff.userId) {
      const day = log.shiftDate.toISOString().slice(0, 10);
      await this.prisma.notification.create({
        data: {
          userId: log.staff.userId,
          title: action === 'APPROVED' ? 'Shift approved' : 'Shift rejected',
          body: action === 'APPROVED'
            ? `Your RM approved your shift of ${day}.`
            : `Your RM rejected your shift of ${day}: ${note}`,
          template: action === 'APPROVED' ? 'SHIFT_APPROVED' : 'SHIFT_REJECTED',
          payload: { shift_id: id, date: day, ...(note ? { note } : {}) },
          channel: 'IN_APP',
          status: 'SENT',
          sentAt: new Date(),
        },
      }).catch((e) => this.logger.warn(`shift review notice failed: ${e.message}`));
    }

    return updated;
  }

  async listDeferred(user: AuthUser) {
    const scope = resolveStaffScope(user, {});
    return this.prisma.deferredRecord.findMany({
      where: {
        // Only the deferral in progress — a staff deferred twice has an older,
        // already-resumed record too, and listed it twice.
        resumeAt: null,
        staff: {
          pipelineStage: 'DEFERRED',
          deletedAt: null,
          ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
        },
      },
      orderBy: { deferredAt: 'asc' },
      take: 100,
      include: {
        staff: {
          select: {
            id: true,
            staffCode: true,
            fullName: true,
            series: true,
            currentScenarioCode: true,
          },
        },
      },
    });
  }

  private async staffForAction(user: AuthUser, staffId: string) {
    const staff = await this.prisma.staffApplicant.findFirst({ where: { id: staffId, deletedAt: null } });
    if (!staff) throw new NotFoundException(`Staff ${staffId} not found`);
    if (user.role === UserRole.RM && staff.assignedRmId !== user.id) {
      throw new ForbiddenException('Not assigned to this staff member');
    }
    if (user.role === UserRole.BM && user.branchId && staff.branchId !== user.branchId) {
      throw new ForbiddenException('Staff is not in your branch');
    }
    return staff;
  }

  async placeHold(
    user: AuthUser,
    staffId: string,
    body: { reason?: string; stage?: string; notes?: string },
  ) {
    await this.staffForAction(user, staffId);
    const hold = await this.fsm.placeHold({
      staffId,
      actorId: user.id,
      reason: String(body.reason ?? ''),
      stage: body.stage,
      notes: body.notes,
    });
    this.events.emit('realtime.broadcast', {
      channel: 'pipeline',
      event: 'pipeline.stage_changed',
      data: { staffId, hold: 'placed', stage: hold.stage },
    });
    return hold;
  }

  /**
   * Marks a stage complete for a staff whose work there already happened
   * outside the system (a migrated or previously-vetted staff member) — no
   * re-check, and unlike a hold it doesn't block placement.
   */
  async markComplete(
    user: AuthUser,
    staffId: string,
    body: { reason?: string; stage?: string; notes?: string },
  ) {
    await this.staffForAction(user, staffId);
    const row = await this.fsm.markComplete({
      staffId,
      actorId: user.id,
      reason: String(body.reason ?? ''),
      stage: body.stage,
      notes: body.notes,
    });
    this.events.emit('realtime.broadcast', {
      channel: 'pipeline',
      event: 'pipeline.stage_changed',
      data: { staffId, hold: 'completed', stage: row.stage },
    });
    return row;
  }

  async releaseHold(user: AuthUser, holdId: string, notes?: string) {
    const hold = await this.prisma.stageHold.findUnique({ where: { id: holdId } });
    if (!hold) throw new NotFoundException(`Hold ${holdId} not found`);
    await this.staffForAction(user, hold.staffId);
    const released = await this.fsm.releaseHold({ holdId, actorId: user.id, notes });
    this.events.emit('realtime.broadcast', {
      channel: 'pipeline',
      event: 'pipeline.stage_changed',
      data: { staffId: hold.staffId, hold: 'released', stage: hold.stage },
    });
    return released;
  }

  /**
   * Open holds and completes, oldest first — each with the staff it belongs
   * to. A HOLD past 7 days is flagged `overdue`, purely to surface it to the
   * RM/BM — nothing auto-happens to the staff or the hold itself, unlike the
   * 90-day deferred timeout.
   */
  async listHolds(user: AuthUser) {
    const scope = resolveStaffScope(user, {});
    const rows = await this.prisma.stageHold.findMany({
      where: {
        releasedAt: null,
        staff: {
          deletedAt: null,
          ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
          ...(scope.branchId ? { branchId: scope.branchId } : {}),
        },
      },
      orderBy: { heldAt: 'asc' },
      take: 200,
      include: {
        staff: { select: { id: true, staffCode: true, fullName: true, series: true, pipelineStage: true } },
      },
    });
    const overdueMs = HOLD_OVERDUE_DAYS * 86_400_000;
    return rows.map((h) => ({
      id: h.id,
      staff_id: h.staffId,
      stage: h.stage,
      kind: h.kind,
      reason: h.reason,
      notes: h.notes,
      held_at: h.heldAt,
      overdue: h.kind === 'HOLD' && Date.now() - h.heldAt.getTime() > overdueMs,
      staff_code: h.staff.staffCode,
      staff_name: h.staff.fullName,
      series: mapSeriesToShort(h.staff.series),
      current_stage: h.staff.pipelineStage,
    }));
  }

  /**
   * Resumes to `toStage`, or to the stage the staff was deferred from when none
   * is given. The FSM closes the open record and refuses a stage past that one.
   * A staff deferred before records were written reliably has none — they can
   * still be resumed, to whatever stage the FSM allows.
   */
  async resumeDeferred(user: AuthUser, staffId: string, toStage?: string) {
    const record = await this.prisma.deferredRecord.findFirst({
      where: { staffId, resumeAt: null },
      orderBy: { deferredAt: 'desc' },
    });
    const target = toStage || record?.resumeStage;
    if (!target) throw new BadRequestException('to_stage is required — this staff has no recorded stage to resume to');
    await this.advanceStage(user, staffId, target, 'DEFERRED_RESUME', {
      ...(record ? { deferred_record_id: record.id } : {}),
    });
    return { success: true, to_stage: target };
  }

  async listUpgrades(user: AuthUser) {
    const scope = resolveStaffScope(user, {});
    return this.prisma.upgradeRequest.findMany({
      where: scope.rmId ? { staff: { assignedRmId: scope.rmId } } : {},
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        staff: { select: { staffCode: true, fullName: true, series: true } },
      },
    });
  }

  async listTrials(user: AuthUser) {
    const scope = resolveStaffScope(user, {});
    return this.prisma.placement.findMany({
      where: {
        status: 'TRIAL',
        ...(scope.rmId ? { rmId: scope.rmId } : {}),
        ...(scope.branchId ? { branchId: scope.branchId } : {}),
      },
      orderBy: { trialEndDate: 'asc' },
      take: 100,
    });
  }

  async listTerminal(user: AuthUser) {
    const scope = resolveStaffScope(user, {});
    const items = await this.prisma.staffApplicant.findMany({
      where: {
        pipelineStage: 'TERMINAL',
        deletedAt: null,
        ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return items.map(toStaffDto);
  }

  async getLocations(user: AuthUser) {
    const scope = resolveStaffScope(user, {});

    // Ensure config cities/branches exist for dropdowns (idempotent upsert)
    const extraBranches = [
      { id: PUNE_BRANCH_ID, name: 'HomeGenny Pune', city: 'Pune', state: 'Maharashtra' },
      { id: MUMBAI_BRANCH_ID, name: 'HomeGenny Mumbai', city: 'Mumbai', state: 'Maharashtra' },
    ];
    for (const b of extraBranches) {
      if (scope.branchId && scope.branchId !== b.id && scope.branchId !== DELHI_BRANCH_ID) continue;
      await this.prisma.branch.upsert({
        where: { id: b.id },
        create: {
          id: b.id,
          name: b.name,
          city: b.city,
          state: b.state,
          isActive: true,
        },
        update: { isActive: true },
      });
    }

    const allBranches = await this.prisma.branch.findMany({
      where: {
        isActive: true,
        ...(scope.branchId ? { id: scope.branchId } : {}),
      },
      select: { id: true, name: true, city: true },
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
    });

    const configAreas = scope.branchId
      ? BRANCH_AREA_CONFIG.filter((a) => a.branch_id === scope.branchId)
      : BRANCH_AREA_CONFIG;

    const citySet = new Set<string>();
    for (const b of allBranches) {
      citySet.add(b.city === 'New Delhi' ? 'Delhi NCR' : b.city);
    }
    for (const a of configAreas) citySet.add(a.city);

    const areas = configAreas.map((a) => ({
      city: a.city,
      area: a.area,
      branch_code: a.branch_code,
      branch_id: a.branch_id,
      label: `${a.branch_code} — ${a.area}`,
    }));

    return {
      cities: [...citySet].sort(),
      branches: allBranches.map((b) => ({
        ...b,
        city: b.city === 'New Delhi' ? 'Delhi NCR' : b.city,
      })),
      areas,
    };
  }

  async getAttendance(
    user: AuthUser,
    branchId: string,
    month: number,
    year: number,
    branchCode?: string,
  ) {
    const scope = resolveStaffScope(user, { branchId });
    if (scope.branchId && scope.branchId !== branchId) {
      throw new ForbiddenException('Branch not in scope');
    }

    const placements = await this.prisma.placement.findMany({
      where: {
        branchId,
        status: 'CONFIRMED',
        ...(scope.rmId ? { rmId: scope.rmId } : {}),
      },
      include: {
        branch: { select: { id: true, name: true, city: true } },
      },
    });

    const staffIds = placements.map((p) => p.staffId);
    if (!staffIds.length) {
      return { month, year, branch_id: branchId, staff: [] };
    }

    const staffRows = await this.prisma.staffApplicant.findMany({
      where: {
        id: { in: staffIds },
        deletedAt: null,
        ...(scope.rmId ? { assignedRmId: scope.rmId } : {}),
      },
      select: { id: true, staffCode: true, fullName: true, branchId: true },
    });
    const staffById = new Map(staffRows.map((s) => [s.id, s]));

    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0);

    const attendanceRows = await this.prisma.staffDailyAttendance.findMany({
      where: {
        staffId: { in: staffIds },
        branchId,
        attendanceDate: { gte: monthStart, lte: monthEnd },
      },
      orderBy: { attendanceDate: 'asc' },
    });

    const attendanceByStaff = new Map<string, typeof attendanceRows>();
    for (const row of attendanceRows) {
      const list = attendanceByStaff.get(row.staffId) ?? [];
      list.push(row);
      attendanceByStaff.set(row.staffId, list);
    }

    const invoiceRows = await this.prisma.invoice
      .findMany({
        where: {
          periodMonth: month,
          periodYear: year,
          placementId: { in: placements.map((p) => p.id) },
        },
        select: { id: true, placementId: true },
      })
      .catch(() => []);

    const invoiceByPlacement = new Map<string, string>(
      invoiceRows.map((r) => [r.placementId, r.id] as [string, string]),
    );

    const daysInMonth = this.payroll.daysInMonth(month, year);

    const staff = await Promise.all(
      placements
        .filter((p) => staffById.has(p.staffId))
        .map(async (p) => {
          const staff = staffById.get(p.staffId)!;
          const records = (attendanceByStaff.get(p.staffId) ?? []).map((r) => ({
            date: r.attendanceDate.toISOString().slice(0, 10),
            status: r.status,
            overtime_hours: r.overtimeHours ? Number(r.overtimeHours) : null,
          }));

          const statusCounts: Record<string, number> = {};
          for (const r of records) {
            statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
          }
          const summary = this.payroll.summarizeAttendanceCounts(
            Object.entries(statusCounts).map(([status, count]) => ({
              status,
              count: String(count),
            })),
            month,
            year,
          );

          const monthlySalary = Number(p.staffSalary ?? 0);
          const monthlyFee = Number(p.managementFee ?? 0);
          const proratedGross = this.payroll.calculateProratedGross(
            monthlySalary,
            summary.billable_days,
            daysInMonth,
          );

          return {
            staff_id: staff.id,
            staff_code: staff.staffCode,
            full_name: staff.fullName,
            placement_id: p.id,
            monthly_salary: monthlySalary,
            monthly_management_fee: monthlyFee,
            present_days: summary.present_days,
            absent_days: summary.absent_days,
            leave_days: summary.leave_days,
            overtime_days: summary.overtime_days,
            billable_days: summary.billable_days,
            days_in_month: daysInMonth,
            prorated_gross: proratedGross,
            invoice_id: invoiceByPlacement.get(p.id) ?? null,
            daily_records: records,
          };
        }),
    );

    return { month, year, branch_id: branchId, staff };
  }

  async markAttendance(
    user: AuthUser,
    body: {
      staff_id: string;
      date: string;
      status?: StaffAttendanceStatus | null;
      overtime_hours?: number;
      /** Hours worked at this client — what an hourly placement is billed from. */
      hours_worked?: number;
      /** Required once the staff member is placed with more than one client. */
      placement_id?: string;
      branch_id?: string;
    },
  ) {
    const staff = await this.prisma.staffApplicant.findUnique({
      where: { id: body.staff_id },
    });
    if (!staff) throw new NotFoundException('Staff not found');
    assertStaffAccess(user, staff);

    // A maid works more than one house in a day, so "present" no longer says
    // where — and the day decides which client's invoice carries it. Where
    // there is a choice, the caller has to make it rather than this quietly
    // taking the most recent placement and billing the wrong client.
    // See docs/HOURLY_MULTI_CLIENT_PLAN.md §S1.
    const active = await this.prisma.placement.findMany({
      where: {
        staffId: body.staff_id,
        status: 'CONFIRMED',
        ...(body.branch_id ? { branchId: body.branch_id } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!active.length) throw new BadRequestException('No confirmed placement for staff');

    let placement = active[0];
    if (body.placement_id) {
      const chosen = active.find((p) => p.id === body.placement_id);
      if (!chosen) {
        throw new BadRequestException('That placement does not belong to this staff member.');
      }
      placement = chosen;
    } else if (active.length > 1) {
      // Count clients, not placements — see the same fix in
      // StaffAttendanceMirrorService.
      const clients = new Set(active.map((p) => p.clientId)).size;
      throw new BadRequestException(
        clients > 1
          ? `${staff.fullName} is placed with ${clients} clients. Send placement_id to say ` +
            `which one this day was worked at.`
          : `${staff.fullName} has ${active.length} active placements with the same client. ` +
            `Send placement_id to say which one this day was worked at.`,
      );
    }

    const attendanceDate = new Date(body.date);
    if (Number.isNaN(attendanceDate.getTime())) {
      throw new BadRequestException('Invalid date');
    }

    // HRMS P0: never over a client's dispute, never under an approved invoice
    // (clearing a day included).
    await assertDayOpenForOfficeMark(this.prisma, { staffId: body.staff_id, placementId: placement.id, attendanceDate, who: 'RM' });

    if (!body.status) {
      await this.prisma.staffDailyAttendance.deleteMany({
        where: { staffId: body.staff_id, attendanceDate },
      });
      return { cleared: true, staff_id: body.staff_id, date: body.date };
    }

    // Attendance is staff-owned — they check in/out themselves (POST /staff/
    // attendance/check-in|check-out) and RM's real role is to review that
    // submission (PATCH /rm/shifts/:id/review), not to mark attendance on
    // their behalf. This endpoint stays as a correction/fallback tool only —
    // for a genuine gap (staff has no self-submitted shift log at all) or a
    // shift RM already REJECTED as inaccurate. If staff's own submission for
    // this date is still live (PENDING or APPROVED) or FLAGGED for review,
    // RM must go through the proper review action instead of silently
    // overwriting it here.
    // This house's shift that day (or one from before shifts named their house).
    const ownShift = await this.prisma.shiftLog.findFirst({
      where: { staffId: body.staff_id, shiftDate: attendanceDate, OR: [{ placementId: placement.id }, { placementId: null }] },
      orderBy: { updatedAt: 'desc' },
      select: { status: true },
    });
    // Overtime on a day the staff member checked in themselves (D5, QA
    // WP3.5): the RM records the extra hours on that day without replacing
    // the staff member's own check-in (its source and the family's answer stay).
    if (ownShift && ownShift.status === 'APPROVED' && body.status === 'OVERTIME' && Number(body.overtime_hours) > 0) {
      const day = await this.prisma.staffDailyAttendance.findUnique({
        where: { staffId_placementId_attendanceDate: { staffId: body.staff_id, placementId: placement.id, attendanceDate } },
      });
      if (day) {
        const hours = Math.round(Number(body.overtime_hours) * 10) / 10;
        if (hours > 16) throw new BadRequestException('Overtime hours must be at most 16 in a day.');
        const updated = await this.prisma.staffDailyAttendance.update({
          where: { id: day.id },
          data: {
            status: 'OVERTIME', overtimeHours: hours,
            notes: [day.notes, `Overtime ${hours} h recorded by the RM`].filter(Boolean).join(' · '),
          },
        });
        await this.tellOvertime(body.staff_id, hours, body.date);
        return { ...updated, overtime_hours: Number(updated.overtimeHours ?? 0), staff_id: body.staff_id, date: body.date };
      }
    }
    if (ownShift && ownShift.status !== 'REJECTED') {
      throw new BadRequestException(
        `Staff already has a ${ownShift.status.toLowerCase()} self-check-in for this date — ` +
        `review it via PATCH /rm/shifts/:id/review instead of marking attendance directly. ` +
        `Direct marking is only for dates with no shift log, or one you've already rejected.`,
      );
    }

    const record = await this.prisma.staffDailyAttendance.upsert({
      where: {
        staffId_placementId_attendanceDate: {
          staffId: body.staff_id,
          placementId: placement.id,
          attendanceDate,
        },
      },
      create: {
        staffId: body.staff_id,
        placementId: placement.id,
        branchId: placement.branchId,
        attendanceDate,
        status: body.status,
        hoursWorked: body.hours_worked ?? null,
        overtimeHours: body.overtime_hours,
        markedBy: user.id,
        // Entered by the RM: proved by the signed paper muster roll, not
        // the client's app.
        source: 'RM',
        clientStatus: 'NOT_REQUIRED',
      },
      update: {
        status: body.status,
        ...(body.hours_worked != null ? { hoursWorked: body.hours_worked } : {}),
        overtimeHours: body.overtime_hours,
        markedBy: user.id,
        branchId: placement.branchId,
        source: 'RM',
        clientStatus: 'NOT_REQUIRED',
      },
    });

    if (Number(record.overtimeHours ?? 0) > 0) await this.tellOvertime(body.staff_id, Number(record.overtimeHours), body.date);
    return {
      id: record.id,
      staff_id: record.staffId,
      date: body.date,
      status: record.status,
      overtime_hours: record.overtimeHours ? Number(record.overtimeHours) : null,
    };
  }

  /** WP4.1: the staff member sees the overtime the RM recorded for them. */
  private async tellOvertime(staffId: string, hours: number, date: string) {
    await alertStaff(this.prisma, staffId, {
      title: 'Overtime recorded',
      body: `Your RM recorded ${hours} h of overtime on ${new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}. It will be paid with your salary.`,
      template: 'OVERTIME_RECORDED',
      payload: { date, hours: String(hours) },
    });
  }

  async previewAttendanceInvoice(user: AuthUser, staffId: string, month: number, year: number) {
    const staff = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
    if (!staff) throw new NotFoundException('Staff not found');
    assertStaffAccess(user, staff);

    const placement = await this.prisma.placement.findFirst({
      where: { staffId, status: 'CONFIRMED' },
      orderBy: { createdAt: 'desc' },
    });
    if (!placement) throw new NotFoundException('No confirmed placement');

    const preview = await this.payroll.previewAttendancePayroll(placement.id, month, year);
    const existing = await this.prisma.invoice.findFirst({
      where: { placementId: placement.id, periodMonth: month, periodYear: year },
      select: { id: true },
    });

    return {
      ...preview,
      staff_code: staff.staffCode,
      staff_name: staff.fullName,
      invoice_id: existing?.id ?? null,
    };
  }

  async generateAttendanceInvoice(user: AuthUser, staffId: string, month: number, year: number) {
    const staff = await this.prisma.staffApplicant.findUnique({ where: { id: staffId } });
    if (!staff) throw new NotFoundException('Staff not found');
    assertStaffAccess(user, staff);

    const placement = await this.prisma.placement.findFirst({
      where: { staffId, status: 'CONFIRMED' },
      orderBy: { createdAt: 'desc' },
    });
    if (!placement) throw new NotFoundException('No confirmed placement');

    const result = await this.payroll.runAttendancePayroll(placement.id, month, year);
    const invoice = result.invoice as Record<string, unknown>;
    return {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      payroll_id: (result.payroll as Record<string, unknown>).id,
      preview: result.preview,
      calculation: result.calculation,
    };
  }
}
