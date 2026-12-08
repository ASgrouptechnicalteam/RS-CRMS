import { logger } from '../utils/logger';
import { contactCallCount } from '../services/contactCalls';
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { notifyEmployee } from '../utils/notifyEmployee';
import { tellMissedCheckOut } from '../services/attendanceNotice';
import { dayInfoMany, creditCompOffIfEarned, ATTENDANCE_CLAIM } from '../services/workCalendar';
import { Roles } from '../shared';
import { HOLD_UNTIL_DECIDED_MS } from '../services/booking.service';
import {
  getISTComponents,
  getISTMidnightInstant,
  getISTDayOfWeek,
  toHolidayDateKey,
} from '../utils/time';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';

const execFileAsync = promisify(execFile);
// Mock state for idempotency testing
const jobState: Record<string, boolean> = {};

// Statuses where a lead is "done" one way or another — neither job below
// should nag about a lead that's already dropped, booked, or in the
// negotiation/booking tail end (spec: only active, still-being-worked leads
// count for follow-up/staleness).
const LEAD_INACTIVE_TERMINAL_STATUSES = ['DROPPED', 'BOOKED', 'NEGOTIATION', 'BOOKING_INITIATED'];

/**
 * "Last activity" for a lead: the most recent LeadActivity row, or the
 * lead's own created_at if it has never had one (a fresh, untouched lead).
 * Deliberately NOT Lead.last_contacted_at — that field only updates on a
 * status transition, so a telecaller adding notes/sending a WhatsApp
 * proposal/logging interest without also changing status would otherwise
 * look neglected when they're actually working the lead.
 */
async function leadsInactiveSince(
  cutoff: Date,
): Promise<
  { id: number; lead_code: string; customer_name: string; assigned_to_id: number | null }[]
> {
  const candidates = await prisma.lead.findMany({
    where: {
      status: { notIn: LEAD_INACTIVE_TERMINAL_STATUSES },
      assigned_to_id: { not: null },
      referred_to_cp_id: null, // with a partner: not our caller's to chase
      referred_to_associate_id: null, // nor with an associate
    },
    select: {
      id: true,
      lead_code: true,
      customer_name: true,
      assigned_to_id: true,
      created_at: true,
      activities: { orderBy: { created_at: 'desc' }, take: 1, select: { created_at: true } },
    },
  });

  return candidates
    .filter((lead) => {
      const lastActivity = lead.activities[0]?.created_at ?? lead.created_at;
      return lastActivity < cutoff;
    })
    .map(({ id, lead_code, customer_name, assigned_to_id }) => ({
      id,
      lead_code,
      customer_name,
      assigned_to_id,
    }));
}

// Up to `max` leads named in a summary: "Ravi (RRH-LD-1), Sita (RRH-LD-2) and 40 more".
const leadList = (leads: { customer_name: string; lead_code: string }[], max = 5): string => {
  const named = leads.slice(0, max).map((l) => `${l.customer_name} (${l.lead_code})`);
  const more = leads.length - named.length;
  return more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', ');
};

// 1. Lead follow-up reminders -- active leads with no logged activity in 2+
// days. Runs daily, so a lead that stays neglected is nudged again the next
// day. ONE summary per person: one notification per lead sent a telecaller
// 2,409 notifications in a day (production, 2 Nov).
export const leadFollowUpJob = async () => {
  logger.info('Executing Lead Follow-Up Reminders...');
  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const staleLeads = await leadsInactiveSince(cutoff);
  // Someone who has left reads nothing: their leads are flagged to the
  // manager by the stale-lead job instead.
  const activeOwners = new Set(
    (
      await prisma.employee.findMany({
        where: {
          id: { in: [...new Set(staleLeads.map((l) => l.assigned_to_id!).filter(Boolean))] },
          status: 'ACTIVE',
        },
        select: { id: true },
      })
    ).map((e) => e.id),
  );

  const byOwner = new Map<number, typeof staleLeads>();
  for (const lead of staleLeads) {
    if (!lead.assigned_to_id || !activeOwners.has(lead.assigned_to_id)) continue;
    byOwner.set(lead.assigned_to_id, [...(byOwner.get(lead.assigned_to_id) || []), lead]);
  }
  for (const [ownerId, leads] of byOwner) {
    await notifyEmployee(ownerId, {
      type: 'LEAD_FOLLOW_UP_REMINDER',
      title: 'Follow-up needed',
      message:
        leads.length === 1
          ? `${leadList(leads)} has had no activity in 2+ days -- give them a call.`
          : `${leads.length} of your leads have had no activity in 2+ days: ${leadList(leads)}.`,
      link: leads.length === 1 ? `/leads/${leads[0].id}` : '/leads',
    });
  }
  logger.info(
    `Sent follow-up reminders to ${byOwner.size} people for ${[...byOwner.values()].reduce((n, l) => n + l.length, 0)} lead(s).`,
  );
};

