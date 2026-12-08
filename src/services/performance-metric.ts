/**
 * performance-metric.ts — Pure performance score calculation.
 *
 * Centralizes the base-50.0 event-aggregated performance score used by the
 * /performance routes. Follows the repository's pure-calculation pattern
 * (see task-sla.status.ts): no HTTP, no Express, no DB writes, deterministic,
 * and unit-testable.
 *
 * NOTES ON THE EXISTING FORMULAS:
 *  - /performance/my-score and /performance/team share the FULL formula
 *    (calculatePerformanceScore below).
 *  - § Phase 4: attendance scoring is no longer a flat presentCount * weight —
 *    see PerformanceScoreInputs.attendanceBoost and utils/time.ts's
 *    calculateAttendancePoints() for the time-of-day gradient this replaced.
 *  - The ranked leaderboard view is served by GET /performance/achievements
 *    (?employeeId=ALL), which ranks by deals closed / assisted conversions /
 *    site visits executed — a different, deal-outcome-based ranking, not a
 *    variant of this score formula. There is no separate
 *    calculateLeaderboardScore function; an earlier design called for one,
 *    but it was superseded by the achievements-based ranking.
 */

export const PERFORMANCE_BASE_SCORE = 50.0;

export const PERFORMANCE_WEIGHTS = {
  completedTaskBoost: 2.0,
  dailyReportBoost: 0.5,
  propertyBookingBoost: 10.0,
  targetExceededBoost: 0.5,
  latePenalty: 1.0,
  halfDayPenalty: 1.0,
  belowTargetPenalty: 1.0,
  overduePenalty: 1.0,
  uninformedAbsentPenalty: 2.0,
  // Marked absent on a working day (checked in after 2 PM): the same as not coming.
  veryLatePenalty: 2.0,
  // Both written by jobs/tasks.ts's dailyAttendanceRollupJob at IST midnight.
  midnightAutoCheckoutPenalty: 1.0,
  missingDailyReportPenalty: 1.0,
  completedAllWorkBoost: 1.0,
  // Target results (owner, 2026-11-21): a day +/-1, a week +/-3, a month +/-5.
  dayTargetPoints: 1.0,
  weekTargetPoints: 3.0,
  monthTargetPoints: 5.0,
} as const;

export interface PerformanceScoreInputs {
  completedTasks: number;
  overdueTasks: number;
  dailyReports: number;
  belowTargetEvents: number;
  targetExceededEvents: number;
  uninformedAbsentEvents: number;
  midnightAutoCheckoutEvents: number;
  missingDailyReportEvents: number;
  completedAllWorkEvents: number;
  /** Target results for finished days, weeks and months (written by the night job). */
  dayTargetsMet?: number;
  dayTargetsMissed?: number;
  weekTargetsMet?: number;
  weekTargetsMissed?: number;
  monthTargetsMet?: number;
  monthTargetsMissed?: number;
  propertyBookingContributions: number;
  presentCount: number;
  // § Phase 4: pre-summed points across the month's attendance logs, from
  // utils/time.ts's calculateAttendancePoints() per log — replaced the old
  // flat `presentCount * presentBoost` weight since a PRESENT check-in can
  // now earn 1.0/0.5/0.0 depending on time-of-day, and approved-late/
  // approved-half-day now correctly earn 0 instead of the old +0.5.
  attendanceBoost: number;
  lateCount: number;
  halfDayCount: number;
  veryLateCount?: number;
  manualAdjustmentsTotal: number;
  manualAdjustmentsCount: number;
}

