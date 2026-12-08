import { resolveInitialStage, applyInitialStage, ResolvedStage } from './stage';
import { prisma } from '../../lib/prisma';
import { TokenPayload } from '../../utils/jwt';
import { Roles, Permissions } from '../../shared';
import { AppError } from './errors';
import { findLeadIdByPhone } from './duplicates';
import { reopenDroppedLead } from './recovery';
import { withBookingCode } from '../siteVisit/shared';
import { LEAD_SOURCE_NAMES } from './sources';
import { DO_NOT_CALL_EXIT_REASONS, LEAD_EXIT_REASON_LABELS } from '../../shared';
import { generateNextLeadCode, calculateLeadScore, syncLeadPreferredLocations } from './shared';
import { findBestAssigneeForLead } from '../../utils/distributionService';
import { notifyEmployee } from '../../utils/notifyEmployee';
import { logger } from '../../utils/logger';
import { cleanPhone } from '../../shared/zodHelpers';
import {
  associateIdForNewLead,
  associateScope,
  LOGIN_STAGES,
  ONLY_REGISTERED,
} from '../associate.service';
const p = prisma;

/** The colleague a lead is handed to: active, same company, and able to work leads. */
async function leadColleague(companyId: number, employeeId: number) {
  const target = await p.employee.findFirst({
    where: {
      id: employeeId,
      company_id: companyId,
      status: 'ACTIVE',
      deleted_at: null,
      roles: {
        some: {
          role: { permissions: { some: { permission: { name: Permissions.LEADS_UPDATE } } } },
        },
      },
    },
    select: { id: true, full_name: true, employee_code: true },
  });
  if (!target) {
    throw new AppError(
      400,
      'That colleague cannot take leads (not active, or their role cannot work leads).',
    );
  }
  return target;
}

