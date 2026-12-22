import { Global, Module } from '@nestjs/common';
import { AdminLegalController, MyConsentsController, PublicLegalController } from './legal.controller';
import { LegalService } from './legal.service';
import { ConsentGateGuard } from './consent-gate.guard';

@Global()
@Module({
  controllers: [PublicLegalController, MyConsentsController, AdminLegalController],
  providers: [LegalService, ConsentGateGuard],
  exports: [LegalService, ConsentGateGuard],
})
export class LegalModule {}
