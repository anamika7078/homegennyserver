import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { OrgService } from './org.service';

type Actor = { user: { id: string; role: string } };

/**
 * HRMS P1: organisation setup (Org page on the website). HR and Admin manage
 * it; structural changes by HR wait for an Admin (see OrgService).
 */
@ApiTags('HRMS — Organisation')
@ApiBearerAuth()
@Controller({ path: 'org', version: '1' })
export class OrgController {
  constructor(private readonly org: OrgService) {}

  @Get('structure')
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.BM, UserRole.FINANCE, UserRole.RM)
  @ApiOperation({ summary: 'Legal entities, business units, departments, designations and grades, with employee counts' })
  structure() {
    return this.org.structure();
  }

  @Get('change-requests')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Structural change requests (status=PENDING by default, or APPROVED / REJECTED / ALL)' })
  requests(@Query('status') status?: string) {
    return this.org.listRequests(status);
  }

  @Post('change-requests/:id/approve')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin: approve and apply a structural change (not your own)' })
  approve(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: { note?: string }) {
    return this.org.decide(req.user, id, true, body?.note);
  }

  @Post('change-requests/:id/reject')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin: reject a structural change, with a note' })
  reject(@Request() req: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: { note?: string }) {
    return this.org.decide(req.user, id, false, body?.note);
  }

  @Post(':type')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Create an entity / business-unit / department / designation / grade',
    description: 'type: entities | business-units | departments | designations | grades. An Admin\'s change applies at once; HR\'s structural change (all but designations) returns pending_approval with the request. reason is required for a request.',
  })
  create(@Request() req: Actor, @Param('type') type: string, @Body() body: Record<string, unknown>) {
    return this.org.create(req.user, this.org.assertType(type), body ?? {});
  }

  @Put(':type/:id')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Change a unit (same approval rule as create)' })
  update(@Request() req: Actor, @Param('type') type: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.org.update(req.user, this.org.assertType(type), id, body ?? {});
  }

  @Post(':type/:id/close')
  @Roles(UserRole.HR, UserRole.ADMIN)
  @ApiOperation({ summary: 'Close a unit from effective_to (default today). Refused while active employees are in it.' })
  close(@Request() req: Actor, @Param('type') type: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.org.close(req.user, this.org.assertType(type), id, body ?? {});
  }
}
