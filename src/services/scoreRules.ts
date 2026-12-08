// Rules both the score totals (counts/metrics.ts) and the event list (scoreEvents.ts) follow.
import { prisma } from '../lib/prisma';
import { getISTComponents, SCORE_RULES_FROM } from '../utils/time';
import { dayInfoMany } from './workCalendar';

/** A cancelled booking takes its points back. */
export async function cancelledBookingIds(): Promise<number[]> {
  const rows = await prisma.booking.findMany({
    where: { status: 'CANCELLED' },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/**
 * The attendance records marked ABSENT (checked in after 2 PM, or the check-in was not accepted)
 * that cost the same 2 points as not coming. Not charged: before December, a day off, an approved
 * leave / field work / work from home day, or a day already charged as absent.
 */
export async function chargedAbsences(
  logs: { id: number; employee_id: number; check_in_at: Date; status: string }[],
): Promise<Set<number>> {
  const absent = logs.filter((l) => l.status === 'ABSENT' && l.check_in_at >= SCORE_RULES_FROM);
  const charged = new Set<number>();
  if (absent.length === 0) return charged;

  const ids = [...new Set(absent.map((l) => l.employee_id))];
  const day = (d: Date) => getISTComponents(d).dateString;
  const [staff, approved, alreadyCharged] = await Promise.all([
    prisma.employee.findMany({
      where: { id: { in: ids }, attendance_required: true },
      select: { id: true, company_id: true, weekly_off_day: true },
    }),
    prisma.attendanceProposal.findMany({
      where: {
        employee_id: { in: ids },
        type: { in: ['LEAVE', 'FIELD_WORK', 'WORK_FROM_HOME'] },
        status: 'APPROVED',
        target_date: { gte: SCORE_RULES_FROM },
      },
      select: { employee_id: true, target_date: true },
    }),
    prisma.auditEvent.findMany({
      where: { actor_id: { in: ids }, action: 'UNINFORMED_ABSENT' },
      select: { actor_id: true, new_value: true },
    }),
  ]);
  const excused = new Set(approved.map((a) => `${a.employee_id}:${day(a.target_date)}`));
  for (const e of alreadyCharged) {
    const date = e.new_value?.match(/"date":"(\d{4}-\d{2}-\d{2})"/)?.[1];
    if (date) excused.add(`${e.actor_id}:${date}`);
  }

  for (const date of new Set(absent.map((l) => day(l.check_in_at)))) {
    const info = await dayInfoMany(staff, date);
    for (const l of absent) {
      if (day(l.check_in_at) !== date || excused.has(`${l.employee_id}:${date}`)) continue;
      const dayOf = info.get(l.employee_id);
      if (dayOf && !dayOf.offDay) charged.add(l.id);
    }
  }
  return charged;
}
