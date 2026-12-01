import { notExternalPartner } from '../authz/dataScope';
import { logger } from '../utils/logger';
import { Router, Response } from 'express';
import { prisma } from '../lib/prisma';
import { authenticateToken, AuthenticatedRequest, requireRole } from '../middleware/auth';
import { requireAuthz } from '../middleware/authz';
import { Roles, Permissions } from '../shared';
import { calculatePerformanceScore } from '../services/performance-metric';
import { getISTComponents, getISTMonthRange } from '../utils/time';
import { isManagerOf } from '../utils/hierarchy';
import { scoreEvents } from '../services/scoreEvents';
import { scoreInputs } from '../services/counts/metrics';
import { parseDateRange } from '../services/counts/period';
import { buildAchievements } from '../services/achievements';

const router = Router();
const p = prisma;

// Roles that may look at any employee's performance numbers in their company.
const METRICS_VIEWER_ROLES: string[] = [
  Roles.MD,
  Roles.ADMIN,
  Roles.HR_MANAGER,
  Roles.MARKETING_DIRECTOR,
];

/**
 * Who may read another employee's metrics: the person themselves, a manager
 * above them, or a management role -- and only inside their own company.
 * The two per-person metric endpoints used to take any employee id from any
 * logged-in user ("In production, add authorization" was still a comment).
 */
async function canViewEmployeeMetrics(
  user: NonNullable<AuthenticatedRequest['user']>,
  targetId: number,
): Promise<boolean> {
  if (targetId === user.employeeId) return true;
  const target = await p.employee.findUnique({
    where: { id: targetId },
    select: { company_id: true },
  });
  if (!target) return false;
  if (user.roles.includes(Roles.ADMIN)) return true;
  if (target.company_id !== user.companyId) return false;
  if (user.roles.some((r) => METRICS_VIEWER_ROLES.includes(r))) return true;
  return isManagerOf(user.employeeId, targetId);
}

router.post(
  '/reset-score-history',
  authenticateToken,
  requireRole([Roles.ADMIN]),
  async (req: AuthenticatedRequest, res: Response) => {
    // Destructive test helper: deletes EVERY audit event, daily report,
    // attendance log, task and score snapshot in the whole system (no company
    // filter, no confirmation). Off unless this environment variable is set
    // deliberately, and never needed on production.
    if (process.env.ALLOW_SCORE_RESET !== 'true') {
      logger.error(`Blocked score reset attempt by employee ${req.user!.employeeId}`);
      return res.status(403).json({ error: 'Score reset is disabled on this server.' });
    }
    try {
      await p.auditEvent.deleteMany({});
      await p.dailyReport.deleteMany({});
      await p.attendanceLog.deleteMany({});
      await p.task.deleteMany({});
      await p.performanceSnapshot.deleteMany({});

      return res
        .status(200)
        .json({ message: 'All account scores reset to clean 50.0 / 100+ pts successfully!' });
    } catch (error) {
      return res.status(500).json({ error: 'Failed to reset score history' });
    }
  },
);

/**
 * Computes an employee's performance score for one calendar month. Shared by
 * /my-score (current month, tiered off the prior month) and the internal
 * prior-month lookup that feeds it — the prior-month call omits
 * `tierBasisScore`, which applies no tier multiplier, so tiers only ever
 * escalate off of an already-flat, untiered figure.
 */
async function computeMonthScore(
  employeeId: number,
  startOfMonth: Date,
  endOfMonth: Date,
  tierBasisScore?: number,
) {
  // Night-job events (absence, auto check-out, missing report, cleared desk)
  // count in the month of the day they are about (services/counts/metrics.ts).
  const inputs = await scoreInputs([employeeId], {
    start: startOfMonth,
    end: new Date(endOfMonth.getTime() + 1),
  });
  return calculatePerformanceScore(inputs.get(employeeId)!, tierBasisScore);
}