// 2. Stale lead flagging -- active leads with no logged activity in 5+ days
// are escalated to the owner's reporting manager (or the company's MD when
// there is none) for review or pool recovery. Each lead is flagged once per
// ~5-day stretch of neglect (LEAD_STALE_FLAGGED audit row per lead), but the
// manager gets ONE summary per run, grouped by owner: one notification per
// lead sent the MD 3,629 in three hours (production, 2 Nov). Lookups are
// batched -- the per-lead queries took three hours for that run.
export const staleLeadFlaggingJob = async () => {
  logger.info('Executing Stale Lead Flagging...');
  const cutoff = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  const staleLeads = (await leadsInactiveSince(cutoff)).filter((l) => l.assigned_to_id);
  if (staleLeads.length === 0) return;

  const already = new Set(
    (
      await prisma.auditEvent.findMany({
        where: {
          entity_type: 'LEAD',
          entity_id: { in: staleLeads.map((l) => l.id) },
          action: 'LEAD_STALE_FLAGGED',
          created_at: { gte: cutoff },
        },
        select: { entity_id: true },
      })
    ).map((a) => a.entity_id),
  );
  const toFlag = staleLeads.filter((l) => !already.has(l.id));
  if (toFlag.length === 0) return;

  const owners = new Map(
    (
      await prisma.employee.findMany({
        where: { id: { in: [...new Set(toFlag.map((l) => l.assigned_to_id!))] } },
        select: {
          id: true,
          full_name: true,
          employee_code: true,
          reporting_manager_id: true,
          company_id: true,
          status: true,
        },
      })
    ).map((e) => [e.id, e]),
  );
  const mdOfCompany = new Map<number, number | null>();
  const mdFor = async (companyId: number) => {
    if (!mdOfCompany.has(companyId)) {
      const md = await prisma.employee.findFirst({
        where: {
          company_id: companyId,
          status: 'ACTIVE',
          roles: { some: { role: { name: Roles.MD } } },
        },
        select: { id: true },
      });
      mdOfCompany.set(companyId, md?.id ?? null);
    }
    return mdOfCompany.get(companyId)!;
  };

  // recipient -> owner -> leads
  const digest = new Map<number, Map<number, typeof toFlag>>();
  const flagged: { lead: (typeof toFlag)[number]; toManager: boolean }[] = [];
  for (const lead of toFlag) {
    const owner = owners.get(lead.assigned_to_id!);
    if (!owner) continue;
    const recipientId = owner.reporting_manager_id ?? (await mdFor(owner.company_id));
    if (!recipientId) {
      logger.warn(`[Jobs] Lead ${lead.lead_code}: no reporting manager or MD to escalate to.`);
      continue;
    }
    const byOwner = digest.get(recipientId) || new Map();
    byOwner.set(owner.id, [...(byOwner.get(owner.id) || []), lead]);
    digest.set(recipientId, byOwner);
    flagged.push({ lead, toManager: recipientId === owner.reporting_manager_id });
  }

  if (flagged.length) {
    await prisma.auditEvent.createMany({
      data: flagged.map(({ lead, toManager }) => ({
        actor_id: lead.assigned_to_id!,
        action: 'LEAD_STALE_FLAGGED',
        entity_type: 'LEAD',
        entity_id: lead.id,
        reason: `No activity for 5+ days; escalated to ${toManager ? 'reporting manager' : 'MD'}.`,
      })),
    });
  }

  for (const [recipientId, byOwner] of digest) {
    const total = [...byOwner.values()].reduce((n, l) => n + l.length, 0);
    const lines = [...byOwner.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([ownerId, leads]) => {
        const owner = owners.get(ownerId)!;
        const name = owner.full_name || owner.employee_code;
        return owner.status === 'ACTIVE'
          ? `${leads.length} with ${name}: ${leadList(leads, 3)}`
          : `${leads.length} still with ${name}, who has left -- hand over their leads from Employees: ${leadList(leads, 3)}`;
      });
    const anyLeaver = [...byOwner.keys()].some((id) => owners.get(id)!.status !== 'ACTIVE');
    await notifyEmployee(recipientId, {
      type: 'LEAD_STALE_FLAGGED',
      title: 'Lead going stale',
      message: `${total} lead${total === 1 ? ' has' : 's have'} had no activity in 5+ days. ${lines.join('. ')}.`,
      link: anyLeaver
        ? '/hr-hub'
        : total === 1
          ? `/leads/${[...byOwner.values()][0][0].id}`
          : '/leads',
    });
  }
  logger.info(`Flagged ${flagged.length} stale lead(s) in ${digest.size} summary notification(s).`);
};

