import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { LegalService } from './legal.service';

/**
 * With the switch legal.consent_gate_enabled on, a CLIENT or STAFF login that
 * has not agreed to the current Terms/Privacy can read but not act: every
 * write is refused with 403 CONSENT_REQUIRED, except signing in/out, /me/*
 * (where the consent is given) and notifications. Off by default, so the app
 * in people's hands today keeps working until it has the agree screen.
 */
const ALLOWED_WRITES: RegExp[] = [/^\/auth\//, /^\/user\//, /^\/me\//, /^\/notifications\//, /^\/client\/notifications/];

@Injectable()
export class ConsentGateGuard implements CanActivate {
  constructor(private readonly legal: LegalService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    const req = ctx.switchToHttp().getRequest<{ method: string; originalUrl?: string; url: string; user?: { id: string; role: string } }>();
    const user = req.user;
    if (!user || (user.role !== 'STAFF' && user.role !== 'CLIENT')) return true;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) return true;
    const path = (req.originalUrl ?? req.url).split('?')[0].replace(/^\/api(\/v\d+)?/, '');
    if (ALLOWED_WRITES.some((r) => r.test(path))) return true;
    if (!(await this.legal.gateEnabled())) return true;
    const required = await this.legal.requiredFor(user.id, user.role);
    if (!required.length) return true;
    throw new ForbiddenException({
      statusCode: 403,
      error: 'CONSENT_REQUIRED',
      message: 'Agree to the Terms & Conditions and Privacy Policy to continue.',
      consent_required: required,
    });
  }
}
