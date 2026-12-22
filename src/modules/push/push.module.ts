import { Body, Controller, Delete, Module, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { PushService } from './push.service';
import { PushRelayService } from './push-relay.service';

/** The app registers its FCM token after login and removes it on logout. */
@ApiTags('Push')
@ApiBearerAuth()
@Roles(UserRole.CLIENT, UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN, UserRole.HR, UserRole.FINANCE)
@Controller({ path: 'me/device-token', version: '1' })
export class DeviceTokenController {
  constructor(private readonly push: PushService) {}

  @Post()
  @ApiOperation({ summary: 'Register this install for push: { token, platform: ANDROID|IOS|WEB, app_version }. Call after login and on token refresh.' })
  @ApiBody({ schema: { type: 'object', required: ['token'], properties: { token: { type: 'string' }, platform: { type: 'string', enum: ['ANDROID', 'IOS', 'WEB'] }, app_version: { type: 'string' } } } })
  register(@Req() req: { user: AuthUser }, @Body() body: Record<string, unknown>) {
    return this.push.register(req.user.id, body);
  }

  @Delete()
  @ApiOperation({ summary: 'Stop push to this install: { token }. Call on logout.' })
  @ApiBody({ schema: { type: 'object', required: ['token'], properties: { token: { type: 'string' } } } })
  unregister(@Req() req: { user: AuthUser }, @Body() body: Record<string, unknown>) {
    return this.push.unregister(req.user.id, body);
  }
}

@Module({
  controllers: [DeviceTokenController],
  providers: [PushService, PushRelayService],
  exports: [PushService, PushRelayService],
})
export class PushModule {}
