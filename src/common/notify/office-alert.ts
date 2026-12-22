import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * One way for an office decision to reach the person it is about (QA WP4.1, R13).
 *
 * It writes an in-app notification; the push relay (push-relay.service.ts)
 * then sends every in-app notification to the phone, so the caller needs no
 * push code of its own. It never throws: a failed alert must not undo the
 * decision it reports. Texts are English until D14 allows Hindi.
 */

type Db = {
  notification: { createMany(args: { data: Prisma.NotificationCreateManyInput[] }): Promise<unknown> };
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

const logger = new Logger('OfficeAlert');

export interface OfficeAlert {
  title: string;
  body: string;
  template: string;
  payload?: Record<string, unknown>;
}

/** Sends the alert to each user once. */
export async function alertUsers(db: Db, userIds: (string | null | undefined)[], a: OfficeAlert): Promise<number> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))];
  if (!ids.length) return 0;
  try {
    await db.notification.createMany({
      data: ids.map((userId) => ({
        userId,
        channel: 'IN_APP' as const,
        title: a.title,
        body: a.body,
        template: a.template,
        payload: (a.payload ?? {}) as Prisma.InputJsonValue,
        status: 'SENT',
        sentAt: new Date(),
      })),
    });
    return ids.length;
  } catch (e) {
    logger.warn(`${a.template} alert failed: ${(e as Error).message}`);
    return 0;
  }
}

/** The staff member's app login: the linked user, else the STAFF user with the same mobile. */
export async function staffUserId(db: Db, staffId: string | null | undefined): Promise<string | null> {
  if (!staffId) return null;
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT COALESCE(sa.user_id, u.id) AS id
       FROM staff_applicants sa
       LEFT JOIN users u ON u.phone = sa.mobile AND u.role = 'STAFF'
      WHERE sa.id = $1::uuid LIMIT 1`,
    staffId,
  ).catch(() => []);
  return rows[0]?.id ?? null;
}

/** The family's app login, from a finance_customers id (what placements and incidents carry). */
export async function clientUserId(db: Db, clientId: string | null | undefined): Promise<string | null> {
  if (!clientId) return null;
  const rows = await db.$queryRawUnsafe<{ id: string | null }[]>(
    `SELECT user_id AS id FROM finance_customers WHERE id = $1::uuid LIMIT 1`,
    clientId,
  ).catch(() => []);
  return rows[0]?.id ?? null;
}

/** Shortcut: alert a staff member by staff id. */
export async function alertStaff(db: Db, staffId: string | null | undefined, a: OfficeAlert) {
  return alertUsers(db, [await staffUserId(db, staffId)], a);
}

/** Shortcut: alert a family by client (finance_customers) id. */
export async function alertClient(db: Db, clientId: string | null | undefined, a: OfficeAlert) {
  return alertUsers(db, [await clientUserId(db, clientId)], a);
}
