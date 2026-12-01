import { logger } from '../../utils/logger';
import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma';
import {
  authenticateToken,
  AuthenticatedRequest,
  requireRole,
  authenticateKioskToken,
  KioskAuthenticatedRequest,
} from '../../middleware/auth';
import { buildLiveQrPayload, verifyLiveQr, verifyQrHmac, verifyBadgeHmac } from '../../utils/qr';
import { checkBadgeAccess } from '../../services/kioskBadge.service';
import {
  dayInfo,
  openDutyRequestIfMissing,
  creditCompOffIfEarned,
} from '../../services/workCalendar';
import {
  calculateAttendanceStatus,
  getISTComponents,
  getISTDayOfWeek,
  getISTMidnightInstant,
  lastWorkingDayPassed,
  toHolidayDateKey,
} from '../../utils/time';
import { Roles, AttendanceQRPayloadSchema } from '../../shared';
import { validateRequestBody } from '../../middleware/validate';
import { getAccessibleCompanyIds } from '../../authz/dataScope';

import { getLogoutBlockers } from '../../services/dayPlan.service';
import { tellCheckIn, tellCheckOut, tellMissedCheckOut } from '../../services/attendanceNotice';

const router = Router();

const p = prisma;

// Kiosk scanner type — not yet in @rrh-ems/shared; defined locally to avoid a circular dep.
export type ScannerType = 'KIOSK' | 'EMPLOYEE_DEVICE';

// GET /api/v1/attendance/my-qr - live attendance QR for the logged-in employee.
// The app re-fetches it every 30 s; each code is accepted for 2 minutes.
router.get('/my-qr', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(buildLiveQrPayload(req.user!.employeeId, req.user!.employeeCode));
  } catch (error) {
    logger.error('QR fetch error:', error);
    return res.status(500).json({ error: 'Failed to generate QR token' });
  }
});

// GET /api/v1/attendance/employee-qr/:id - Generate/fetch HMAC QR payload for a specific employee (Admin/HR)
router.get(
  '/employee-qr/:id',
  authenticateToken,
  requireRole([Roles.MD, Roles.HR_MANAGER, Roles.ADMIN]),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const targetId = parseInt(req.params.id);
      if (isNaN(targetId)) return res.status(400).json({ error: 'Invalid employee ID' });

      const employee = await p.employee.findUnique({ where: { id: targetId } });
      if (!employee) return res.status(404).json({ error: 'Employee not found' });
      // A live code checks this person in at a kiosk -- only for employees
      // of the companies the HR/MD user actually manages.
      if (
        !req.user!.roles.includes(Roles.ADMIN) &&
        !(await getAccessibleCompanyIds(req.user!)).includes(employee.company_id)
      ) {
        return res.status(404).json({ error: 'Employee not found' });
      }

      // A live code (valid 2 minutes) for HR to show on screen. Printed
      // permanent badges were the codes being shared, so none are issued.
      res.set('Cache-Control', 'no-store');
      return res.status(200).json(buildLiveQrPayload(employee.id, employee.employee_code));
    } catch (error) {
      logger.error('Admin QR fetch error:', error);
      return res.status(500).json({ error: 'Failed to generate QR token' });
    }
  },
);

// GET /api/v1/attendance/my-status - Check today's check-in status
router.get('/my-status', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = req.user!.employeeId;
    const { dateString } = getISTComponents(new Date());

    // Find attendance log for today IST
    const logs = await p.attendanceLog.findMany({
      where: { employee_id: employeeId },
      orderBy: { check_in_at: 'desc' },
      take: 5,
    });

    const todayLog = logs.find((l: any) => {
      if (!l.check_in_at) return false;
      return getISTComponents(new Date(l.check_in_at)).dateString === dateString;
    });

    return res.status(200).json({
      date: dateString,
      checkedIn: !!todayLog,
      status: todayLog ? todayLog.status : null,
      checkInAt: todayLog?.check_in_at || null,
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch attendance status' });
  }
});

