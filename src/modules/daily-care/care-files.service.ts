import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { FileStorageService } from '../../common/storage/file-storage.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { CareAccessService, assertLoggableDate, dateStr } from './care-access.service';
import { CareSettingsService, PROOF_TAGS } from './care-settings.service';
import { CareEventsService } from './care-events.service';
import { metersBetween } from './checkins.service';
import { istHhmm, looksLikeJpeg, looksLikeMp4, mergeFlags, windowOf } from './proof-rules';
import { AppConfigService } from '../health/app-config.service';

/** Check-in / check-out selfies: for the RM only, never in the family's views (WP2.1). */
export const SELFIE_TAGS = ['CHECKIN_SELFIE', 'CHECKOUT_SELFIE'];

const KINDS: Record<string, { mimes: Record<string, string>; maxBytes: number; roles: string[] }> = {
  PHOTO: {
    mimes: { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' },
    maxBytes: 5 * 1024 * 1024,
    roles: ['CLIENT', 'STAFF'],
  },
  PRESCRIPTION: {
    mimes: { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' },
    maxBytes: 10 * 1024 * 1024,
    // D1: the RM keeps the medicine calendar too, so they attach prescriptions.
    roles: ['CLIENT', 'RM', 'BM', 'ADMIN'],
  },
  VOICE: {
    mimes: {
      'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
      'audio/ogg': '.ogg', 'audio/webm': '.webm', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
    },
    maxBytes: 5 * 1024 * 1024,
    roles: ['CLIENT', 'STAFF'],
  },
};

/** Proof of a care task (task_id sent): compressed JPEG ≤ 2 MB, or an MP4 ≤ 20 MB for mobility. */
const PROOF_KINDS: Record<string, { mime: string; ext: string; maxBytes: number; check: (b: Buffer) => boolean; what: string }> = {
  PHOTO: { mime: 'image/jpeg', ext: '.jpg', maxBytes: 2 * 1024 * 1024, check: looksLikeJpeg, what: 'a JPEG photo' },
  VIDEO: { mime: 'video/mp4', ext: '.mp4', maxBytes: 20 * 1024 * 1024, check: looksLikeMp4, what: 'an MP4 video' },
};

export interface ProofFields {
  task_id?: string;
  tag?: string;
  captured_at?: string;
  lat?: string | number;
  lng?: string | number;
  device_meta?: string | Record<string, unknown>;
}

/**
 * Photos (meals, tasks, daily report), prescriptions, voice notes and proof
 * videos. Uploaded first, then referenced by id from whatever they belong to;
 * every reference is checked to be a file of the same placement. Served only
 * through GET /care-files/:id, after the same access check as the placement.
 *
 * A file sent with `task_id` is **proof** of that care task
 * (CARE_PROOF_PLAN.md §3.3): it must be fresh (capture time within a few
 * minutes of the server's), not taken before the task's window opened, and it
 * is checked against the client's home. Rows are append-only.
 */
@Injectable()
export class CareFilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: FileStorageService,
    private readonly access: CareAccessService,
    private readonly settings: CareSettingsService,
    private readonly events: CareEventsService,
    private readonly appConfig: AppConfigService,
  ) {}

  async upload(user: AuthUser, placementId: string, kind: string, file: Express.Multer.File | undefined, proof: ProofFields = {}) {
    const k = String(kind ?? '').toUpperCase();
    if (proof.task_id) return this.uploadProof(user, placementId, k, file, proof);
    const rule = KINDS[k];
    if (!rule) throw new BadRequestException(`kind must be one of ${Object.keys(KINDS).join(', ')}${k === 'VIDEO' ? ' (a VIDEO is only accepted as task proof, with task_id)' : ''}.`);
    if (!file) throw new BadRequestException('Attach the file as "file".');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (!rule.roles.includes(ctx.role)) throw new BadRequestException(`A ${ctx.role.toLowerCase()} cannot upload a ${k.toLowerCase()}.`);
    const ext = rule.mimes[file.mimetype];
    if (!ext) throw new BadRequestException(`"${file.originalname}" is not an allowed ${k.toLowerCase()} type (${Object.keys(rule.mimes).join(', ')}).`);
    if (file.size > rule.maxBytes) throw new BadRequestException(`"${file.originalname}" is over ${rule.maxBytes / 1024 / 1024} MB.`);

    const row = await this.store(user, ctx.role, placementId, k, file, ext, {});
    return this.toDto(row);
  }

  private async uploadProof(user: AuthUser, placementId: string, k: string, file: Express.Multer.File | undefined, proof: ProofFields) {
    const rule = PROOF_KINDS[k];
    if (!rule) throw new BadRequestException('Task proof is a PHOTO or a VIDEO.');
    if (!file) throw new BadRequestException('Attach the file as "file".');
    const ctx = await this.access.resolve(user, placementId, { write: true });
    if (ctx.role !== 'STAFF') throw new ForbiddenException('Only the caretaker uploads proof of a task.');

    const task = await this.prisma.careTask.findUnique({ where: { id: String(proof.task_id) } });
    if (!task || task.placementId !== placementId) throw new BadRequestException('task_id is not a task of this placement.');
    if (task.status === 'DONE' || task.status === 'SKIPPED') throw new BadRequestException(`This task is already ${task.status.toLowerCase()}.`);
    assertLoggableDate(dateStr(task.taskDate));

    if (file.mimetype !== rule.mime || !rule.check(file.buffer)) throw new BadRequestException(`Task proof must be ${rule.what}.`);
    if (file.size > rule.maxBytes) {
      throw new BadRequestException(`The ${k === 'PHOTO' ? 'photo' : 'video'} is over ${rule.maxBytes / 1024 / 1024} MB${k === 'PHOTO' ? ' — compress it before uploading' : ''}.`);
    }
    const tag = String(proof.tag ?? '').toUpperCase();
    if (!PROOF_TAGS.includes(tag)) throw new BadRequestException(`tag must be one of ${PROOF_TAGS.join(', ')}.`);

    const s = await this.settings.all();
    const now = Date.now();
    const capturedAt = new Date(String(proof.captured_at ?? ''));
    if (!proof.captured_at || Number.isNaN(capturedAt.getTime())) throw new BadRequestException('captured_at is required: when the photo was taken (ISO time).');
    if (Math.abs(capturedAt.getTime() - now) > s.clock_skew_max_min * 60_000) {
      throw new BadRequestException("Photo time does not match the server's. Check your phone's date and time, then take a new photo.");
    }
    const plan = task.planId ? await this.prisma.carePlan.findUnique({ where: { id: task.planId }, select: { activities: true } }) : null;
    const win = windowOf(task, plan, s.windows);
    if (capturedAt < win.start) {
      throw new BadRequestException(`This photo was taken before the task's time (it opens at ${istHhmm(win.start)}). Take a new photo when it is time.`);
    }

    const flags: string[] = [];
    if (capturedAt > win.end) flags.push('OUTSIDE_WINDOW');

    let lat: number | null = null;
    let lng: number | null = null;
    if (proof.lat !== undefined && proof.lat !== '' && proof.lng !== undefined && proof.lng !== '') {
      lat = Number(proof.lat);
      lng = Number(proof.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new BadRequestException('lat and lng must be a real location.');
      }
    }
    const home = await this.access.homeOf(ctx.placement);
    const distance = home && lat !== null && lng !== null ? metersBetween({ lat, lng }, home) : null;
    // No home on file → nothing to compare with; no GPS sent → treated as a mismatch.
    if (home && (distance === null || distance > s.gps_radius_m)) flags.push('GPS_MISMATCH');

    let deviceMeta: Record<string, unknown> = {};
    if (proof.device_meta) {
      try {
        const v = typeof proof.device_meta === 'string' ? JSON.parse(proof.device_meta) : proof.device_meta;
        if (v && typeof v === 'object' && !Array.isArray(v)) deviceMeta = v as Record<string, unknown>;
      } catch {
        throw new BadRequestException('device_meta must be a JSON object.');
      }
    }
    if (JSON.stringify(deviceMeta).length > 16_384) throw new BadRequestException('device_meta is too large (16 KB max).');

    // The camera's own time (the photo's EXIF), sent by the app as
    // device_meta.camera_time. A photo without it may be an old picture,
    // so it goes to the RM as if it were outside its time (QA R20, WP2.3).
    // Enforced once the app that sends it is out (switch proof_camera_time).
    const cameraTime = typeof deviceMeta.camera_time === 'string' ? new Date(deviceMeta.camera_time) : null;
    const hasCameraTime = !!cameraTime && !Number.isNaN(cameraTime.getTime());
    if (k === 'PHOTO' && !hasCameraTime && (await this.appConfig.all()).features.proof_camera_time) {
      flags.push('NO_CAMERA_TIME');
      if (!flags.includes('OUTSIDE_WINDOW')) flags.push('OUTSIDE_WINDOW');
    }

    const row = await this.store(user, 'STAFF', placementId, k, file, rule.ext, {
      taskId: task.id,
      tag,
      capturedAt,
      lat: lat === null ? null : new Prisma.Decimal(lat.toFixed(6)),
      lng: lng === null ? null : new Prisma.Decimal(lng.toFixed(6)),
      distanceM: distance,
      deviceMeta: deviceMeta as Prisma.InputJsonValue,
    });

    if (flags.length) {
      await this.prisma.careTask.update({
        where: { id: task.id },
        data: {
          flags: mergeFlags(task.flags, flags),
          ...(task.reviewStatus === 'NONE' ? { reviewStatus: 'PENDING' } : {}),
          updatedAt: new Date(),
        },
      });
      await this.events.log({
        taskId: task.id, placementId, event: 'FLAGGED', actorId: user.id, actorRole: 'STAFF',
        payload: { flags, file_id: row.id, distance_m: distance, captured_at: capturedAt, home_known: !!home },
      });
    }
    return {
      ...this.toDto(row),
      task_id: task.id,
      tag,
      captured_at: capturedAt,
      distance_m: distance,
      home_known: !!home,
      flags_added: flags,
      window: { start: win.start, end: win.end },
    };
  }

  private async store(
    user: AuthUser,
    role: string,
    placementId: string,
    kind: string,
    file: Express.Multer.File,
    ext: string,
    extra: Partial<Prisma.CareFileUncheckedCreateInput>,
  ) {
    const key = `care/${placementId}/${kind.toLowerCase()}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    await this.storage.save(key, file.buffer, file.mimetype);
    return this.prisma.careFile.create({
      data: {
        placementId,
        kind,
        storageKey: key,
        mimeType: file.mimetype,
        size: file.size,
        originalName: file.originalname?.slice(0, 255),
        uploadedBy: user.id,
        uploadedRole: role,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        ...extra,
      },
    });
  }

  /**
   * A check-in / check-out selfie (QA_FIX_PLAN WP2.1). The caller has already
   * found the staff member's own placement, so no second access check. Kept
   * as a PHOTO with no task, so it never shows among the care proof.
   */
  async storeShiftSelfie(userId: string, placementId: string, file: Express.Multer.File, which: 'IN' | 'OUT') {
    const rule = KINDS.PHOTO;
    const ext = rule.mimes[file.mimetype];
    if (!ext) throw new BadRequestException('The selfie must be a JPEG, PNG or WebP photo.');
    if (file.size > rule.maxBytes) throw new BadRequestException(`The selfie is over ${rule.maxBytes / 1024 / 1024} MB.`);
    if (file.mimetype === 'image/jpeg' && !looksLikeJpeg(file.buffer)) throw new BadRequestException('The selfie is not a real photo.');
    const row = await this.store({ id: userId } as AuthUser, 'STAFF', placementId, 'PHOTO', file, ext, {
      tag: which === 'IN' ? 'CHECKIN_SELFIE' : 'CHECKOUT_SELFIE',
      capturedAt: new Date(),
    });
    return row.id;
  }

  async read(user: AuthUser, id: string) {
    const row = await this.prisma.careFile.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('File not found.');
    const ctx = await this.access.resolve(user, row.placementId).catch(async (e) => {
      // A prescription belongs to the home's plan (R1): every caregiver and RM of the home may open it.
      if (row.kind !== 'PRESCRIPTION') throw e;
      const pl = await this.prisma.placement.findUnique({ where: { id: row.placementId }, select: { clientId: true } });
      const others = pl ? await this.prisma.placement.findMany({ where: { clientId: pl.clientId, id: { not: row.placementId } }, select: { id: true } }) : [];
      for (const o of others) {
        const c = await this.access.resolve(user, o.id).catch(() => null);
        if (c) return c;
      }
      throw e;
    });
    if (ctx.role === 'CLIENT') {
      // The family never sees a selfie or proof the RM rejected (QA R36, WP2.3).
      if (row.tag && SELFIE_TAGS.includes(row.tag)) throw new NotFoundException('File not found.');
      if (row.taskId) {
        const t = await this.prisma.careTask.findUnique({ where: { id: row.taskId }, select: { reviewStatus: true } });
        if (t?.reviewStatus === 'REJECTED') throw new NotFoundException('This photo was removed by the RM.');
      }
    }
    return { row, stream: await this.storage.read(row.storageKey) };
  }

  /** Like assertOwned, for files of any placement of the same home (the plan's prescriptions, R1). */
  async assertOwnedInHome(placementId: string, ids: unknown, kind: string): Promise<string[]> {
    const list = (Array.isArray(ids) ? ids : ids ? [ids] : []).map(String).filter(Boolean);
    if (!list.length) return [];
    const pl = await this.prisma.placement.findUnique({ where: { id: placementId }, select: { clientId: true } });
    const rows = await this.prisma.careFile.findMany({
      where: { id: { in: list }, kind, placement: { clientId: pl?.clientId ?? '00000000-0000-0000-0000-000000000000' } },
      select: { id: true },
    });
    const ok = new Set(rows.map((r) => r.id));
    const bad = list.filter((x) => !ok.has(x));
    if (bad.length) throw new BadRequestException(`Unknown file id(s) for this home (${kind}): ${bad.join(', ')}`);
    return [...new Set(list)];
  }

  /** Every id must be an uploaded file of this placement (of one of the given kinds, when given). */
  async assertOwned(placementId: string, ids: unknown, kind?: string | string[]): Promise<string[]> {
    const kinds = kind === undefined ? null : Array.isArray(kind) ? kind : [kind];
    const list = (Array.isArray(ids) ? ids : ids ? [ids] : []).map(String).filter(Boolean);
    if (!list.length) return [];
    const rows = await this.prisma.careFile.findMany({ where: { id: { in: list }, placementId }, select: { id: true, kind: true } });
    const ok = new Set(rows.filter((r) => !kinds || kinds.includes(r.kind)).map((r) => r.id));
    const bad = list.filter((x) => !ok.has(x));
    if (bad.length) throw new BadRequestException(`Unknown file id(s) for this placement${kinds ? ` (${kinds.join('/')})` : ''}: ${bad.join(', ')}`);
    return [...new Set(list)];
  }

  toDto(row: { id: string; kind: string; mimeType: string; size: number; originalName: string | null; createdAt: Date }) {
    return {
      id: row.id,
      kind: row.kind,
      mime_type: row.mimeType,
      size: row.size,
      name: row.originalName,
      url: `/api/v1/care-files/${row.id}`,
      created_at: row.createdAt,
    };
  }
}
