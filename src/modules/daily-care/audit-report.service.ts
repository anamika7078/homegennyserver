import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import { Readable } from 'stream';
import { PrismaService } from '../../prisma/prisma.service';
import { FileStorageService } from '../../common/storage/file-storage.service';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { CareAccessService, addDays, dateStr, dbDate, istNow, parseDate } from './care-access.service';
import { scoreOf } from './score.service';

/**
 * Phase C5 — the weekly audit PDF: a header with the week's score, then one
 * page per day listing every task with its status, times, flags, one proof
 * photo and the RM's decision. Photos are embedded as stored (no resizing on
 * the server), so a report carries at most MAX_PHOTOS and skips any over 1 MB.
 */

const MAX_PHOTOS = 30;
const MAX_PHOTO_BYTES = 1024 * 1024;
const tc = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
/** Plain counts for the page, exceptions included (the score leaves them out). */
const counts = (ts: { status: string; reviewStatus: string; flags: unknown }[]) => ({
  missed: ts.filter((t) => t.status === 'MISSED').length,
  skipped: ts.filter((t) => t.status === 'SKIPPED').length,
  exceptions: ts.filter((t) => t.reviewStatus === 'EXCEPTION').length,
  flagged: ts.filter((t) => Array.isArray(t.flags) && (t.flags as string[]).some((f) => f !== 'MISSED')).length,
});
const hm = (d: Date | null) => (d ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(11, 16) : '—');

/** "2026-W50" or any date → Monday..Sunday (IST). */
function isoWeek(week?: string) {
  let anchor = istNow().date;
  if (week) {
    const m = /^(\d{4})-W(\d{2})$/.exec(week);
    if (m) {
      const jan4 = Date.UTC(Number(m[1]), 0, 4);
      const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
      anchor = new Date(jan4 - jan4Dow * 86_400_000 + (Number(m[2]) - 1) * 7 * 86_400_000).toISOString().slice(0, 10);
    } else anchor = parseDate(week, 'week');
  }
  const dow = (new Date(`${anchor}T00:00:00Z`).getUTCDay() + 6) % 7;
  const start = addDays(anchor, -dow);
  return { start, end: addDays(start, 6) };
}

async function toBuffer(stream: Readable, limit: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) {
      stream.destroy();
      return null;
    }
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

@Injectable()
export class AuditReportService {
  private readonly logger = new Logger(AuditReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CareAccessService,
    private readonly storage: FileStorageService,
  ) {}

