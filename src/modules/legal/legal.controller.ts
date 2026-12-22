import { Body, Controller, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { LegalService } from './legal.service';

type Req = { user: { id: string; role: string }; ip?: string; headers?: Record<string, string | string[] | undefined> };
const meta = (req: Req) => ({
  ip: req.ip,
  userAgent: typeof req.headers?.['user-agent'] === 'string' ? (req.headers['user-agent'] as string) : undefined,
});

/** Public texts: the website's /terms and /privacy and the app's two Settings rows. */
@ApiTags('Legal')
@Controller({ path: 'legal', version: '1' })
export class PublicLegalController {
  constructor(private readonly legal: LegalService) {}

  @Get()
  @Public()
  @ApiOperation({ summary: 'Current versions: { documents: [{ type CLIENT_TERMS|STAFF_TERMS|PRIVACY, version, title, updated_at }] }' })
  list() {
    return this.legal.list();
  }

  @Get(':type')
  @Public()
  @ApiOperation({
    summary: 'The current text: client-terms | staff-terms | privacy (or terms?role=client|staff) → { type, version, title, updated_at, body_md, body_html }',
  })
  get(@Param('type') type: string, @Query('role') role?: string) {
    if (type.toLowerCase() === 'terms') return this.legal.current(String(role ?? '').toLowerCase() === 'staff' ? 'STAFF_TERMS' : 'CLIENT_TERMS');
    return this.legal.current(type);
  }
}

/** "I agree and continue" — the app user's own consent. */
@ApiTags('Legal', 'Mobile App Auth APIs')
@ApiBearerAuth()
@Roles(UserRole.CLIENT, UserRole.STAFF)
@Controller({ path: 'me/consents', version: '1' })
export class MyConsentsController {
  constructor(private readonly legal: LegalService) {}

  @Get()
  @ApiOperation({ summary: 'What I still have to agree to (consent_required) and what I agreed to before' })
  mine(@Req() req: Req) {
    return this.legal.mine(req.user);
  }

  @Post()
  @ApiOperation({
    summary: 'I agree and continue: { accept: [{ type: "CLIENT_TERMS" | "STAFF_TERMS", version }, { type: "PRIVACY", version }] } — the types in consent_required',
    description: 'Only the current version is accepted (400 OLD_VERSION otherwise). Returns { consent_required } — empty when done.',
  })
  @ApiBody({ schema: { type: 'object', properties: { accept: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, version: { type: 'integer' } } } } } } })
  accept(@Req() req: Req, @Body() body: { accept?: { type?: string; version?: number }[] }) {
    return this.legal.accept(req.user, body ?? {}, meta(req));
  }
}

/** Admin: publish new versions, see who agreed, and the two switches. */
@ApiTags('Legal')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller({ path: 'admin/legal', version: '1' })
export class AdminLegalController {
  constructor(private readonly legal: LegalService) {}

  @Get('documents')
  @Roles(UserRole.ADMIN, UserRole.HR)
  @ApiOperation({ summary: 'Every version of both documents, newest first, with how many people accepted each' })
  documents() {
    return this.legal.adminDocuments();
  }

  @Post('documents')
  @ApiOperation({ summary: 'Publish a new version: { type, title?, body_md }. Everyone in the app is asked to agree again.' })
  publish(@Req() req: Req, @Body() body: { type?: string; title?: string; body_md?: string }) {
    return this.legal.publish(req.user, body ?? {});
  }

  @Get('consents')
  @Roles(UserRole.ADMIN, UserRole.HR)
  @ApiOperation({ summary: 'Consent log: ?type=CLIENT_TERMS|STAFF_TERMS|PRIVACY&search=<name or phone>&limit=100' })
  consents(@Query() q: { type?: string; search?: string; limit?: string }) {
    return this.legal.consents(q);
  }

  @Get('settings')
  @ApiOperation({ summary: '{ consent_gate_enabled, period_approval_required }' })
  settings() {
    return this.legal.settings();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Turn the switches on/off: { consent_gate_enabled?, period_approval_required? }' })
  updateSettings(@Req() req: Req, @Body() body: { consent_gate_enabled?: boolean; period_approval_required?: boolean }) {
    return this.legal.updateSettings(req.user, body ?? {});
  }
}
