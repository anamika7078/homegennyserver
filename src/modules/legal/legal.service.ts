import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { readSwitch, SWITCHES } from '../../common/ops-switch';

/** Separate Terms for clients and for staff; one Privacy Policy for both. */
export const DOC_TYPES = ['CLIENT_TERMS', 'STAFF_TERMS', 'PRIVACY'] as const;
export type DocType = (typeof DOC_TYPES)[number];
const TITLES: Record<DocType, string> = {
  CLIENT_TERMS: 'Terms & Conditions for Clients',
  STAFF_TERMS: 'Terms & Conditions for Staff',
  PRIVACY: 'Privacy Policy',
};
/** The documents each app role agrees to. */
export const DOCS_FOR_ROLE: Record<string, DocType[]> = {
  CLIENT: ['CLIENT_TERMS', 'PRIVACY'],
  STAFF: ['STAFF_TERMS', 'PRIVACY'],
};
type Actor = { id: string; role: string };
type Meta = { ip?: string; userAgent?: string };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

/** The small markdown the legal texts use: ## headings, - lists, **bold**, paragraphs. */
export function legalMarkdownToHtml(md: string): string {
  const out: string[] = [];
  let list: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>`);
    para = [];
    list = [];
  };
  for (const raw of md.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) { flush(); const n = Math.min(h[1].length, 4); out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
    const li = /^[-*]\s+(.*)$/.exec(line);
    if (li) { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } list.push(li[1]); continue; }
    if (list.length) { out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>`); list = []; }
    para.push(line);
  }
  flush();
  return out.join('\n');
}

/**
 * Terms & Conditions and Privacy Policy: versioned texts, and who agreed to
 * which version, when, from where. A new version makes everyone agree again.
 */
