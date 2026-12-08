import { prisma } from '../../lib/prisma';
import { TokenPayload } from '../../utils/jwt';
import { findBestAssigneeForLead } from '../../utils/distributionService';
import { AppError } from './errors';
import { generateNextLeadCode } from './shared';
import { notifyEmployee } from '../../utils/notifyEmployee';
import { logger } from '../../utils/logger';
import { Roles, DO_NOT_CALL_EXIT_REASONS, LEAD_EXIT_REASON_LABELS } from '../../shared';

/** A "do not call" lead may be brought back only by management (the customer really came back). */
function assertMayRecover(user: TokenPayload, lead: { exit_reason: string | null }) {
  const doNotCall =
    !!lead.exit_reason && (DO_NOT_CALL_EXIT_REASONS as string[]).includes(lead.exit_reason);
  const management = user.roles.some((r) =>
    [Roles.MD, Roles.ADMIN, Roles.MARKETING_DIRECTOR].includes(r as any),
  );
  if (doNotCall && !management) {
    throw new AppError(
      403,
      'This number is marked "do not call". Only the MD or Marketing Director can bring it back.',
    );
  }
}
const p = prisma;

/**
 * A dropped customer is back: the same lead opens again, so its history carries on
 * (owner, 2026-12-07). It goes to `ownerId` when somebody asked to keep it, otherwise
 * it is shared out like a new lead. A channel partner's customer is left unassigned.
 * The caller has already refused "do not call" numbers.
 */
export async function reopenDroppedLead(
  user: TokenPayload,
  lead: {
    id: number;
    company_id: number;
    assigned_to_id: number | null;
    cp_owner_id: number | null;
    referred_to_cp_id: number | null;
    exit_reason: string | null;
    lead_code: string;
    customer_name: string;
  },
  options: { ownerId: number | null; via: string },
) {
  const partners = !!(lead.cp_owner_id || lead.referred_to_cp_id);
  const ownerId = partners
    ? null
    : (options.ownerId ?? (await findBestAssigneeForLead(lead.company_id))?.employeeId ?? null);
  const named = async (id: number | null) => {
    if (!id) return null;
    const e = await p.employee.findUnique({
      where: { id },
      select: { full_name: true, employee_code: true },
    });
    return e ? e.full_name || e.employee_code : null;
  };
  const [before, now] = await Promise.all([named(lead.assigned_to_id), named(ownerId)]);
  const reason = lead.exit_reason
    ? (LEAD_EXIT_REASON_LABELS as Record<string, string>)[lead.exit_reason] || lead.exit_reason
    : null;
  const history = `It had been dropped${reason ? ` (${reason})` : ''}${before ? ` while with ${before}` : ''}.`;

  // Only while it is still dropped, so two people cannot both take it.
  const opened = await p.lead.updateMany({
    where: { id: lead.id, status: { in: ['DROPPED', 'CANCELLED'] } },
    data: {
      status: ownerId ? 'ASSIGNED' : 'NEW',
      assigned_to_id: ownerId,
      assigned_at: ownerId ? new Date() : null,
      assignment_type: ownerId
        ? options.ownerId
          ? 'MANUAL_OVERRIDE'
          : 'PERFORMANCE_WEIGHTED'
        : null,
      ownership_type: options.ownerId ? 'DIRECT' : 'POOL',
      exit_reason: null,
      exited_from_status: null,
    },
  });
  const current = await p.lead.findUniqueOrThrow({ where: { id: lead.id } });
  if (opened.count === 0) return { lead: current, history, owner: null as string | null };

  const actor = user.employeeId || ownerId || 1;
  await p.leadActivity.create({
    data: {
      lead_id: lead.id,
      actor_id: actor,
      activity_type: 'LEAD_RECOVERED',
      notes: `Brought back by ${options.via}. ${history}`,
    },
  });
  if (ownerId) {
    await p.leadActivity.create({
      data: {
        lead_id: lead.id,
        actor_id: actor,
        activity_type: 'ASSIGNED_TO_AGENT',
        notes: `Now with ${now}.`,
      },
    });
    if (ownerId !== user.employeeId) {
      notifyEmployee(ownerId, {
        type: 'TARGET_ASSIGNED',
        title: 'A customer came back',
        message: `${lead.customer_name} (${lead.lead_code}) is open again and is now yours to call.`,
        link: `/leads/${lead.id}`,
        entity_type: 'LEAD',
        entity_id: lead.id,
      }).catch((err) => logger.error('[Lead] returning customer notify:', err));
    }
  }
  return { lead: current, history, owner: now };
}

