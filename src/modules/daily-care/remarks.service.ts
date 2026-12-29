import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CareItemRemark } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { ACTIVE_PLACEMENT, CARE_SERIES, CareAccessService } from './care-access.service';

/**
 * Remarks on care plan items (CARE_ROUTINES_PLAN.md R3).
 *
 * The family and the office (RM / BM / Admin) write remarks under a medicine,
 * a check or an activity — "give with warm water", "doctor says walk indoors
 * only". The caregiver reads them and marks each one read; they cannot write or
 * change them (D9). Each author edits or deletes only their own; Admin may
 * delete any. A remark is not a plan change: no new version, one push (D10).
 *
 * Remarks belong to the home (client) and the item id, which stays the same
 * across plan versions, so they survive plan edits.
 */

export const REMARK_ITEM_TYPES = ['MEDICATION', 'VITAL', 'ACTIVITY'] as const;
const WRITERS = ['CLIENT', 'RM', 'BM', 'ADMIN'];
const MAX = 500;
type Read = { staff_id: string; at: string };
const readsOf = (r: Pick<CareItemRemark, 'readBy'>) => (Array.isArray(r.readBy) ? (r.readBy as unknown as Read[]) : []);

export type RemarkDto = {
  id: string;
  item_type: string;
  item_id: string;
  text: string;
  author_role: string;
  author_name: string | null;
  /** "Family" or the office person's name and role, ready to show. */
  author_label: string;
  created_at: Date;
  updated_at: Date;
  edited: boolean;
  mine: boolean;
  /** Caregiver view: not marked read yet. */
  is_new?: boolean;
  /** Family / office view: which caregivers have read it. */
  read_by?: { staff_name: string; at: Date }[];
};

