// What approved requests change about one day's check-in and check-out.
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../utils/logger';
import { notifyEmployee } from '../utils/notifyEmployee';
import { Roles } from '../shared';
import { calculateAttendanceStatus, getISTComponents, getISTMidnightInstant } from '../utils/time';

export const OFFICE_CHECK_OUT_FROM = '18:00';
/** With approved leave for the second half, check-out opens here (owner, 2026-12-07). */
export const HALF_DAY_CHECK_OUT_FROM = '14:00';

const dayRange = (dateString: string) => {
  const start = getISTMidnightInstant(dateString);
  return { gte: start, lt: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
};

/** The mark for a check-in at `at`, counting an approved late arrival or first-half leave that day. */
export async function checkInStatus(
  employeeId: number,
  at: Date,
  employmentType: string | null,
  db: Prisma.TransactionClient = prisma,
) {
  const approved = await db.attendanceProposal.findMany({
    where: {
      employee_id: employeeId,
      status: 'APPROVED',
      target_date: dayRange(getISTComponents(at).dateString),
      OR: [{ type: 'LATE_CHECKIN' }, { type: 'LEAVE', leave_type: 'FIRST_HALF' }],
    },
    select: { type: true },
  });
  return calculateAttendanceStatus(
    at,
    approved.some((a) => a.type === 'LATE_CHECKIN'),
    employmentType || 'FULL_TIME',
    approved.some((a) => a.type === 'LEAVE'),
  );
}

/**
 * Whether they may check out now: office closing time, an emergency early logout (approved, or still
 * waiting for the MD), or approved second-half leave from 2 PM.
 */
export async function mayCheckOutNow(employeeId: number): Promise<boolean> {
  const { dateString, timeString } = getISTComponents(new Date());
  if (timeString >= OFFICE_CHECK_OUT_FROM) return true;
  const allowed = await prisma.attendanceProposal.findFirst({
    where: {
      employee_id: employeeId,
      target_date: dayRange(dateString),
      OR: [
        { type: 'EARLY_CHECKOUT', status: { in: ['APPROVED', 'PENDING'] } },
        ...(timeString >= HALF_DAY_CHECK_OUT_FROM
          ? [{ type: 'LEAVE', leave_type: 'SECOND_HALF', status: 'APPROVED' }]
          : []),
      ],
    },
    select: { id: true },
  });
  return !!allowed;
}

/** Tell HR and the MD of the person's company that a request is waiting. */
export async function tellApprovers(employeeId: number, title: string, asks: string) {
  try {
    const person = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { company_id: true, full_name: true, employee_code: true },
    });
    if (!person) return;
    const approvers = await prisma.employee.findMany({
      where: {
        status: 'ACTIVE',
        id: { not: employeeId },
        roles: { some: { role: { name: { in: [Roles.HR_MANAGER, Roles.MD] } } } },
        OR: [
          { company_id: person.company_id },
          { company_access: { some: { company_id: person.company_id } } },
        ],
      },
      select: { id: true },
    });
    if (approvers.length === 0) return;
    await notifyEmployee(
      approvers.map((a) => a.id),
      {
        type: 'SYSTEM',
        title,
        message: `${person.full_name || person.employee_code} ${asks}`.slice(0, 190),
        link: '/approvals?tab=attendance',
      },
    );
  } catch (err) {
    logger.error({ err }, '[requests] could not notify the approvers');
  }
}