// An AttendanceLog still open from an EARLIER IST day (the employee forgot
// to check out and the nightly rollup didn't close it -- the host sleeps
// overnight, so it often doesn't run) used to block every later scan: the
// check-in path saw "already checked in" and never created today's log.
// Close it exactly the way dailyAttendanceRollupJob would (at the IST
// midnight ending its check-in day, same audit action), so the scan can
// carry on. Returns true if the log was stale and has been closed.
const closeIfStaleOpenLog = async (
  tx: import('@prisma/client').Prisma.TransactionClient,
  log: { id: number; employee_id: number; check_in_at: Date; check_out_at: Date | null },
  todayDateString: string,
): Promise<boolean> => {
  if (log.check_out_at !== null) return false;
  const checkInDay = getISTComponents(new Date(log.check_in_at)).dateString;
  if (checkInDay >= todayDateString) return false;

  const checkOutAt = new Date(getISTMidnightInstant(checkInDay).getTime() + 24 * 60 * 60 * 1000);
  const durationMinutes = Math.round(
    (checkOutAt.getTime() - new Date(log.check_in_at).getTime()) / 60000,
  );
  await tx.attendanceLog.update({
    where: { id: log.id },
    data: { check_out_at: checkOutAt, working_duration_minutes: Math.max(0, durationMinutes) },
  });
  await tx.auditEvent.create({
    data: {
      actor_id: log.employee_id,
      action: 'ATTENDANCE_AUTO_CHECKOUT_MIDNIGHT',
      entity_type: 'ATTENDANCE_LOG',
      entity_id: log.id,
      new_value: JSON.stringify({ check_out_at: checkOutAt }),
      reason: 'Employee did not check out; auto-closed at midnight (on next scan).',
    },
  });
  return true;
};

// Old permanent badges (version 1) stop working unless
// ALLOW_STATIC_ATTENDANCE_QR=true is set -- a temporary switch for the
// changeover, not something to leave on.
const allowStaticQr = () => process.env.ALLOW_STATIC_ATTENDANCE_QR === 'true';
if (allowStaticQr()) {
  // Printed / saved QR badges can be forwarded as a screenshot, so a colleague can
  // check someone in. This switch was meant only as a temporary fallback.
  logger.warn(
    '[attendance] ALLOW_STATIC_ATTENDANCE_QR is ON: old printed QR badges are accepted at the kiosk. Turn it off.',
  );
}

type QrCheck = { payload: any } | { error: string };

// Parse and verify a scanned attendance QR.
const parseAndVerifyQR = (_req: AuthenticatedRequest, qrPayload: any): QrCheck => {
  let payload = qrPayload;
  if (typeof qrPayload === 'string') {
    try {
      payload = JSON.parse(qrPayload);
    } catch (e) {}
  }

  if (!payload || !payload.employeeId) return { error: 'Invalid QR Code.' };

  if (Number(payload.version) === 2) {
    const result = verifyLiveQr({
      employeeId: Number(payload.employeeId),
      employeeCode: String(payload.employeeCode),
      issuedAt: Number(payload.issuedAt),
      signedToken: payload.signedToken,
    });
    if (result === 'expired') {
      return {
        error:
          'This QR code has expired. Open the CRM app on your own phone and show the live code.',
      };
    }
    return result === 'ok' ? { payload } : { error: 'Invalid QR Code.' };
  }

  // Printed badge (version 3): the signature proves it is ours; whether it may be
  // used, and the PIN, are checked against the employee in checkBadgeAccess.
  if (Number(payload.version) === 3) {
    return verifyBadgeHmac(
      Number(payload.employeeId),
      String(payload.employeeCode),
      Number(payload.badgeVersion),
      payload.signedToken,
    )
      ? { payload }
      : { error: 'Invalid QR Code.' };
  }

  const isValid = verifyQrHmac(
    payload.employeeId,
    payload.employeeCode,
    payload.version || 1,
    payload.signedToken || payload,
  );
  if (!isValid) return { error: 'Invalid QR Code.' };
  if (!allowStaticQr()) {
    return {
      error:
        'Printed / saved QR badges are no longer accepted. Open the CRM app on your phone (Profile -> Attendance QR) and show the live code.',
    };
  }
  return { payload };
};