export async function createLead(
  user: TokenPayload,
  dto: any,
  opts?: {
    isPublicSubmission?: boolean;
    /** The associate app: a dropped customer is left as it is (their history stays private). */
    leaveDropped?: boolean;
  },
) {
  // Public-website submissions have no real employee behind them. `user`
  // here is still a real TokenPayload (see routes/public.ts's use of
  // getOrCreateSystemEmployee) so every FK-required field (LeadActivity's
  // actor_id, etc.) has something valid to point at — but attribution
  // credit (created_by_id, below) must NOT go to that placeholder, and a
  // public submission can never be a DIRECT/channel-partner claim.
  const isPublicSubmission = opts?.isPublicSubmission === true;

  // ─────────────────────────────────────────────────────────────────────────
  // LEAD ATTRIBUTION IMMUTABILITY CONTRACT
  //
  // created_by_id  = IMMUTABLE — set once from the authenticated server-side
  //                  user identity. Represents permanent attribution credit.
  //                  The original introducer retains credit regardless of any
  //                  subsequent reassignment, qualification, site visit,
  //                  opportunity creation, conversion, or closure.
  //
  // assigned_to_id = MUTABLE — operational assignment, may change freely via
  //                  reassignLead(). Represents who is currently working the lead.
  //
  // DEFENSIVE STRIP: Although LeadCreateSchema (Zod) already excludes
  // created_by_id, we explicitly delete it here so that even if the schema
  // definition ever changes, no client-supplied value can override attribution.
  // ─────────────────────────────────────────────────────────────────────────
  delete dto.created_by_id;

  // Same phone format as every form (shared/zodHelpers.ts cleanPhone): also
  // covers callers that skip the schema, such as walk-in visits.
  if (typeof dto.phone === 'string') dto.phone = cleanPhone(dto.phone);

  // 1. DUPLICATE DETECTION (Same Company Only)
  if (!dto.phone) {
    throw new AppError(400, 'Phone number is required for lead creation.');
  }
  // "Other" must say what the source is, or the lead can't be traced.
  if (dto.source === 'OTHER' && !dto.source_detail?.trim()) {
    throw new AppError(400, 'Enter where this lead came from.');
  }
  const duplicateInclude = {
    assigned_to: { select: { id: true, full_name: true, employee_code: true } },
    site_visits: {
      where: { status: { in: ['CANCELLED' as const] } },
      include: { property: { select: { title: true, status: true } } },
      orderBy: { created_at: 'desc' as const },
      take: 1,
    },
  };
  let existingLead = await p.lead.findFirst({
    where: {
      company_id: user.companyId,
      OR: [{ phone: dto.phone }, ...(dto.email ? [{ email: dto.email }] : [])],
    },
    include: duplicateInclude,
  });
  if (!existingLead) {
    // The same number typed differently ("+91 98765 43210" vs "9876543210") is the same customer.
    const sameNumberId = await findLeadIdByPhone(user.companyId, dto.phone);
    if (sameNumberId) {
      existingLead = await p.lead.findFirst({
        where: { id: sameNumberId },
        include: duplicateInclude,
      });
    }
  }

  if (existingLead) {
    const isDropped = existingLead.status === 'DROPPED' || existingLead.status === 'CANCELLED';

    if (!isDropped) {
      // Stage details cannot go on a lead that already exists: say so, instead of
      // answering "added" and quietly losing what was just typed in.
      if (dto.initial_stage && dto.initial_stage !== 'ASSIGNED') {
        throw new AppError(
          409,
          `${existingLead.customer_name} is already in the CRM as ${existingLead.lead_code}${existingLead.assigned_to ? `, with ${existingLead.assigned_to.full_name || existingLead.assigned_to.employee_code}` : ''}. Open that lead and update it there.`,
        );
      }
      // Active lead duplicate check (Task 6)
      // Append note and notify owner, return existing lead
      const sourceName = dto.source || 'MANUAL_ENTRY';
      await p.leadActivity.create({
        data: {
          lead_id: existingLead.id,
          actor_id: user.employeeId || existingLead.assigned_to_id || 1,
          activity_type: 'NOTE_ADDED',
          notes: `Duplicate entry attempt via ${sourceName}. Customer re-inquired.`,
        },
      });

      if (existingLead.assigned_to_id) {
        await p.notification.create({
          data: {
            employee_id: existingLead.assigned_to_id,
            type: 'SYSTEM_ALERT',
            title: 'Active Lead Re-Inquiry',
            message: `Your active lead ${existingLead.lead_code} (${existingLead.customer_name}) submitted a new inquiry via ${sourceName}.`,
          },
        });
        // Web push to assigned employee (outside transaction)
        notifyEmployee(
          existingLead.assigned_to_id,
          {
            type: 'SYSTEM_ALERT',
            title: 'Active Lead Re-Inquiry',
            message: `Your lead ${existingLead.lead_code} (${existingLead.customer_name}) submitted a new inquiry.`,
          },
          { skipDbNotification: true },
        ).catch((err) => logger.error('[WebPush] Lead re-inquiry notify:', err));
      }
      const owner = existingLead.assigned_to;
      return {
        lead: existingLead,
        // Said on screen instead of "added": nothing new was made.
        notice: `${existingLead.customer_name} is already in the CRM as ${existingLead.lead_code}${owner ? `, with ${owner.full_name || owner.employee_code}` : ''}. No new lead was made. A note was added to that lead.`,
      };
    } else {
      // Dropped/Cancelled lead duplicate check
      const isAutomatedChannel =
        dto.source !== 'MANUAL_ENTRY' && dto.source !== 'REFERRAL' && dto.source !== 'ASSOCIATE';

      // "Do not call" (asked not to be called, or a salesperson from another
      // company): a new enquiry or upload must not put the number back in anyone's
      // calling list. It is noted on the lead and the existing lead is returned.
      const doNotCall =
        !!existingLead.exit_reason &&
        (DO_NOT_CALL_EXIT_REASONS as string[]).includes(existingLead.exit_reason);
      if (doNotCall) {
        await p.leadActivity.create({
          data: {
            lead_id: existingLead.id,
            actor_id: user.employeeId || existingLead.assigned_to_id || 1,
            activity_type: 'NOTE_ADDED',
            notes: `New enquiry via ${dto.source || 'MANUAL_ENTRY'} ignored: this number is marked "${(LEAD_EXIT_REASON_LABELS as Record<string, string>)[existingLead.exit_reason!] || existingLead.exit_reason}".`,
          },
        });
        if (!isAutomatedChannel) {
          throw new AppError(
            409,
            `Do not call: ${existingLead.customer_name} (${existingLead.lead_code}) is marked "${(LEAD_EXIT_REASON_LABELS as Record<string, string>)[existingLead.exit_reason!] || existingLead.exit_reason}". Only management can bring this lead back.`,
          );
        }
        return {
          lead: existingLead,
          do_not_call: true,
          notice: `This number is marked "do not call" (${existingLead.lead_code}). No new lead was made.`,
        };
      }

      if (opts?.leaveDropped) {
        throw new AppError(409, 'This customer is already in the CRM.');
      }
      const was = `${existingLead.customer_name} is already in the CRM as ${existingLead.lead_code}, which was dropped`;
      if (dto.initial_stage && dto.initial_stage !== 'ASSIGNED') {
        throw new AppError(
          409,
          `${was}. Add the customer without a later stage to bring the lead back, then update it there.`,
        );
      }
      if (existingLead.cp_owner_id && !isPublicSubmission) {
        throw new AppError(409, `${was}. It is a channel partner's customer.`);
      }
      // "Assign to me" or a chosen colleague keeps it; otherwise it is shared out.
      let ownerId: number | null = null;
      if (!isPublicSubmission) {
        if (dto.assign_to_employee_id && dto.assign_to_employee_id !== user.employeeId) {
          ownerId = (await leadColleague(user.companyId, dto.assign_to_employee_id)).id;
        } else if (dto.ownership_type === 'DIRECT') {
          ownerId = user.employeeId;
        }
      }
      const back = await reopenDroppedLead(user, existingLead, {
        ownerId,
        via: `a new enquiry (${LEAD_SOURCE_NAMES[dto.source || 'MANUAL_ENTRY'] || dto.source})`,
      });
      const nowWith =
        ownerId === user.employeeId && !isPublicSubmission
          ? 'It is open again and is with you.'
          : back.owner
            ? `It is open again and is with ${back.owner}.`
            : 'It is open again, and nobody has it yet.';
      return {
        lead: back.lead,
        notice: `${existingLead.customer_name} was in the CRM before as ${existingLead.lead_code}. ${back.history} ${nowWith}`,
      };
    }
  }

  const leadCode = await generateNextLeadCode();

  const isChannelPartner =
    !isPublicSubmission && user.roles.includes(Roles.CHANNEL_PARTNER_MANAGER);
  let assignedToId = null;
  let assignmentType = null;
  let status = 'NEW';
  let ownershipType = isPublicSubmission ? 'POOL' : dto.ownership_type || 'POOL';
  let bestAssignee: any = null;

  // A number that is still waiting in Master Data and is now added by an
  // employee: the lead goes to that employee and the number leaves the Master
  // Data pool (owner, 2026-11-21). Only for staff who can work leads.
  let masterMatchId: number | null = null;
  if (!isPublicSubmission) {
    const master = await p.masterLead.findFirst({
      where: { company_id: user.companyId, phone: dto.phone, status: 'NEW' },
      select: { id: true },
    });
    if (master) {
      masterMatchId = master.id;
      if (ownershipType === 'POOL' && !dto.assign_to_employee_id) {
        const canWork = await p.employee.findFirst({
          where: {
            id: user.employeeId,
            roles: {
              some: {
                role: { permissions: { some: { permission: { name: Permissions.LEADS_UPDATE } } } },
              },
            },
          },
          select: { id: true },
        });
        if (canWork) ownershipType = 'DIRECT';
      }
    }
  }

  // A CPM lead that came through an associate traces back to that external
  // agent -- capture the contact so its origin isn't just "some phone
  // number". Other sources need only the customer's name and phone.
  // Anyone who sends associate details (older app versions always did) has
  // them kept, even under another source.
  // Added from an associate's own page: they are named directly, so the lead is linked to them whoever is
  // adding it (a Channel Partner Manager, the MD...), and their details are filled in from their record.
  const chosen = dto.associate_id
    ? await p.associate.findFirst({
        where: { id: dto.associate_id, ...(await associateScope(user)) },
      })
    : null;
  if (dto.associate_id && !chosen) throw new AppError(404, 'Associate not found');
  if (chosen && !LOGIN_STAGES.includes(chosen.pipeline)) {
    throw new AppError(400, ONLY_REGISTERED);
  }
  const fromAssociate =
    !!chosen ||
    (isChannelPartner && (dto.source === 'ASSOCIATE' || !!dto.external_agent_name?.trim()));
  if (fromAssociate && !chosen) {
    if (!dto.external_agent_name || !dto.external_agent_phone || !dto.external_agent_associate_id) {
      throw new AppError(400, "Enter the associate's name, phone and associate ID.");
    }
  }
  const agent = chosen
    ? {
        name: chosen.full_name,
        phone: chosen.phone,
        // Someone without an ID yet is identified by their mobile number.
        code: chosen.associate_code || chosen.phone,
      }
    : {
        name: dto.external_agent_name,
        phone: dto.external_agent_phone,
        code: dto.external_agent_associate_id,
      };
  // A customer typed in as coming from an associate must match a registered one (owner, 2026-12-01).
  if (fromAssociate && !chosen) {
    const id = await associateIdForNewLead(
      user.companyId,
      dto.external_agent_associate_id,
      dto.external_agent_phone,
    );
    const registered = id
      ? await p.associate.count({ where: { id, pipeline: { in: LOGIN_STAGES } } })
      : 0;
    if (!registered) throw new AppError(400, ONLY_REGISTERED);
  }
  // Linked to the associate's record when the code or phone matches exactly one.
  const associateId = chosen
    ? chosen.id
    : fromAssociate
      ? await associateIdForNewLead(
          user.companyId,
          dto.external_agent_associate_id,
          dto.external_agent_phone,
        )
      : null;

  // Anyone keeping the lead can add it at the stage it has already reached.
  let resolvedStage: ResolvedStage | null = null;
  if (dto.initial_stage && dto.initial_stage !== 'ASSIGNED') {
    if (isPublicSubmission || ownershipType !== 'DIRECT') {
      throw new AppError(400, 'Keep the lead yourself to add it at a later stage.');
    }
    resolvedStage = await resolveInitialStage(
      user,
      dto.initial_stage,
      dto.stage_details || {},
      dto,
    );
  }

  // Hand the lead straight to a named colleague. The real source is kept; the
  // creator is recorded as "Referred by" (referral_employee_id) and, having
  // created the lead, still sees it.
  let colleague: { id: number; name: string; code: string; creator: string } | null = null;
  if (
    !isPublicSubmission &&
    dto.assign_to_employee_id &&
    dto.assign_to_employee_id !== user.employeeId
  ) {
    if (resolvedStage) {
      throw new AppError(400, 'A lead handed to a colleague cannot be added at a later stage.');
    }
    const target = await leadColleague(user.companyId, dto.assign_to_employee_id);
    const creator = await p.employee.findUnique({
      where: { id: user.employeeId },
      select: { full_name: true, employee_code: true },
    });
    colleague = {
      id: target.id,
      name: target.full_name || target.employee_code,
      code: target.employee_code,
      creator: creator?.full_name || creator?.employee_code || 'a colleague',
    };
  }

  if (colleague) {
    assignedToId = colleague.id;
    assignmentType = 'MANUAL_OVERRIDE';
    status = 'ASSIGNED';
    ownershipType = 'DIRECT';
  } else if (!isPublicSubmission && ownershipType === 'DIRECT') {
    assignedToId = user.employeeId;
    assignmentType = 'MANUAL_OVERRIDE';
    status = resolvedStage?.stage || 'ASSIGNED';
    ownershipType = 'DIRECT';
  } else {
    // POOL: "Add to Pool" — immediately run the same performance-weighted
    // distribution used by bulk-upload and lead-recovery (see
    // utils/distributionService.ts), rather than leaving the lead for a
    // human to notice on the distribution-monitor dashboard. `bestAssignee`
    // was already threaded through to the activity/notification writes
    // below but was never actually populated — this was the missing wire.
    ownershipType = 'POOL';
    let preferredPmId: number | undefined = undefined;
    if (dto.project_id) {
      const project = await p.project.findUnique({
        where: { id: dto.project_id },
        select: { assigned_pm_id: true },
      });
      if (project?.assigned_pm_id) {
        preferredPmId = project.assigned_pm_id;
      }
    }
    bestAssignee = await findBestAssigneeForLead(user.companyId, preferredPmId);
    if (bestAssignee) {
      assignedToId = bestAssignee.employeeId;
      assignmentType = 'PERFORMANCE_WEIGHTED';
      status = 'ASSIGNED';
    }
  }

  // 2. DETERMINISTIC LEAD SCORING
  const leadScore = calculateLeadScore(dto);

  // 3. SLA BREACH CONFIGURATION (e.g. 2 hours from creation to first contact)
  const slaBreachAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

  // 4. REFERRAL ATTRIBUTION
  let validReferralEmployeeId = null;
  if (dto.source === 'REFERRAL' && dto.referral_employee_id) {
    const refEmp = await p.employee.findFirst({
      where: { id: dto.referral_employee_id },
    });
    if (!refEmp) {
      throw new AppError(400, 'Invalid or cross-company referral employee.');
    }
    validReferralEmployeeId = refEmp.id;
  }

  const saveLead = (bookingCode: string) =>
    p.$transaction(async (tx: import('@prisma/client').Prisma.TransactionClient) => {
      const lead = await tx.lead.create({
        data: {
          lead_code: leadCode,
          company_id: user.companyId,
          branch_id: user.branchId || null,
          customer_name: dto.customer_name,
          phone: dto.phone,
          email: dto.email || null,
          source: dto.source || 'MANUAL_ENTRY',
          source_detail: dto.source === 'OTHER' ? dto.source_detail!.trim() : null,
          status: status,
          assigned_to_id: assignedToId,
          assigned_at: assignedToId ? new Date() : null,
          assignment_type: assignmentType,
          property_type_preference: dto.property_type_preference || null,
          budget_min: dto.budget_min || null,
          budget_max: dto.budget_max || null,
          // Full multi-location list (§ Phase 2): when preferred_locations[] is
          // provided, its first entry becomes the primary scalar; otherwise
          // fall back to the legacy single preferred_location field.
          preferred_location:
            (dto.preferred_locations && dto.preferred_locations[0]) ||
            dto.preferred_location ||
            null,
          notes: dto.notes || null,
          enquiry_type: dto.enquiry_type || null,
          preferred_contact_time: dto.preferred_contact_time || null,
          property_ids: dto.property_ids || undefined,
          project_id: resolvedStage?.project?.id || dto.project_id || null,
          created_by_id: isPublicSubmission ? null : user.employeeId,
          ownership_type: ownershipType,
          introduced_by_id: dto.introduced_by_id || null,
          campaign: dto.campaign || null,
          utm_source: dto.utm_source || null,
          utm_medium: dto.utm_medium || null,
          utm_campaign: dto.utm_campaign || null,
          lead_score: leadScore,
          sla_breach_at: slaBreachAt,
          referral_person_name: dto.source === 'REFERRAL' ? dto.referral_person_name || null : null,
          referral_employee_id: validReferralEmployeeId ?? (colleague ? user.employeeId : null),
          external_agent_name: fromAssociate ? agent.name : null,
          external_agent_phone: fromAssociate ? agent.phone : null,
          external_agent_associate_id: fromAssociate ? agent.code : null,
          external_agent_company: fromAssociate ? dto.external_agent_company || null : null,
          associate_id: associateId,
          last_contacted_at: resolvedStage?.contactedAt || null,
        },
      });

      if (dto.preferred_locations && dto.preferred_locations.length > 0) {
        await syncLeadPreferredLocations(tx, lead.id, dto.preferred_locations);
      }
      // A lead makes an enrolled (or dormant) associate active.
      if (associateId) {
        await tx.associate.updateMany({
          where: { id: associateId, pipeline: { in: ['ENROLLED', 'DORMANT'] } },
          data: { pipeline: 'ACTIVE', pipeline_changed_at: new Date() },
        });
      }

      await tx.leadActivity.create({
        data: {
          lead_id: lead.id,
          actor_id: user.employeeId,
          activity_type: 'LEAD_CREATED',
          notes: `Lead ${lead.lead_code} registered via ${lead.source}`,
        },
      });

      if (resolvedStage) await applyInitialStage(tx, user, lead, resolvedStage, bookingCode);

      // The number was waiting in Master Data: take it off the pool, so nobody
      // else is handed it, and say so on the lead.
      if (masterMatchId) {
        const taken = await tx.masterLead.updateMany({
          where: { id: masterMatchId, status: 'NEW' },
          data: { status: 'ALREADY_LEAD', lead_id: lead.id },
        });
        if (taken.count > 0) {
          await tx.leadActivity.create({
            data: {
              lead_id: lead.id,
              actor_id: user.employeeId,
              activity_type: 'NOTE_ADDED',
              notes: 'This number was in Master Data. It has been taken off the Master Data list.',
            },
          });
        }
      }

      if (colleague) {
        await tx.leadActivity.create({
          data: {
            lead_id: lead.id,
            actor_id: user.employeeId,
            activity_type: 'ASSIGNED_TO_AGENT',
            notes: `Added by ${colleague.creator} and assigned to ${colleague.name} (${colleague.code}) straight away.`,
          },
        });
        await tx.notification.create({
          data: {
            employee_id: colleague.id,
            type: 'TARGET_ASSIGNED',
            title: 'A colleague gave you a lead',
            message: `${colleague.creator} added lead ${lead.customer_name} (${lead.phone}) for you.`,
          },
        });
      }

      if (bestAssignee) {
        await tx.leadActivity.create({
          data: {
            lead_id: lead.id,
            actor_id: user.employeeId,
            activity_type: 'ASSIGNED_TO_AGENT',
            notes: `Auto-distributed to ${bestAssignee.name} (${bestAssignee.employeeCode}) [Weight Score: ${bestAssignee.weight.toFixed(1)}]`,
          },
        });

        await tx.notification.create({
          data: {
            employee_id: bestAssignee.employeeId,
            type: 'TARGET_ASSIGNED',
            title: 'New Lead Auto-Assigned',
            message: `New Lead ${lead.customer_name} (${lead.phone}) has been assigned to you.`,
          },
        });
        // Web push to auto-assigned employee (outside transaction)
        notifyEmployee(
          bestAssignee.employeeId,
          {
            type: 'TARGET_ASSIGNED',
            title: 'New Lead Auto-Assigned',
            message: `New Lead ${lead.customer_name} (${lead.phone}) has been assigned to you.`,
          },
          { skipDbNotification: true },
        ).catch((err) => logger.error('[WebPush] Lead auto-assign notify:', err));
      }

      return { lead, assignedTo: bestAssignee, assignedToColleague: colleague };
    });
  // A lead added at a visit stage records a visit too, which needs a visit number.
  return resolvedStage ? await withBookingCode(saveLead) : await saveLead('');
}
