import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PayLedgerService } from './pay-ledger.service';
import { PayLedgerController } from './pay-ledger.controller';

/** Every rupee outside a field staff member's base salary. STAFF_LEDGER_PLAN.md */
@Module({
  imports: [PrismaModule],
  controllers: [PayLedgerController],
  providers: [PayLedgerService],
  exports: [PayLedgerService],
})
export class PayLedgerModule {}
