import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditAction, Prisma } from '@prisma/client';
import { maskForAudit } from '../security/sensitive-data';

export interface AuditEntryInput {
  actorId?: string;
  /** An AuditAction enum value. Either this or `event` (HRMS P0). */
  action?: AuditAction;
  /** A free event name (e.g. SENSITIVE_VIEW, SECURITY_POLICY_CHANGE), up to 60 chars. */
  event?: string;
  entityType?: string;
  entityId?: string;
  ipAddress?: string;
  userAgent?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** HRMS P0 `auditChange`: one helper every later phase uses for before/after rows. */
export interface AuditChangeInput {
  actorId?: string;
  action?: AuditAction;
  event?: string;
  entityType: string;
  entityId?: string;
  before: Record<string, unknown> | null | undefined;
  after: Record<string, unknown> | null | undefined;
  reason?: string;
  /** WEB, APP, SYSTEM, IMPORT… (HRMS-006 "source"). Default WEB. */
  source?: string;
  ipAddress?: string;
  userAgent?: string;
  metadata?: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntryInput) {
    try {
      return await this.prisma.auditLog.create({
        data: {
          actorId: entry.actorId,
          action: entry.action ?? null,
          event: entry.event ? entry.event.slice(0, 60) : null,
          entityType: entry.entityType,
          // entity_id is a UUID column: a non-UUID id would fail the insert and
          // the row would be lost silently, so it moves into metadata instead.
          entityId: entry.entityId && UUID.test(entry.entityId) ? entry.entityId : undefined,
          ipAddress: entry.ipAddress,
          userAgent: entry.userAgent,
          before: entry.before as Prisma.InputJsonValue | undefined,
          after: entry.after as Prisma.InputJsonValue | undefined,
          metadata: {
            ...(entry.metadata ?? {}),
            ...(entry.entityId && !UUID.test(entry.entityId) ? { entity_ref: entry.entityId } : {}),
          } as Prisma.InputJsonValue,
        },
      });
    } catch {
      // Fallback when Prisma tables not migrated yet
      return null;
    }
  }

  /**
   * Records only the fields that changed, old and new value side by side
   * (HRMS-006, HRMS-018). Sensitive values are masked and secrets dropped, so
   * the audit table never holds a full Aadhaar or a password hash. Returns null
   * when nothing changed (no empty rows).
   */
  async change(input: AuditChangeInput) {
    const before = (input.before ?? {}) as Record<string, unknown>;
    const after = (input.after ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null),
    );
    if (!keys.length) return null;
    const pick = (o: Record<string, unknown>) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
    return this.log({
      actorId: input.actorId,
      action: input.action,
      event: input.event ?? (input.action ? undefined : `${input.entityType.toUpperCase()}_CHANGE`),
      entityType: input.entityType,
      entityId: input.entityId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      before: maskForAudit(pick(before)),
      after: maskForAudit(pick(after)),
      metadata: { ...(input.metadata ?? {}), fields: keys, reason: input.reason ?? null, source: input.source ?? 'WEB' },
    });
  }

  async findMany(params: {
    page?: number;
    limit?: number;
    action?: AuditAction;
    actorId?: string;
    event?: string;
    entityType?: string;
    entityId?: string;
  }) {
    const page = params.page ?? 1;
    const limit = Math.min(params.limit ?? 50, 100);
    const skip = (page - 1) * limit;
    const where: Prisma.AuditLogWhereInput = {
      ...(params.action ? { action: params.action } : {}),
      ...(params.actorId ? { actorId: params.actorId } : {}),
      ...(params.event ? { event: params.event } : {}),
      ...(params.entityType ? { entityType: params.entityType } : {}),
      ...(params.entityId && UUID.test(params.entityId) ? { entityId: params.entityId } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { actor: { select: { id: true, fullName: true, role: true } } },
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return { items, total, page, limit };
  }
}