// 3. Daily attendance rollup: force-checkout anyone still checked in as of
// midnight IST, then notify HR (falling back to MD if the company has no
// HR_MANAGER employee onboarded) with a summary. No *_notified_at escalation
// state is needed here (unlike siteVisitEscalationJob, which polls
// repeatedly) -- this runs exactly once per calendar day and only ever
// touches that day's still-open logs, so it's inherently idempotent without
// extra state: a re-run finds nothing left to close.
// `referenceDate` defaults to "now" for real cron/production use; tests pass
// a fixed instant so the Sunday-skip / day-boundary logic below is
// deterministic regardless of which real-world day the test suite runs on.
export const dailyAttendanceRollupJob = async (referenceDate: Date = new Date()) => {
  logger.info('Executing Daily Attendance Rollup...');

  // The job fires at 23:58 IST, so "today" per getISTComponents() at this
  // exact moment is technically still the day being evaluated.
  // By adding 10 minutes to the reference date, we safely push the evaluation time
  // past midnight (to 00:08). This perfectly aligns with the old logic where
  // todayIST = tomorrow and yesterday = the day that just ended.
  const effectiveReferenceDate = new Date(referenceDate.getTime() + 10 * 60 * 1000);

  const todayIST = getISTComponents(effectiveReferenceDate);
  const midnightInstant = getISTMidnightInstant(todayIST.dateString);
  // The calendar day that JUST ended -- this is what gets finalized as
  // present/absent below, now that it can no longer change.
  const yesterday = getISTComponents(new Date(midnightInstant.getTime() - 1));

  const findRecipients = async (companyId: number) => {
    const companyEmployees = await prisma.employee.findMany({
      where: { company_id: companyId, status: 'ACTIVE' },
      include: { roles: { include: { role: true } } },
    });
    const hrIds = companyEmployees
      .filter((e) => e.roles.some((r) => r.role.name === Roles.HR_MANAGER))
      .map((e) => e.id);
    const mdIds = companyEmployees
      .filter((e) => e.roles.some((r) => r.role.name === Roles.MD))
      .map((e) => e.id);
    return { recipients: hrIds.length > 0 ? hrIds : mdIds, companyEmployees };
  };

  // ---- Part 1: force-checkout anyone still checked in ----
  const openLogs = await prisma.attendanceLog.findMany({
    where: { check_out_at: null, check_in_at: { lt: midnightInstant } },
    include: {
      employee: { select: { id: true, company_id: true, full_name: true, employee_code: true } },
    },
  });

  if (openLogs.length === 0) {
    logger.info('No open check-ins to close.');
  } else {
    const byCompany = new Map<number, typeof openLogs>();
    for (const log of openLogs) {
      const companyId = log.employee.company_id;
      if (!byCompany.has(companyId)) byCompany.set(companyId, []);
      byCompany.get(companyId)!.push(log);
    }

    for (const [companyId, logs] of byCompany.entries()) {
      for (const log of logs) {
        // Close at the IST midnight ending the log's OWN check-in day, not
        // tonight's -- the same instant for a normal nightly run, but a log
        // left open for several days (missed runs) would otherwise get a
        // multi-day working duration.
        const checkInDay = getISTComponents(log.check_in_at).dateString;
        const checkOutAt = new Date(
          getISTMidnightInstant(checkInDay).getTime() + 24 * 60 * 60 * 1000,
        );
        const durationMinutes = Math.round(
          (checkOutAt.getTime() - log.check_in_at.getTime()) / 60000,
        );
        await prisma.$transaction([
          prisma.attendanceLog.update({
            where: { id: log.id },
            data: {
              check_out_at: checkOutAt,
              working_duration_minutes: Math.max(0, durationMinutes),
            },
          }),
          prisma.auditEvent.create({
            data: {
              actor_id: log.employee_id,
              action: 'ATTENDANCE_AUTO_CHECKOUT_MIDNIGHT',
              entity_type: 'ATTENDANCE_LOG',
              entity_id: log.id,
              new_value: JSON.stringify({ check_out_at: checkOutAt }),
              reason: 'Employee did not check out; auto-closed at midnight.',
            },
          }),
        ]);
        await tellMissedCheckOut(log.id);
      }

      const { recipients } = await findRecipients(companyId);
      if (recipients.length > 0) {
        const names = logs.map((l) => l.employee.full_name || l.employee.employee_code).join(', ');
        await notifyEmployee(recipients, {
          type: 'SYSTEM',
          title: `🕛 ${logs.length} employee${logs.length === 1 ? '' : 's'} auto-checked-out at midnight`,
          message: `${names} did not check out and ${logs.length === 1 ? 'was' : 'were'} automatically logged out at midnight.`,
          link: '/hr-attendance',
        });
      } else {
        logger.warn(
          `[Jobs] Company ${companyId}: no HR_MANAGER or MD employee onboarded -- ${logs.length} midnight auto-checkout(s) went unnotified.`,
        );
      }
    }

    logger.info(`Auto-checked-out ${openLogs.length} open attendance log(s).`);
  }

  // ---- Part 2: record uninformed absences for the day that just ended ----
  // Feeds performance-metric.ts's uninformedAbsentEvents input (Permissions
  // unaffected -- this is an internal audit event, not user-facing). Found
  // while verifying the performance formula: UNINFORMED_ABSENT was read in
  // 4 places (routes/performance.ts x3, analytics.service.ts x1) but never
  // written anywhere, so this penalty could never actually fire for anyone.
  // Who was expected at work is decided per person (their own weekly off, company
  // holidays, approved duty days / swaps / comp-off), not "nobody on Sundays".
  {
    const yesterdayStart = getISTMidnightInstant(yesterday.dateString);
    // Comp-off days not used within their validity lapse.
    await prisma.compOffCredit.updateMany({
      where: { status: 'AVAILABLE', expires_at: { lt: toHolidayDateKey(yesterday.dateString) } },
      data: { status: 'EXPIRED' },
    });
    const companiesWithStaff = await prisma.employee.groupBy({
      by: ['company_id'],
      where: { status: 'ACTIVE', attendance_required: true },
    });

    for (const { company_id: companyId } of companiesWithStaff) {
      const staff = await prisma.employee.findMany({
        where: { company_id: companyId, status: 'ACTIVE', attendance_required: true },
        select: {
          id: true,
          full_name: true,
          employee_code: true,
          report_required: true,
          company_id: true,
          weekly_off_day: true,
        },
      });
      const dayOf = await dayInfoMany(staff, yesterday.dateString);

      const [loggedIds, approvedLeaveIds] = await Promise.all([
        prisma.attendanceLog.findMany({
          where: {
            employee_id: { in: staff.map((s) => s.id) },
            check_in_at: { gte: yesterdayStart, lt: midnightInstant },
          },
          select: { employee_id: true },
        }),
        // Approved leave, field work or work from home: they told us, so
        // never "uninformed" absent -- even if they forgot to check in from
        // the app on a field / WFH day (production: 3 such penalties).
        prisma.attendanceProposal.findMany({
          where: {
            employee_id: { in: staff.map((s) => s.id) },
            type: { in: ['LEAVE', 'FIELD_WORK', 'WORK_FROM_HOME'] },
            status: 'APPROVED',
            target_date: { gte: yesterdayStart, lt: midnightInstant },
          },
          select: { employee_id: true },
        }),
      ]);
      const loggedSet = new Set(loggedIds.map((l) => l.employee_id));
      // Off that day (their week off, a holiday, a swap or comp-off): never absent.
      const offIds = staff.filter((s) => dayOf.get(s.id)?.offDay).map((s) => s.id);

      // Duty day worked: earns a comp-off. Duty day with no check-in but real work
      // in the CRM (10+ calls, or 2+ hours between first and last activity): a
      // "present?" request goes to the manager instead of an absence.
      const claimedIds: number[] = [];
      for (const s of staff.filter((x) => dayOf.get(x.id)?.duty)) {
        if (loggedSet.has(s.id)) {
          await creditCompOffIfEarned(s.id, yesterday.dateString);
          continue;
        }
        const acts = await prisma.leadActivity.findMany({
          where: { actor_id: s.id, created_at: { gte: yesterdayStart, lt: midnightInstant } },
          select: { activity_type: true, created_at: true },
          orderBy: { created_at: 'asc' },
        });
        const calls =
          acts.filter((a) => a.activity_type === 'CALL_LOGGED').length +
          (await contactCallCount(s.id, yesterdayStart, midnightInstant));
        const spanMin = acts.length
          ? (acts[acts.length - 1].created_at.getTime() - acts[0].created_at.getTime()) / 60000
          : 0;
        if (calls >= 10 || spanMin >= 120) {
          const already = await prisma.attendanceProposal.findFirst({
            where: {
              employee_id: s.id,
              type: ATTENDANCE_CLAIM,
              target_date: { gte: yesterdayStart, lt: midnightInstant },
            },
            select: { id: true },
          });
          if (!already) {
            await prisma.attendanceProposal.create({
              data: {
                employee_id: s.id,
                type: ATTENDANCE_CLAIM,
                target_date: yesterdayStart,
                status: 'PENDING',
                reason: `Duty day with no check-in, but worked in the CRM: ${calls} calls, ${Math.round(spanMin / 60)} h between first and last activity (${acts[0].created_at.toISOString()} - ${acts[acts.length - 1].created_at.toISOString()}).`,
              },
            });
          }
          claimedIds.push(s.id);
        }
      }

      const excusedIds = new Set([
        ...loggedIds.map((l) => l.employee_id),
        ...approvedLeaveIds.map((p) => p.employee_id),
        ...offIds,
        ...claimedIds,
      ]);

      // ---- Part 3: flag anyone who attended but never submitted a daily
      // report -- feeds performance.ts's missingDailyReportEvents input.
      // Deliberately covers everyone who logged in that day regardless of
      // employment_type (Part-Time included per the requester -- report_
      // required is the only opt-out, same flag HR already uses elsewhere).
      // Placed here, BEFORE Part 2's own `if (absentees.length === 0)
      // continue`, since that continue would otherwise skip this entirely
      // for any company where nobody happened to be an uninformed absentee
      // that day -- the common case, and exactly what silently swallowed
      // this block the first time it was placed after Part 2 instead.
      const attendedIds = staff
        .filter((s) => loggedIds.some((l) => l.employee_id === s.id) && s.report_required !== false)
        .map((s) => s.id);
      let submittedIds = new Set<number>();
      if (attendedIds.length > 0) {
        const submitted = await prisma.dailyReport.findMany({
          where: {
            employee_id: { in: attendedIds },
            submitted_at: { gte: yesterdayStart, lt: midnightInstant },
          },
          select: { employee_id: true },
        });
        submittedIds = new Set(submitted.map((r) => r.employee_id));
        let missingReport = staff.filter(
          (s) => attendedIds.includes(s.id) && !submittedIds.has(s.id),
        );

        if (missingReport.length > 0) {
          const alreadyFlagged = await prisma.auditEvent.findMany({
            where: {
              actor_id: { in: missingReport.map((m) => m.id) },
              action: 'MISSING_DAILY_REPORT',
              new_value: { contains: yesterday.dateString },
            },
            select: { actor_id: true },
          });
          const alreadyFlaggedIds = new Set(alreadyFlagged.map((a) => a.actor_id));
          missingReport = missingReport.filter((m) => !alreadyFlaggedIds.has(m.id));
        }

        if (missingReport.length > 0) {
          for (const emp of missingReport) {
            await prisma.auditEvent.create({
              data: {
                actor_id: emp.id,
                action: 'MISSING_DAILY_REPORT',
                entity_type: 'EMPLOYEE',
                entity_id: emp.id,
                new_value: JSON.stringify({ date: yesterday.dateString }),
                reason: 'Attended but did not submit a daily report for this date.',
              },
            });
          }
          const names = missingReport.map((m) => m.full_name || m.employee_code).join(', ');
          await notifyEmployee(
            missingReport.map((m) => m.id),
            {
              type: 'SYSTEM',
              title: '📋 Daily report missing',
              message: `You attended on ${yesterday.dateString} but didn't submit a daily report — this cost 1.0 performance point.`,
              link: '/daily-report',
            },
          );
          logger.info(`${names} missed submitting a daily report for ${yesterday.dateString}.`);
        }
      }

      // ---- Part 4: "cleared their desk" bonus -- submitted their report AND
      // has zero open (PENDING/IN_PROGRESS/OVERDUE) tasks left as of end of
      // day. Per the requester: "if they completed all works in their
      // account they need to get 1 pt." Operationalized as a precise,
      // checkable pair of conditions rather than something vaguer like "all
      // leads followed up," since tasks are the one work-queue every role
      // already has and can genuinely empty out.
      const reportSubmittedIds = staff
        .filter((s) => attendedIds.includes(s.id) && submittedIds.has(s.id))
        .map((s) => s.id);
      if (reportSubmittedIds.length > 0) {
        const withOpenTasks = await prisma.task.findMany({
          where: {
            assignee_id: { in: reportSubmittedIds },
            status: { in: ['PENDING', 'IN_PROGRESS', 'OVERDUE'] },
          },
          select: { assignee_id: true },
          distinct: ['assignee_id'],
        });
        const withOpenTaskIds = new Set(withOpenTasks.map((t) => t.assignee_id));
        let clearedDesk = staff.filter(
          (s) => reportSubmittedIds.includes(s.id) && !withOpenTaskIds.has(s.id),
        );

        if (clearedDesk.length > 0) {
          const alreadyAwarded = await prisma.auditEvent.findMany({
            where: {
              actor_id: { in: clearedDesk.map((c) => c.id) },
              action: 'COMPLETED_ALL_WORK',
              new_value: { contains: yesterday.dateString },
            },
            select: { actor_id: true },
          });
          const alreadyAwardedIds = new Set(alreadyAwarded.map((a) => a.actor_id));
          clearedDesk = clearedDesk.filter((c) => !alreadyAwardedIds.has(c.id));
        }

        if (clearedDesk.length > 0) {
          for (const emp of clearedDesk) {
            await prisma.auditEvent.create({
              data: {
                actor_id: emp.id,
                action: 'COMPLETED_ALL_WORK',
                entity_type: 'EMPLOYEE',
                entity_id: emp.id,
                new_value: JSON.stringify({ date: yesterday.dateString, points: 1.0 }),
                reason: 'Submitted daily report and cleared all open tasks for this date.',
              },
            });
          }
          const names = clearedDesk.map((c) => c.full_name || c.employee_code).join(', ');
          await notifyEmployee(
            clearedDesk.map((c) => c.id),
            {
              type: 'SYSTEM',
              title: '🎯 Cleared your desk!',
              message: `You submitted your daily report and had no open tasks left on ${yesterday.dateString} — +1.0 performance point.`,
              link: '/my-performance',
            },
          );
          logger.info(`${names} completed all their work on ${yesterday.dateString}.`);
        }
      }

      let absentees = staff.filter((s) => !excusedIds.has(s.id));
      if (absentees.length === 0) continue;

      // Idempotency: a re-run (manual trigger, crash recovery) must not
      // double-write this event for the same employee+date -- that would
      // double the -2.0 penalty in the performance formula.
      const alreadyRecorded = await prisma.auditEvent.findMany({
        where: {
          actor_id: { in: absentees.map((a) => a.id) },
          action: 'UNINFORMED_ABSENT',
          new_value: { contains: yesterday.dateString },
        },
        select: { actor_id: true },
      });
      const alreadyRecordedIds = new Set(alreadyRecorded.map((a) => a.actor_id));
      absentees = absentees.filter((a) => !alreadyRecordedIds.has(a.id));
      if (absentees.length === 0) continue;

      for (const absentee of absentees) {
        await prisma.auditEvent.create({
          data: {
            actor_id: absentee.id,
            action: 'UNINFORMED_ABSENT',
            entity_type: 'EMPLOYEE',
            entity_id: absentee.id,
            new_value: JSON.stringify({ date: yesterday.dateString }),
            reason: 'No attendance log and no approved leave for this date.',
          },
        });
      }

      const { recipients } = await findRecipients(companyId);
      if (recipients.length > 0) {
        const names = absentees.map((a) => a.full_name || a.employee_code).join(', ');
        await notifyEmployee(recipients, {
          type: 'SYSTEM',
          title: `⚠️ ${absentees.length} uninformed absence${absentees.length === 1 ? '' : 's'} on ${yesterday.dateString}`,
          message: `${names} had no attendance log and no approved leave for ${yesterday.dateString}.`,
          link: '/hr-attendance',
        });
      }
    }
  }

  // Completion marker for the day just finalized -- lets runMissedDailyRollup
  // tell on startup whether last night's run actually happened.
  await prisma.auditEvent.create({
    data: {
      actor_id: 0,
      action: DAILY_ROLLUP_DONE_ACTION,
      entity_type: 'JOB',
      entity_id: 0,
      new_value: JSON.stringify({ date: yesterday.dateString }),
    },
  });
};