// GET /api/v1/attendance/kiosk-records?date=YYYY-MM-DD - one day's check-ins at this
// kiosk's branch, to read on the kiosk screen. Only what the screen shows is
// returned, and no route lets a kiosk change a record.
const KIOSK_RECORDS_DAYS_BACK = 31;
router.get(
  '/kiosk-records',
  authenticateKioskToken,
  async (req: KioskAuthenticatedRequest, res: Response) => {
    try {
      const today = getISTComponents(new Date()).dateString;
      const asked = typeof req.query.date === 'string' ? req.query.date : today;
      const start = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? getISTMidnightInstant(asked) : null;
      if (!start || Number.isNaN(start.getTime())) {
        return res.status(400).json({ error: 'Invalid date' });
      }
      const todayStart = getISTMidnightInstant(today);
      const dayMs = 24 * 60 * 60 * 1000;
      if (
        start > todayStart ||
        start.getTime() < todayStart.getTime() - KIOSK_RECORDS_DAYS_BACK * dayMs
      ) {
        return res
          .status(400)
          .json({ error: `Records are available for the last ${KIOSK_RECORDS_DAYS_BACK} days` });
      }
      const end = new Date(start.getTime() + dayMs);

      const logs = await p.attendanceLog.findMany({
        where: {
          branch_id: req.kiosk!.branchId,
          check_in_at: { gte: start, lt: end },
          employee: { company_id: req.kiosk!.companyId },
        },
        select: {
          id: true,
          status: true,
          check_in_at: true,
          check_out_at: true,
          working_duration_minutes: true,
          employee: { select: { full_name: true, employee_code: true } },
        },
        orderBy: { check_in_at: 'asc' },
      });

      return res.status(200).json({
        date: asked,
        records: logs.map((l) => {
          // closeIfStaleOpenLog closes a forgotten check-in at exactly midnight.
          const missedCheckout = l.check_out_at?.getTime() === end.getTime();
          return {
            id: l.id,
            name: l.employee.full_name || l.employee.employee_code,
            employee_code: l.employee.employee_code,
            status: l.status,
            check_in_at: l.check_in_at,
            check_out_at: l.check_out_at,
            missed_checkout: missedCheckout,
            worked_minutes: missedCheckout ? null : l.working_duration_minutes,
          };
        }),
      });
    } catch (error) {
      logger.error('Kiosk records error:', error);
      return res.status(500).json({ error: 'Could not load the records' });
    }
  },
);

