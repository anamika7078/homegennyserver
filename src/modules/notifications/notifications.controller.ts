import { Controller, Get, Patch, Param, Req } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';

@ApiTags('In-App Notifications')
@ApiBearerAuth()
@Controller({ path: 'notifications', version: '1' })
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @Get('in-app')
  // TRAINER added in WP3.13 (failed-quiz alerts); they only ever see their own rows.
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.RM, UserRole.BM, UserRole.FINANCE, UserRole.TRAINER)
  @ApiOperation({ summary: 'Get in-app notifications for the user' })
  async findAll(@Req() req: any) {
    return this.service.findInAppNotifications(req.user.id, req.user.role);
  }

  @Get('in-app/unread-count')
  // TRAINER added in WP3.13 (failed-quiz alerts); they only ever see their own rows.
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.RM, UserRole.BM, UserRole.FINANCE, UserRole.TRAINER)
  @ApiOperation({ summary: 'Get unread notification count' })
  async getUnreadCount(@Req() req: any) {
    return this.service.getUnreadInAppCount(req.user.id, req.user.role);
  }

  @Patch('in-app/:id/read')
  // Staff and families mark their own alerts read from the app (QA R1); the
  // service only ever touches the caller's own rows for these roles.
  @Roles(UserRole.HR, UserRole.ADMIN, UserRole.RM, UserRole.BM, UserRole.FINANCE, UserRole.TRAINER, UserRole.STAFF, UserRole.CLIENT)
  @ApiOperation({ summary: 'Mark in-app notification as read' })
  async markRead(@Param('id') id: string, @Req() req: any) {
    return this.service.markAsRead(id, req.user.id, req.user.role);
  }
}
