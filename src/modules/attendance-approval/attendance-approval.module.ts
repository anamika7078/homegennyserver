import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AttendanceApprovalService } from './attendance-approval.service';
import {
  ClientAttendanceApprovalController, ClientPeriodApprovalController, RmAttendanceApprovalController, RmPeriodApprovalController,
} from './attendance-approval.controller';
import { PeriodApprovalService } from './period-approval.service';

/** The client confirming staff-app attendance; the RM resolving disputes. */
@Module({
  imports: [PrismaModule],
  controllers: [ClientAttendanceApprovalController, RmAttendanceApprovalController, ClientPeriodApprovalController, RmPeriodApprovalController],
  providers: [AttendanceApprovalService, PeriodApprovalService],
  exports: [AttendanceApprovalService, PeriodApprovalService],
})
export class AttendanceApprovalModule {}
