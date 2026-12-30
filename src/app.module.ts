import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bull';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';
import { RolesGuard } from './modules/auth/guards/roles.guard';

// Core Modules
import { AuthModule } from './modules/auth/auth.module';
import { StaffModule } from './modules/staff/staff.module';
import { PipelineModule } from './modules/pipeline/pipeline.module';
import { VerificationModule } from './modules/verification/verification.module';
import { VideoCertModule } from './modules/video-cert/video-cert.module';
import { PayrollModule } from './modules/payroll/payroll.module';
import { MatchingModule } from './modules/matching/matching.module';
import { NotificationsModule } from './modules/notifications/notifications.module';

// HR related modules
import { CategoriesModule } from './modules/categories/categories.module';
import { EmployeesModule } from './modules/employees/employees.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { SalaryStructureModule } from './modules/salary-structure/salary-structure.module';
import { EmployeeSalaryModule } from './modules/employee-salary/employee-salary.module';
import { OvertimeModule } from './modules/overtime/overtime.module';
import { BonusModule } from './modules/bonus/bonus.module';
import { ReimbursementModule } from './modules/reimbursement/reimbursement.module';
import { LoanModule } from './modules/loan/loan.module';

// Other existing modules
import { RestrictedListModule } from './modules/restricted-list/restricted-list.module';
import { PlacementModule } from './modules/placement/placement.module';
import { MonitoringModule } from './modules/monitoring/monitoring.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { AlarmsModule } from './modules/alarms/alarms.module';
import { AgreementsModule } from './modules/agreements/agreements.module';
import { ClientsModule } from './modules/clients/clients.module';
import { ReportsModule } from './modules/reports/reports.module';
import { PrismaModule } from './prisma/prisma.module';
import { RbacModule } from './modules/rbac/rbac.module';
import { AuditModule } from './modules/audit/audit.module';
import { SecurityModule } from './modules/security/security.module';
import { OrgModule } from './modules/org/org.module';
import { HrmsModule } from './modules/hrms/hrms.module';
import { ScenarioModule } from './modules/scenario/scenario.module';
import { EnterpriseCronModule } from './modules/cron/cron.module';
import { SeriesModule } from './modules/series/series.module';
import { StaffRequestsModule } from './modules/staff-requests/staff-requests.module';
import { SnapshotModule } from './modules/snapshot/snapshot.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { ProfileGateGuard } from './modules/onboarding/profile-gate.guard';
import { DailyCareModule } from './modules/daily-care/daily-care.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { HealthModule } from './modules/health/health.module';
import { RmModule } from './modules/rm/rm.module';
import { AttendanceApprovalModule } from './modules/attendance-approval/attendance-approval.module';
import { LegalModule } from './modules/legal/legal.module';
import { ConsentGateGuard } from './modules/legal/consent-gate.guard';
import { MusterRollModule } from './modules/muster-roll/muster-roll.module';
import { PayLedgerModule } from './modules/pay-ledger/pay-ledger.module';
import { TrainingModule } from './modules/training/training.module';
import { FinanceModule } from './modules/finance/finance.module';
// ClientMobileController is registered here, not in a module of its own, so the
// invoice module has to be imported here for it to reach the HTML renderer.
import { InvoiceModule } from './modules/finance/invoice/invoice.module';
import { AssessorsModule } from './modules/assessors/assessors.module';
import { AssessmentsModule } from './modules/assessments/assessments.module';
import { DriverTestsModule } from './modules/driver-tests/driver-tests.module';
import { CompetencyModule } from './modules/competency/competency.module';
import { SchedulesModule } from './modules/schedules/schedules.module';
import { AdminModule } from './modules/admin/admin.module';
import { PrivacyModule } from './modules/privacy/privacy.module';
import { QueuesModule } from './modules/queues/queues.module';
import { ComplianceModule } from './modules/compliance/compliance.module';
import { SystemHealthModule } from './modules/system-health/system-health.module';
import { SowModule } from './modules/sow/sow.module';
import { IndemnityModule } from './modules/indemnity/indemnity.module';
import { RightToRefuseModule } from './modules/right-to-refuse/right-to-refuse.module';
import { IncidentsModule } from './modules/incidents/incidents.module';
import { RmPortalModule } from './modules/rm-portal/rm-portal.module';
import { MapsController } from './modules/maps/maps.controller';
import { ClientMobileController } from './modules/client/client-mobile.controller';
import { TrackingModule } from './modules/tracking/tracking.module';
import { FinanceCustomerModule } from './modules/finance/customer/customer.module';