const DAILY_ROLLUP_DONE_ACTION = 'JOB_DAILY_ATTENDANCE_ROLLUP_DONE';

/**
 * Catch-up for dailyAttendanceRollupJob, called once on server start.
 *
 * Production runs on a host that puts the process to sleep when idle, so it
 * is usually not running at 23:58 IST and the in-process cron never fires --
 * nobody was ever auto-checked-out, and an employee who forgot to check out
 * stayed "checked in" forever. The job is idempotent (every write it makes
 * is guarded against a re-run), and it always stamps check_out_at with the
 * day's IST midnight rather than "now", so running it late on the next
 * wake-up produces the same records the 23:58 run would have.
 */
export const runMissedDailyRollup = async () => {
  const now = new Date();
  const todayIST = getISTComponents(now);
  // Between 23:50 and midnight the scheduled run is imminent (and the job's
  // own +10 min offset would treat "today" as already finished) -- leave it
  // to the cron.
  if (todayIST.hours === 23 && todayIST.minutes >= 50) return;

  const yesterday = getISTComponents(
    new Date(getISTMidnightInstant(todayIST.dateString).getTime() - 1),
  );
  const alreadyDone = await prisma.auditEvent.findFirst({
    where: {
      action: DAILY_ROLLUP_DONE_ACTION,
      new_value: { contains: yesterday.dateString },
    },
    select: { id: true },
  });
  if (alreadyDone) return;

  logger.info(
    `[Jobs] Daily Attendance Rollup for ${yesterday.dateString} was missed -- catching up.`,
  );
  await dailyAttendanceRollupJob(now);
};