router.get('/my-score', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = req.user!.employeeId;
    const [istYear, istMonth] = getISTComponents().dateString.split('-').map(Number);
    const year = req.query.year ? Number(req.query.year) : istYear;
    const month = req.query.month ? Number(req.query.month) : istMonth;
    const { startOfMonth, endOfMonth } = getISTMonthRange(year, month);

    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const prevRange = getISTMonthRange(prevYear, prevMonth);
    const { score: tierBasisScore } = await computeMonthScore(
      employeeId,
      prevRange.startOfMonth,
      prevRange.endOfMonth,
    );

    const { score: totalScore, breakdown } = await computeMonthScore(
      employeeId,
      startOfMonth,
      endOfMonth,
      tierBasisScore,
    );

    return res.status(200).json({ employeeId, score: totalScore, breakdown });
  } catch (error) {
    logger.error('Performance score calculation error:', error);
    return res.status(500).json({ error: 'Failed to calculate performance score' });
  }
});

router.get('/history', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = req.user!.employeeId;
    const [istYear, istMonth] = getISTComponents().dateString.split('-').map(Number);
    const year = req.query.year ? Number(req.query.year) : istYear;
    const month = req.query.month ? Number(req.query.month) : istMonth;
    const { startOfMonth, endOfMonth } = getISTMonthRange(year, month);
    const events: any[] = [
      {
        id: 'base-50',
        action: 'INITIAL_BASE_SCORE',
        title: 'Initial Base Performance Index',
        points: 50.0,
        type: 'BOOST',
        description: 'Default starting performance index for all team members',
        timestamp: startOfMonth,
      },
      ...(await scoreEvents(employeeId, startOfMonth, endOfMonth)),
    ];

    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return res.status(200).json({ events });
  } catch (error) {
    logger.error('Fetch performance history error:', error);
    return res.status(500).json({ error: 'Failed to fetch performance history' });
  }
});

router.get('/team', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const roles = req.user!.roles;
    const isMD = roles.includes(Roles.MD);
    const isAdmin = roles.includes(Roles.ADMIN);
    const isHR = roles.includes(Roles.HR_MANAGER);

    const hasTeamPermission = (req.user!.permissions || []).includes(
      Permissions.PERFORMANCE_READ_TEAM,
    );
    const canViewTeam = hasTeamPermission || isAdmin;
    if (!canViewTeam)
      return res
        .status(403)
        .json({ error: 'Access denied: Manager or above permission required.' });

    const whereClause: any = {
      company_id: req.user!.companyId,
      deleted_at: null,
      AND: [
        { roles: { none: { role: { is_invisible: true } } } },
        { roles: { none: { role: { name: Roles.ADMIN } } } },
      ],
    };
    if (!isMD && !isAdmin && !isHR) whereClause.reporting_manager_id = req.user!.employeeId;

    const [istYear, istMonth] = getISTComponents().dateString.split('-').map(Number);
    const year = req.query.year ? Number(req.query.year) : istYear;
    const month = req.query.month ? Number(req.query.month) : istMonth;
    const { startOfMonth, endOfMonth } = getISTMonthRange(Number(year), Number(month));
    // Leavers only show for a month they still worked in.
    whereClause.AND.push({
      OR: [{ status: 'ACTIVE' }, { last_working_day: { gte: startOfMonth } }],
    });

    const employees = await p.employee.findMany({
      where: { AND: [whereClause, notExternalPartner] },
      include: { branch: true, roles: { include: { role: true } } },
      orderBy: { employee_code: 'asc' },
    });

    // One grouped query per measure for the whole team (was 11 per person).
    const inputs = await scoreInputs(
      employees.map((e) => e.id),
      { start: startOfMonth, end: new Date(endOfMonth.getTime() + 1) },
    );
    const teamScores = employees.map((emp: any) => {
      const i = inputs.get(emp.id)!;
      const { score } = calculatePerformanceScore(i);
      return {
        id: emp.id,
        employeeCode: emp.employee_code,
        fullName: emp.full_name || emp.employee_code,
        branch: emp.branch?.name || '—',
        roles: emp.roles.map((r: any) => r.role.name),
        score,
        breakdown: {
          tasksDone: i.completedTasks,
          tasksOverdue: i.overdueTasks,
          reportsDone: i.dailyReports,
          belowTargetCount: i.belowTargetEvents,
          targetExceededEvents: i.targetExceededEvents,
          presentCount: i.presentCount,
          lateCount: i.lateCount,
          halfDayCount: i.halfDayCount,
          uninformedAbsent: i.uninformedAbsentEvents,
          midnightAutoCheckoutEvents: i.midnightAutoCheckoutEvents,
          missingDailyReportEvents: i.missingDailyReportEvents,
          propertyBookingContributions: i.propertyBookingContributions,
          manualAdjustmentsTotal: i.manualAdjustmentsTotal,
          manualAdjustmentsCount: i.manualAdjustmentsCount,
        },
        zone:
          score >= 86
            ? 'EXCELLENT'
            : score >= 66
              ? 'SAFE'
              : score >= 41
                ? 'SATISFACTORY'
                : 'DANGER',
      };
    });

    teamScores.sort((a, b) => b.score - a.score);
    return res.status(200).json({ team: teamScores, total: teamScores.length });
  } catch (error: any) {
    logger.error('Team performance error:', error);
    return res.status(500).json({ error: 'Failed to fetch team performance' });
  }
});

