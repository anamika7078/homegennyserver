import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * The append-only trail of every care task action (care_task_events). The
 * table refuses UPDATE and DELETE, so what is written here is what happened.
 *
 * Writing an event never fails the action it records: a lost audit row is
 * logged loudly, but the caretaker's tick still counts.
 */

export type CareEvent =
  | 'CREATED' | 'REMINDED' | 'ACKED' | 'DONE' | 'SKIPPED' | 'MISSED'
  | 'FLAGGED' | 'REVIEWED' | 'ESCALATED' | 'REMOVED' | 'MOVED';

export interface CareEventInput {
  taskId: string;
  placementId: string;
  event: CareEvent;
  actorId?: string | null;
  /** STAFF | CLIENT | RM | BM | ADMIN | SYSTEM */
  actorRole?: string | null;
  payload?: Record<string, unknown>;
}

type Tx = Prisma.TransactionClient | PrismaService;

@Injectable()
export class CareEventsService {
  private readonly logger = new Logger(CareEventsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async log(e: CareEventInput, tx: Tx = this.prisma) {
    return this.logMany([e], tx);
  }

  async logMany(events: CareEventInput[], tx: Tx = this.prisma) {
    if (!events.length) return;
    await tx.careTaskEvent
      .createMany({
        data: events.map((e) => ({
          taskId: e.taskId,
          placementId: e.placementId,
          event: e.event,
          actorId: e.actorId ?? null,
          actorRole: e.actorRole ?? null,
          payload: (e.payload ?? {}) as Prisma.InputJsonValue,
        })),
      })
      .catch((err: Error) => this.logger.error(`care_task_events write failed (${events.length} × ${events[0].event}): ${err.message}`));
  }

  /** One task's trail, oldest first. */
  forTask(taskId: string) {
    return this.prisma.careTaskEvent.findMany({ where: { taskId }, orderBy: { at: 'asc' } });
  }
}