import { StorageModule } from './common/storage/storage.module';
import databaseConfig from './config/database.config';
import appConfig from './config/app.config';

function parseRedisUrl(url: string): { host: string; port: number; password?: string } {
  try {
    const u = new URL(url);
    return {
      host: u.hostname || '127.0.0.1',
      port: u.port ? parseInt(u.port, 10) : 6379,
      password: u.password ? decodeURIComponent(u.password) : undefined,
    };
  } catch {
    return { host: '127.0.0.1', port: 6379 };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.production', '.env.local', '.env'],
      load: [databaseConfig, appConfig],
    }),
    StorageModule,
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres' as const,
        url: config.get<string>('database.url'),
        autoLoadEntities: true,
        synchronize: config.get<boolean>('database.synchronize'),
        // Driven by DB_LOGGING, not NODE_ENV. The dev server runs with
        // NODE_ENV=development, so this used to print every single SQL
        // statement it ran — thousands of lines of console I/O on the request
        // path, which is part of why a cost-12 bcrypt compare was taking
        // seconds there instead of milliseconds.
        logging: config.get<boolean>('database.logging') ?? false,
        ssl: config.get('app.env') === 'production' ? { rejectUnauthorized: false } : false,
      }),
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redisUrl = config.get<string>('app.redis.url') ?? 'redis://127.0.0.1:6379';
        const redis = parseRedisUrl(redisUrl);
        return { redis };
      },
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
    ScheduleModule.forRoot(),
    // Check-in/out + location; ClientMobileController (registered here) uses it.
    TrackingModule,
    // PATCH /client/profile (ClientMobileController) fills in the customer row.
    FinanceCustomerModule,
    EventEmitterModule.forRoot(),
    PrismaModule,
    RbacModule,
    AuditModule,
    SecurityModule,
    OrgModule,
    HrmsModule,
    ScenarioModule,
    // HR modules
    AttendanceModule,
    DocumentsModule,
    EmployeesModule,
    CategoriesModule,
    SalaryStructureModule,
    EmployeeSalaryModule,
    OvertimeModule,
    BonusModule,
    ReimbursementModule,
    LoanModule,
    EnterpriseCronModule,
    SeriesModule,
    StaffRequestsModule,
    SnapshotModule,
    OnboardingModule,
    DailyCareModule,
    RealtimeModule,
    HealthModule,
    AuthModule,
    StaffModule,
    PipelineModule,
    VerificationModule,
    VideoCertModule,
    PayrollModule,
    MatchingModule,
    NotificationsModule,
    RestrictedListModule,
    PlacementModule,
    MonitoringModule,
    DashboardModule,
    AlarmsModule,
    AgreementsModule,
    ClientsModule,
    ReportsModule,
    RmModule,
    // The client confirming staff-app attendance; the RM resolving disputes.
    AttendanceApprovalModule,
    LegalModule,
    // Form XVI muster roll: built from attendance, signed by the client.
    MusterRollModule,
    PayLedgerModule,
    TrainingModule,
    FinanceModule,
    InvoiceModule,
    AssessorsModule,
    AssessmentsModule,
    DriverTestsModule,
    CompetencyModule,
    SchedulesModule,
    AdminModule,
    PrivacyModule,
    QueuesModule,
    ComplianceModule,
    SystemHealthModule,
    RmPortalModule,
    SowModule,
    IndemnityModule,
    RightToRefuseModule,
    IncidentsModule,
  ],
  controllers: [AppController, ClientMobileController, MapsController],
  providers: [
    // Order matters: JwtAuthGuard runs first (populates req.user), then RolesGuard
    // reads req.user.role. Applied globally so every endpoint requires a declared
    // authorization policy (@Public / @AnyAuthenticatedRole / @Roles) by default —
    // see RolesGuard for the fail-closed rationale.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // After auth: an app user who hasn't finished their profile can read but not act.
    { provide: APP_GUARD, useClass: ProfileGateGuard },
    // Then (switch legal.consent_gate_enabled): agree to the current Terms/Privacy before acting.
    { provide: APP_GUARD, useClass: ConsentGateGuard },
  ],
})
export class AppModule {}