// 4. Expired session cleanup
export const expiredSessionCleanupJob = async () => {
  logger.info('Executing Expired Session Cleanup...');
  // Was a stub (hardcoded "Cleaned up 2 expired sessions." log, no query).
  // Deletes AuthSession rows (refresh-token records, apps/api/src/routes/
  // auth.ts) whose expires_at has passed — these no longer authenticate
  // anything (the /auth/refresh route already rejects an expired token), so
  // this is pure housekeeping. Naturally idempotent: DELETE WHERE expires_at
  // < now() matches nothing on a re-run once already cleaned.
  // Also drop used-up rows: every refresh leaves the old row behind as
  // consumed, and sign-outs leave revoked ones, so the table only ever grew
  // (6,767 rows for 15 staff on 2026-11-01). Two weeks of history is kept so
  // a reused old refresh key is still recognised (and its sign-in revoked).
  const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const result = await prisma.authSession.deleteMany({
    where: {
      OR: [
        { expires_at: { lt: new Date() } },
        { OR: [{ consumed: true }, { revoked: true }], updated_at: { lt: twoWeeksAgo } },
      ],
    },
  });
  logger.info(`Cleaned up ${result.count} expired or used session(s).`);

  // Notifications only ever grew too (15k by 2026-11-01). Read or dismissed
  // ones older than six months are no longer shown to anyone.
  const sixMonthsAgo = new Date(Date.now() - 183 * 24 * 60 * 60 * 1000);
  const old = await prisma.notification.deleteMany({
    where: {
      created_at: { lt: sixMonthsAgo },
      OR: [{ is_read: true }, { is_dismissed: true }],
    },
  });
  logger.info(`Cleaned up ${old.count} old read notification(s).`);
};

// 5. Commission calculation batch
//
// § Phase 5: STILL A STUB, DELIBERATELY. There is no commission-rate field
// anywhere in the schema, and — per the person requesting this work — it's
// not yet confirmed whether commission is even paid today (possibly
// tracked off-CRM in a spreadsheet, possibly not paid at all), and if so
// under what structure (flat %, tiered, role-based). Inventing a formula
// here would mean guessing at numbers that could end up on someone's
// paycheck. Do not implement real logic in this function until the actual
// business rule is confirmed — this stub is intentional, not forgotten.
export const commissionCalculationBatchJob = async () => {
  logger.info('Executing Commission Calculation Batch...');
  if (jobState['commissionCalc']) {
    logger.info('Idempotency check: Commissions already calculated for this period. Skipping.');
    return;
  }
  logger.info(
    'Commission calculation skipped: no confirmed commission structure yet (stub, see comment above).',
  );
  jobState['commissionCalc'] = true;
};

// 6. Backup verification
//
// § Phase 5: Hostinger's API only exposes backup endpoints for VPS hosting
// (VPS_getBackupsV1) — a MySQL database on shared/Business hosting (what
// this company is on) has no programmatic way to check "did today's backup
// actually succeed"; it's only inspectable via the hPanel UI. So this job
// doesn't (and can't) "verify Hostinger's backup" — instead it runs its own
// nightly mysqldump export that the app fully controls and can genuinely
// verify, layered on top of (not replacing) whatever Hostinger already does.
//
// IMPORTANT — this depends on the `mysqldump` binary being present in
// whatever environment this job actually runs in. It is NOT guaranteed to
// exist on every hosting platform (some Node-only runtimes have no shell
// access to database client tools at all). If it's missing, this job fails
// loudly (notifies MD/Admin) rather than silently reporting a fake success —
// confirm mysqldump is available wherever apps/api is deployed before
// relying on this as your actual backup story.
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(process.cwd(), 'backups');
const BACKUP_RETENTION_DAYS = 7;
const MIN_VALID_BACKUP_BYTES = 1024; // a real dump of a live CRM DB is always far larger than this; anything smaller means the export failed partway

function parseDatabaseUrl(url: string) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port || '3306',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, ''),
  };
}

// A failed backup is a technical problem, so it goes to the Admin and Technical
// Manager, not the MD (owner, 2026-11-22). The same failure is repeated at most once
// a week: on a host with no mysqldump (such as Render) it would otherwise fail, and
// alert, every single night.
async function notifyBackupFailure(title: string, message: string, repeatAfterDays = 7) {
  const people = await prisma.employee.findMany({
    where: {
      status: 'ACTIVE',
      roles: { some: { role: { name: { in: [Roles.ADMIN, Roles.TECHNICAL_MANAGER] } } } },
    },
    select: { id: true },
  });
  const since = new Date(Date.now() - repeatAfterDays * 24 * 60 * 60 * 1000);
  const ids: number[] = [];
  for (const person of people) {
    const recent = await prisma.notification.count({
      where: { employee_id: person.id, type: 'BACKUP_VERIFICATION', created_at: { gt: since } },
    });
    if (recent === 0) ids.push(person.id);
  }
  if (ids.length > 0) await notifyEmployee(ids, { type: 'BACKUP_VERIFICATION', title, message });
}

