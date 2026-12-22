import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { PrivacyService } from './privacy.service';

type Req = { user: { id: string; role: string } };

/** The person's own account deletion request, from the app (QA R42). */
@ApiTags('Account deletion')
@ApiBearerAuth()
@Roles(UserRole.CLIENT, UserRole.STAFF)
@Controller({ path: 'me/account-deletion', version: '1' })
export class MyAccountDeletionController {
  constructor(private readonly privacy: PrivacyService) {}

  @Get()
  @ApiOperation({ summary: 'My latest deletion request: { request: null | { id, status PENDING|COMPLETED|REJECTED|CANCELLED, requested_at, decision_note } }' })
  mine(@Req() req: Req) {
    return this.privacy.mine(req.user);
  }

  @Post()
  @ApiOperation({ summary: 'Ask for my account to be deleted: { reason? }. Asking again returns the open request.' })
  @ApiBody({ schema: { type: 'object', properties: { reason: { type: 'string' } } } })
  request(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.privacy.request(req.user, body ?? {});
  }

  @Delete()
  @ApiOperation({ summary: 'Withdraw my open deletion request.' })
  cancel(@Req() req: Req) {
    return this.privacy.cancel(req.user);
  }
}

/** The website's /delete-account form: phone + the OTP from POST /auth/otp/send. */
@ApiTags('Account deletion')
@Controller({ path: 'account-deletion', version: '1' })
export class PublicAccountDeletionController {
  constructor(private readonly privacy: PrivacyService) {}

  @Post('request')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Deletion request from the website: { phone, otp, reason? }. Same answer whether or not the number has an account.' })
  @ApiBody({ schema: { type: 'object', required: ['phone', 'otp'], properties: { phone: { type: 'string' }, otp: { type: 'string' }, reason: { type: 'string' } } } })
  request(@Body() body: Record<string, unknown>) {
    return this.privacy.publicRequest(body ?? {});
  }
}

/** The office queue (Admin / HR). */
@ApiTags('Account deletion')
@ApiBearerAuth()
@Roles(UserRole.ADMIN, UserRole.HR)
@Controller({ path: 'admin/account-deletions', version: '1' })
export class AdminAccountDeletionController {
  constructor(private readonly privacy: PrivacyService) {}

  @Get()
  @ApiOperation({ summary: 'Deletion requests: ?status=PENDING|COMPLETED|REJECTED|CANCELLED|ALL (default all), with counts per status.' })
  list(@Query('status') status?: string) {
    return this.privacy.list(status);
  }

  @Post(':id/complete')
  @ApiOperation({ summary: 'Delete the personal profile, keep the legal records (D10): { note? }. Refused while the person has an active placement.' })
  complete(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.privacy.complete(id, req.user, body ?? {});
  }

  @Post(':id/reject')
  @ApiOperation({ summary: 'Reject with a reason the person is told: { note }.' })
  reject(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.privacy.reject(id, req.user, body ?? {});
  }
}
