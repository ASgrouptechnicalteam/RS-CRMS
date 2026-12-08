/**
 * What added or took away points for one person between two moments. My Score's history and
 * the check-out notification both read it, so they always say the same thing.
 */
import { prisma } from '../lib/prisma';
import { AttendanceStatusType } from '../shared';
import { calculateAttendancePoints, morningTimes, NO_LATE_MARK_FROM } from '../utils/time';
import { PERFORMANCE_WEIGHTS } from './performance-metric';
import { overdueInPeriod } from './taskOverdue';
import { cancelledBookingIds, chargedAbsences } from './scoreRules';
import { aboutDaysIn } from './counts/period';

const p = prisma;

// Night-job events that belong to the day they are about (the run is often after midnight).
const STAMPED_ACTIONS = [
  'UNINFORMED_ABSENT',
  'ATTENDANCE_AUTO_CHECKOUT_MIDNIGHT',
  'MISSING_DAILY_REPORT',
  'COMPLETED_ALL_WORK',
  'TARGET_DAY_MET',
  'TARGET_DAY_MISSED',
  'TARGET_WEEK_MET',
  'TARGET_WEEK_MISSED',
  'TARGET_MONTH_MET',
  'TARGET_MONTH_MISSED',
];

/** When a night-job event happened: the day it is about (noon IST), else when it was written. */
const aboutTime = (e: { new_value: string | null; created_at: Date }) => {
  const day = e.new_value?.match(/"date":"(\d{4}-\d{2}-\d{2})"/)?.[1];
  return day ? new Date(`${day}T12:00:00+05:30`) : e.created_at;
};

