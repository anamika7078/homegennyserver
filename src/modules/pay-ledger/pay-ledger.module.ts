import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PayLedgerService } from './pay-ledger.service';
import { DailyPnlService } from './daily-pnl.service';
import { PayLedgerController } from './pay-ledger.controller';
import { PayrollModule } from '../payroll/payroll.module';

/** Every rupee outside a field staff member's base salary. STAFF_LEDGER_PLAN.md */
@Module({
  imports: [PrismaModule, PayrollModule],
  controllers: [PayLedgerController],
  providers: [PayLedgerService, DailyPnlService],
  exports: [PayLedgerService, DailyPnlService],
})
export class PayLedgerModule {}
