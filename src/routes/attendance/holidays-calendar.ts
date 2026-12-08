import { logger } from '../../utils/logger';
import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticateToken, AuthenticatedRequest, requireRole } from '../../middleware/auth';
import { getISTComponents, getISTDayOfWeek, getISTNextMonthStart } from '../../utils/time';
import { WEEKDAY_NAMES } from '../../services/workCalendar';
import { recheckAbsences } from '../../services/absenceRecheck';
import { Roles, AttendanceHolidaySchema, EmptyBodySchema } from '../../shared';
import { validateRequestBody } from '../../middleware/validate';

const router = Router();

const p = prisma;

router.get('/holidays', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const companyId = req.user!.companyId;
    const year = Number(req.query.year) || new Date().getFullYear();
    const holidays = await p.companyHoliday.findMany({
      where: {
        company_id: companyId,
        date: {
          gte: new Date(`${year}-01-01T00:00:00Z`),
          lte: new Date(`${year}-12-31T23:59:59Z`),
        },
      },
      orderBy: { date: 'asc' },
    });
    return res.status(200).json({ holidays });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch holidays' });
  }
});

// POST /api/v1/attendance/holidays
router.post(
  '/holidays',
  authenticateToken,
  requireRole([Roles.MD, Roles.ADMIN, Roles.HR_MANAGER]),
  validateRequestBody(AttendanceHolidaySchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { name, date } = req.body;
      if (!name || !date) return res.status(400).json({ error: 'Name and date are required' });
      const companyId = req.user!.companyId;
      const istDate = new Date(`${date}T00:00:00Z`); // Stored as db.Date

      const h = await p.companyHoliday.create({
        data: {
          company_id: companyId,
          name,
          date: istDate,
        },
      });
      // A holiday entered after the day: cancel the absences already recorded for it.
      let absencesCancelled = 0;
      if (String(date).slice(0, 10) <= getISTComponents(new Date()).dateString) {
        absencesCancelled = await recheckAbsences({
          companyId,
          date: String(date).slice(0, 10),
          actorId: req.user!.employeeId,
        }).catch((err) => {
          logger.error({ err }, 'Absence re-check after holiday failed');
          return 0;
        });
      }
      return res.status(201).json({ holiday: h, absences_cancelled: absencesCancelled });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to create holiday' });
    }
  },
);

// DELETE /api/v1/attendance/holidays/:id
router.delete(
  '/holidays/:id',
  authenticateToken,
  requireRole([Roles.MD, Roles.ADMIN, Roles.HR_MANAGER]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const id = Number(req.params.id);
      const companyId = req.user!.companyId;

      const h = await p.companyHoliday.findFirst({ where: { id, company_id: companyId } });
      if (!h) return res.status(404).json({ error: 'Holiday not found' });

      await p.companyHoliday.delete({ where: { id } });
      return res.status(200).json({ message: 'Deleted successfully' });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to delete holiday' });
    }
  },
);