export async function distributeUnassignedPoolLeads(companyId: number) {
  const unassignedLeads = await p.lead.findMany({
    where: {
      company_id: companyId,
      status: 'NEW',
      assigned_to_id: null,
      ownership_type: 'POOL',
      referred_to_cp_id: null, // already with a channel partner
    },
    orderBy: { created_at: 'asc' }, // Oldest first
  });

  let assignedCount = 0;
  for (const lead of unassignedLeads) {
    const bestAssignee = await findBestAssigneeForLead(companyId);
    if (bestAssignee) {
      await p.$transaction(async (tx) => {
        await tx.lead.update({
          where: { id: lead.id },
          data: {
            status: 'ASSIGNED',
            assigned_to_id: bestAssignee.employeeId,
            assigned_at: new Date(),
            assignment_type: 'PERFORMANCE_WEIGHTED',
          },
        });
        await tx.leadActivity.create({
          data: {
            lead_id: lead.id,
            actor_id: lead.created_by_id || 1,
            activity_type: 'ASSIGNED_TO_AGENT',
            notes: `Auto-distributed to ${bestAssignee.name} (${bestAssignee.employeeCode}) [Weight Score: ${bestAssignee.weight.toFixed(1)}]`,
          },
        });
      });
      assignedCount++;
    }
  }
  return assignedCount;
}

export async function triggerLeadRecoveryForProperty(propertyId: number) {
  const { matchDroppedLeadsToProperty } = await import('../../utils/matchingEngine');
  const matchedLeadIds = await matchDroppedLeadsToProperty(propertyId);
  await recoverMatchedDroppedLeads(matchedLeadIds, `Property ID: ${propertyId}`);
}

/**
 * Unit twin of triggerLeadRecoveryForProperty: fires when a ProjectUnit
 * becomes AVAILABLE, or when its project becomes VERIFIED (making
 * already-AVAILABLE units visible for the first time) — see
 * matchDroppedLeadsToUnit for why both call sites matter.
 */
export async function triggerLeadRecoveryForUnit(unitId: number) {
  const { matchDroppedLeadsToUnit } = await import('../../utils/matchingEngine');
  const matchedLeadIds = await matchDroppedLeadsToUnit(unitId);
  await recoverMatchedDroppedLeads(matchedLeadIds, `Project Unit ID: ${unitId}`);
}

async function recoverMatchedDroppedLeads(matchedLeadIds: number[], sourceLabel: string) {
  if (!matchedLeadIds.length) return;

  for (const leadId of matchedLeadIds) {
    const lead = await p.lead.findFirst({
      where: { id: leadId, status: 'DROPPED', exit_reason: 'NO_MATCHING_INVENTORY' },
      select: { id: true, company_id: true, assigned_to_id: true },
    });
    if (!lead) continue;

    // A dropped lead may have lost its assignee in the meantime (e.g. the
    // employee was deactivated) -- restoring status to ASSIGNED without an
    // assignee produced exactly that contradiction (an "Assigned" lead
    // sitting in the Unassigned Pool). Re-run the same distribution
    // algorithm every other recovery path already uses when there's no
    // assignee to fall back on.
    let assigneeId = lead.assigned_to_id;
    if (!assigneeId) {
      const bestAssignee = await findBestAssigneeForLead(lead.company_id);
      assigneeId = bestAssignee?.employeeId ?? null;
    }

    // Atomic guard: strictly require status = 'DROPPED' AND exit_reason = 'NO_MATCHING_INVENTORY'
    const updated = await p.lead.updateMany({
      where: {
        id: leadId,
        status: 'DROPPED',
        exit_reason: 'NO_MATCHING_INVENTORY',
      },
      data: {
        status: assigneeId ? 'ASSIGNED' : 'NEW',
        exit_reason: null,
        exited_from_status: null,
        ...(assigneeId && !lead.assigned_to_id
          ? {
              assigned_to_id: assigneeId,
              assigned_at: new Date(),
              assignment_type: 'PERFORMANCE_WEIGHTED',
            }
          : {}),
      },
    });

    if (updated.count > 0) {
      // Fetch lead to get assigned_to_id for notification
      const recoveredLead = await p.lead.findUnique({
        where: { id: leadId },
        select: { assigned_to_id: true, lead_code: true, customer_name: true },
      });

      if (recoveredLead && recoveredLead.assigned_to_id) {
        await p.notification.create({
          data: {
            employee_id: recoveredLead.assigned_to_id,
            type: 'SYSTEM_ALERT',
            title: 'Lead Recovered',
            message: `Lead ${recoveredLead.lead_code} (${recoveredLead.customer_name}) has been automatically recovered because new matching inventory became available.`,
          },
        });
        // Web push to recovered lead owner (outside transaction)
        notifyEmployee(
          recoveredLead.assigned_to_id,
          {
            type: 'SYSTEM_ALERT',
            title: 'Lead Recovered',
            message: `Lead ${recoveredLead.lead_code} (${recoveredLead.customer_name}) has been recovered — new inventory is available.`,
          },
          { skipDbNotification: true },
        ).catch((err) => logger.error('[WebPush] Lead recovery notify:', err));

        await p.leadActivity.create({
          data: {
            lead_id: leadId,
            actor_id: recoveredLead.assigned_to_id, // Attributing to the owner
            activity_type: 'LEAD_RECOVERED',
            notes: `Lead automatically recovered due to new matching inventory (${sourceLabel}). Status set to ASSIGNED.`,
          },
        });
      }
    }
  }
}

