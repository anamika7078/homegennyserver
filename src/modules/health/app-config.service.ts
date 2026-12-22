import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';

/**
 * Mobile app switches and update rules, read from `system_settings`
 * (QA_FIX_PLAN.md WP0.2). No new table: the rows are `app.features`,
 * `app.android`, `app.ios` and `app.update_message`. Changes are logged in
 * `care_settings_log`, the existing key/old/new/who log.
 *
 * A feature the server does not name is OFF in the app, so a screen that is
 * not finished can never appear by accident.
 */
export const APP_FEATURES = {
  chat: 'Chat with staff, RM and support',
  helpline: 'Call the helpline',
  email_support: 'Email support',
  tax_declaration: 'Staff tax declaration',
  change_password: 'Change password',
  monthly_attendance: 'Staff monthly attendance view',
  payments: 'Pay invoices in the app (payment methods, auto-pay, pay now)',
  insurance: 'Insurance card',
  suggest_menu: 'Cook: suggest a menu',
  agreement_sign: 'Sign the agreement inside the app',
  biometric_login: 'Fingerprint login',
  dark_theme: 'Dark theme',
  hindi: 'Hindi',
  replace_staff: 'Family: replace staff',
  document_reupload: 'Staff: re-upload a rejected document',
  checkin_selfie: 'Staff: a camera selfie is required to check in (server refuses a check-in without one)',
  no_show_alerts: 'Server: no-show alerts to the RM (30 min) and family (60 min), and absent at day end',
  care_needs_checkin: 'Staff: care tasks, readings and meal logs only while checked in at the house',
  proof_camera_time: 'Care proof: a photo without the camera\'s own time goes to the RM for review',
} as const;
export type AppFeature = keyof typeof APP_FEATURES;

export interface PlatformRule {
  /** Builds below this are blocked with the update screen. */
  min_version_code: number;
  /** Newest build; older builds see an optional "update available". */
  latest_version_code: number;
  /** Where the update screen sends the user (test APK for now, the store at launch). */
  update_url: string;
}

const PLATFORM_DEFAULT: PlatformRule = { min_version_code: 1, latest_version_code: 1, update_url: 'https://homegenny.com' };
const PLATFORMS = ['android', 'ios'] as const;
type Platform = (typeof PLATFORMS)[number];
const DEFAULT_MESSAGE = 'A new version of HomeGenny is available. Please update to continue.';
const CACHE_MS = 30_000;

interface AppConfig {
  features: Record<AppFeature, boolean>;
  android: PlatformRule;
  ios: PlatformRule;
  update_message: string;
}

const allOff = () =>
  Object.fromEntries(Object.keys(APP_FEATURES).map((k) => [k, false])) as Record<AppFeature, boolean>;

