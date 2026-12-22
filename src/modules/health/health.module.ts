import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { AdminAppConfigController, AdminOpsController, AppVersionController } from './app-version.controller';
import { AppConfigService } from './app-config.service';
import { CronOwnerService } from './cron-owner.service';
import { PortalBootstrapService } from './portal-bootstrap.service';
import { SchemaBootstrapService } from './schema-bootstrap.service';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [HealthController, AppVersionController, AdminAppConfigController, AdminOpsController],
  providers: [PortalBootstrapService, SchemaBootstrapService, AppConfigService, CronOwnerService],
  exports: [PortalBootstrapService, SchemaBootstrapService, AppConfigService, CronOwnerService],
})
export class HealthModule {}