export interface PerformanceScoreBreakdown {
  baseScore: number;
  completedTasks: number;
  taskBoost: number;
  dailyReports: number;
  reportBoost: number;
  presentCount: number;
  presentBoost: number;
  propertyBookingContributions: number;
  propertyBookingBoost: number;
  lateCount: number;
  latePenalty: number;
  halfDayCount: number;
  halfDayPenalty: number;
  veryLateCount: number;
  veryLatePenalty: number;
  manualAdjustmentsTotal: number;
  manualAdjustmentsCount: number;
  belowTargetEvents: number;
  belowTargetPenalty: number;
  targetExceededEvents: number;
  targetExceededBoost: number;
  overdueTasks: number;
  overduePenalty: number;
  uninformedAbsentEvents: number;
  uninformedAbsentPenalty: number;
  midnightAutoCheckoutEvents: number;
  midnightAutoCheckoutPenalty: number;
  missingDailyReportEvents: number;
  missingDailyReportPenalty: number;
  completedAllWorkEvents: number;
  completedAllWorkBoost: number;
  /** Points from finished days, weeks and months whose targets were reached. */
  periodTargetBoost: number;
  /** Points lost for finished days, weeks and months whose targets were missed. */
  periodTargetPenalty: number;
  dayTargetsMet: number;
  dayTargetsMissed: number;
  weekTargetsMet: number;
  weekTargetsMissed: number;
  monthTargetsMet: number;
  monthTargetsMissed: number;
}

export interface PerformanceScoreResult {
  score: number;
  breakdown: PerformanceScoreBreakdown;
}

const ZERO_BREAKDOWN: PerformanceScoreBreakdown = {
  baseScore: PERFORMANCE_BASE_SCORE,
  completedTasks: 0,
  taskBoost: 0,
  dailyReports: 0,
  reportBoost: 0,
  presentCount: 0,
  presentBoost: 0,
  propertyBookingContributions: 0,
  propertyBookingBoost: 0,
  lateCount: 0,
  latePenalty: 0,
  halfDayCount: 0,
  halfDayPenalty: 0,
  veryLateCount: 0,
  veryLatePenalty: 0,
  manualAdjustmentsTotal: 0,
  manualAdjustmentsCount: 0,
  belowTargetEvents: 0,
  belowTargetPenalty: 0,
  targetExceededEvents: 0,
  targetExceededBoost: 0,
  overdueTasks: 0,
  overduePenalty: 0,
  uninformedAbsentEvents: 0,
  uninformedAbsentPenalty: 0,
  midnightAutoCheckoutEvents: 0,
  midnightAutoCheckoutPenalty: 0,
  missingDailyReportEvents: 0,
  missingDailyReportPenalty: 0,
  completedAllWorkEvents: 0,
  completedAllWorkBoost: 0,
  periodTargetBoost: 0,
  periodTargetPenalty: 0,
  dayTargetsMet: 0,
  dayTargetsMissed: 0,
  weekTargetsMet: 0,
  weekTargetsMissed: 0,
  monthTargetsMet: 0,
  monthTargetsMissed: 0,
};

/** Round a raw score to one decimal place and keep it between 0 and 100. */
export function roundPerformanceScore(rawScore: number): number {
  return Math.min(100, Math.max(0, Math.round(rawScore * 10) / 10));
}

/**
 * Full performance score — shared by /performance/my-score and /performance/team.
 * Pure: does not mutate the input and performs no database access.
 */
