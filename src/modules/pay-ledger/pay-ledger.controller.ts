import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PayLedgerService } from './pay-ledger.service';
import { DailyPnlService } from './daily-pnl.service';

type Req = { user: { id: string; role: string } };

/** The field-staff pay ledger: arrears, incentives, advances and recoveries. */
@ApiTags('Pay ledger')
@ApiBearerAuth()
@Controller({ version: '1' })
export class PayLedgerController {
  constructor(private readonly svc: PayLedgerService, private readonly pnlSvc: DailyPnlService) {}

  @Get('finance/staff/:staffId/ledger')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.HR, UserRole.BM, UserRole.RM)
  @ApiOperation({
    summary: 'A staff member\'s pay ledger: every entry outside the base salary, and what stands open',
    description:
      'open: arrears_pending, incentive_pending, advance_balance (worked out from the entries, never stored). ' +
      'entries[]: kind ARREARS | ABSORBED | INCENTIVE | ADVANCE | ADVANCE_RECOVERY, status, amount, reason, newest first. ' +
      'An RM sees only staff on their own placements.',
  })
  ledger(@Req() req: Req, @Param('staffId') staffId: string) {
    return this.svc.ledger(req.user, staffId);
  }

  @Post('finance/incentives')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Add an incentive, at any time',
    description:
      'Body { staff_id, amount, reason, funded_by: MANAGEMENT (default, our cost, not billed) | CLIENT (billed on that ' +
      'client\'s invoice; needs placement_id), placement_id?, target_month?, target_year? (default this month) }. ' +
      'Rides on that month\'s payroll at once if a row can still take it, otherwise on the next row written. ' +
      'Shown on the slip as its own line.',
  })
  addIncentive(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.svc.addIncentive(req.user, body);
  }

  @Get('finance/incentives')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Incentives, newest first' })
  @ApiQuery({ name: 'status', required: false }) @ApiQuery({ name: 'staff_id', required: false })
  @ApiQuery({ name: 'month', required: false }) @ApiQuery({ name: 'year', required: false })
  listIncentives(@Query() q: { status?: string; staff_id?: string; month?: string; year?: string }) {
    return this.svc.listIncentives(q);
  }

  @Post('finance/incentives/:id/cancel')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Take an incentive back: refused once its salary is released, or once a client-funded one is on an invoice' })
  cancelIncentive(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.cancelIncentive(req.user, id, body?.reason);
  }

  @Post('finance/advances')
  @Roles(UserRole.RM, UserRole.BM, UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Request an advance for a caregiver or cook',
    description:
      'Body { staff_id, amount, reason, instalments? (1–3, default 1) }. Capped at the configured share of a month\'s ' +
      'earnings (default 50%), one open advance at a time. PENDING → approve → pay (Finance) → recovered from salary.',
  })
  requestAdvance(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.svc.requestAdvance(req.user, body);
  }

  @Get('finance/advances')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.BM, UserRole.RM)
  @ApiOperation({ summary: 'Advances with recovered, left_to_recover and written_off, newest first. An RM sees those of their own staff.' })
  @ApiQuery({ name: 'status', required: false }) @ApiQuery({ name: 'staff_id', required: false })
  listAdvances(@Req() req: Req, @Query() q: { status?: string; staff_id?: string }) {
    return this.svc.listAdvances(q, undefined, req.user);
  }

  @Get('finance/staff/search')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.HR, UserRole.BM, UserRole.RM)
  @ApiOperation({ summary: 'Staff to pick from, by name, code or mobile, with their active houses. An RM finds only their own.' })
  @ApiQuery({ name: 'search', required: false })
  searchStaff(@Req() req: Req, @Query() q: { search?: string }) {
    return this.svc.searchStaff(req.user, q);
  }

  @Post('finance/advances/:id/approve')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Approve a requested advance' })
  approveAdvance(@Req() req: Req, @Param('id') id: string) {
    return this.svc.approveAdvance(req.user, id);
  }

  @Post('finance/advances/:id/reject')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Refuse a request, with a reason. Only before it is paid.' })
  rejectAdvance(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.closeAdvance(req.user, id, 'REJECTED', body?.reason);
  }

  @Post('finance/advances/:id/cancel')
  @Roles(UserRole.RM, UserRole.BM, UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({ summary: 'Withdraw a request, with a reason. Only before it is paid.' })
  cancelAdvance(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.closeAdvance(req.user, id, 'CANCELLED', body?.reason);
  }

  @Post('finance/advances/:id/pay')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Record that the advance was paid',
    description: 'Body { mode: BANK | UPI | CASH, reference (UTR, not needed for CASH) }. Creates the recovery schedule, starting with this month\'s payroll.',
  })
  payAdvance(@Req() req: Req, @Param('id') id: string, @Body() body: { mode?: string; reference?: string }) {
    return this.svc.payAdvance(req.user, id, body ?? {});
  }

  @Post('finance/advances/:id/write-off')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin: write off what is left of a paid advance, with a reason' })
  writeOffAdvance(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.writeOffAdvance(req.user, id, body?.reason);
  }

  @Get('finance/staff/:staffId/partial-slip')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.HR, UserRole.BM, UserRole.RM)
  @ApiOperation({
    summary: 'What a staff member earned for some days of a month: a statement, nothing is written',
    description:
      '?from=YYYY-MM-DD&to=YYYY-MM-DD, within one month (default: the 1st to today). lines[] per house, gross_salary, ' +
      'esic_employee, pf_employee, net_salary, already_paid_early, payable_now. To pay against it, POST /finance/advances ' +
      'with earned_from, earned_to and amount.',
  })
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false })
  partialSlip(@Req() req: Req, @Param('staffId') staffId: string, @Query() q: { from?: string; to?: string }) {
    return this.svc.partialSlip(req.user, staffId, q);
  }

  @Get('finance/staff/:staffId/partial-slip/print')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.HR, UserRole.BM, UserRole.RM)
  @ApiOperation({ summary: 'The partial salary slip as a printable page (HTML, A4), marked PARTIAL' })
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false })
  async partialSlipPrint(@Req() req: Req, @Param('staffId') staffId: string, @Query() q: { from?: string; to?: string }, @Res() res: Response) {
    const html = await this.svc.partialSlipHtml(req.user, staffId, q);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  }

  @Get('finance/pnl')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.BM)
  @ApiOperation({
    summary: 'Profit and loss for a date range, by day, client, staff or branch',
    description:
      '?from&to (default this month to yesterday), group=day|client|staff|branch, branch_id, client_id, staff_id. ' +
      'groups[]: present, half_days, absent, leave, not_marked, disputed, billable, salary, statutory, fee, incentives, ' +
      'written_off, margin (fee − incentives − written_off). reconciliation[]: whole months against approved invoices. ' +
      'A BM sees their own branch only.',
  })
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'group', required: false }) @ApiQuery({ name: 'branch_id', required: false })
  @ApiQuery({ name: 'client_id', required: false }) @ApiQuery({ name: 'staff_id', required: false })
  pnl(@Req() req: Req, @Query() q: { from?: string; to?: string; group?: string; branch_id?: string; client_id?: string; staff_id?: string }) {
    return this.pnlSvc.statement(req.user, q);
  }

  @Get('finance/pnl/attendance')
  @Roles(UserRole.FINANCE, UserRole.ADMIN, UserRole.BM)
  @ApiOperation({ summary: 'The day-wise snapshot: every placement on ?date= (default yesterday), how it was marked, and what it added' })
  @ApiQuery({ name: 'date', required: false }) @ApiQuery({ name: 'branch_id', required: false }) @ApiQuery({ name: 'client_id', required: false })
  pnlAttendance(@Req() req: Req, @Query() q: { date?: string; branch_id?: string; client_id?: string }) {
    return this.pnlSvc.attendance(req.user, q);
  }

  @Post('finance/pnl/snapshots/run')
  @Roles(UserRole.FINANCE, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Build or rebuild the snapshots for a range: a backfill, or after a late correction',
    description: 'Body { from, to }, at most three months. It also runs by itself at 01:30 IST for the day before.',
  })
  runSnapshots(@Body() body: { from?: string; to?: string }) {
    return this.pnlSvc.run(body ?? {});
  }

  @Get('me/partial-slip')
  @Roles(UserRole.STAFF)
  @ApiTags('Staff Mobile App')
  @ApiOperation({ summary: 'What I have earned for some days: ?from=&to= (default the 1st to today). Same shape as the Finance view.' })
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false })
  ownPartialSlip(@Req() req: Req, @Query() q: { from?: string; to?: string }) {
    return this.svc.ownPartialSlip(req.user, q);
  }

  @Get('me/partial-slip/print')
  @Roles(UserRole.STAFF)
  @ApiTags('Staff Mobile App')
  @ApiOperation({ summary: 'My partial salary slip as a printable page (HTML)' })
  @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false })
  async ownPartialSlipPrint(@Req() req: Req, @Query() q: { from?: string; to?: string }, @Res() res: Response) {
    const html = await this.svc.ownPartialSlipHtml(req.user, q);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  }

  @Get('me/advances')
  @Roles(UserRole.STAFF)
  @ApiTags('Staff Mobile App')
  @ApiOperation({ summary: 'My advances: amount, recovered, left_to_recover; balance, can_request and max_amount' })
  myAdvances(@Req() req: Req) {
    return this.svc.myAdvances(req.user);
  }

  @Post('me/advances')
  @Roles(UserRole.STAFF)
  @ApiTags('Staff Mobile App')
  @ApiOperation({ summary: 'Ask for an advance: { amount, reason, instalments? (1–3) }' })
  requestOwnAdvance(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.svc.requestOwnAdvance(req.user, body);
  }
}
