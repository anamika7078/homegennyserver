import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { AttendanceApprovalService, DEEMED_AFTER_HOURS } from './attendance-approval.service';
import { PeriodApprovalService } from './period-approval.service';

type Req = { user: { id: string; role: string } };

/** The client confirming (or disputing) the days their staff mark from the app. */
@ApiTags('Client Mobile App', 'Mobile App Client APIs')
@ApiBearerAuth()
@Roles(UserRole.CLIENT)
@Controller({ path: 'client/attendance', version: '1' })
export class ClientAttendanceApprovalController {
  constructor(private readonly svc: AttendanceApprovalService) {}

  @Get('approvals')
  @ApiOperation({
    summary: 'Staff-app days at my home, to confirm',
    description:
      'Default: the days waiting on me (status PENDING), last 30 days. status=ALL|APPROVED|DEEMED|DISPUTED|APPROVED_PAPER. ' +
      `Each item: date, staff, check_in/check_out (+ _ist HH:MM), client_status, deemed_at (an unanswered day counts as ` +
      `confirmed after ${DEEMED_AFTER_HOURS}h). pending_count / disputed_count cover all dates.`,
  })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'staff_id', required: false })
  list(@Req() req: Req, @Query() q: { status?: string; from?: string; to?: string; staff_id?: string }) {
    return this.svc.listForClient(req.user, q);
  }

  @Post('approve')
  @ApiOperation({
    summary: 'Confirm days — some (ids) or every waiting day in a range (the week at once)',
    description: 'Body { ids: [...] } or { from, to } (YYYY-MM-DD), optional staff_id. Returns { approved, ids }.',
  })
  @ApiBody({ schema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, from: { type: 'string' }, to: { type: 'string' }, staff_id: { type: 'string' } } } })
  approve(@Req() req: Req, @Body() body: { ids?: string[]; from?: string; to?: string; staff_id?: string }) {
    return this.svc.approveByClient(req.user, body ?? {});
  }

  @Post(':id/dispute')
  @ApiOperation({
    summary: 'This day is not right',
    description:
      'Body { reason (min 5), actual?: ABSENT | HALF_DAY | LATE | LEFT_EARLY | OTHER }. The day is not paid or billed ' +
      'until the RM resolves it; the RM is notified. 400 when the day is already on an approved invoice.',
  })
  dispute(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string; actual?: string }) {
    return this.svc.disputeByClient(req.user, id, body ?? {});
  }
}

/** The RM's side: disputes to resolve, and confirming for clients who do not use the app. */
@ApiTags('RM Operations')
@ApiBearerAuth()
@Roles(UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'rm/attendance', version: '1' })
export class RmAttendanceApprovalController {
  constructor(private readonly svc: AttendanceApprovalService) {}

  @Get('disputes')
  @ApiOperation({ summary: 'Days clients disputed on my placements (all for BM/Admin), oldest first' })
  disputes(@Req() req: Req) {
    return this.svc.disputesForRm(req.user);
  }

  @Get('awaiting-client')
  @ApiOperation({ summary: 'Staff-app days still waiting on the client — to confirm on behalf of clients who do not use the app' })
  @ApiQuery({ name: 'client_id', required: false })
  awaiting(@Req() req: Req, @Query('client_id') clientId?: string) {
    return this.svc.pendingForRm(req.user, { client_id: clientId || undefined });
  }

  @Post('approve-on-behalf')
  @ApiOperation({
    summary: 'Record the client\'s confirmation for them',
    description: 'Body { ids, note (how they confirmed, min 5) }. Recorded as the RM\'s, with the note.',
  })
  approveOnBehalf(@Req() req: Req, @Body() body: { ids?: string[]; note?: string }) {
    return this.svc.approveOnBehalf(req.user, body ?? {});
  }

  // Literal paths before ':id/…' so they are not read as an id.
  @Post('jobs/deem')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: `Admin: run now the hourly job that deems days unanswered for ${DEEMED_AFTER_HOURS}h approved` })
  runDeem() {
    return this.svc.deemUnanswered();
  }

  @Post('jobs/remind')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin: send now the 9 pm "confirm today\'s attendance" notes to clients' })
  runRemind() {
    return this.svc.remindClients();
  }

  @Post(':id/resolve')
  @ApiOperation({
    summary: 'Resolve a disputed day',
    description: 'Body { status: PRESENT | ABSENT | HALF_DAY, note (min 5) }. The day counts again as decided; client and staff are told.',
  })
  resolve(@Req() req: Req, @Param('id') id: string, @Body() body: { status?: string; note?: string }) {
    return this.svc.resolveByRm(req.user, id, body ?? {});
  }
}

