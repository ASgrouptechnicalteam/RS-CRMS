/**
 * A notification to the person after each check-in and check-out, with the points it adds or
 * takes away (owner, 2026-12-01). The points are the ones My Score lists.
 *
 * Nothing here may stop or fail a check-in: every function swallows its own errors.
 */
import { chargedAbsences } from './scoreRules';
import { prisma } from '../lib/prisma';
import { AttendanceStatus, AttendanceStatusType } from '../shared';
import { notifyEmployee } from '../utils/notifyEmployee';
import { logger } from '../utils/logger';
import { calculateAttendancePoints, getISTComponents, getISTMidnightInstant } from '../utils/time';
import { PERFORMANCE_WEIGHTS } from './performance-metric';
import { scoreEvents } from './scoreEvents';

const p = prisma;
const DAY_MS = 24 * 60 * 60 * 1000;

const signed = (n: number) => `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}`;
const pointsText = (n: number) =>
  `${signed(n)} ${n !== 0 && Math.abs(n) <= 1 ? 'point' : 'points'}`;

/** "10:22 AM", India time. */
const clock = (at: Date) => {
  const { hours, minutes } = getISTComponents(at);
  const hour = hours % 24;
  return `${hour % 12 || 12}:${String(minutes).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
};

const dayName = (at: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'long',
  }).format(at);

const logWithPerson = (id: number) =>
  p.attendanceLog.findUnique({
    where: { id },
    include: { employee: { select: { employment_type: true } } },
  });

const send = (employeeId: number, type: string, title: string, message: string) =>
  notifyEmployee(employeeId, { type, title, message, link: '/my-performance' });

const quietly = async (what: string, logId: number, work: () => Promise<void>) => {
  try {
    await work();
  } catch (err) {
    logger.error(`[attendance-notice] ${what} for attendance record ${logId} was not sent:`, err);
  }
};

/** What the check-in counts for. */
export function checkInResult(
  status: AttendanceStatusType,
  checkIn: Date,
  employmentType: string,
  charged = false,
): string {
  const points = pointsText(calculateAttendancePoints(status, checkIn, employmentType));
  switch (status) {
    case AttendanceStatus.PRESENT:
      return `${employmentType === 'FULL_TIME' ? 'On time' : 'Present'}: ${points}.`;
    case AttendanceStatus.LATE:
      return `Late: ${points}.`;
    case AttendanceStatus.HALF_DAY:
      return `Half day: ${points}.`;
    case AttendanceStatus.APPROVED_LATE:
      return `Late arrival approved: ${points}.`;
    case AttendanceStatus.APPROVED_HALF_DAY:
      return `Half day approved: ${points}.`;
    // Charged on a working day only (services/scoreRules.ts); otherwise no points are quoted.
    default:
      return charged
        ? `Marked absent for today: ${pointsText(-PERFORMANCE_WEIGHTS.veryLatePenalty)}.`
        : 'Marked absent for today.';
  }
}

export const tellCheckIn = (logId: number, why?: string) =>
  quietly('check-in', logId, async () => {
    const log = await logWithPerson(logId);
    if (!log) return;
    const result = checkInResult(
      log.status as AttendanceStatusType,
      log.check_in_at,
      log.employee.employment_type || 'FULL_TIME',
      (await chargedAbsences([log])).has(log.id),
    );
    await send(
      log.employee_id,
      'CHECK_IN',
      'Checked in',
      `Checked in at ${clock(log.check_in_at)}${why ? ` (${why})` : ''}. ${result}`,
    );
  });

/** A completed site visit marked the day: one message covers the check-in and the check-out. */
export const tellVisitAttendance = (logId: number) =>
  quietly('visit attendance', logId, async () => {
    const log = await logWithPerson(logId);
    if (!log?.check_out_at) return;
    const points = calculateAttendancePoints(
      log.status as AttendanceStatusType,
      log.check_in_at,
      log.employee.employment_type || 'FULL_TIME',
    );
    await send(
      log.employee_id,
      'CHECK_IN',
      'Marked present',
      `Marked present from your site visit: check-in ${clock(log.check_in_at)}, check-out ${clock(log.check_out_at)}. ${pointsText(points)}.`,
    );
  });

/** [one, several]. A kind that is not here is shown by its title. */
const WORDS: Record<string, [string, string]> = {
  PRESENT_CHECKIN: ['check-in', 'check-ins'],
  LATE_CHECKIN: ['late check-in', 'late check-ins'],
  HALF_DAY_CHECKIN: ['half-day check-in', 'half-day check-ins'],
  ABSENT_CHECKIN: ['marked absent', 'absent marks'],
  APPROVED_LATE_CHECKIN: ['approved late check-in', 'approved late check-ins'],
  APPROVED_HALF_DAY_CHECKIN: ['approved half day', 'approved half days'],
  DAILY_REPORT_SUBMIT: ['daily report', 'daily reports'],
  TASK_COMPLETED: ['task done', 'tasks done'],
  TASK_OVERDUE: ['overdue task', 'overdue tasks'],
  DAILY_REPORT_BELOW_TARGET: ['report below target', 'reports below target'],
  DAILY_REPORT_TARGET_EXCEEDED: ['target exceeded', 'targets exceeded'],
  PROPERTY_BOOKED_CONTRIBUTION: ['booking', 'bookings'],
  MANUAL_SCORE_ADJUSTMENT: ['score adjustment', 'score adjustments'],
};
const ALWAYS_COUNTED = new Set(['TASK_COMPLETED', 'TASK_OVERDUE', 'PROPERTY_BOOKED_CONTRIBUTION']);

/** "Today so far: +3.5 points. Check-in +1, daily report +0.5, 1 task done +2." */
export function daySummary(events: { action: string; title: string; points: number }[]): string {
  const kinds = new Map<string, { title: string; count: number; points: number }>();
  for (const e of events) {
    const kind = kinds.get(e.action) ?? { title: e.title, count: 0, points: 0 };
    kind.count++;
    kind.points += e.points;
    kinds.set(e.action, kind);
  }
  // In the order of the list above (check-in, report, tasks...); anything else comes last.
  const known = Object.keys(WORDS);
  const place = (action: string) => known.indexOf(action) + 1 || known.length + 1;
  const order = [...kinds.entries()].sort(([a], [b]) => place(a) - place(b));
  const items = order.map(([action, kind]) => {
    const [one, several] = WORDS[action] ?? [kind.title.toLowerCase(), kind.title.toLowerCase()];
    const name =
      kind.count > 1 ? `${kind.count} ${several}` : ALWAYS_COUNTED.has(action) ? `1 ${one}` : one;
    return `${name} ${signed(kind.points)}`;
  });
  const total = events.reduce((sum, e) => sum + e.points, 0);
  const list = items.join(', ');
  return `Today so far: ${pointsText(total)}.${list ? ` ${list[0].toUpperCase()}${list.slice(1)}.` : ''}`;
}

export const tellCheckOut = (logId: number) =>
  quietly('check-out', logId, async () => {
    const log = await p.attendanceLog.findUnique({ where: { id: logId } });
    if (!log?.check_out_at) return;
    const start = getISTMidnightInstant(getISTComponents(log.check_in_at).dateString);
    const events = await scoreEvents(
      log.employee_id,
      start,
      new Date(start.getTime() + DAY_MS - 1),
    );
    await send(
      log.employee_id,
      'CHECK_OUT',
      'Checked out',
      `Checked out at ${clock(log.check_out_at)}. ${daySummary(events)}`,
    );
  });

/** The system closed the day at midnight because they never checked out. */
export const tellMissedCheckOut = (logId: number) =>
  quietly('missed check-out', logId, async () => {
    const log = await p.attendanceLog.findUnique({ where: { id: logId } });
    if (!log) return;
    await send(
      log.employee_id,
      'MISSED_CHECK_OUT',
      'Check-out missed',
      `You did not check out on ${dayName(log.check_in_at)}, so the system closed your day: ${pointsText(-PERFORMANCE_WEIGHTS.midnightAutoCheckoutPenalty)}.`,
    );
  });