@Injectable()
export class LegalService {
  private readonly logger = new Logger(LegalService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** CLIENT_TERMS | STAFF_TERMS | PRIVACY, also as client-terms / staff-terms / privacy (URL form). */
  type(t: string): DocType {
    const u = String(t ?? '').toUpperCase().replace(/-/g, '_') as DocType;
    if (!DOC_TYPES.includes(u)) throw new BadRequestException(`type must be one of ${DOC_TYPES.join(', ')}.`);
    return u;
  }

  private async currentOf(type: DocType) {
    return this.prisma.legalDocument.findFirst({ where: { docType: type }, orderBy: { version: 'desc' } });
  }

  private shapeDoc(d: { docType: string; version: number; title: string; bodyMd: string; publishedAt: Date }, withBody = true) {
    return {
      type: d.docType,
      version: d.version,
      title: d.title,
      updated_at: d.publishedAt.toISOString().slice(0, 10),
      published_at: d.publishedAt.toISOString(),
      ...(withBody ? { body_md: d.bodyMd, body_html: legalMarkdownToHtml(d.bodyMd) } : {}),
    };
  }

  /** Public: the current text of one document. */
  async current(t: string) {
    const d = await this.currentOf(this.type(t));
    if (!d) throw new NotFoundException('Not published yet.');
    return this.shapeDoc(d);
  }

  /** Public: the current version of each (no text). */
  async list() {
    const out: Record<string, unknown>[] = [];
    for (const t of DOC_TYPES) {
      const d = await this.currentOf(t);
      if (d) out.push(this.shapeDoc(d, false));
    }
    return { documents: out };
  }

  /** What this app user still has to agree to. Office roles never. */
  async requiredFor(userId: string, role: string): Promise<{ type: DocType; version: number }[]> {
    const types = DOCS_FOR_ROLE[role];
    if (!types) return [];
    const need: { type: DocType; version: number }[] = [];
    for (const t of types) {
      const d = await this.currentOf(t);
      if (!d) continue;
      const has = await this.prisma.userConsent.findFirst({ where: { userId, docType: t, version: d.version }, select: { id: true } });
      if (!has) need.push({ type: t, version: d.version });
    }
    return need;
  }

  async gateEnabled() {
    return readSwitch(this.prisma, SWITCHES.CONSENT_GATE);
  }

  /** GET /me/consents */
  async mine(user: Actor) {
    const rows = await this.prisma.userConsent.findMany({ where: { userId: user.id }, orderBy: { acceptedAt: 'desc' }, take: 50 });
    return {
      consent_required: await this.requiredFor(user.id, user.role),
      gate_enabled: await this.gateEnabled(),
      history: rows.map((r) => ({
        type: r.docType, version: r.version, context: r.context,
        staff_request_id: r.staffRequestId, accepted_at: r.acceptedAt.toISOString(),
      })),
    };
  }

  /**
   * POST /me/consents { accept: [{ type, version }] } — "I agree and continue".
   * Only the current version can be accepted. Accepting twice is harmless.
   */
  async accept(user: Actor, body: { accept?: { type?: string; version?: number }[] }, meta: Meta) {
    const items = Array.isArray(body?.accept) ? body.accept : [];
    if (!items.length) throw new BadRequestException('Send accept: [{ type: "TERMS", version }, { type: "PRIVACY", version }].');
    for (const it of items) {
      const type = this.type(String(it?.type));
      if (!(DOCS_FOR_ROLE[user.role] ?? []).includes(type)) {
        throw new BadRequestException(`${TITLES[type]} is not for a ${user.role.toLowerCase()} account.`);
      }
      const d = await this.currentOf(type);
      if (!d) throw new BadRequestException(`${type} is not published.`);
      if (Number(it?.version) !== d.version) {
        throw new BadRequestException({
          statusCode: 400, error: 'OLD_VERSION', message: `${d.title} has a newer version (${d.version}). Show it again.`,
          type, current_version: d.version,
        });
      }
      const already = await this.prisma.userConsent.findFirst({ where: { userId: user.id, docType: type, version: d.version }, select: { id: true } });
      if (already) continue;
      const before = await this.prisma.userConsent.count({ where: { userId: user.id, docType: type } });
      await this.prisma.userConsent.create({
        data: {
          userId: user.id, docType: type, version: d.version, context: before ? 'RECONSENT' : 'SIGNUP',
          ip: meta.ip?.slice(0, 64) ?? null, userAgent: meta.userAgent?.slice(0, 300) ?? null,
        },
      });
    }
    return { consent_required: await this.requiredFor(user.id, user.role) };
  }

  /**
   * A staff request carries the Terms version the client ticked on its last
   * step. With the gate on it is required and must be current; with it off an
   * old app (no tick) still books, and a sent version is still recorded.
   * Returns the version to record, or null.
   */
  async checkRequestTerms(sent: unknown): Promise<number | null> {
    const d = await this.currentOf('CLIENT_TERMS');
    const gate = await this.gateEnabled();
    if (!d) return null;
    const v = sent === undefined || sent === null || sent === '' ? null : Number(sent);
    if (v === d.version) return v;
    if (!gate) return null;
    throw new BadRequestException({
      statusCode: 400,
      error: 'TERMS_NOT_ACCEPTED',
      message: v == null
        ? 'Tick "I agree to the Terms & Conditions" to send the request.'
        : `The Terms & Conditions changed (version ${d.version}). Read them again and tick to agree.`,
      current_version: d.version,
    });
  }

  async recordRequestConsent(userId: string, version: number, staffRequestId: string | null, meta: Meta) {
    await this.prisma.userConsent
      .create({
        data: {
          userId, docType: 'CLIENT_TERMS', version, context: 'STAFF_REQUEST', staffRequestId,
          ip: meta.ip?.slice(0, 64) ?? null, userAgent: meta.userAgent?.slice(0, 300) ?? null,
        },
      })
      .catch((e: Error) => this.logger.warn(`request consent ${staffRequestId}: ${e.message}`));
  }

  // ── Admin ──────────────────────────────────────────────────────────────

  async adminDocuments() {
    const rows = await this.prisma.legalDocument.findMany({
      where: { docType: { in: [...DOC_TYPES] } },
      orderBy: [{ docType: 'asc' }, { version: 'desc' }],
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: rows.map((r) => r.publishedBy).filter((x): x is string => !!x) } },
      select: { id: true, fullName: true },
    });
    const name = new Map(users.map((u) => [u.id, u.fullName]));
    const accepted = await this.prisma.userConsent.groupBy({ by: ['docType', 'version'], _count: { _all: true } });
    const count = new Map(accepted.map((a) => [`${a.docType}|${a.version}`, a._count._all]));
    const current = new Map<string, number>();
    for (const r of rows) if (!current.has(r.docType)) current.set(r.docType, r.version);
    return {
      documents: rows.map((r) => ({
        ...this.shapeDoc(r),
        is_current: current.get(r.docType) === r.version,
        published_by: r.publishedBy ? name.get(r.publishedBy) ?? null : null,
        accepted_count: count.get(`${r.docType}|${r.version}`) ?? 0,
      })),
    };
  }

  async publish(actor: Actor, body: { type?: string; title?: string; body_md?: string }) {
    const type = this.type(String(body?.type));
    const text = String(body?.body_md ?? '').trim();
    if (text.length < 50) throw new BadRequestException('The text is too short (at least 50 characters).');
    const cur = await this.currentOf(type);
    const title = String(body?.title ?? '').trim() || cur?.title || TITLES[type];
    const d = await this.prisma.legalDocument.create({
      data: { docType: type, version: (cur?.version ?? 0) + 1, title, bodyMd: text, publishedBy: actor.id },
    });
    return this.shapeDoc(d);
  }

  async consents(q: { type?: string; search?: string; limit?: string }) {
    const type = q.type ? this.type(q.type) : null;
    const search = String(q.search ?? '').trim();
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const rows = await this.prisma.$queryRawUnsafe<{
      id: string; doc_type: string; version: number; context: string; staff_request_id: string | null;
      ip: string | null; user_agent: string | null; accepted_at: Date; full_name: string; phone: string; role: string;
    }[]>(
      `SELECT uc.id, uc.doc_type, uc.version, uc.context, uc.staff_request_id, uc.ip, uc.user_agent, uc.accepted_at,
              u.full_name, u.phone, u.role::text AS role
         FROM user_consents uc JOIN users u ON u.id = uc.user_id
        WHERE ($1::text IS NULL OR uc.doc_type = $1)
          AND ($2 = '' OR u.full_name ILIKE '%' || $2 || '%' OR u.phone LIKE '%' || $2 || '%')
        ORDER BY uc.accepted_at DESC
        LIMIT ${limit}`,
      type, search,
    );
    return {
      items: rows.map((r) => ({
        id: r.id, type: r.doc_type, version: r.version, context: r.context, staff_request_id: r.staff_request_id,
        ip: r.ip, user_agent: r.user_agent, accepted_at: r.accepted_at.toISOString(),
        user: { name: r.full_name, phone: r.phone, role: r.role },
      })),
    };
  }

  async settings() {
    return {
      consent_gate_enabled: await readSwitch(this.prisma, SWITCHES.CONSENT_GATE),
      period_approval_required: await readSwitch(this.prisma, SWITCHES.PERIOD_APPROVAL),
    };
  }

  async updateSettings(actor: Actor, body: { consent_gate_enabled?: boolean; period_approval_required?: boolean }) {
    const set = async (key: string, v: boolean, description: string) =>
      this.prisma.systemSetting.upsert({
        where: { key },
        create: { key, value: v, description, updatedBy: actor.id },
        update: { value: v, updatedBy: actor.id },
      });
    if (typeof body?.consent_gate_enabled === 'boolean') {
      await set(SWITCHES.CONSENT_GATE.key, body.consent_gate_enabled, 'Refuse app writes until the user agrees to the current Terms/Privacy');
    }
    if (typeof body?.period_approval_required === 'boolean') {
      await set(SWITCHES.PERIOD_APPROVAL.key, body.period_approval_required, 'An invoice waits until the client (or the RM for them) approves the month');
    }
    return this.settings();
  }
}
