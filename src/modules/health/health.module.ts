import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { AdminAppConfigController, AppVersionController } from './app-version.controller';
import { AppConfigService } from './app-config.service';
import { PortalBootstrapService } from './portal-bootstrap.service';
import { SchemaBootstrapService } from './schema-bootstrap.service';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [HealthController, AppVersionController, AdminAppConfigController],
  providers: [PortalBootstrapService, SchemaBootstrapService, AppConfigService],
  exports: [PortalBootstrapService, SchemaBootstrapService, AppConfigService],
})
export class HealthModule {}