/** Both ends included. */
export async function scoreEvents(employeeId: number, from: Date, to: Date): Promise<any[]> {
  // Night-job events belong to the day they are about, not the (often late) run.
  const aboutThisPeriod = aboutDaysIn(from, new Date(to.getTime() + 1));
  const events: any[] = [];

  // The six reads below are independent; they used to run one after
  // another (6 s on staging). Start them all now, await each where used.
  const completedTasksQuery = p.task.findMany({
    where: {
      assignee_id: employeeId,
      status: 'COMPLETED',
      OR: [
        { completed_at: { gte: from, lte: to } },
        { completed_at: null, updated_at: { gte: from, lte: to } },
      ],
      // Keep in sync with /my-score: self-assigned tasks don't earn points,
      // so they must not appear here as if they did.
      created_by: { not: employeeId },
    },
    orderBy: { completed_at: 'desc' },
  });
  const overdueTasksQuery = p.task.findMany({
    where: { assignee_id: employeeId, ...overdueInPeriod(from, to) },
    orderBy: { updated_at: 'desc' },
  });
  const dailyReportsQuery = p.dailyReport.findMany({
    where: { employee_id: employeeId, submitted_at: { gte: from, lte: to } },
    orderBy: { submitted_at: 'desc' },
  });
  const auditEventsQuery = p.auditEvent.findMany({
    where: {
      actor_id: employeeId,
      OR: [
        {
          action: {
            in: STAMPED_ACTIONS,
          },
          ...aboutThisPeriod,
        },
        {
          action: {
            notIn: STAMPED_ACTIONS,
          },
          created_at: { gte: from, lte: to },
        },
      ],
    },
    orderBy: { created_at: 'desc' },
  });
  const attendanceLogsQuery = p.attendanceLog.findMany({
    where: { employee_id: employeeId, check_in_at: { gte: from, lte: to } },
    include: { employee: { select: { employment_type: true } } },
  });
  const manualAdjustmentsQuery = p.performanceAdjustment.findMany({
    where: {
      employee_id: employeeId,
      created_at: { gte: from, lte: to },
    },
    include: { adjuster: { select: { full_name: true, employee_code: true } } },
  });

  const completedTasks = await completedTasksQuery;
  for (const t of completedTasks) {
    events.push({
      id: `task-${t.id}`,
      action: 'TASK_COMPLETED',
      title: 'Task Completed',
      points: +2.0,
      type: 'BOOST',
      description: `Completed task: "${t.title}"`,
      timestamp: t.completed_at || t.updated_at,
    });
  }

  const overdueTasks = await overdueTasksQuery;
  for (const t of overdueTasks) {
    events.push({
      id: `task-od-${t.id}`,
      action: 'TASK_OVERDUE',
      title: 'Task Overdue',
      points: -1.0,
      type: 'PENALTY',
      description: `Overdue task: "${t.title}"`,
      timestamp: t.status === 'COMPLETED' ? t.target_date : t.updated_at,
    });
  }

  const dailyReports = await dailyReportsQuery;
  for (const r of dailyReports) {
    events.push({
      id: `report-${r.id}`,
      action: 'DAILY_REPORT_SUBMIT',
      title: 'Daily Report Submitted',
      points: +0.5,
      type: 'BOOST',
      description: 'Submitted EOD report',
      timestamp: r.submitted_at,
    });
  }

  const auditEvents = await auditEventsQuery;
  const cancelled = new Set(await cancelledBookingIds());
  for (const b of auditEvents) {
    if (b.action === 'PROPERTY_BOOKED_CONTRIBUTION' && cancelled.has(b.entity_id)) continue;
    if (b.action === 'DAILY_REPORT_BELOW_TARGET') {
      events.push({
        id: `bt-${b.id}`,
        action: b.action,
        title: 'Sub-Target Log Penalty',
        points: -1.0,
        type: 'PENALTY',
        description: 'Submitted daily report below assigned target',
        timestamp: b.created_at,
      });
    } else if (b.action === 'DAILY_REPORT_TARGET_EXCEEDED') {
      events.push({
        id: `te-${b.id}`,
        action: b.action,
        title: 'Target Exceeded',
        points: +0.5,
        type: 'BOOST',
        description: 'Submitted daily report exceeding targets',
        timestamp: b.created_at,
      });
    } else if (b.action === 'UNINFORMED_ABSENT') {
      events.push({
        id: `ua-${b.id}`,
        action: b.action,
        title: 'Uninformed Absence',
        points: -2.0,
        type: 'PENALTY',
        description: 'Absent without prior approval',
        timestamp: aboutTime(b),
      });
    } else if (b.action === 'ATTENDANCE_AUTO_CHECKOUT_MIDNIGHT') {
      events.push({
        id: `mc-${b.id}`,
        action: b.action,
        title: 'Forgot to Check Out',
        points: -PERFORMANCE_WEIGHTS.midnightAutoCheckoutPenalty,
        type: 'PENALTY',
        description: 'Still checked in at midnight, so the system checked you out',
        timestamp: aboutTime(b),
      });
    } else if (b.action === 'MISSING_DAILY_REPORT') {
      events.push({
        id: `mr-${b.id}`,
        action: b.action,
        title: 'Daily Report Not Sent',
        points: -PERFORMANCE_WEIGHTS.missingDailyReportPenalty,
        type: 'PENALTY',
        description: 'No end-of-day report was sent for a working day',
        timestamp: aboutTime(b),
      });
    } else if (b.action === 'COMPLETED_ALL_WORK') {
      events.push({
        id: `ca-${b.id}`,
        action: b.action,
        title: 'Finished All Work',
        points: PERFORMANCE_WEIGHTS.completedAllWorkBoost,
        type: 'BOOST',
        description: 'Every task and follow-up due that day was done',
        timestamp: aboutTime(b),
      });
    } else if (/^TARGET_(DAY|WEEK|MONTH)_(MET|MISSED)$/.test(b.action)) {
      const [, span, result] = b.action.match(/^TARGET_(DAY|WEEK|MONTH)_(MET|MISSED)$/)!;
      const pts =
        span === 'DAY'
          ? PERFORMANCE_WEIGHTS.dayTargetPoints
          : span === 'WEEK'
            ? PERFORMANCE_WEIGHTS.weekTargetPoints
            : PERFORMANCE_WEIGHTS.monthTargetPoints;
      const met = result === 'MET';
      const word = span.toLowerCase();
      events.push({
        id: `tg-${b.id}`,
        action: b.action,
        title: met
          ? `${span[0]}${word.slice(1)} Target Met`
          : `${span[0]}${word.slice(1)} Target Missed`,
        points: met ? pts : -pts,
        type: met ? 'BOOST' : 'PENALTY',
        description: met
          ? `You reached your ${word} targets`
          : `You did not reach your ${word} targets`,
        timestamp: aboutTime(b),
      });
    } else if (b.action === 'PROPERTY_BOOKED_CONTRIBUTION') {
      events.push({
        id: `bk-${b.id}`,
        action: b.action,
        title: 'Lead Converted to Booking',
        points: +10.0,
        type: 'BOOST',
        description: b.reason || 'Contributed to a Lead that converted to a Booking',
        timestamp: b.created_at,
      });
    }
  }

  const attendanceLogs = await attendanceLogsQuery;
  const charged = await chargedAbsences(attendanceLogs);
  for (const log of attendanceLogs) {
    const ts = log.check_in_at || new Date();
    if (charged.has(log.id)) {
      events.push({
        id: `att-abs-${log.id}`,
        action: 'ABSENT_CHECKIN',
        title: 'Marked Absent',
        points: -PERFORMANCE_WEIGHTS.veryLatePenalty,
        type: 'PENALTY',
        description: 'Checked in after 2 PM, or the check-in was not accepted',
        timestamp: ts,
      });
    } else if (log.status === 'LATE') {
      events.push({
        id: `att-late-${log.id}`,
        action: 'LATE_CHECKIN',
        title: 'Late Check-In Penalty',
        points: -1.0,
        type: 'PENALTY',
        description: 'Check-in recorded late',
        timestamp: ts,
      });
    } else if (log.status === 'HALF_DAY') {
      events.push({
        id: `att-hd-${log.id}`,
        action: 'HALF_DAY_CHECKIN',
        title: 'Half Day Check-In Penalty',
        points: -1.0,
        type: 'PENALTY',
        description: `Check-in recorded after ${log.check_in_at >= NO_LATE_MARK_FROM ? '11:00' : '11:30'} AM`,
        timestamp: ts,
      });
    } else if (log.status === 'APPROVED_LATE') {
      // § Phase 4: an approval means "not penalized", not "still earns the
      // on-time bonus" — this used to be lumped in with PRESENT at +0.5.
      events.push({
        id: `att-apl-${log.id}`,
        action: 'APPROVED_LATE_CHECKIN',
        title: 'Approved Late Check-In',
        points: 0.0,
        type: 'NEUTRAL',
        description: 'Late check-in was approved — no gain, no penalty',
        timestamp: ts,
      });
    } else if (log.status === 'APPROVED_HALF_DAY') {
      events.push({
        id: `att-aphd-${log.id}`,
        action: 'APPROVED_HALF_DAY_CHECKIN',
        title: 'Approved Half-Day Check-In',
        points: 0.0,
        type: 'NEUTRAL',
        description: 'Half-day check-in was approved — no gain, no penalty',
        timestamp: ts,
      });
    } else if (log.status === 'PRESENT') {
      const points = calculateAttendancePoints(
        log.status as AttendanceStatusType,
        log.check_in_at,
        log.employee.employment_type || 'FULL_TIME',
      );
      const title =
        points >= 1.0
          ? 'Early Check-In'
          : points >= 0.5
            ? 'On-Time Check-In (Grace Period)'
            : 'On-Time Check-In';
      const { onTimeUntil } = morningTimes(log.check_in_at);
      const cutoff = `${Math.floor(onTimeUntil / 60)}:${String(onTimeUntil % 60).padStart(2, '0')}`;
      events.push({
        id: `att-present-${log.id}`,
        action: 'PRESENT_CHECKIN',
        title,
        points,
        type: points > 0 ? 'BOOST' : 'NEUTRAL',
        description: `Checked in before the ${cutoff} AM cutoff`,
        timestamp: ts,
      });
    }
  }

  const manualAdjustments = await manualAdjustmentsQuery;

  for (const adj of manualAdjustments) {
    events.push({
      id: `manual-adj-${adj.id}`,
      action: 'MANUAL_SCORE_ADJUSTMENT',
      title: 'Manual Score Adjustment',
      points: adj.points,
      type: adj.points > 0 ? 'BOOST' : 'PENALTY',
      description: `${adj.reason} (by ${adj.adjuster.full_name || adj.adjuster.employee_code})`,
      timestamp: adj.created_at,
    });
  }

  return events;
}
