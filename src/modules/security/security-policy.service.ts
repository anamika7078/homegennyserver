import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SENSITIVE_CATEGORIES, SensitiveCategory } from './sensitive-data';

/**
 * HRMS P0: the security policy Admin edits on screen (Admin → Security), kept
 * in system_settings under security.*. The defaults keep today's behaviour
 * exactly: 2FA and the 8-hour session for ADMIN only.
 */
export interface SecurityPolicy {
  mandatory_2fa_roles: UserRole[];
  short_session_roles: UserRole[];
  short_session_hours: number;
  sensitive_full_access: Record<SensitiveCategory, UserRole[]>;
}

type Field = keyof SecurityPolicy;
const FIELDS: Field[] = ['mandatory_2fa_roles', 'short_session_roles', 'short_session_hours', 'sensitive_full_access'];
const KEY = (f: Field) => `security.${f}`;

export const ALL_ROLES = Object.values(UserRole) as UserRole[];
/**
 * Roles that sign in to the mobile app, which has no authenticator step yet:
 * STAFF and CLIENT by OTP, RM by password. Making them use 2FA would lock them
 * out of the app, so they cannot be put in the 2FA list until the app supports it.
 */
export const APP_LOGIN_ROLES: UserRole[] = ['STAFF', 'CLIENT', 'RM', 'EMPLOYEE'];
export const TWO_FA_ELIGIBLE_ROLES = ALL_ROLES.filter((r) => !APP_LOGIN_ROLES.includes(r));

export const DEFAULT_POLICY: SecurityPolicy = {
  mandatory_2fa_roles: ['ADMIN'],
  short_session_roles: ['ADMIN'],
  short_session_hours: 8,
  sensitive_full_access: {
    aadhaar: ['ADMIN', 'HR'],
    pan: ['ADMIN', 'HR', 'FINANCE'],
    bank_account: ['ADMIN', 'HR', 'FINANCE'],
  },
};

const CACHE_MS = 30_000;