export const backupVerificationJob = async () => {
  logger.info('Executing Backup Verification...');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    logger.error('[Jobs] Backup verification: DATABASE_URL is not set — cannot run mysqldump.');
    return;
  }

  const { host, port, user, password, database } = parseDatabaseUrl(databaseUrl);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(BACKUP_DIR, `${database}-${timestamp}.sql`);

  try {
    // Password via env var (MYSQL_PWD), not a CLI arg — a CLI arg would be
    // visible to anyone who can list processes on the host.
    await execFileAsync(
      'mysqldump',
      [
        '--host',
        host,
        '--port',
        port,
        '--user',
        user,
        '--single-transaction',
        '--quick',
        database,
        '--result-file',
        outFile,
      ],
      { env: { ...process.env, MYSQL_PWD: password }, timeout: 5 * 60 * 1000 },
    );

    const stats = fs.statSync(outFile);
    if (stats.size < MIN_VALID_BACKUP_BYTES) {
      throw new Error(
        `Backup file is only ${stats.size} bytes — export likely failed partway through.`,
      );
    }

    logger.info(
      `Backup verified successfully: ${outFile} (${(stats.size / 1024 / 1024).toFixed(2)} MB).`,
    );

    // Retention: delete our own prior exports older than the window so this
    // doesn't grow disk usage forever. Only ever touches files this job
    // itself created (matched by the `${database}-` prefix), never anything
    // else that might live in BACKUP_DIR.
    const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(BACKUP_DIR)) {
      if (!file.startsWith(`${database}-`) || !file.endsWith('.sql')) continue;
      const filePath = path.join(BACKUP_DIR, file);
      if (fs.statSync(filePath).mtimeMs < cutoff) fs.unlinkSync(filePath);
    }
  } catch (err: any) {
    const isMissingBinary = err?.code === 'ENOENT';
    const reason = isMissingBinary
      ? 'mysqldump is not installed / not on PATH on this server, so the nightly self-check backup cannot run here. The database is backed up by Hostinger; check its backups in hPanel, or move this check to a machine that has mysqldump. This message repeats once a week.'
      : err?.message || String(err);
    logger.error(`[Jobs] Backup verification FAILED: ${reason}`);
    await notifyBackupFailure('⚠️ Nightly backup verification failed', reason).catch(() => {});
  }
};

// 7. Report generation: saves last week's / month's reports and tells each
// person theirs is ready, once, inside a window that survives a sleeping host
// (services/reports/reportJob.ts). Safe to run any number of times.
export const reportGenerationJob = async (now: Date = new Date()) => {
  const { reportReadySweep } = await import('../services/reports/reportJob');
  await reportReadySweep(now);
};

// 8. Site Visit Escalation & Notification
export const siteVisitEscalationJob = async () => {
  logger.info('Executing Site Visit Escalation...');
  const now = new Date();

  // Visits still waiting on a PM response. PENDING_ACCEPTANCE is where every
  // new booking actually sits (bookVisit auto-routes REQUESTED straight to
  // it) -- it was missing from this list, so in production no visit was ever
  // escalated. Visits whose date has already passed without a PM response
  // are included too (up to 7 days back, so ancient rows don't re-alert):
  // those are exactly the ones the MD most needs to hear about.
  const pendingVisits = await prisma.siteVisitBooking.findMany({
    where: {
      status: {
        in: [
          'REQUESTED',
          'PENDING_ACCEPTANCE',
          'REASSIGNED', // a partner declined and nobody was named instead
          'RESCHEDULE_REQUESTED',
          'PENDING_PM_RECONFIRMATION',
        ],
      },
      scheduled_date: { gt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) },
    },
    include: {
      escalation: true,
      lead: true,
      property: true,
      project: true,
      project_manager: true,
      telecaller: true,
    },
  });

  if (pendingVisits.length === 0) {
    logger.info('No pending site visits require escalation check.');
    return;
  }

  // Pre-fetch MD and Marketing Directors per company
  const directorsByCompany: Record<number, { md: number[]; marketing: number[] }> = {};

  const getDirectors = async (companyId: number) => {
    if (!directorsByCompany[companyId]) {
      const emps = await prisma.employee.findMany({
        where: { company_id: companyId },
        include: { roles: { include: { role: true } } },
      });
      const md: number[] = [];
      const marketing: number[] = [];
      for (const emp of emps) {
        const roleNames = emp.roles.map((r) => r.role.name);
        if (roleNames.includes(Roles.MD)) md.push(emp.id);
        if (roleNames.includes(Roles.MARKETING_DIRECTOR)) marketing.push(emp.id);
      }
      // Nobody holds the Marketing Director role: Admin and the Technical Manager get the early warning.
      if (marketing.length === 0) {
        for (const emp of emps) {
          const early = emp.roles.some((r) =>
            [Roles.ADMIN, Roles.TECHNICAL_MANAGER].includes(r.role.name as any),
          );
          if (early && emp.status === 'ACTIVE' && !md.includes(emp.id)) marketing.push(emp.id);
        }
      }
      directorsByCompany[companyId] = { md, marketing };
    }
    return directorsByCompany[companyId];
  };

  let escalatedCount = 0;

  for (const visit of pendingVisits) {
    const hoursUntilVisit = (visit.scheduled_date.getTime() - now.getTime()) / (1000 * 60 * 60);
    const hoursNotice =
      (visit.scheduled_date.getTime() - visit.created_at.getTime()) / (1000 * 60 * 60);

    const isOverdue = hoursUntilVisit < 0;
    // The MD is told only when a visit is overdue and still not accepted (owner, 2026-11-22).
    const needsMD = isOverdue;
    const needsMarketing = hoursUntilVisit <= 12 || hoursNotice <= 12;

    const directors = await getDirectors(visit.telecaller.company_id);

    // Ensure escalation record exists
    if (!visit.escalation) {
      await prisma.siteVisitEscalation.create({
        data: { site_visit_booking_id: visit.id },
      });
      visit.escalation = {
        id: 0,
        site_visit_booking_id: visit.id,
        marketing_director_notified_at: null,
        managing_director_notified_at: null,
      } as any;
    }

    const pmStatus = visit.project_manager
      ? `${visit.project_manager.full_name || visit.project_manager.employee_code} (Assigned)`
      : 'Unassigned';
    const locationInfo = visit.project
      ? visit.project.name
      : visit.property
        ? visit.property.title
        : 'Unknown Location';

    const notificationPayload = {
      type: 'SITE_VISIT_ESCALATED',
      title: isOverdue
        ? `OVERDUE: Site visit ${visit.booking_code} was never accepted`
        : `URGENT: Site Visit Escalation (${visit.booking_code})`,
      message: isOverdue
        ? `The visit date (${visit.scheduled_date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}) has passed and the PM never accepted it. PM: ${pmStatus}. Location: ${locationInfo}. Customer: ${visit.lead.customer_name} (${visit.lead.phone}). Please check whether the visit happened and update it.`
        : `Site Visit ${visit.booking_code} at ${locationInfo} on ${visit.scheduled_date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} needs PM response. PM Status: ${pmStatus}. Customer: ${visit.lead.customer_name} (${visit.lead.phone}).`,
      // There is no per-visit page in the web app (/site-visits/:id 404'd).
      link: '/site-visits',
    };

    // An MD told while the visit was still ahead (nobody could take it) is told again once
    // its time has passed.
    const mdTold = visit.escalation!.managing_director_notified_at;
    if (needsMD && (!mdTold || mdTold < visit.scheduled_date)) {
      // Atomic conditional update
      const updateRes = await prisma.siteVisitEscalation.updateMany({
        where: {
          site_visit_booking_id: visit.id,
          OR: [
            { managing_director_notified_at: null },
            { managing_director_notified_at: { lt: visit.scheduled_date } },
          ],
        },
        data: { managing_director_notified_at: now },
      });

      if (updateRes.count > 0 && directors.md.length > 0) {
        await notifyEmployee(directors.md, notificationPayload);
        escalatedCount++;
      }
    }

    if (needsMarketing && !visit.escalation!.marketing_director_notified_at) {
      // Atomic conditional update
      const updateRes = await prisma.siteVisitEscalation.updateMany({
        where: {
          site_visit_booking_id: visit.id,
          marketing_director_notified_at: null,
        },
        data: { marketing_director_notified_at: now },
      });

      if (updateRes.count > 0 && directors.marketing.length > 0) {
        await notifyEmployee(directors.marketing, notificationPayload);
        escalatedCount++;
      }
    }
  }

  logger.info(`Escalated ${escalatedCount} director notifications for pending site visits.`);
};