@Injectable()
export class RemarksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
  ) {}

  private label(r: Pick<CareItemRemark, 'authorRole' | 'authorName'>) {
    if (r.authorRole === 'CLIENT') return 'Family';
    const role = r.authorRole === 'ADMIN' ? 'Admin' : r.authorRole;
    return r.authorName ? `${r.authorName} (${role})` : role;
  }

  /** Every live remark of the home, keyed "TYPE|itemId", newest first, shaped for this viewer. */
  async forHome(clientId: string, viewer: { userId: string; role: string; staffId?: string }): Promise<Map<string, RemarkDto[]>> {
    const rows = await this.prisma.careItemRemark.findMany({ where: { clientId, deletedAt: null }, orderBy: { createdAt: 'desc' } });
    const out = new Map<string, RemarkDto[]>();
    if (!rows.length) return out;
    const readerIds = [...new Set(rows.flatMap((r) => readsOf(r).map((x) => x.staff_id)))];
    const staffNames = viewer.role === 'STAFF' || !readerIds.length ? new Map<string, string>() : new Map(
      (await this.prisma.staffApplicant.findMany({ where: { id: { in: readerIds } }, select: { id: true, fullName: true } }))
        .map((s) => [s.id, s.fullName ?? '']),
    );
    for (const r of rows) {
      const mine = readsOf(r);
      const dto: RemarkDto = {
        id: r.id,
        item_type: r.itemType,
        item_id: r.itemId,
        text: r.text,
        author_role: r.authorRole,
        author_name: r.authorName,
        author_label: this.label(r),
        created_at: r.createdAt,
        updated_at: r.updatedAt,
        edited: r.updatedAt.getTime() > r.createdAt.getTime(),
        mine: r.authorId === viewer.userId,
        ...(viewer.role === 'STAFF'
          ? { is_new: !mine.some((x) => x.staff_id === viewer.staffId) }
          : { read_by: mine.map((x) => ({ staff_name: staffNames.get(x.staff_id) ?? '', at: new Date(x.at) })) }),
      };
      const k = `${r.itemType}|${r.itemId}`;
      out.set(k, [...(out.get(k) ?? []), dto]);
    }
    return out;
  }

  /** The item exists in the home's current plan; returns its name for messages. */
  private async itemName(placementId: string, type: string, itemId: string) {
    const plan = await this.prisma.carePlan.findFirst({ where: { placementId, status: 'ACTIVE' } });
    if (!plan) throw new BadRequestException('This home has no care plan yet. Write the plan first, then add remarks.');
    const list = (type === 'MEDICATION' ? plan.medications : type === 'VITAL' ? plan.vitals : plan.activities) as { id: string; name?: string; title?: string; type?: string }[];
    const item = list.find((x) => x.id === itemId);
    if (!item) throw new NotFoundException(`No ${type.toLowerCase()} with id ${itemId} in the current care plan.`);
    return item.name ?? item.title ?? item.type ?? type.toLowerCase();
  }

  private cleanText(v: unknown) {
    const text = String(v ?? '').trim();
    if (!text) throw new BadRequestException('Write the remark first.');
    if (text.length > MAX) throw new BadRequestException(`A remark is at most ${MAX} characters (this one is ${text.length}).`);
    return text;
  }

  /** Caregivers of the home now, to tell them about a new remark. */
  private async caregiverUsers(clientId: string) {
    const ps = await this.prisma.placement.findMany({ where: { clientId, status: { in: ACTIVE_PLACEMENT as never } }, select: { staffId: true } });
    const st = await this.prisma.staffApplicant.findMany({ where: { id: { in: ps.map((p) => p.staffId) }, series: { in: CARE_SERIES } }, select: { userId: true } });
    return st.map((s) => s.userId);
  }

  async add(user: AuthUser, placementId: string, rawType: string, itemId: string, body: Record<string, unknown>) {
    const ctx = await this.access.resolve(user, placementId, { write: true });
    this.access.assertCare(ctx);
    if (!WRITERS.includes(ctx.role)) throw new ForbiddenException('Caregivers read remarks; the family and the office write them.');
    const type = String(rawType ?? '').toUpperCase();
    if (!(REMARK_ITEM_TYPES as readonly string[]).includes(type)) throw new BadRequestException(`The item type must be one of ${REMARK_ITEM_TYPES.join(', ')}.`);
    const name = await this.itemName(placementId, type, itemId);
    const text = this.cleanText(body.text);
    const author = await this.prisma.user.findUnique({ where: { id: user.id }, select: { fullName: true } });
    const row = await this.prisma.careItemRemark.create({
      data: { clientId: ctx.client.id, itemType: type, itemId, text, authorId: user.id, authorRole: ctx.role, authorName: author?.fullName ?? null },
    });
    const who = ctx.role === 'CLIENT' ? 'The family' : (author?.fullName ?? 'HomeGenny');
    const payload = { placement_id: placementId, item_type: type, item_id: itemId, remark_id: row.id };
    await this.access.notify(await this.caregiverUsers(ctx.client.id), `New note on ${name}`, `${who}: ${text.slice(0, 140)}`, 'CARE_REMARK_ADDED', payload);
    // The family hears when the office adds a note to their plan.
    if (ctx.role !== 'CLIENT') {
      await this.access.notify([ctx.client.userId], `HomeGenny added a note on ${name}`, text.slice(0, 140), 'CARE_REMARK_ADDED', payload);
    }
    return this.one(user, row.id);
  }

  /** The remark, after checking the user may still see this home. */
  private async load(user: AuthUser, id: string) {
    const row = await this.prisma.careItemRemark.findUnique({ where: { id } });
    if (!row || row.deletedAt) throw new NotFoundException('Remark not found.');
    if (user.role === 'CLIENT') {
      const c = await this.prisma.financeCustomer.findUnique({ where: { id: row.clientId }, select: { userId: true } });
      if (c?.userId !== user.id) throw new NotFoundException('Remark not found.');
    } else if (user.role === 'STAFF') {
      const staff = await this.access.staffForUser(user.id);
      const p = await this.prisma.placement.findFirst({ where: { clientId: row.clientId, staffId: staff.id, status: { in: ACTIVE_PLACEMENT as never } }, select: { id: true } });
      if (!p) throw new NotFoundException('Remark not found.');
    } else {
      await this.access.assertClientScope(user, row.clientId);
    }
    return row;
  }

  private async one(user: AuthUser, id: string) {
    const row = await this.load(user, id);
    const staffId = user.role === 'STAFF' ? (await this.access.staffForUser(user.id)).id : undefined;
    const all = await this.forHome(row.clientId, { userId: user.id, role: user.role, staffId });
    return all.get(`${row.itemType}|${row.itemId}`)!.find((r) => r.id === id)!;
  }

  async edit(user: AuthUser, id: string, body: Record<string, unknown>) {
    const row = await this.load(user, id);
    if (row.authorId !== user.id) throw new ForbiddenException('Only the person who wrote a remark can change it.');
    const text = this.cleanText(body.text);
    if (text !== row.text) await this.prisma.careItemRemark.update({ where: { id }, data: { text, updatedAt: new Date() } });
    return this.one(user, id);
  }

  async remove(user: AuthUser, id: string) {
    const row = await this.load(user, id);
    if (row.authorId !== user.id && user.role !== 'ADMIN') throw new ForbiddenException('Only the person who wrote a remark (or an Admin) can delete it.');
    await this.prisma.careItemRemark.update({ where: { id }, data: { deletedAt: new Date() } });
    return { id, deleted: true };
  }

  /** The caregiver read it (their "Padh liya"); the family sees who read it. */
  async markRead(user: AuthUser, id: string) {
    if (user.role !== 'STAFF') throw new BadRequestException('Only a caregiver marks a remark read.');
    await this.load(user, id);
    const staff = await this.access.staffForUser(user.id);
    // Once per caregiver; a second tap changes nothing.
    await this.prisma.$executeRaw`
      UPDATE care_item_remarks
         SET read_by = read_by || jsonb_build_array(jsonb_build_object('staff_id', ${staff.id}::text, 'at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       WHERE id = ${id}::uuid
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(read_by) e WHERE e->>'staff_id' = ${staff.id}::text)`;
    return this.one(user, id);
  }

  /** The home's remarks as a flat list (newest first), for the plan screens. */
  async list(user: AuthUser, placementId: string) {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    const map = await this.forHome(ctx.client.id, { userId: user.id, role: ctx.role, staffId: ctx.role === 'STAFF' ? ctx.staff.id : undefined });
    const items = [...map.values()].flat().sort((a, z) => z.created_at.getTime() - a.created_at.getTime());
    return { placement_id: placementId, count: items.length, unread: items.filter((r) => r.is_new).length, items };
  }
}