export async function recoverManualLead(user: TokenPayload, leadId: number) {
  const lead = await p.lead.findFirst({ where: { id: leadId } });
  if (!lead) throw new AppError(404, 'Lead not found');

  if (lead.status !== 'DROPPED' && lead.status !== 'CANCELLED') {
    throw new AppError(400, 'Only dropped or cancelled leads can be manually recovered.');
  }
  assertMayRecover(user, lead);

  return await p.$transaction(async (tx) => {
    const recovered = await tx.lead.update({
      where: { id: leadId },
      data: {
        status: 'CONTACTED',
        assigned_to_id: user.employeeId, // Assign to whoever is handling it
        assigned_at: new Date(),
        assignment_type: 'MANUAL_OVERRIDE',
        exit_reason: null,
        exited_from_status: null,
      },
    });

    await tx.leadActivity.create({
      data: {
        lead_id: leadId,
        actor_id: user.employeeId || 1,
        activity_type: 'LEAD_RECOVERED',
        notes: 'Lead manually recovered from Dropped/Cancelled state to Contacted.',
      },
    });

    await tx.leadActivity.create({
      data: {
        lead_id: leadId,
        actor_id: user.employeeId || 1,
        activity_type: 'CONTACT_RECORDED', // Not a call: nobody rang the customer.
        notes: 'Initial contact logged upon manual recovery.',
      },
    });

    return recovered;
  });
}

export async function recoverFreshLead(user: TokenPayload, leadId: number) {
  const lead = await p.lead.findFirst({ where: { id: leadId } });
  if (!lead) throw new AppError(404, 'Lead not found');

  if (lead.status !== 'DROPPED' && lead.status !== 'CANCELLED') {
    throw new AppError(400, 'Only dropped or cancelled leads can be used to start a fresh lead.');
  }
  assertMayRecover(user, lead);

  const leadCode = await generateNextLeadCode();

  return await p.$transaction(async (tx) => {
    const freshLead = await tx.lead.create({
      data: {
        lead_code: leadCode,
        company_id: lead.company_id,
        branch_id: lead.branch_id,
        customer_name: lead.customer_name,
        phone: lead.phone,
        email: lead.email,
        source: lead.source,
        status: 'CONTACTED',
        assigned_to_id: user.employeeId,
        assigned_at: new Date(),
        assignment_type: 'MANUAL_OVERRIDE',
        created_by_id: user.employeeId || 1,
        previous_lead_id: lead.id,
      },
    });

    await tx.leadActivity.create({
      data: {
        lead_id: freshLead.id,
        actor_id: user.employeeId || 1,
        activity_type: 'LEAD_RECOVERED',
        notes: `Started fresh lead from previous record (Lead ID: ${lead.lead_code}).`,
      },
    });

    await tx.leadActivity.create({
      data: {
        lead_id: freshLead.id,
        actor_id: user.employeeId || 1,
        activity_type: 'CONTACT_RECORDED', // Not a call: nobody rang the customer.
        notes: 'Initial contact logged for fresh start.',
      },
    });

    return freshLead;
  });
}
