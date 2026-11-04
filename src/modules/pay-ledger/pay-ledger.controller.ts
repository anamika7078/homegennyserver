import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PayLedgerService } from './pay-ledger.service';

type Req = { user: { id: string; role: string } };

/** The field-staff pay ledger: arrears, incentives, advances and recoveries. */
@ApiTags('Pay ledger')
@ApiBearerAuth()
@Controller({ version: '1' })
export class PayLedgerController {
  constructor(private readonly svc: PayLedgerService) {}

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
}
