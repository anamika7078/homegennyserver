import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as admin from 'firebase-admin';
import { readFileSync } from 'fs';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Phone push through Firebase Cloud Messaging (CARE_PROOF_PLAN.md §3.5).
 *
 * Tokens: one row per app install in device_tokens, registered by the app
 * after login and removed on logout. A token FCM reports as gone is revoked.
 *
 * Firebase is set up from FIREBASE_SERVICE_ACCOUNT (path to the service-account
 * JSON of the Firebase project the app uses), as its own named app so it does
 * not disturb the older NotificationsService. Without it push is off: every
 * call returns `{ enabled: false }` and the in-app notification is all there is.
 */

const PUSH_APP = 'hg-push';
const GONE = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];

export interface PushResult { enabled: boolean; tokens: number; sent: number; failed: number; revoked: number }

@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);
  private app: admin.app.App | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    const path = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!path) {
      this.logger.warn('FIREBASE_SERVICE_ACCOUNT is not set: phone push is off, in-app notifications only.');
      return;
    }
    try {
      const existing = admin.apps.find((a) => a?.name === PUSH_APP);
      this.app = existing ?? admin.initializeApp({ credential: admin.credential.cert(JSON.parse(readFileSync(path, 'utf8'))) }, PUSH_APP);
      this.logger.log('Phone push is on.');
    } catch (e) {
      this.logger.error(`Phone push is off: could not load ${path}: ${(e as Error).message}`);
      this.app = null;
    }
  }

  get enabled() {
    return !!this.app;
  }

  // ── tokens ────────────────────────────────────────────────────────────────

  /** The app's FCM token for this user. Re-registering a token moves it to the user now logged in. */
  async register(userId: string, body: { token?: unknown; platform?: unknown; app_version?: unknown }) {
    const token = String(body.token ?? '').trim();
    if (token.length < 20 || token.length > 4096) throw new BadRequestException('token must be the FCM registration token.');
    const platform = body.platform ? String(body.platform).toUpperCase() : null;
    if (platform && !['ANDROID', 'IOS', 'WEB'].includes(platform)) throw new BadRequestException('platform must be ANDROID, IOS or WEB.');
    const appVersion = body.app_version ? String(body.app_version).slice(0, 30) : null;
    const row = await this.prisma.deviceToken.upsert({
      where: { token },
      update: { userId, platform, appVersion, lastSeenAt: new Date(), revokedAt: null },
      create: { userId, token, platform, appVersion },
    });
    return { id: row.id, platform: row.platform, push_enabled: this.enabled };
  }

  /** Logout: this install stops getting this user's pushes. */
  async unregister(userId: string, body: { token?: unknown }) {
    const token = String(body.token ?? '').trim();
    if (!token) throw new BadRequestException('Send the token to remove.');
    const r = await this.prisma.deviceToken.updateMany({ where: { token, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return { removed: r.count };
  }

  // ── sending ───────────────────────────────────────────────────────────────

  /** One push to every live install of these users. Never throws: a failed push must not undo what caused it. */
  async send(userIds: (string | null | undefined)[], title: string, body: string, data: Record<string, unknown> = {}): Promise<PushResult> {
    const ids = [...new Set(userIds.filter((x): x is string => !!x))];
    const result: PushResult = { enabled: this.enabled, tokens: 0, sent: 0, failed: 0, revoked: 0 };
    if (!ids.length) return result;
    let rows: { id: string; token: string }[] = [];
    try {
      rows = await this.prisma.deviceToken.findMany({ where: { userId: { in: ids }, revokedAt: null }, select: { id: true, token: true } });
    } catch (e) {
      this.logger.warn(`push "${title}": could not read device tokens: ${(e as Error).message}`);
      return result;
    }
    result.tokens = rows.length;
    if (!this.app || !rows.length) return result;

    // FCM data values must be strings; empty values are left out.
    const strData = Object.fromEntries(
      Object.entries(data)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
    );
    try {
      const res = await this.app.messaging().sendEachForMulticast({
        tokens: rows.map((r) => r.token),
        notification: { title, body },
        data: strData,
        android: { priority: 'high', notification: { channelId: 'homegenny_alerts', sound: 'default' } },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      result.sent = res.successCount;
      result.failed = res.failureCount;
      const gone = res.responses
        .map((r, i) => (!r.success && GONE.includes(r.error?.code ?? '') ? rows[i].id : null))
        .filter((x): x is string => !!x);
      if (gone.length) {
        await this.prisma.deviceToken.updateMany({ where: { id: { in: gone } }, data: { revokedAt: new Date() } });
        result.revoked = gone.length;
      }
    } catch (e) {
      this.logger.warn(`push "${title}" failed: ${(e as Error).message}`);
      result.failed = rows.length;
    }
    return result;
  }
}