// 9. Stale Reschedule Notification (2 Days)
export const staleRescheduleSweepJob = async () => {
  logger.info('Executing Stale Reschedule Sweep...');
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

  // Find leads that have a CANCELLED site visit, haven't been contacted in 2 days, and aren't already closed
  const staleLeads = await prisma.lead.findMany({
    where: {
      status: { notIn: ['DROPPED', 'NEGOTIATION', 'BOOKING_INITIATED', 'BOOKED'] },
      last_contacted_at: { lt: twoDaysAgo },
      site_visits: {
        some: {
          status: 'CANCELLED',
          updated_at: { lt: twoDaysAgo },
        },
      },
    },
    select: { id: true, lead_code: true, customer_name: true, assigned_to_id: true },
  });

  // Asked again only after two more days: the earlier notification says when. The lead
  // itself is not touched, so "last contacted" stays the day somebody really contacted them.
  const TITLE = 'Lead Inactive After Cancellation';
  const asked = await prisma.notification.findMany({
    where: { title: TITLE, created_at: { gte: twoDaysAgo } },
    select: { entity_id: true },
  });
  const askedAbout = new Set(asked.map((n) => n.entity_id));

  let notifiedCount = 0;
  for (const lead of staleLeads) {
    if (lead.assigned_to_id && !askedAbout.has(lead.id)) {
      await notifyEmployee([lead.assigned_to_id], {
        type: 'SYSTEM_ALERT',
        title: TITLE,
        message: `Lead ${lead.lead_code} (${lead.customer_name}) has had no update for 2 days since their site visit was cancelled. Are you sure you want to drop the lead?`,
        link: `/leads/${lead.id}`,
        entity_type: 'LEAD',
        entity_id: lead.id,
      });
      notifiedCount++;
    }
  }

  logger.info(`Notified telecallers about ${notifiedCount} stale rescheduled leads.`);
};

// 10. Lead Recovery Job (Mechanism 1 Nightly Sweep)
export const leadRecoveryJob = async () => {
  logger.info('Executing nightly Lead Recovery Sweep...');
  const { matchDroppedLeadsToProperty, matchDroppedLeadsToUnit } =
    await import('../utils/matchingEngine');
  const { LeadService } = await import('../services/lead.service');

  // Fetch all LIVE properties
  const liveProperties = await prisma.property.findMany({
    where: { status: 'LIVE' },
    select: { id: true },
  });

  let recoveredCount = 0;
  for (const prop of liveProperties) {
    const matchedLeadIds = await matchDroppedLeadsToProperty(prop.id);
    if (matchedLeadIds.length > 0) {
      // triggerLeadRecoveryForProperty re-derives the same match list and
      // applies its own atomic per-lead guards, so one call per property
      // (not one per matched lead — matchedLeadIds.length was previously
      // used as a call counter, which redundantly re-ran the match query
      // that many times over).
      await LeadService.triggerLeadRecoveryForProperty(prop.id);
      recoveredCount += matchedLeadIds.length;
    }
  }

  // "Every project is a property": the same nightly sweep for AVAILABLE
  // units in VERIFIED projects (see matchDroppedLeadsToUnit).
  const availableUnits = await prisma.projectUnit.findMany({
    where: { sales_status: 'AVAILABLE', project: { verification_status: 'VERIFIED' } },
    select: { id: true },
  });

  for (const unit of availableUnits) {
    const matchedLeadIds = await matchDroppedLeadsToUnit(unit.id);
    if (matchedLeadIds.length > 0) {
      await LeadService.triggerLeadRecoveryForUnit(unit.id);
      recoveredCount += matchedLeadIds.length;
    }
  }

  logger.info(`Lead Recovery Sweep finished. Recovered ${recoveredCount} leads.`);
};

// 11. Inventory lock/hold expiry sweep.
//
// Two independent problems this closes:
//
// 1. Stale LOCKED/RESERVED items: booking.service.ts's claimAndCreate() has
//    always treated an expired lock as reclaimable, but only lazily — the
//    *next* booking attempt on that exact item is what notices. Until then,
//    the item shows as unavailable everywhere else (search, the Units tab,
//    the layout map) while actually being free. This job does that reclaim
//    proactively on a schedule instead of waiting for someone to try again.
//    A PENDING booking still sitting on an expired lock is cancelled at the
//    same time — the customer never confirmed within the hold window, so the
//    booking is stale, not stalled.
//
// 2. HOLD expiry: a manual "hold this unit for a walk-in customer" (spec
//    section 24's HOLD status, `hold_until`/`held_for_lead_id`) has nothing
//    else that ever clears it. Past its expiry, the unit reverts to AVAILABLE.
/**
 * Booking forms waiting more than 24 hours for the MD: remind the MD and
 * Admin once a day (09:00-20:00 IST), one summary each. Runs inside the
 * 15-minute sweep rather than as a daily job because the host sleeps when
 * idle and would miss a fixed time; the "already reminded in the last 20
 * hours" check keeps it to once a day.
 */
