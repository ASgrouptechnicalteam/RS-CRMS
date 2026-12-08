/**
 * A work-from-home day (owner, 2026-11-28).
 * - A request sent on the day itself marks the check-in at the time it was sent, once it is approved that day.
 * - Check-out shows from 5:30 PM; the button opens from 6:00 PM, after the daily report.
 */
import { prisma } from '../lib/prisma';
import { getISTComponents, getISTMidnightInstant } from '../utils/time';
import { checkInStatus, mayCheckOutNow, OFFICE_CHECK_OUT_FROM } from './dayRules';
import { dayInfo } from './workCalendar';
import { getLogoutBlockers } from './dayPlan.service';
import { tellCheckIn } from './attendanceNotice';

const p = prisma;
const DAY_MS = 24 * 60 * 60 * 1000;

export const CHECK_OUT_SHOWN_FROM = '17:30';
export const CHECK_OUT_OPEN_FROM = OFFICE_CHECK_OUT_FROM;

const dayRange = (dateString: string) => {
  const start = getISTMidnightInstant(dateString);
  return { gte: start, lt: new Date(start.getTime() + DAY_MS) };
};

/**
 * Called when a work-from-home request is approved. Returns the check-in time it marked, or null when there was
 * nothing to mark: the request was for another day, it was approved after that day (nobody could check out of it),
 * they are already checked in, or it is their day off.
 */
export async function markCheckInFromRequest(proposal: {
  employee_id: number;
  target_date: Date;
  created_at: Date;
}): Promise<Date | null> {
  const day = getISTComponents(proposal.target_date).dateString;
  if (getISTComponents(proposal.created_at).dateString !== day) return null;
  if (getISTComponents(new Date()).dateString !== day) return null;

  const employee = await p.employee.findUnique({ where: { id: proposal.employee_id } });
  if (!employee || employee.status !== 'ACTIVE') return null;
  const info = await dayInfo(
    {
      id: employee.id,
      company_id: employee.company_id,
      weekly_off_day: employee.weekly_off_day,
    },
    day,
  );
  if (info.offDay) return null;

  const already = await p.attendanceLog.findFirst({
    where: { employee_id: employee.id, check_in_at: dayRange(day) },
    select: { id: true },
  });
  if (already) return null;

  // The same time rules as pressing "Check in" at that moment.
  const log = await p.attendanceLog.create({
    data: {
      employee_id: employee.id,
      check_in_at: proposal.created_at,
      status: await checkInStatus(employee.id, proposal.created_at, employee.employment_type),
      source: 'REMOTE',
      notes: 'Work from home (checked in at the time the request was sent)',
    },
  });
  void tellCheckIn(log.id, 'the time you sent your work-from-home request');
  return proposal.created_at;
}

/** What stands between this person and checking out today. The server enforces the same rules on check-out. */
export async function checkOutState(employee: {
  id: number;
  attendance_required: boolean;
  report_required: boolean;
}) {
  const { dateString, timeString } = getISTComponents(new Date());
  const range = dayRange(dateString);
  const [timeOk, report, blockers] = await Promise.all([
    mayCheckOutNow(employee.id),
    employee.report_required
      ? p.dailyReport.findFirst({
          where: { employee_id: employee.id, submitted_at: range },
          select: { id: true },
        })
      : null,
    getLogoutBlockers(employee, 'check out'),
  ]);
  const reportNeeded = employee.report_required && !report;
  return {
    show: timeString >= CHECK_OUT_SHOWN_FROM || timeOk,
    can_check_out: timeOk && !reportNeeded && !blockers.blocked,
    time_ok: timeOk,
    report_needed: reportNeeded,
    other: blockers.blocked ? blockers.message : null,
  };
}
