import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * HRMS P0 (HRMS_PLAN.md §6.3). HR's attendance mirror and the RM's
 * PUT /rm/attendance write a day as source HR/RM with client_status
 * NOT_REQUIRED. Before this guard they did that on any day, so:
 *
 *  - a day the client had DISPUTED lost its dispute without a trace and was
 *    billed (only the RM dispute resolution may settle a dispute), and
 *  - a day already on an approved invoice could be changed under the invoice.
 *
 * Both are refused here. A signed but not yet invoiced month stays open: the
 * muster roll then shows the change as "changed since signed" for re-signing.
 */
export async function assertDayOpenForOfficeMark(
  prisma: PrismaService,
  args: { staffId: string; placementId: string; attendanceDate: Date; who: 'HR' | 'RM' },
): Promise<void> {
  const day = await prisma.staffDailyAttendance.findUnique({
    where: {
      staffId_placementId_attendanceDate: {
        staffId: args.staffId, placementId: args.placementId, attendanceDate: args.attendanceDate,
      },
    },
    select: { clientStatus: true },
  });
  if (day?.clientStatus === 'DISPUTED') {
    throw new BadRequestException({
      statusCode: 400,
      error: 'DAY_DISPUTED',
      message:
        'The client has disputed this day. Only the RM can settle it, from the disputed-days list ' +
        `(Attendance → Disputes). ${args.who === 'HR' ? 'HR' : 'Marking the day directly'} cannot overwrite a dispute.`,
    });
  }

  const date = args.attendanceDate.toISOString().slice(0, 10);
  const [inv] = await prisma.$queryRawUnsafe<{ invoice_number: string; status: string }[]>(
    `SELECT ci.invoice_number, ci.status
       FROM client_invoices ci
       JOIN placements p ON p.client_id = ci.client_id
      WHERE p.id = $1::uuid
        AND ci.approved_at IS NOT NULL
        AND ci.status NOT IN ('CANCELLED', 'REJECTED')
        AND $2::date BETWEEN COALESCE(ci.period_from, make_date(ci.period_year, ci.period_month, 1))
                         AND COALESCE(ci.period_to, (make_date(ci.period_year, ci.period_month, 1) + INTERVAL '1 month - 1 day')::date)
        AND (ci.placement_id IS NULL OR ci.placement_id = p.id)
      LIMIT 1`,
    args.placementId, date,
  );
  if (inv) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'DAY_INVOICED',
      message:
        `${date} is on approved invoice ${inv.invoice_number} (${inv.status.toLowerCase()}). ` +
        'Attendance on an approved invoice cannot be changed; the correction goes through Finance.',
    });
  }
}