@Injectable()
export class SecurityPolicyService {
  private readonly logger = new Logger(SecurityPolicyService.name);
  private cache: { at: number; value: SecurityPolicy } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get(): Promise<SecurityPolicy> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    let value = DEFAULT_POLICY;
    try {
      const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: FIELDS.map(KEY) } } });
      const raw: Partial<Record<Field, unknown>> = {};
      for (const r of rows) raw[r.key.slice('security.'.length) as Field] = r.value;
      value = this.normalize({ ...DEFAULT_POLICY, ...raw }, false);
    } catch (e) {
      // A bad or missing row must never lock anyone out: fall back to defaults.
      this.logger.warn(`[SECURITY] policy read failed, using defaults: ${(e as Error).message}`);
    }
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Categories this role may see in full. */
  async fullAccessCategories(role: string | undefined): Promise<Set<SensitiveCategory>> {
    const out = new Set<SensitiveCategory>();
    if (!role) return out;
    const p = await this.get();
    for (const c of SENSITIVE_CATEGORIES) if (role === 'ADMIN' || p.sensitive_full_access[c].includes(role as UserRole)) out.add(c);
    return out;
  }

  async requires2fa(role: string | undefined): Promise<boolean> {
    if (!role) return false;
    return role === 'ADMIN' || (await this.get()).mandatory_2fa_roles.includes(role as UserRole);
  }

  /** Session length in seconds for a short-session role; null = the normal 7-day sign-in. */
  async sessionMaxSeconds(role: string | undefined): Promise<number | null> {
    if (!role) return null;
    const p = await this.get();
    if (role !== 'ADMIN' && !p.short_session_roles.includes(role as UserRole)) return null;
    return p.short_session_hours * 3600;
  }

  /**
   * Validates and applies a partial change. ADMIN cannot be taken out of the
   * 2FA or short-session lists or lose full access, and only password-login
   * roles can be made to use 2FA, so no setting here can lock every admin out.
   */
  async update(actor: { id: string }, patch: Partial<Record<Field, unknown>>, reason: string): Promise<SecurityPolicy> {
    const before = await this.get();
    const next = this.normalize({ ...before, ...this.pick(patch) }, true);
    const changed = FIELDS.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(next[f]));
    if (!changed.length) return before;

    await this.prisma.$transaction(
      changed.map((f) =>
        this.prisma.systemSetting.upsert({
          where: { key: KEY(f) },
          create: { key: KEY(f), value: next[f] as unknown as Prisma.InputJsonValue, updatedBy: actor.id },
          update: { value: next[f] as unknown as Prisma.InputJsonValue, updatedBy: actor.id },
        }),
      ),
    );
    this.cache = null;
    await this.audit.change({
      actorId: actor.id,
      event: 'SECURITY_POLICY_CHANGE',
      entityType: 'system_settings',
      before: Object.fromEntries(changed.map((f) => [f, before[f]])),
      after: Object.fromEntries(changed.map((f) => [f, next[f]])),
      reason,
    });
    return this.get();
  }

  private pick(patch: Partial<Record<Field, unknown>>): Partial<Record<Field, unknown>> {
    const out: Partial<Record<Field, unknown>> = {};
    for (const f of FIELDS) if (patch[f] !== undefined) out[f] = patch[f];
    return out;
  }

  /**
   * strict = true (a PUT): bad input is a 400 with the reason.
   * strict = false (reading the stored rows): bad parts fall back to defaults.
   */
  private normalize(raw: Partial<Record<Field, unknown>>, strict: boolean): SecurityPolicy {
    const fail = <T>(msg: string, fallback: T): T => {
      if (strict) throw new BadRequestException(msg);
      this.logger.warn(`[SECURITY] ${msg}; using the default`);
      return fallback;
    };

    const roleList = (v: unknown, field: string, allowed: UserRole[], fallback: UserRole[]): UserRole[] => {
      if (!Array.isArray(v)) return fail(`${field} must be a list of roles.`, fallback);
      const bad = v.filter((r) => !allowed.includes(r as UserRole));
      if (bad.length) return fail(`${field}: ${bad.join(', ')} not allowed here (allowed: ${allowed.join(', ')}).`, fallback);
      return [...new Set(['ADMIN', ...(v as UserRole[])])].sort() as UserRole[];
    };

    const mandatory = roleList(raw.mandatory_2fa_roles, 'mandatory_2fa_roles', TWO_FA_ELIGIBLE_ROLES, DEFAULT_POLICY.mandatory_2fa_roles);
    const short = roleList(raw.short_session_roles, 'short_session_roles', ALL_ROLES, DEFAULT_POLICY.short_session_roles);

    let hours = Number(raw.short_session_hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
      hours = fail('short_session_hours must be a whole number from 1 to 24.', DEFAULT_POLICY.short_session_hours);
    }

    let access = DEFAULT_POLICY.sensitive_full_access;
    const a = raw.sensitive_full_access;
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      access = fail('sensitive_full_access must be an object of category → roles.', access);
    } else {
      const unknown = Object.keys(a).filter((k) => !SENSITIVE_CATEGORIES.includes(k as SensitiveCategory));
      if (unknown.length) access = fail(`Unknown sensitive categories: ${unknown.join(', ')}.`, access);
      else {
        const out = {} as Record<SensitiveCategory, UserRole[]>;
        for (const c of SENSITIVE_CATEGORIES) {
          const v = (a as Record<string, unknown>)[c] ?? DEFAULT_POLICY.sensitive_full_access[c];
          out[c] = roleList(v, `sensitive_full_access.${c}`, ALL_ROLES, DEFAULT_POLICY.sensitive_full_access[c]);
        }
        access = out;
      }
    }
    return { mandatory_2fa_roles: mandatory, short_session_roles: short, short_session_hours: hours, sensitive_full_access: access };
  }
}
