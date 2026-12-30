import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from } from 'rxjs';
import { mergeMap } from 'rxjs/operators';
import { AuditService } from '../audit/audit.service';
import { SecurityPolicyService } from './security-policy.service';
import { maskResponse, stripMaskedInput } from './sensitive-data';

export const SKIP_SENSITIVE_MASK = 'skipSensitiveMask';
/**
 * For responses whose sensitive-looking values are not personal data (the
 * company's own PAN on an invoice) or must reach the caller as they are (the
 * TOTP setup payload at login). Input stripping still applies.
 */
export const SkipSensitiveMask = () => SetMetadata(SKIP_SENSITIVE_MASK, true);

/** One SENSITIVE_VIEW row per user + route + categories in this window. */
const DEDUPE_MS = 10 * 60 * 1000;

/**
 * HRMS P0, secure by default: every API response goes through here.
 *  - Request bodies (POST/PUT/PATCH): a masked Aadhaar/PAN/account echoed back
 *    by a screen is dropped, so it never overwrites the real number.
 *  - Responses: password/refresh hashes and the TOTP secret are removed for
 *    everyone; Aadhaar, PAN and bank account numbers are masked unless the
 *    caller's role has full access in the security policy.
 *  - Every response that carried a full value is logged as SENSITIVE_VIEW.
 */
@Injectable()
export class SensitiveDataInterceptor implements NestInterceptor {
  private readonly logger = new Logger(SensitiveDataInterceptor.name);
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly policy: SecurityPolicyService,
    private readonly audit: AuditService,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest<{
      method?: string; body?: unknown; url?: string; originalUrl?: string;
      route?: { path?: string }; ip?: string; headers?: Record<string, unknown>;
      user?: { id?: string; role?: string };
    }>();

    if (req.method && ['POST', 'PUT', 'PATCH'].includes(req.method)) stripMaskedInput(req.body);

    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_SENSITIVE_MASK, [ctx.getHandler(), ctx.getClass()]);
    if (skip) return next.handle();

    return next.handle().pipe(
      mergeMap((data) => from(this.mask(data, req))),
    );
  }

  private async mask(
    data: unknown,
    req: { method?: string; url?: string; originalUrl?: string; route?: { path?: string }; ip?: string; headers?: Record<string, unknown>; user?: { id?: string; role?: string } },
  ): Promise<unknown> {
    if (data === null || data === undefined || typeof data !== 'object') return data;
    try {
      const allowed = await this.policy.fullAccessCategories(req.user?.role);
      const res = maskResponse(data, allowed);
      if (res.revealedCount > 0 && req.user?.id) this.logView(req, res.revealed, res.revealedCount);
      return res.value;
    } catch (e) {
      // Fail closed: if the policy cannot be read, mask everything.
      this.logger.error(`[SECURITY] mask failed, masking all: ${(e as Error).message}`);
      return maskResponse(data, new Set()).value;
    }
  }

  private logView(
    req: { method?: string; url?: string; originalUrl?: string; route?: { path?: string }; ip?: string; headers?: Record<string, unknown>; user?: { id?: string; role?: string } },
    categories: string[],
    values: number,
  ) {
    const route = `${req.method ?? ''} ${req.route?.path ?? (req.originalUrl ?? req.url ?? '').split('?')[0]}`;
    const key = `${req.user!.id}|${route}|${[...categories].sort().join(',')}`;
    const now = Date.now();
    const last = this.seen.get(key);
    if (last && now - last < DEDUPE_MS) return;
    this.seen.set(key, now);
    if (this.seen.size > 5000) {
      for (const [k, t] of this.seen) if (now - t > DEDUPE_MS) this.seen.delete(k);
    }
    void this.audit.log({
      actorId: req.user!.id,
      event: 'SENSITIVE_VIEW',
      entityType: 'api_response',
      ipAddress: req.ip,
      userAgent: typeof req.headers?.['user-agent'] === 'string' ? (req.headers['user-agent'] as string) : undefined,
      metadata: { route, url: (req.originalUrl ?? req.url ?? '').slice(0, 300), categories, values, role: req.user!.role },
    });
  }
}