router.get('/calendar', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    let targetEmployeeId = req.user!.employeeId;

    if (req.query.employeeId) {
      const hrRoles = [Roles.MD as string, Roles.ADMIN as string, Roles.HR_MANAGER as string];
      const isHR = req.user!.roles?.some((r: string) => hrRoles.includes(r));
      if (!isHR) return res.status(403).json({ error: 'Not authorized to view other calendars' });
      targetEmployeeId = Number(req.query.employeeId);
    }

    if (!year || !month) return res.status(400).json({ error: 'year and month are required' });

    const startDate = new Date(`${year}-${month.toString().padStart(2, '0')}-01T00:00:00+05:30`);
    const endDate = getISTNextMonthStart(year, month);

    const employee = await p.employee.findUnique({
      where: { id: targetEmployeeId },
      select: { created_at: true, weekly_off_day: true },
    });

    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    const weeklyOff = employee.weekly_off_day;

    const logs = await p.attendanceLog.findMany({
      where: {
        employee_id: targetEmployeeId,
        check_in_at: { gte: startDate, lt: endDate },
      },
      orderBy: { check_in_at: 'asc' },
    });

    const holidays = await p.companyHoliday.findMany({
      where: {
        company_id: req.user!.companyId,
        date: { gte: startDate, lt: endDate },
      },
    });

    const proposals = await p.attendanceProposal.findMany({
      where: {
        employee_id: targetEmployeeId,
        type: {
          in: ['LEAVE', 'DUTY_DAY', 'SWAP_OFF', 'COMP_OFF', 'WORK_FROM_HOME', 'FIELD_WORK'],
        },
        status: 'APPROVED',
        target_date: { gte: startDate, lt: endDate },
      },
    });

    const calendarMap: any = {};
    const d = new Date(startDate);

    let totalLates = 0;
    let totalHalfDays = 0;

    const now = new Date();
    const { dateString: todayStr, hours: currentHour } = getISTComponents(now);

    while (d < endDate) {
      // Read the calendar day via getISTComponents, not local Date accessors
      // (.getFullYear()/.getMonth()/.getDate()) — those read the server
      // PROCESS's own local timezone, not IST, and on a non-IST server (e.g.
      // UTC-hosted production) silently shift every day-key by one. The
      // increment below (.setDate(d.getDate()+1)) is unaffected since it just
      // advances the instant by a fixed 24h step, whatever timezone reads it.
      const dayStr = getISTComponents(d).dateString;

      let defaultStatus = 'ABSENT';
      if (dayStr > todayStr) {
        defaultStatus = 'PENDING'; // Future dates
      } else if (dayStr === todayStr && currentHour < 18) {
        defaultStatus = 'PENDING'; // Today before 6 PM
      }

      calendarMap[dayStr] = { status: defaultStatus, log: null };

      // The person's own weekly off (was: every Sunday for everyone). Shown like a
      // holiday so existing screens colour it; weekOff tells them apart.
      if (weeklyOff !== null && getISTDayOfWeek(dayStr) === weeklyOff) {
        calendarMap[dayStr].status = 'HOLIDAY';
        calendarMap[dayStr].holidayName = `${WEEKDAY_NAMES[weeklyOff]} (week off)`;
        calendarMap[dayStr].weekOff = true;
      }

      d.setTime(d.getTime() + 24 * 60 * 60 * 1000);
    }

    for (const h of holidays) {
      const dayStr = getISTComponents(new Date(h.date)).dateString;
      if (calendarMap[dayStr]) {
        calendarMap[dayStr].status = 'HOLIDAY';
        calendarMap[dayStr].holidayName = h.name;
      }
    }

    for (const p of proposals) {
      const dayStr = getISTComponents(new Date(p.target_date)).dateString;
      if (calendarMap[dayStr]) {
        if (p.type === 'LEAVE') {
          if (p.leave_type === 'FIRST_HALF' || p.leave_type === 'SECOND_HALF') {
            // Half-day leave still counts as a working day for the other
            // half — show HALF_DAY (consistent with the status HR uses for
            // manual half-day entries) instead of the blanket LEAVE a full
            // day gets, and carry leave_type so the UI can label which half.
            calendarMap[dayStr].status = 'HALF_DAY';
            calendarMap[dayStr].isHalfDayLeave = true;
            calendarMap[dayStr].leaveType = p.leave_type;
          } else {
            calendarMap[dayStr].status = 'LEAVE';
            calendarMap[dayStr].isLeave = true;
          }
        } else if (p.type === 'WORK_FROM_HOME' || p.type === 'FIELD_WORK') {
          calendarMap[dayStr].remoteType = p.type;
        } else if (p.type === 'SWAP_OFF' || p.type === 'COMP_OFF') {
          calendarMap[dayStr].status = 'HOLIDAY';
          calendarMap[dayStr].holidayName =
            p.type === 'COMP_OFF' ? 'Comp-off' : 'Week off (swapped)';
          calendarMap[dayStr].weekOff = true;
        } else if (p.type === 'DUTY_DAY') {
          // An off day turned into a working day: expected at work.
          calendarMap[dayStr].dutyDay = true;
          if (calendarMap[dayStr].status === 'HOLIDAY') {
            calendarMap[dayStr].status = dayStr > todayStr ? 'PENDING' : 'ABSENT';
          }
        }
      }
    }

    for (const l of logs) {
      const ld = new Date(l.check_in_at);
      const { dateString } = getISTComponents(ld);
      if (calendarMap[dateString]) {
        // The record's own mark is shown: it is the one the score uses.
        let adjustedStatus = l.status;

        // If there's an actual punch, and they were on leave, maybe keep it as LEAVE or let the punch override?
        // Usually if they punch in, the punch status overrides. But let's check if it's LEAVE.
        if (calendarMap[dateString].isLeave) {
          adjustedStatus = 'LEAVE';
        } else if (calendarMap[dateString].isHalfDayLeave) {
          adjustedStatus = 'HALF_DAY';
        }

        // Prevent later SYSTEM_AUTO logs from overwriting earlier MANUAL or QR_SCAN logs
        if (calendarMap[dateString].log) {
          const prevLog = calendarMap[dateString].log;
          // An HR-edited scan is a human correction, same weight as MANUAL.
          const sourcePriority = (src: string) =>
            src === 'MANUAL' || src === 'QR_SCAN_EDITED' ? 3 : src === 'QR_SCAN' ? 2 : 1;
          const prevSourcePriority = sourcePriority(prevLog.source);
          const currentSourcePriority = sourcePriority(l.source);

          if (currentSourcePriority < prevSourcePriority) {
            // Keep the previous status and log, don't overwrite
            continue;
          }
        }

        calendarMap[dateString].log = l;
        calendarMap[dateString].status = adjustedStatus;

        // Counted from the record: approved half-day leave is not a penalty.
        if (l.status === 'LATE') totalLates++;
        if (l.status === 'HALF_DAY') totalHalfDays++;
      }
    }

    // Approved work from home or field work with no check-in is not an absence.
    for (const day of Object.values<any>(calendarMap)) {
      if (day.remoteType && !day.log && day.status === 'ABSENT') day.status = 'NO_CHECK_IN';
    }

    const penaltyAbsents = Math.floor(totalLates / 3) + Math.floor(totalHalfDays / 2);

    return res
      .status(200)
      .json({ calendar: calendarMap, penaltyAbsents, employeeCreatedAt: employee.created_at });
  } catch (err) {
    logger.error('Failed to generate calendar:', err);
    return res.status(500).json({ error: 'Failed to generate calendar' });
  }
});

export default router;