function intOr(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function parsePlatform(v: unknown): PlatformRule {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const min = intOr(o.min_version_code, PLATFORM_DEFAULT.min_version_code);
  return {
    min_version_code: min,
    latest_version_code: Math.max(min, intOr(o.latest_version_code, min)),
    update_url: typeof o.update_url === 'string' && /^https?:\/\//.test(o.update_url) ? o.update_url : PLATFORM_DEFAULT.update_url,
  };
}

function parseFeatures(v: unknown): Record<AppFeature, boolean> {
  const out = allOff();
  if (v && typeof v === 'object') {
    for (const [k, on] of Object.entries(v as Record<string, unknown>)) {
      if (k in APP_FEATURES) out[k as AppFeature] = on === true;
    }
  }
  return out;
}

@Injectable()
export class AppConfigService {
  private cache: { at: number; value: AppConfig } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async all(): Promise<AppConfig> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { startsWith: 'app.' } } });
    const byKey = new Map(rows.map((r) => [r.key, r.value as unknown]));
    const msg = byKey.get('app.update_message');
    const value: AppConfig = {
      features: parseFeatures(byKey.get('app.features')),
      android: parsePlatform(byKey.get('app.android')),
      ios: parsePlatform(byKey.get('app.ios')),
      update_message: typeof msg === 'string' && msg.trim() ? msg.trim() : DEFAULT_MESSAGE,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** The public answer for `GET /app/version?platform=&version=`. */
  async versionStatus(platform: string | undefined, versionCode: number | null) {
    const cfg = await this.all();
    const p: Platform = platform?.toLowerCase() === 'ios' ? 'ios' : 'android';
    const rule = cfg[p];
    // Without a version number the app cannot be judged, so it is never blocked.
    const forceUpdate = versionCode !== null && versionCode < rule.min_version_code;
    const updateAvailable = versionCode !== null && versionCode < rule.latest_version_code;
    return {
      status: forceUpdate ? 'UPDATE_REQUIRED' : updateAvailable ? 'UPDATE_AVAILABLE' : 'OK',
      platform: p,
      minimumVersionCode: rule.min_version_code,
      latestVersionCode: rule.latest_version_code,
      forceUpdate,
      updateAvailable,
      updateUrl: rule.update_url,
      message: forceUpdate || updateAvailable ? cfg.update_message : 'App is up to date',
      features: cfg.features,
    };
  }

  async forAdmin() {
    const cfg = await this.all();
    const log = await this.prisma.careSettingsLog.findMany({
      where: { key: { startsWith: 'app.' } },
      orderBy: { changedAt: 'desc' },
      take: 50,
    });
    return {
      features: (Object.keys(APP_FEATURES) as AppFeature[]).map((k) => ({ key: k, label: APP_FEATURES[k], on: cfg.features[k] })),
      android: cfg.android,
      ios: cfg.ios,
      update_message: cfg.update_message,
      history: log.map((l) => ({ key: l.key, old_value: l.oldValue, new_value: l.newValue, changed_by: l.changedBy, changed_at: l.changedAt })),
    };
  }

  /**
   * `{ features: { chat: true }, android: { min_version_code: 7 }, update_message: "…" }`.
   * Only what is sent changes; features and platform fields are merged into the current values.
   */
  async update(user: AuthUser, body: Record<string, unknown>) {
    const sent = Object.keys(body ?? {});
    if (!sent.length) throw new BadRequestException('Send at least one of: features, android, ios, update_message.');
    const unknown = sent.filter((k) => !['features', 'android', 'ios', 'update_message'].includes(k));
    if (unknown.length) throw new BadRequestException(`Unknown setting: ${unknown.join(', ')}.`);

    const cur = await this.all();
    const next: Partial<Record<string, unknown>> = {};
    if ('features' in body) {
      const f = body.features;
      if (!f || typeof f !== 'object' || Array.isArray(f)) throw new BadRequestException('features must be an object of true/false values.');
      const bad = Object.keys(f).filter((k) => !(k in APP_FEATURES));
      if (bad.length) throw new BadRequestException(`Unknown feature: ${bad.join(', ')}.`);
      const notBool = Object.entries(f).filter(([, v]) => typeof v !== 'boolean').map(([k]) => k);
      if (notBool.length) throw new BadRequestException(`Use true or false for: ${notBool.join(', ')}.`);
      next['app.features'] = { ...cur.features, ...(f as Record<string, boolean>) };
    }
    for (const p of PLATFORMS) {
      if (!(p in body)) continue;
      const v = body[p];
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequestException(`${p} must be an object.`);
      const o = v as Record<string, unknown>;
      for (const k of ['min_version_code', 'latest_version_code'] as const) {
        if (k in o && intOr(o[k], -1) === -1) throw new BadRequestException(`${p}.${k} must be a whole number of 1 or more.`);
      }
      if ('update_url' in o && !(typeof o.update_url === 'string' && /^https?:\/\//.test(o.update_url))) {
        throw new BadRequestException(`${p}.update_url must start with http:// or https://.`);
      }
      const merged = parsePlatform({ ...cur[p], ...o });
      if (merged.latest_version_code < merged.min_version_code) merged.latest_version_code = merged.min_version_code;
      next[`app.${p}`] = merged;
    }
    if ('update_message' in body) {
      const m = body.update_message;
      if (typeof m !== 'string' || !m.trim() || m.length > 300) throw new BadRequestException('update_message must be 1–300 characters.');
      next['app.update_message'] = m.trim();
    }

    const oldOf = (key: string): unknown =>
      key === 'app.features' ? cur.features : key === 'app.update_message' ? cur.update_message : cur[key.slice(4) as Platform];
    await this.prisma.$transaction(async (tx) => {
      for (const [key, value] of Object.entries(next)) {
        const old = oldOf(key);
        if (JSON.stringify(old) === JSON.stringify(value)) continue;
        await tx.systemSetting.upsert({
          where: { key },
          update: { value: value as Prisma.InputJsonValue, updatedBy: user.id },
          create: { key, value: value as Prisma.InputJsonValue, updatedBy: user.id, description: 'Mobile app settings (QA fix WP0.2)' },
        });
        await tx.careSettingsLog.create({
          data: { key, oldValue: old as Prisma.InputJsonValue, newValue: value as Prisma.InputJsonValue, changedBy: user.id },
        });
      }
    });
    this.cache = null;
    return this.forAdmin();
  }
}
