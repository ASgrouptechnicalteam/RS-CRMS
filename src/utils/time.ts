import { AttendanceStatus, AttendanceStatusType } from '../shared';

export interface ISTTimeComponents {
  hours: number;
  minutes: number;
  timeString: string;
  dateString: string;
}

/**
 * Converts a JS Date to IST (Asia/Kolkata) time components.
 */
export const getISTComponents = (date: Date = new Date()): ISTTimeComponents => {
  const istFormatter = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const parts = istFormatter.formatToParts(date);
  let hours = 0;
  let minutes = 0;
  let year = '';
  let month = '';
  let day = '';

  for (const part of parts) {
    if (part.type === 'hour') hours = parseInt(part.value, 10);
    if (part.type === 'minute') minutes = parseInt(part.value, 10);
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
  }

  const timeString = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
  const dateString = `${year}-${month}-${day}`;

  return { hours, minutes, timeString, dateString };
};

/**
 * Timezone-independent day-of-week for an IST calendar date string
 * ("YYYY-MM-DD" from getISTComponents().dateString). 0 = Sunday ... 6 = Saturday.
 *
 * DO NOT compute this via `new Date(dateString + 'T00:00:00+05:30').getDay()` —
 * .getDay() reads the day-of-week using the server PROCESS's own local
 * timezone, not the +05:30 you just encoded into the string. On any server
 * not running in Asia/Kolkata (e.g. a UTC-hosted production box), IST
 * midnight is always 18:30 the *previous* UTC day, so .getDay() permanently
 * returns yesterday's weekday instead of today's — every Sunday is missed
 * and every Monday is wrongly flagged as Sunday. Date.UTC(...).getUTCDay()
 * is immune to this because UTC accessors never consult local timezone.
 */
export const getISTDayOfWeek = (dateString: string): number => {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
};

/**
 * Canonical UTC-midnight Date for a "YYYY-MM-DD" calendar date, matching how
 * CompanyHoliday.date is actually stored on creation (routes/attendance/
 * holidays-calendar.ts's POST /holidays: `new Date(`${date}T00:00:00Z`)`).
 * Building the lookup value with a +05:30 offset instead (as qr.ts used to)
 * produces a different instant than what's stored, so an exact `date: value`
 * match against a real holiday row silently never hits.
 */
export const toHolidayDateKey = (dateString: string): Date => new Date(`${dateString}T00:00:00Z`);

/**
 * IST-midnight instant for a "YYYY-MM-DD" calendar date, for use as a
 * Prisma `lt`/`gte` boundary (e.g. "any AttendanceLog still open as of
 * today's IST midnight"). Distinct from toHolidayDateKey, which is
 * UTC-midnight (matching how CompanyHoliday.date is stored) -- this one is
 * IST-midnight, matching real-world "the day rolled over" semantics. Safe
 * for the same reason as getISTMonthRange: used only as a boundary value,
 * never read back with a local (non-UTC) accessor.
 */
export const getISTMidnightInstant = (dateString: string): Date =>
  new Date(`${dateString}T00:00:00+05:30`);

/** Today's IST calendar date as UTC midnight -- the key date-only fields are stored as. */
export const todayKeyIST = (): Date => toHolidayDateKey(getISTComponents().dateString);

/**
 * True once an employee's last working day is over (from 00:00 IST the next
 * day). last_working_day is a date-only field stored as UTC midnight.
 */
export const lastWorkingDayPassed = (lastWorkingDay: Date | null | undefined): boolean =>
  !!lastWorkingDay && lastWorkingDay < todayKeyIST();

/**
 * IST-safe [startOfMonth, endOfMonth] instants for a given IST calendar year
 * and month (1-12), for use as Prisma `gte`/`lte` DateTime range bounds.
 *
 * DO NOT build these via `new Date(year, month - 1, 1)` — that constructor
 * interprets year/month/day in the server PROCESS's own local timezone, not
 * IST. On a UTC-hosted server this shifts both boundaries by 5.5 hours,
 * silently excluding/including events near every month's edges (found in
 * routes/performance.ts's my-score/team/leaderboard queries, 2026-09-07).
 * Built here via explicit +05:30 offsets used only as boundary instants —
 * never read back with a local (non-UTC) accessor — so this is safe
 * regardless of the server's own timezone.
 */
