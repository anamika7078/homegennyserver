import { Controller, Get, Param, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PayLedgerService } from './pay-ledger.service';

type Req = { user: { id: string; role: string } };

/** The field-staff pay ledger: arrears, incentives, advances and recoveries. */
@ApiTags('Pay ledger')
@ApiBearerAuth()
@Controller({ path: 'finance/staff', version: '1' })
export class PayLedgerController {
  constructor(private readonly svc: PayLedgerService) {}

  @Get(':staffId/ledger')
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
}