router.get(
  '/telecaller-metrics',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { telecallerId, startDate, endDate } = req.query;
      // IST: the 1st of this month 00:00 by default; a date-only end covers that whole day.
      const { start, end } = parseDateRange(startDate, endDate);

      const tId = telecallerId ? parseInt(telecallerId as string, 10) : undefined;

      if (
        tId !== undefined &&
        (Number.isNaN(tId) || !(await canViewEmployeeMetrics(req.user!, tId)))
      ) {
        return res
          .status(403)
          .json({ error: 'You can only view your own or your team’s metrics.' });
      }

      const { PerformanceTrackingService } =
        await import('../services/performanceTracking.service');
      const metrics = await PerformanceTrackingService.getTelecallerMetrics(
        req.user!,
        start,
        end,
        tId,
      );

      return res.status(200).json({ metrics });
    } catch (error) {
      logger.error('Fetch telecaller metrics error:', error);
      return res.status(500).json({ error: 'Failed to fetch telecaller metrics' });
    }
  },
);

router.get('/pm-metrics', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { pmId, startDate, endDate } = req.query;
    const { start, end } = parseDateRange(startDate, endDate);

    const pId = pmId ? parseInt(pmId as string, 10) : undefined;

    if (
      pId !== undefined &&
      (Number.isNaN(pId) || !(await canViewEmployeeMetrics(req.user!, pId)))
    ) {
      return res.status(403).json({ error: 'You can only view your own or your team’s metrics.' });
    }

    const { PerformanceTrackingService } = await import('../services/performanceTracking.service');
    const metrics = await PerformanceTrackingService.getPmMetrics(req.user!, start, end, pId);

    return res.status(200).json({ metrics });
  } catch (error) {
    logger.error('Fetch pm metrics error:', error);
    return res.status(500).json({ error: 'Failed to fetch pm metrics' });
  }
});

// --- Achievements: a monthly scoreboard by role group (services/achievements.ts) ---
// ?period=this_week|this_month|last_month|this_quarter|all (default this_month).
// ?employeeId=<id> returns that one person's row, if the viewer may see them.
router.get('/achievements', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const board = await buildAchievements(
      req.user!,
      typeof req.query.period === 'string' ? req.query.period : undefined,
    );
    const one = req.query.employeeId;
    if (one && one !== 'ALL') {
      const row = board.leaderboard.find((r) => r.id === Number(one));
      if (!row) return res.status(404).json({ error: 'Employee not found' });
      return res.status(200).json({ ...row, employeeId: row.id, period: board.period });
    }
    return res.status(200).json(board);
  } catch (error) {
    logger.error('Achievements fetch error:', error);
    return res.status(500).json({ error: 'Failed to fetch achievements' });
  }
});

export default router;
