import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService } from './push.service';

/**
 * Every in-app notification also goes to the person's phone as a push (QA R1, WP1.3).
 *
 * Notifications are written in many places (bookings, care, payroll, training…),
 * so instead of adding a push call to each one, this relay picks up new in-app
 * notifications every 15 seconds and pushes each one once. A notification is
 * claimed by writing `payload.push` in the same statement that checks it is not
 * there yet, so two backends (blue/green hand-over) never push the same one twice.
 * The job is a @Cron, so only the cron owner runs it (CronOwnerService).
 *
 * Quiet hours (user, 2026-12-22): from 10 pm to 7 am IST only urgent alerts go
 * out; the rest stay unclaimed and go out at 7 am. Urgent = vitals out of range,
 * missed check-in or medicine, escalations, SOS and incidents, task reminders.
 */

const URGENT_TEMPLATES = new Set([
  'CARE_VITAL_ALERT',
  'CARE_DOSE_MISSED',
  'CARE_TASK_MISSED',
  'CARE_TASK_ESCALATED',
  'CARE_TASK_REMINDER',
  'NOT_CHECKED_IN',
  'NIGHT_CHECK',
  'STAFF_CHECKIN_FAR',
  'INCIDENT_FILED',
  'NEW_ALARM',
]);
const URGENT_WORDS = /SOS|EMERGENCY|PANIC|URGENT|VITAL/;
/** Held alerts are still sent up to this long after they were written (10 pm → 7 am is 9 h). */
const WINDOW_HOURS = 12;
const SINCE_KEY = 'push.relay_since';

export function isUrgent(template: string | null | undefined): boolean {
  const t = String(template ?? '').toUpperCase();
  return URGENT_TEMPLATES.has(t) || URGENT_WORDS.test(t);
}

/** 10 pm to 7 am in India. */
export function inQuietHours(now = new Date()): boolean {
  const h = new Date(now.getTime() + 330 * 60_000).getUTCHours();
  return h >= 22 || h < 7;
}

type Row = { id: string; user_id: string; title: string; body: string; template: string | null; payload: Record<string, unknown> | null; read_at: Date | null };

@Injectable()
export class PushRelayService {
  private readonly logger = new Logger(PushRelayService.name);
  private since: Date | null = null;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  /**
   * Pushes start from the moment push was first switched on, so switching it on
   * does not send a day's worth of old alerts.
   */
  private async relaySince(): Promise<Date> {
    if (this.since) return this.since;
    const row = await this.prisma.systemSetting.findUnique({ where: { key: SINCE_KEY } }).catch(() => null);
    const v = row?.value as { at?: string } | null;
    if (v?.at && !Number.isNaN(Date.parse(v.at))) {
      this.since = new Date(v.at);
    } else {
      this.since = new Date();
      await this.prisma.systemSetting
        .upsert({ where: { key: SINCE_KEY }, update: { value: { at: this.since.toISOString() } }, create: { key: SINCE_KEY, value: { at: this.since.toISOString() } } })
        .catch((e) => this.logger.warn(`could not save ${SINCE_KEY}: ${(e as Error).message}`));
    }
    return this.since;
  }

  @Cron('*/15 * * * * *', { name: 'push-relay' })
  async tick() {
    if (!this.push.enabled || this.busy) return;
    this.busy = true;
    try {
      await this.relay();
    } catch (e) {
      this.logger.warn(`push relay: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** One pass. Returns what it did, for tests. */
  async relay(now = new Date()) {
    const since = await this.relaySince();
    const from = new Date(Math.max(since.getTime(), now.getTime() - WINDOW_HOURS * 3600_000));
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT id, user_id, title, body, template, payload, read_at
        FROM notifications
       WHERE channel = 'IN_APP' AND user_id IS NOT NULL
         AND created_at >= ${from}
         AND NOT (payload ? 'push')
       ORDER BY created_at
       LIMIT 200`;
    const quiet = inQuietHours(now);
    const out = { seen: rows.length, sent: 0, held: 0, skipped: 0 };
    for (const n of rows) {
      const urgent = isUrgent(n.template);
      if (quiet && !urgent) {
        out.held++;
        continue;
      }
      const claimed = await this.prisma.$executeRaw`
        UPDATE notifications
           SET payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('push', jsonb_build_object('status', 'SENDING', 'at', ${now.toISOString()}::text))
         WHERE id = ${n.id}::uuid AND NOT (payload ? 'push')`;
      if (!claimed) continue;
      let status: string;
      let detail: Record<string, unknown> = {};
      if (n.read_at) {
        // Already read on another device: no point ringing the phone.
        status = 'SKIPPED_READ';
        out.skipped++;
      } else {
        const r = await this.push.send([n.user_id], n.title, n.body, { ...this.smallData(n.payload), template: n.template ?? '', notification_id: n.id });
        status = r.sent > 0 ? 'SENT' : r.tokens === 0 ? 'NO_DEVICE' : 'FAILED';
        detail = { tokens: r.tokens, sent: r.sent, failed: r.failed };
        if (r.sent > 0) out.sent++;
      }
      await this.prisma.$executeRaw`
        UPDATE notifications
           SET payload = payload || jsonb_build_object('push', ${JSON.stringify({ status, at: new Date().toISOString(), urgent, ...detail })}::jsonb)
         WHERE id = ${n.id}::uuid`;
    }
    if (out.sent || out.held) this.logger.log(`push relay: ${out.sent} sent, ${out.held} held for the morning, ${out.skipped} already read`);
    return out;
  }

  /** FCM data is limited to 4 KB: keep the short ids and flags the app needs to open the right screen. */
  private smallData(payload: Record<string, unknown> | null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload ?? {})) {
      if (k === 'push') continue;
      if ((typeof v === 'string' && v.length <= 200) || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return out;
  }
}
