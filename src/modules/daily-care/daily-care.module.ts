import { Module } from '@nestjs/common';
import { RightToRefuseModule } from '../right-to-refuse/right-to-refuse.module';
import { PushModule } from '../push/push.module';
import { HealthModule } from '../health/health.module';
import { CareAccessService } from './care-access.service';
import { CareFilesService } from './care-files.service';
import { CarePlanService } from './care-plan.service';
import { CookService } from './cook.service';
import { InstructionsService } from './instructions.service';
import { ClientUpdatesService } from './client-updates.service';
import { MenuCatalogService } from './menu-catalog.service';
import { CheckinsService } from './checkins.service';
import { CareSettingsService } from './care-settings.service';
import { CareEventsService } from './care-events.service';
import { ProofService } from './proof.service';
import { ReviewService } from './review.service';
import { ScoreService } from './score.service';
import { AuditReportService } from './audit-report.service';
import { RemarksService } from './remarks.service';
import { RoutinesService } from './routines.service';
import { SiteReadinessService } from './site-readiness.service';
import { HandoverService } from './handover.service';
import {
  AdminCareSettingsController,
  AdminCareScoresController,
  CareFilesController,
  CareRemarksController,
  CareRoutinesController,
  AdminCareRoutinesController,
  ClientCareController,
  DishesController,
  RmCheckinsController,
  PlacementCareController,
  RmCareController,
  StaffCareController,
} from './daily-care.controller';

/** Phases C–E of docs/CLIENT_REQUESTS_AND_DAILY_CARE_PLAN.md, and CARE_PROOF_PLAN.md. */
@Module({
  imports: [RightToRefuseModule, PushModule, HealthModule],
  controllers: [AdminCareSettingsController, AdminCareScoresController, PlacementCareController, CareRemarksController, CareRoutinesController, AdminCareRoutinesController, CareFilesController, ClientCareController, StaffCareController, RmCareController, DishesController, RmCheckinsController],
  providers: [CareAccessService, CareFilesService, CarePlanService, CookService, InstructionsService, ClientUpdatesService, MenuCatalogService, CheckinsService, CareSettingsService, CareEventsService, ProofService, ReviewService, ScoreService, AuditReportService, RemarksService, RoutinesService, SiteReadinessService, HandoverService],
  exports: [CareAccessService, CareFilesService, CookService, CarePlanService, CareSettingsService, CareEventsService, ProofService],
})
export class DailyCareModule {}