/** The client's week (Mon–Sun) and month cards: one per staff member, one Approve button. */
@ApiTags('Client Mobile App', 'Mobile App Client APIs')
@ApiBearerAuth()
@Roles(UserRole.CLIENT)
@Controller({ path: 'client/attendance/cards', version: '1' })
export class ClientPeriodApprovalController {
  constructor(private readonly svc: PeriodApprovalService) {}

  @Get()
  @ApiOperation({
    summary: 'Week or month attendance cards to approve',
    description:
      '?period=week&from=YYYY-MM-DD (any day of the week; default the last finished Mon–Sun week) or ' +
      '?period=month&month=YYYY-MM (default last month). → { period { type, from, to, label, ended }, previous, next, ' +
      'pending_count, cards[] }. Each card: staff, days[] (date, day_of_month, day_name, day_short, attendance, ' +
      'client_status, color GREEN|AMBER|RED|BLUE|GREY|PURPLE, attendance_id), summary, approval { status ' +
      'PENDING|APPROVED|NOT_DUE|BLOCKED, can_approve, blocked_reason, approved_at, approved_via }.',
  })
  @ApiQuery({ name: 'period', required: false, enum: ['week', 'month'] })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'month', required: false })
  cards(@Req() req: Req, @Query() q: { period?: string; from?: string; month?: string }) {
    return this.svc.clientCards(req.user, q);
  }

  @Get('pending')
  @ApiOperation({ summary: 'For the home banner: { total, periods[{ type, from, to, label, pending, blocked }] } over the last 4 weeks and 2 months' })
  pending(@Req() req: Req) {
    return this.svc.clientPending(req.user);
  }

  @Post('approve')
  @ApiOperation({
    summary: 'Approve one staff member\'s week or month',
    description:
      'Body { placement_id, period: "week", from } or { placement_id, period: "month", month: "YYYY-MM" }. Returns the ' +
      'updated card; repeating it is harmless. 409 PERIOD_NOT_ENDED / DAY_DISPUTED, 403 not your staff. Approving the ' +
      'month releases the invoice.',
  })
  @ApiBody({ schema: { type: 'object', required: ['placement_id', 'period'], properties: { placement_id: { type: 'string' }, period: { type: 'string', enum: ['week', 'month'] }, from: { type: 'string' }, month: { type: 'string' } } } })
  approve(@Req() req: Req, @Body() body: { placement_id?: string; period?: string; from?: string; month?: string }) {
    return this.svc.clientApprove(req.user, body ?? {});
  }
}

/** The RM's view of the same cards, and approving for a client who does not use the app. */
@ApiTags('RM Operations')
@ApiBearerAuth()
@Roles(UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'rm/attendance/periods', version: '1' })
export class RmPeriodApprovalController {
  constructor(private readonly svc: PeriodApprovalService) {}

  @Get()
  @ApiOperation({ summary: 'Cards on my placements (all for BM/Admin): ?period=week|month&from=&month=&client_id=' })
  @ApiQuery({ name: 'period', required: false, enum: ['week', 'month'] })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'client_id', required: false })
  cards(@Req() req: Req, @Query() q: { period?: string; from?: string; month?: string; client_id?: string }) {
    return this.svc.rmCards(req.user, q);
  }

  @Get('pending')
  @ApiOperation({ summary: 'Periods with cards still waiting (last 4 weeks, 2 months)' })
  pending(@Req() req: Req) {
    return this.svc.rmPending(req.user);
  }

  @Post('approve-on-behalf')
  @ApiOperation({
    summary: 'Approve a week or month for the client',
    description: 'Body { placement_id, period, from | month, note (how the client confirmed, min 5) }. The client is told.',
  })
  approve(@Req() req: Req, @Body() body: { placement_id?: string; period?: string; from?: string; month?: string; note?: string }) {
    return this.svc.rmApprove(req.user, body ?? {});
  }

  @Post('jobs/notes')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin: run now the 9 am "approve the week / month" notes' })
  runNotes() {
    return this.svc.morningNotes();
  }
}
