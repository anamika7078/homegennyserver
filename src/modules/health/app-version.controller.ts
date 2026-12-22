import { Body, Controller, Get, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { AppConfigService } from './app-config.service';

@ApiTags('App Version')
@Public()
@Controller({ path: 'app', version: '1' })
export class AppVersionController {
  constructor(private readonly config: AppConfigService) {}

  @Get('version')
  @ApiOperation({
    summary:
      'Mobile app update rule and feature switches. A build below the minimum gets forceUpdate=true; a feature not listed as true stays hidden.',
  })
  getAppVersion(@Query('platform') platform?: string, @Query('version') versionCode?: string) {
    return this.config.versionStatus(platform, intParse(versionCode));
  }
}

/** Admin: the switches and update rules behind GET /app/version (QA_FIX_PLAN.md WP0.2). */
@ApiTags('Admin', 'App Version')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller({ path: 'admin/app-config', version: '1' })
export class AdminAppConfigController {
  constructor(private readonly config: AppConfigService) {}

  @Get()
  @ApiOperation({ summary: 'Every app feature switch, the update rule per platform, and the last 50 changes' })
  get() {
    return this.config.forAdmin();
  }

  @Put()
  @ApiOperation({ summary: 'Change switches or update rules; only what is sent changes, and each change is logged' })
  @ApiBody({ schema: { type: 'object', example: { features: { chat: false }, android: { min_version_code: 7, update_url: 'https://homegenny.com/app' } } } })
  update(@Req() req: { user: AuthUser }, @Body() body: Record<string, unknown>) {
    return this.config.update(req.user, body);
  }
}

function intParse(val: string | undefined): number | null {
  if (!val) return null;
  const num = parseInt(val, 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}