  async weekly(user: AuthUser, placementId: string, week?: string): Promise<{ buffer: Buffer; filename: string }> {
    const ctx = await this.access.resolve(user, placementId);
    this.access.assertCare(ctx);
    if (week && !/^\d{4}-W\d{2}$/.test(week) && !/^\d{4}-\d{2}-\d{2}$/.test(week)) throw new BadRequestException('week must be like 2026-W50 or a date.');
    const { start, end } = isoWeek(week);
    const tasks = await this.prisma.careTask.findMany({
      where: { placementId, taskDate: { gte: dbDate(start), lte: dbDate(end) } },
      orderBy: [{ taskDate: 'asc' }, { scheduledTime: 'asc' }],
    });
    const files = tasks.length
      ? await this.prisma.careFile.findMany({ where: { taskId: { in: tasks.map((t) => t.id) }, kind: 'PHOTO' }, orderBy: { createdAt: 'asc' } })
      : [];
    const reviewers = new Map((await this.prisma.user.findMany({
      where: { id: { in: [...new Set(tasks.map((t) => t.reviewedBy).filter((x): x is string => !!x))] } },
      select: { id: true, fullName: true },
    })).map((u) => [u.id, u.fullName]));
    const week_ = scoreOf(tasks);
    const wc = counts(tasks);

    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<void>((r) => doc.on('end', () => r()));

    doc.fontSize(16).text('HomeGenny · Weekly care audit', { continued: false });
    doc.moveDown(0.3).fontSize(10).fillColor('#444')
      .text(`${ctx.client.customerName} · Caretaker ${ctx.staff.fullName}`)
      .text(`Week ${start} to ${end} · generated ${istNow().date} ${istNow().hhmm} IST`);
    doc.moveDown(0.5).fillColor('#000').fontSize(12)
      .text(`Week score: ${week_.score === null ? '—' : `${week_.score}%`}  (${week_.done_with_proof} proven of ${week_.closed - week_.excepted}; ${wc.missed} missed, ${wc.skipped} skipped, ${wc.exceptions} RM exception(s), ${wc.flagged} flagged)`);
    doc.moveDown(0.3).fontSize(8).fillColor('#666').text('Score = done with photo proof / (closed tasks - RM exceptions). Late or GPS-flagged but proven counts as done.');

    let photos = 0;
    let skippedPhotos = 0;
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const day = tasks.filter((t) => dateStr(t.taskDate) === d);
      doc.addPage();
      const s = scoreOf(day);
      const dc = counts(day);
      doc.fillColor('#000').fontSize(13).text(`${d} · ${new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' })}`);
      doc.fontSize(9).fillColor('#444').text(day.length ? `Score ${s.score === null ? '—' : `${s.score}%`} · ${day.length} task(s) · ${dc.missed} missed · ${dc.skipped} skipped · ${dc.exceptions} RM exception(s) · ${dc.flagged} flagged` : 'No tasks.');
      doc.moveDown(0.4);
      for (const t of day) {
        if (doc.y > 740) doc.addPage();
        const top = doc.y;
        const photo = files.find((f) => f.taskId === t.id);
        let photoW = 0;
        if (photo && photos < MAX_PHOTOS && photo.size <= MAX_PHOTO_BYTES && ['image/jpeg', 'image/png'].includes(photo.mimeType)) {
          try {
            const buf = await toBuffer(await this.storage.read(photo.storageKey), MAX_PHOTO_BYTES);
            if (buf) {
              doc.image(buf, 40, top, { fit: [56, 56] });
              photoW = 64;
              photos++;
            }
          } catch (e) {
            this.logger.warn(`audit photo ${photo.id}: ${(e as Error).message}`);
          }
        } else if (photo) skippedPhotos++;
        const flags = (Array.isArray(t.flags) ? (t.flags as string[]) : []).filter((f) => f !== 'MISSED').map(tc).join(', ');
        const review = t.reviewStatus !== 'NONE'
          ? `RM: ${tc(t.reviewStatus)}${t.reviewedBy ? ` by ${reviewers.get(t.reviewedBy) ?? '—'}` : ''}${t.reviewNote ? ` — ${t.reviewNote}` : ''}`
          : '';
        const x = 40 + photoW;
        doc.fillColor('#000').fontSize(10).text(`${t.scheduledTime}  ${t.title}`, x, top, { width: 515 - photoW });
        doc.fontSize(8).fillColor('#333').text(
          [
            `${tc(t.status)}${t.doneAt ? ` at ${hm(t.doneAt)}` : ''}${t.consumption ? ` · ${tc(t.consumption)}` : ''}${t.skipReason ? ` · "${t.skipReason}"` : ''}`,
            flags ? `Flags: ${flags}` : null,
            review || null,
            photo && !photoW ? 'Photo in the gallery (not embedded)' : null,
          ].filter(Boolean).join('\n'),
          x, doc.y, { width: 515 - photoW },
        );
        doc.y = Math.max(doc.y, top + (photoW ? 60 : 0)) + 6;
        doc.x = 40;
      }
    }
    if (skippedPhotos) {
      doc.addPage().fontSize(9).fillColor('#444').text(`${skippedPhotos} photo(s) not embedded (size limit). Every photo stays in the proof gallery.`);
    }
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      // Inside the bottom margin: without this pdfkit starts a new page for the footer.
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.fontSize(7).fillColor('#999').text(`Page ${i + 1} of ${range.count}`, 40, 815, { width: 515, align: 'right', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }
    doc.end();
    await done;
    return { buffer: Buffer.concat(chunks), filename: `care-audit-${start}.pdf` };
  }
}