export function calculatePerformanceScore(inputs: PerformanceScoreInputs): PerformanceScoreResult {
  const breakdown: PerformanceScoreBreakdown = {
    ...ZERO_BREAKDOWN,
    completedTasks: inputs.completedTasks,
    taskBoost: inputs.completedTasks * PERFORMANCE_WEIGHTS.completedTaskBoost,
    dailyReports: inputs.dailyReports,
    reportBoost: inputs.dailyReports * PERFORMANCE_WEIGHTS.dailyReportBoost,
    presentCount: inputs.presentCount,
    presentBoost: inputs.attendanceBoost,
    propertyBookingContributions: inputs.propertyBookingContributions,
    propertyBookingBoost:
      inputs.propertyBookingContributions * PERFORMANCE_WEIGHTS.propertyBookingBoost,
    lateCount: inputs.lateCount,
    latePenalty: inputs.lateCount * PERFORMANCE_WEIGHTS.latePenalty,
    halfDayCount: inputs.halfDayCount,
    halfDayPenalty: inputs.halfDayCount * PERFORMANCE_WEIGHTS.halfDayPenalty,
    veryLateCount: inputs.veryLateCount ?? 0,
    veryLatePenalty: (inputs.veryLateCount ?? 0) * PERFORMANCE_WEIGHTS.veryLatePenalty,
    manualAdjustmentsTotal: inputs.manualAdjustmentsTotal,
    manualAdjustmentsCount: inputs.manualAdjustmentsCount,
    belowTargetEvents: inputs.belowTargetEvents,
    belowTargetPenalty: inputs.belowTargetEvents * PERFORMANCE_WEIGHTS.belowTargetPenalty,
    targetExceededEvents: inputs.targetExceededEvents,
    targetExceededBoost: inputs.targetExceededEvents * PERFORMANCE_WEIGHTS.targetExceededBoost,
    overdueTasks: inputs.overdueTasks,
    overduePenalty: inputs.overdueTasks * PERFORMANCE_WEIGHTS.overduePenalty,
    uninformedAbsentEvents: inputs.uninformedAbsentEvents,
    uninformedAbsentPenalty:
      inputs.uninformedAbsentEvents * PERFORMANCE_WEIGHTS.uninformedAbsentPenalty,
    midnightAutoCheckoutEvents: inputs.midnightAutoCheckoutEvents,
    midnightAutoCheckoutPenalty:
      inputs.midnightAutoCheckoutEvents * PERFORMANCE_WEIGHTS.midnightAutoCheckoutPenalty,
    missingDailyReportEvents: inputs.missingDailyReportEvents,
    missingDailyReportPenalty:
      inputs.missingDailyReportEvents * PERFORMANCE_WEIGHTS.missingDailyReportPenalty,
    completedAllWorkEvents: inputs.completedAllWorkEvents,
    completedAllWorkBoost:
      inputs.completedAllWorkEvents * PERFORMANCE_WEIGHTS.completedAllWorkBoost,
    periodTargetBoost:
      (inputs.dayTargetsMet ?? 0) * PERFORMANCE_WEIGHTS.dayTargetPoints +
      (inputs.weekTargetsMet ?? 0) * PERFORMANCE_WEIGHTS.weekTargetPoints +
      (inputs.monthTargetsMet ?? 0) * PERFORMANCE_WEIGHTS.monthTargetPoints,
    periodTargetPenalty:
      (inputs.dayTargetsMissed ?? 0) * PERFORMANCE_WEIGHTS.dayTargetPoints +
      (inputs.weekTargetsMissed ?? 0) * PERFORMANCE_WEIGHTS.weekTargetPoints +
      (inputs.monthTargetsMissed ?? 0) * PERFORMANCE_WEIGHTS.monthTargetPoints,
    dayTargetsMet: inputs.dayTargetsMet ?? 0,
    dayTargetsMissed: inputs.dayTargetsMissed ?? 0,
    weekTargetsMet: inputs.weekTargetsMet ?? 0,
    weekTargetsMissed: inputs.weekTargetsMissed ?? 0,
    monthTargetsMet: inputs.monthTargetsMet ?? 0,
    monthTargetsMissed: inputs.monthTargetsMissed ?? 0,
  };

  const totalBoosts =
    breakdown.taskBoost +
    breakdown.reportBoost +
    breakdown.presentBoost +
    breakdown.propertyBookingBoost +
    breakdown.targetExceededBoost +
    breakdown.completedAllWorkBoost +
    breakdown.periodTargetBoost;
  const totalPenalties =
    breakdown.latePenalty +
    breakdown.halfDayPenalty +
    breakdown.veryLatePenalty +
    breakdown.belowTargetPenalty +
    breakdown.overduePenalty +
    breakdown.uninformedAbsentPenalty +
    breakdown.midnightAutoCheckoutPenalty +
    breakdown.missingDailyReportPenalty +
    breakdown.periodTargetPenalty;

  const rawScore =
    PERFORMANCE_BASE_SCORE + totalBoosts - totalPenalties + breakdown.manualAdjustmentsTotal;

  return {
    score: roundPerformanceScore(rawScore),
    breakdown,
  };
}