// POST /api/v1/attendance/scan - Verify QR and Stamp Attendance (IST rules)
// Kiosk-only: must be authenticated with a type:'KIOSK' token.
// The token's embedded branchId is written to AttendanceLog.branch_id so the
// attendance record carries the physical scan location, not the employee's
// assigned branch.
router.post(
  '/scan',
  authenticateKioskToken,
  validateRequestBody(AttendanceQRPayloadSchema),
  async (req: KioskAuthenticatedRequest, res: Response) => {
    const targetCompanyId = req.kiosk!.companyId;
    const branchId = req.kiosk!.branchId; // physical scan location

    try {
      const rawPayload = req.body.qrPayload || req.body.qr_token || req.body.payload;
      const check = parseAndVerifyQR(req, rawPayload);
      if ('error' in check) return res.status(400).json({ error: check.error });
      const payload = check.payload;

      const targetEmployeeId = payload.employeeId;

      // Load employee and verify Tenant Isolation & Status
      const scannedEmployee = await p.employee.findUnique({
        where: { id: targetEmployeeId },
        include: { roles: { select: { role: { select: { name: true } } } } },
      });

      if (!scannedEmployee) return res.status(404).json({ error: 'Employee not found' });
      if (scannedEmployee.company_id !== targetCompanyId) {
        return res.status(403).json({ error: 'Company mismatch.' });
      }
      // An external channel partner is welcome at the office but has no
      // attendance: the scan records presence only (item 5, 2026-11-15).
      const presenceOnly = scannedEmployee.roles.some(
        (r) => r.role.name === Roles.CHANNEL_PARTNER_EXTERNAL,
      );
      if (
        scannedEmployee.status !== 'ACTIVE' ||
        lastWorkingDayPassed(scannedEmployee.last_working_day) ||
        (!scannedEmployee.attendance_required && !presenceOnly)
      ) {
        return res.status(403).json({ error: 'Not eligible for attendance.' });
      }
      if (Number(payload.version) === 3) {
        const access = await checkBadgeAccess(
          scannedEmployee,
          Number(payload.badgeVersion),
          req.body.pin,
          req.kiosk!.kioskCredentialId,
        );
        if (!access.ok) return res.status(access.status).json(access.body);
      }

      if (presenceOnly) {
        // No AttendanceLog: nothing late, absent, checked out or reported.
        const { timeString } = getISTComponents(new Date());
        await p.auditEvent.create({
          data: {
            actor_id: scannedEmployee.id,
            action: 'OFFICE_PRESENCE',
            entity_type: 'EMPLOYEE',
            entity_id: scannedEmployee.id,
            company_id: scannedEmployee.company_id,
            new_value: JSON.stringify({ branch_id: branchId, at: new Date().toISOString() }),
          },
        });
        return res.status(200).json({
          message: `Welcome, ${scannedEmployee.full_name || 'channel partner'}. Your visit is noted.`,
          alreadyStamped: false,
          presenceOnly: true,
          timeIST: timeString,
          full_name: scannedEmployee.full_name,
        });
      }

      const now = new Date();
      const { dateString, timeString } = getISTComponents(now);

      // Their own off day (week off, holiday, swap or comp-off): they are here, so the
      // scan is recorded; a duty-day request then goes to their manager so the extra
      // day can earn a comp-off. (The kiosk used to refuse every Sunday and holiday.)
      const today = await dayInfo(
        {
          id: scannedEmployee.id,
          company_id: scannedEmployee.company_id,
          weekly_off_day: scannedEmployee.weekly_off_day,
        },
        dateString,
      );
      const offDayNote = today.offDay ? `Worked on ${today.label}` : null;

      // Concurrency Protection via Transaction
      let closedOldDay: number | null = null;
      const result = await p.$transaction(
        async (tx: import('@prisma/client').Prisma.TransactionClient) => {
          const existingLogs = await tx.attendanceLog.findMany({
            where: { employee_id: targetEmployeeId },
            orderBy: { check_in_at: 'desc' },
            take: 5,
          });

          let activeCheckIn = existingLogs.find((l: any) => l.check_out_at === null);
          if (activeCheckIn && (await closeIfStaleOpenLog(tx, activeCheckIn, dateString))) {
            closedOldDay = activeCheckIn.id;
            activeCheckIn = undefined;
          }
          if (activeCheckIn) return { alreadyStamped: true, log: activeCheckIn };

          const alreadyCheckedInToday = existingLogs.find((l: any) => {
            if (!l.check_in_at) return false;
            return getISTComponents(new Date(l.check_in_at)).dateString === dateString;
          });

          if (alreadyCheckedInToday) return { alreadyStamped: true, log: alreadyCheckedInToday };

          // Check for an approved late-checkin proposal covering today (IST)
          const istTodayStart = new Date(`${dateString}T00:00:00+05:30`);
          const istTodayEnd = new Date(`${dateString}T23:59:59+05:30`);
          const approvedProposal = await tx.attendanceProposal.findFirst({
            where: {
              employee_id: targetEmployeeId,
              type: 'LATE_CHECKIN',
              status: 'APPROVED',
              target_date: { gte: istTodayStart, lte: istTodayEnd },
            },
          });
          const hasApprovedProposal = !!approvedProposal;

          const calculatedStatus = calculateAttendanceStatus(
            now,
            hasApprovedProposal,
            scannedEmployee.employment_type || 'FULL_TIME',
          );
          const newLog = await tx.attendanceLog.create({
            data: {
              employee_id: targetEmployeeId,
              check_in_at: now,
              status: calculatedStatus,
              source: 'QR_SCAN',
              ...(offDayNote ? { notes: offDayNote } : {}),
              ...(branchId != null ? { branch_id: branchId } : {}), // populate only for kiosk scans
            },
          });
          return { alreadyStamped: false, log: newLog };
        },
        { isolationLevel: 'Serializable' },
      );

      // Sent in the background: the scan answers without waiting for them.
      if (closedOldDay) void tellMissedCheckOut(closedOldDay);
      if (!result.alreadyStamped && result.log) void tellCheckIn(result.log.id);

      if (!result.alreadyStamped) {
        if (offDayNote) {
          await openDutyRequestIfMissing(
            targetEmployeeId,
            dateString,
            `${offDayNote}: checked in at the kiosk.`,
          );
        } else if (today.duty) {
          await creditCompOffIfEarned(targetEmployeeId, dateString);
        }
      }

      if (result.alreadyStamped) {
        return res.status(200).json({
          message: 'Already logged in for today',
          alreadyStamped: true,
          status: result.log?.status,
          checkInAt: result.log?.check_in_at,
          timeIST: timeString,
          full_name: scannedEmployee.full_name,
        });
      }

      return res.status(200).json({
        message: `Login stamped successfully as ${result.log?.status}`,
        alreadyStamped: false,
        status: result.log?.status,
        checkInAt: result.log?.check_in_at,
        timeIST: timeString,
        full_name: scannedEmployee.full_name,
      });
    } catch (error: any) {
      if (error.code === 'P2034') {
        // Transaction conflict / deadlock. Another request won the race.
        // We can safely assume they are already logged in.
        return res.status(200).json({
          message: 'Already logged in (handled concurrent request)',
          alreadyStamped: true,
          status: 'PRESENT',
          timeIST: getISTComponents(new Date()).timeString,
        });
      }
      logger.error('Scan attendance error:', error);
      return res.status(500).json({ error: 'Scan failed, please try again.' });
    }
  },
);