/**
 * The first instant (IST midnight) of the month after year/month (1-12).
 * Use as an exclusive month end. DO NOT use `setMonth(+1)` on an IST
 * instant: it runs on the server's own clock, so on a UTC server the month
 * starting on the 1st IST (the last day of the previous month in UTC) moved
 * by "one month" lands on the 30th -- the calendar lost the 31st and showed
 * everyone absent on it (2026-10-31).
 */
export const getISTNextMonthStart = (year: number, month: number): Date => {
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return new Date(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+05:30`);
};

export const getISTMonthRange = (
  year: number,
  month: number,
): { startOfMonth: Date; endOfMonth: Date } => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const startOfMonth = new Date(`${year}-${pad(month)}-01T00:00:00+05:30`);
  const nextMonthStart = new Date(`${nextYear}-${pad(nextMonth)}-01T00:00:00+05:30`);
  const endOfMonth = new Date(nextMonthStart.getTime() - 1);
  return { startOfMonth, endOfMonth };
};

/**
 * Office hours moved half an hour later on 1 December 2026 (owner, 2026-11-30). Earlier days keep
 * the old times, so their marks and scores stay the same when they are worked out again.
 */
export const LATER_OFFICE_HOURS_FROM = new Date('2026-12-01T00:00:00+05:30');

/**
 * From 3 December 2026 there is no "late" mark: a check-in after the on-time line is a half day
 * (owner, 2026-12-02). Earlier days keep their marks, so nothing already recorded changes.
 */
export const NO_LATE_MARK_FROM = new Date('2026-12-03T00:00:00+05:30');

/** Owner, 2026-12-07: late finishing keeps its penalty and a 2 PM check-in costs 2 points. */
export const SCORE_RULES_FROM = new Date('2026-12-01T00:00:00+05:30');

/** The morning times of that day, in minutes after IST midnight. */
export const morningTimes = (day: Date) => {
  const later = day >= LATER_OFFICE_HOURS_FROM ? 30 : 0;
  return {
    /** A check-in before this earns +1.0. */
    fullBonusBefore: 10 * 60 + later,
    /** A check-in before this earns +0.5. */
    halfBonusBefore: 10 * 60 + 15 + later,
    /** The last minute that still counts as on time. */
    onTimeUntil: 10 * 60 + 30 + later,
  };
};

/**
 * Calculates Attendance Status according to RRH Business Rules (IST):
 * 1. FULL_TIME: <= 11:00 AM IST (10:30 before 1 December 2026) -> PRESENT; after that up to
 *    11:30 -> APPROVED_LATE with an approved late-arrival request, else HALF_DAY from 3 December
 *    2026 (LATE before that);
 *    11:31 AM - 1:59 PM -> HALF_DAY or APPROVED_HALF_DAY; >= 2:00 PM -> ABSENT
 *    (or APPROVED_HALF_DAY if an approved late/half-day proposal already
 *    covers the day — an approval shouldn't flip to ABSENT just because the
 *    actual arrival landed a little later than planned). Before this cutoff
 *    was added, ANY check-in after 11:30 AM was scored identically as
 *    HALF_DAY no matter how late — a 1pm and a 6pm arrival counted the same.
 * 2. PART_TIME / CONTRACT / INTERN: no late/early/half-day penalties — status is
 *    always PRESENT and attendance is tracked via working_duration_minutes (check-in/out).
 */
export const calculateAttendanceStatus = (
  checkInDate: Date = new Date(),
  hasApprovedProposal: boolean = false,
  employmentType: string = 'FULL_TIME',
  firstHalfLeave: boolean = false,
): AttendanceStatusType => {
  // PART_TIME / CONTRACT / INTERN — no penalty marks, duration tracked via check-in/out
  if (
    employmentType === 'PART_TIME' ||
    employmentType === 'CONTRACT' ||
    employmentType === 'INTERN'
  ) {
    return AttendanceStatus.PRESENT;
  }

  // FULL_TIME — existing cutoff-based marks
  const { hours, minutes } = getISTComponents(checkInDate);
  const totalMinutes = hours * 60 + minutes;

  const cutoff1130 = 11 * 60 + 30; // 690 minutes

  if (totalMinutes <= morningTimes(checkInDate).onTimeUntil) {
    return AttendanceStatus.PRESENT;
  }

  // Approved first-half leave: coming in by 2 PM costs nothing, after that it is a half day.
  if (firstHalfLeave) {
    return totalMinutes <= 14 * 60 ? AttendanceStatus.APPROVED_HALF_DAY : AttendanceStatus.HALF_DAY;
  }

  if (totalMinutes <= cutoff1130) {
    if (hasApprovedProposal) return AttendanceStatus.APPROVED_LATE;
    // No late marks from 3 December: the same minutes are a half day.
    if (checkInDate >= NO_LATE_MARK_FROM) return AttendanceStatus.HALF_DAY;
    return AttendanceStatus.LATE;
  }

  const cutoff1400 = 14 * 60; // 2:00 PM IST — beyond this, a check-in no longer counts as a half-day
  if (totalMinutes < cutoff1400) {
    return hasApprovedProposal ? AttendanceStatus.APPROVED_HALF_DAY : AttendanceStatus.HALF_DAY;
  }

  // 2:00 PM or later — too late to count as any real attendance for the day,
  // unless an approved proposal already covers it.
  return hasApprovedProposal ? AttendanceStatus.APPROVED_HALF_DAY : AttendanceStatus.ABSENT;
};

/**
 * § Phase 4 — the date the finer-grained morning scoring below takes effect.
 * "Forward only" per the requester: a check-in before this date keeps
 * scoring under the old flat +0.5-for-any-PRESENT rule (see
 * calculateAttendancePoints below) even when a past month's score is
 * recomputed live today, so a day someone already saw scored doesn't
 * silently change. Do not backdate this constant.
 */
export const PERFORMANCE_TIER_CUTOVER = new Date('2026-09-10T00:00:00+05:30');

/**
 * § Phase 4 — points earned/lost for one attendance log, centralizing what
 * used to be re-implemented independently at every call site (/my-score,
 * /history, /team, analytics.service.ts's teamPerformance). Replaces the old
 * flat "any PRESENT check-in earns +0.5" rule with a same-window gradient,
 * per the requester's exact spec:
 *   - before 10:30 AM IST             -> +1.0
 *   - 10:30–10:45 AM IST              -> +0.5
 *   - 10:45 AM up to the 11:00 cutoff -> 0.0
 *     (each 30 minutes earlier before 1 December 2026, see morningTimes)
 *   - LATE / HALF_DAY                 -> unchanged (-1.0 each)
 *   - APPROVED_LATE / APPROVED_HALF_DAY -> 0.0 (an approval means "not
 *     penalized", not "still earns the on-time bonus" — this corrects a real
 *     bug where an approved-late check-in previously scored identically to
 *     on-time, +0.5)
 * Leave is untouched here by design — an approved LEAVE proposal never
 * creates an AttendanceLog row at all, so it was already neutral before this
 * change and needs no special-casing.
 */
export const calculateAttendancePoints = (
  status: AttendanceStatusType,
  checkInDate: Date | null,
  employmentType: string = 'FULL_TIME',
): number => {
  if (status === AttendanceStatus.APPROVED_LATE || status === AttendanceStatus.APPROVED_HALF_DAY) {
    return 0.0;
  }
  if (status === AttendanceStatus.LATE || status === AttendanceStatus.HALF_DAY) {
    return -1.0;
  }
  // A check-in this late (2pm+, see calculateAttendanceStatus's cutoff)
  // contributes essentially nothing to the workday, so it's scored as
  // harshly as a genuine no-show (-2.0, matching UNINFORMED_ABSENT in
  // jobs/tasks.ts) rather than the lighter -1.0 half-day penalty. That job
  // only flags days with NO attendance log at all, so an employee who
  // checked in this late is correctly excluded from it — this is the one
  // and only place that penalty applies for them, not a double-count.
  if (status === AttendanceStatus.ABSENT) {
    return -2.0;
  }
  if (status !== AttendanceStatus.PRESENT) {
    return 0.0; // LEAVE / anything else — scored elsewhere, not here
  }

  // PART_TIME / CONTRACT / INTERN never get cutoff-based marks at all (see
  // calculateAttendanceStatus above) — they keep the pre-existing flat +0.5.
  // The new gradient is specifically about FULL_TIME's morning QR-scan cutoff.
  if (employmentType !== 'FULL_TIME' || !checkInDate || checkInDate < PERFORMANCE_TIER_CUTOVER) {
    return 0.5;
  }

  const { hours, minutes } = getISTComponents(checkInDate);
  const totalMinutes = hours * 60 + minutes;
  const { fullBonusBefore, halfBonusBefore } = morningTimes(checkInDate);

  if (totalMinutes < fullBonusBefore) return 1.0;
  if (totalMinutes < halfBonusBefore) return 0.5;
  return 0.0; // up to the PRESENT cutoff
};