const BOOKING_REMINDER_TYPE = 'BOOKING_APPROVAL_REMINDER';
export async function remindPendingBookingApprovals(now: Date) {
  const istHour = Number(
    new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
      .format(now)
      .slice(0, 2),
  );
  if (istHour < 9 || istHour >= 20) return 0;
  const waiting = await prisma.booking.findMany({
    where: {
      form_status: 'SUBMITTED',
      status: { in: ['PENDING', 'TOKEN_RECEIVED'] },
      form_submitted_at: { lt: new Date(now.getTime() - 24 * 3600 * 1000) },
    },
    select: { booking_code: true, company_id: true, form_submitted_at: true },
    orderBy: { form_submitted_at: 'asc' },
  });
  if (waiting.length === 0) return 0;
  let sent = 0;
  const byCompany = new Map<number, typeof waiting>();
  for (const b of waiting) byCompany.set(b.company_id, [...(byCompany.get(b.company_id) || []), b]);
  for (const [companyId, list] of byCompany) {
    const people = await prisma.employee.findMany({
      where: {
        company_id: companyId,
        status: 'ACTIVE',
        roles: { some: { role: { name: { in: [Roles.MD, Roles.ADMIN] } } } },
      },
      select: { id: true },
    });
    for (const person of people) {
      const recent = await prisma.notification.count({
        where: {
          employee_id: person.id,
          type: BOOKING_REMINDER_TYPE,
          created_at: { gt: new Date(now.getTime() - 20 * 3600 * 1000) },
        },
      });
      if (recent > 0) continue;
      const oldestDays = Math.floor(
        (now.getTime() - (list[0].form_submitted_at?.getTime() || now.getTime())) / 86400000,
      );
      await notifyEmployee(person.id, {
        type: BOOKING_REMINDER_TYPE,
        title: 'Booking forms waiting for MD approval',
        message: `${list.length} booking form(s) are waiting for the MD (oldest ${oldestDays} day(s)): ${list
          .slice(0, 5)
          .map((b) => b.booking_code)
          .join(
            ', ',
          )}${list.length > 5 ? ' …' : ''}. The units stay held until the MD approves or rejects.`,
        link: '/action-center',
      });
      sent++;
    }
  }
  return sent;
}

export const inventoryLockAndHoldExpirySweepJob = async () => {
  logger.info('Executing Inventory Lock & Hold Expiry Sweep...');
  const now = new Date();

  const [expiredLockedProperties, expiredReservedUnits, expiredHeldProperties, expiredHeldUnits] =
    await Promise.all([
      prisma.property.findMany({
        where: { status: 'LOCKED', locked_until: { lt: now } },
        select: { id: true, locked_by_booking_id: true },
      }),
      prisma.projectUnit.findMany({
        where: { sales_status: 'RESERVED', locked_until: { lt: now } },
        select: { id: true, locked_by_booking_id: true },
      }),
      prisma.property.findMany({
        where: { sales_status: 'HOLD', hold_until: { lt: now } },
        select: { id: true },
      }),
      prisma.projectUnit.findMany({
        where: { sales_status: 'HOLD', hold_until: { lt: now } },
        select: { id: true },
      }),
    ]);

  let releasedLocks = 0;
  let cancelledBookings = 0;
  let keptHolds = 0;
  const autoCancelled: {
    id: number;
    code: string;
    companyId: number;
    people: number[];
  }[] = [];

  // What to do with a booking whose lock ran out (decisions 2026-10-17):
  //  - waiting for the MD (form submitted), token received, or money recorded:
  //    keep holding the unit until someone decides -- never cancel silently;
  //  - a quick booking with no form and no payment: cancel it and release the
  //    unit, and tell the booker and the MD;
  //  - anything else (already cancelled, gone): just release the unit.
  const decide = async (
    tx: Prisma.TransactionClient,
    bookingId: number | null,
  ): Promise<'KEEP' | 'RELEASE'> => {
    if (!bookingId) return 'RELEASE';
    const booking = await tx.booking.findUnique({ where: { id: bookingId } });
    if (!booking || !['PENDING', 'TOKEN_RECEIVED'].includes(booking.status)) return 'RELEASE';
    const paid = await tx.payment.count({
      where: { booking_id: booking.id, status: { notIn: ['FAILED'] } },
    });
    if (booking.form_status === 'SUBMITTED' || booking.status === 'TOKEN_RECEIVED' || paid > 0) {
      return 'KEEP';
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        notes: `${booking.notes ? booking.notes + ' | ' : ''}Auto-cancelled: the 24-hour hold expired without confirmation.`,
      },
    });
    autoCancelled.push({
      id: booking.id,
      code: booking.booking_code,
      companyId: booking.company_id,
      people: [booking.assigned_employee_id, booking.form_submitted_by_id].filter(
        (x): x is number => !!x,
      ),
    });
    cancelledBookings++;
    return 'RELEASE';
  };
  const holdUntil = new Date(now.getTime() + HOLD_UNTIL_DECIDED_MS);

  for (const row of expiredLockedProperties) {
    await prisma.$transaction(async (tx) => {
      if ((await decide(tx, row.locked_by_booking_id)) === 'KEEP') {
        await tx.property.update({ where: { id: row.id }, data: { locked_until: holdUntil } });
        keptHolds++;
        return;
      }
      await tx.property.update({
        where: { id: row.id },
        data: { status: 'LIVE', locked_until: null, locked_by_booking_id: null },
      });
      releasedLocks++;
    });
  }

  for (const row of expiredReservedUnits) {
    await prisma.$transaction(async (tx) => {
      if ((await decide(tx, row.locked_by_booking_id)) === 'KEEP') {
        await tx.projectUnit.update({ where: { id: row.id }, data: { locked_until: holdUntil } });
        keptHolds++;
        return;
      }
      await tx.projectUnit.update({
        where: { id: row.id },
        data: { sales_status: 'AVAILABLE', locked_until: null, locked_by_booking_id: null },
      });
      releasedLocks++;
    });
  }

  for (const b of autoCancelled) {
    const mds = await prisma.employee.findMany({
      where: {
        company_id: b.companyId,
        status: 'ACTIVE',
        roles: { some: { role: { name: Roles.MD } } },
      },
      select: { id: true },
    });
    const to = [...new Set([...b.people, ...mds.map((m) => m.id)])];
    if (to.length > 0) {
      await notifyEmployee(to, {
        type: 'BOOKING_CANCELLED',
        title: 'Booking auto-cancelled',
        message: `Booking ${b.code} was not confirmed within 24 hours (no booking form, no payment), so it was cancelled and the unit released.`,
        link: `/bookings/${b.id}`,
      }).catch((err) => logger.error({ err }, '[Jobs] auto-cancel notification failed'));
    }
  }

  await remindPendingBookingApprovals(now).catch((err) =>
    logger.error({ err }, '[Jobs] booking approval reminder failed'),
  );

  if (expiredHeldProperties.length > 0) {
    await prisma.property.updateMany({
      where: { id: { in: expiredHeldProperties.map((r) => r.id) } },
      data: { sales_status: 'AVAILABLE', hold_until: null, held_for_lead_id: null },
    });
  }
  if (expiredHeldUnits.length > 0) {
    await prisma.projectUnit.updateMany({
      where: { id: { in: expiredHeldUnits.map((r) => r.id) } },
      data: { sales_status: 'AVAILABLE', hold_until: null, held_for_lead_id: null },
    });
  }

  const releasedHolds = expiredHeldProperties.length + expiredHeldUnits.length;
  logger.info(
    `Inventory Lock & Hold Expiry Sweep finished. Released ${releasedLocks} expired lock(s) (${cancelledBookings} stale booking(s) cancelled), kept ${keptHolds} hold(s) waiting for a decision, released ${releasedHolds} expired hold(s).`,
  );
};