// POST /api/v1/attendance/checkout - Stamp Checkout (IST rules)
router.post(
  '/checkout',
  authenticateKioskToken,
  validateRequestBody(AttendanceQRPayloadSchema),
  async (req: KioskAuthenticatedRequest, res: Response) => {
    const targetCompanyId = req.kiosk!.companyId;
    const branchId = req.kiosk!.branchId;

    try {
      const rawPayload = req.body.qrPayload || req.body.qr_token || req.body.payload;
      const check = parseAndVerifyQR(req, rawPayload);
      if ('error' in check) return res.status(400).json({ error: check.error });
      const payload = check.payload;

      const targetEmployeeId = payload.employeeId;

      const scannedEmployee = await p.employee.findUnique({ where: { id: targetEmployeeId } });
      if (!scannedEmployee || scannedEmployee.company_id !== targetCompanyId) {
        return res.status(403).json({ error: 'Company mismatch.' });
      }
      if (Number(payload.version) === 3) {
        const access = await checkBadgeAccess(
          scannedEmployee,
          Number(payload.badgeVersion),
          req.body.pin,
          req.kiosk!.kioskCredentialId,
        );
        if (!access.ok) return res.status(access.status).json(access.body);
      }

      const now = new Date();
      const { dateString, timeString } = getISTComponents(now);

      // Off days never block checking out (the day was recorded at check-in).

      // getISTComponents().timeString is "HH:MM" (no seconds) — comparing
      // against "18:00:00" made "18:00" (a valid prefix, but shorter) always
      // sort as less-than, so a checkout landing anywhere in the 18:00
      // minute was wrongly treated as "before 18:00" and blocked.
      if (timeString < '18:00') {
        // Check for approved early logout proposal
        const earlyProposal = await p.attendanceProposal.findFirst({
          where: {
            employee_id: targetEmployeeId,
            type: 'EARLY_CHECKOUT',
            status: 'APPROVED',
            target_date: {
              gte: new Date(`${dateString}T00:00:00.000+05:30`),
              lte: new Date(`${dateString}T23:59:59.999+05:30`),
            },
          },
        });

        if (!earlyProposal) {
          const waiting = await p.attendanceProposal.count({
            where: {
              employee_id: targetEmployeeId,
              type: 'EARLY_CHECKOUT',
              status: 'PENDING',
              target_date: {
                gte: new Date(`${dateString}T00:00:00.000+05:30`),
                lte: new Date(`${dateString}T23:59:59.999+05:30`),
              },
            },
          });
          // A request still waiting for the MD never blocks the scan: the
          // person leaves, and the request stays in the MD's approvals.
          if (!waiting) {
            return res.status(400).json({
              error: 'Logout is not allowed before 18:00 IST without an emergency request',
            });
          }
        }
      }

      // Kiosk logout gate: employees with report_required=true must submit today's
      // daily report before checking out. Reuses the same lookup logic as GET /reports/today-status.
      if (scannedEmployee.report_required) {
        const todayReport = await p.dailyReport.findFirst({
          where: {
            employee_id: targetEmployeeId,
            submitted_at: {
              gte: new Date(`${dateString}T00:00:00.000+05:30`),
              lte: new Date(`${dateString}T23:59:59.999+05:30`),
            },
          },
        });
        if (!todayReport) {
          return res.status(400).json({
            error:
              'Send your end-of-day report first: open the CRM app → My Day, send it, then scan again.',
          });
        }
      }

      const blockers = await getLogoutBlockers(scannedEmployee);
      if (blockers.blocked) return res.status(400).json({ error: blockers.message });

      let closedOldDay: number | null = null;
      const result = await p.$transaction(
        async (tx: import('@prisma/client').Prisma.TransactionClient) => {
          // Find active check-in
          const activeLog = await tx.attendanceLog.findFirst({
            where: { employee_id: targetEmployeeId, check_out_at: null },
            orderBy: { check_in_at: 'desc' },
          });

          if (!activeLog)
            return { error: 'Already logged out, no need to scan again. You can leave now.' };

          // A log left open from an earlier day is not today's check-in --
          // close it at its own midnight rather than stretching it to now.
          if (await closeIfStaleOpenLog(tx, activeLog, dateString)) {
            closedOldDay = activeLog.id;
            return { error: 'No check-in found for today. Please contact HR.' };
          }

          const checkInTime = new Date(activeLog.check_in_at).getTime();
          const diffMs = now.getTime() - checkInTime;
          const durationMinutes = Math.max(0, Math.round(diffMs / 60000));

          const updatedLog = await tx.attendanceLog.update({
            where: { id: activeLog.id },
            data: {
              check_out_at: now,
              working_duration_minutes: durationMinutes,
              ...(branchId != null ? { branch_id: branchId } : {}), // populate only for kiosk scans
            },
          });

          return { log: updatedLog };
        },
        { isolationLevel: 'Serializable' },
      );

      if (closedOldDay) void tellMissedCheckOut(closedOldDay);
      if (result.error) return res.status(400).json({ error: result.error });
      if (result.log) void tellCheckOut(result.log.id);

      return res.status(200).json({
        message: 'Logged out successfully',
        checkOutAt: result.log?.check_out_at,
        working_duration_minutes: result.log?.working_duration_minutes,
        timeIST: timeString,
        full_name: scannedEmployee.full_name,
      });
    } catch (error) {
      logger.error('Logout error:', error);
      return res.status(500).json({ error: 'Attendance logout failed' });
    }
  },
);

export default router;
