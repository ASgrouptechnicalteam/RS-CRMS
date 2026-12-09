import { prisma } from '../../lib/prisma';
import { TokenPayload } from '../../utils/jwt';
import { Roles, Permissions } from '../../shared';
import { can } from '../../authz/authorization';
import { WorkflowEngine } from '../../workflows/workflowEngine';
import { WorkflowDomain } from '../../workflows/types';
import { SiteVisitPolicy } from '../../policies/siteVisit.policy';
import { buildSiteVisitScope } from '../../authz/dataScope';
import { assertNoOtherVisitThen, resolveVisitProject, withBookingCode } from './shared';
import { notifyEmployee } from '../../utils/notifyEmployee';
import { logger } from '../../utils/logger';
import { LeadService } from '../lead.service';
import { offerToPartner, resolveAssignee } from './assignee';
const p = prisma;

/** How far back finished and cancelled visits come with the plain list. */
export const RECENT_VISIT_DAYS = 60;

export async function listVisits(
  user: TokenPayload,
  filters: { status?: string; leadId?: string; escalated?: boolean; since?: 'all' },
) {
  const whereCondition: any = await buildSiteVisitScope(user);

  if (filters.escalated) {
    whereCondition.status = {
      in: ['PENDING_ACCEPTANCE', 'ESCALATED_TO_MARKETING_DIRECTOR'],
    };
    whereCondition.OR = [
      { status: 'ESCALATED_TO_MARKETING_DIRECTOR' },
      {
        escalation: {
          OR: [
            { marketing_director_notified_at: { not: null } },
            { managing_director_notified_at: { not: null } },
          ],
        },
      },
    ];
  } else if (filters.status) {
    whereCondition.status = filters.status;
  }

  if (filters.leadId) {
    whereCondition.lead_id = parseInt(filters.leadId, 10);
  }

  // The plain list is what is still open plus the last 60 days. Sending every visit ever made to
  // every dashboard grows without end; older ones are asked for with ?since=all.
  if (!filters.status && !filters.leadId && !filters.escalated && filters.since !== 'all') {
    const recent = new Date(Date.now() - RECENT_VISIT_DAYS * 24 * 60 * 60 * 1000);
    whereCondition.AND = [
      ...[whereCondition.AND || []].flat(),
      {
        OR: [
          { status: { notIn: ['COMPLETED', 'CANCELLED'] } },
          { scheduled_date: { gte: recent } },
          { completed_at: { gte: recent } },
        ],
      },
    ];
  }

  const visits = await p.siteVisitBooking.findMany({
    where: whereCondition,
    include: {
      lead: {
        select: {
          id: true,
          lead_code: true,
          customer_name: true,
          phone: true,
          preferred_location: true,
          company_id: true,
          assigned_to_id: true,
          status: true,
        },
      },
      telecaller: { select: { id: true, employee_code: true, full_name: true, phone: true } },
      project_manager: { select: { id: true, employee_code: true, full_name: true, phone: true } },
      assigned_agent: { select: { id: true, employee_code: true, full_name: true, phone: true } },
      property: { select: { id: true, property_code: true, title: true, status: true } },
      project_unit: {
        select: {
          id: true,
          unit_code: true,
          unit_number: true,
          flat_number: true,
          villa_number: true,
          plot_number: true,
          sales_status: true,
          project: { select: { id: true, name: true } },
        },
      },
      project: { select: { id: true, project_code: true, name: true, status: true } },
      site_visit_properties: {
        include: {
          property: { select: { id: true, property_code: true, title: true } },
          project_unit: {
            select: {
              id: true,
              unit_code: true,
              unit_number: true,
              flat_number: true,
              villa_number: true,
              plot_number: true,
              project: { select: { id: true, name: true } },
            },
          },
        },
      },
      reassignments: {
        orderBy: { created_at: 'asc' },
        include: {
          from_employee: { select: { id: true, full_name: true, employee_code: true } },
          to_employee: { select: { id: true, full_name: true, employee_code: true } },
        },
      },
      escalation: true,
    },
    orderBy: { scheduled_date: 'asc' },
  });

  // §2: reassignment `reason` visibility is restricted to executive-department
  // roles (MD, Admin, Marketing Director per
  // SiteVisitPolicy.canViewReassignmentReason). Telecallers/Agents see only who was
  // involved, never the reason behind a reassignment hop.
  if (!SiteVisitPolicy.canViewReassignmentReason(user)) {
    for (const v of visits) {
      for (const r of v.reassignments) {
        delete (r as any).reason;
      }

      // Blind Approval: Omit PII for PENDING_ACCEPTANCE visits unless the user is the telecaller who booked it.
      // MDs/Admins bypass this via canViewReassignmentReason.
      if (v.status === 'PENDING_ACCEPTANCE' && v.telecaller?.id !== user.employeeId) {
        if (v.lead) {
          delete (v.lead as any).customer_name;
          delete (v.lead as any).phone;
          delete (v.lead as any).email;
        }
      }
    }
  }

  return withPeople(visits);
}

/**
 * Adds `booked_by` (visits that have moved to someone else since they were booked) and `completed_by`
 * (who wrote the result) to the visits.
 */
async function withPeople<
  T extends {
    id: number;
    lead_id: number;
    booking_code: string;
    status: string;
    completed_at: Date | null;
    booked_by_id: number | null;
  },
>(visits: T[]) {
  const completer = await completersOf(visits.filter((v) => v.status === 'COMPLETED'));
  const ids = [
    ...new Set(
      [...visits.map((v) => v.booked_by_id), ...completer.values()].filter((x): x is number => !!x),
    ),
  ];
  const people = ids.length
    ? await p.employee.findMany({
        where: { id: { in: ids } },
        select: { id: true, employee_code: true, full_name: true, phone: true },
      })
    : [];
  const byId = new Map(people.map((e) => [e.id, e]));
  return visits.map((v) => ({
    ...v,
    booked_by: v.booked_by_id ? byId.get(v.booked_by_id) || null : null,
    completed_by: byId.get(completer.get(v.id) ?? 0) || null,
  }));
}

/**
 * Who recorded the result of each finished visit: the author of its "visit completed" entry in the lead's history.
 * The entry names the visit, except a channel partner's, which is matched by the moment it was written.
 */
async function completersOf(
  visits: { id: number; lead_id: number; booking_code: string; completed_at: Date | null }[],
) {
  const out = new Map<number, number>();
  if (visits.length === 0) return out;
  const entries = await p.leadActivity.findMany({
    where: {
      lead_id: { in: [...new Set(visits.map((v) => v.lead_id))] },
      activity_type: 'SITE_VISIT_COMPLETED',
    },
    select: { lead_id: true, actor_id: true, notes: true, created_at: true },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });
  const byLead = new Map<number, typeof entries>();
  for (const e of entries) byLead.set(e.lead_id, [...(byLead.get(e.lead_id) || []), e]);
  for (const v of visits) {
    const mine = byLead.get(v.lead_id) || [];
    const names = new RegExp(`${v.booking_code}(?!\\d)`);
    const entry =
      mine.find((e) => names.test(e.notes || '')) ||
      mine.find(
        (e) =>
          !!v.completed_at &&
          (e.notes || '').startsWith('Visit run by the channel partner') &&
          Math.abs(e.created_at.getTime() - v.completed_at.getTime()) < 60_000,
      );
    if (entry) out.set(v.id, entry.actor_id);
  }
  return out;
}

/** bookVisit: create the booking (REQUESTED) + property links, auto-route to PENDING_ACCEPTANCE. */
export async function bookVisit(
  user: TokenPayload,
  data: any,
  // referredToCaller: set only by a server route that has already checked the lead was transferred to this
  // channel partner. Never taken from a request body.
  opts: { referredToCaller?: boolean } = {},
) {
  const lead = await p.lead.findFirst({ where: { id: data.lead_id } });
  if (!lead) {
    throw { status: 404, message: 'Lead not found' };
  }

  const allowed = opts.referredToCaller
    ? lead.company_id === user.companyId
    : can(user, Permissions.SITE_VISITS_CREATE, lead);
  if (!allowed) {
    throw {
      status: 403,
      message: 'Forbidden: Missing site_visits.create permission or Lead is not in your company',
    };
  }

  if (lead.status === 'DROPPED') {
    throw {
      status: 409,
      message: user.roles.includes(Roles.CHANNEL_PARTNER_EXTERNAL)
        ? 'Our office has closed this customer. Please call the office.'
        : 'This lead is dropped. Bring the customer back first, then book the visit.',
    };
  }

  if (data.opportunity_id) {
    const opportunity = await p.opportunity.findFirst({ where: { id: data.opportunity_id } });
    if (!opportunity) {
      throw { status: 404, message: 'Opportunity not found' };
    }
    if (opportunity.company_id !== user.companyId) {
      throw { status: 403, message: 'Forbidden: Opportunity belongs to another company' };
    }
    if (opportunity.lead_id !== data.lead_id) {
      throw { status: 400, message: 'Opportunity does not belong to the specified Lead' };
    }
  }

  const propertyIds: number[] = Array.isArray(data.property_ids)
    ? data.property_ids
    : data.property_id
      ? [data.property_id]
      : [];
  const projectUnitIds: number[] = Array.isArray(data.project_unit_ids)
    ? data.project_unit_ids
    : data.project_unit_id
      ? [data.project_unit_id]
      : [];
  if (propertyIds.length > 0) {
    const props = await p.property.findMany({
      where: { id: { in: propertyIds }, company_id: user.companyId },
    });
    if (props.length !== propertyIds.length) {
      throw { status: 404, message: 'One or more properties not found' };
    }
  }
  if (projectUnitIds.length > 0) {
    const units = await p.projectUnit.findMany({
      where: { id: { in: projectUnitIds }, company_id: user.companyId },
    });
    if (units.length !== projectUnitIds.length) {
      throw { status: 404, message: 'One or more project units not found' };
    }
  }

  // §2 constraint (properties and units must share one project) is validated
  // inside resolveVisitProject, which also resolves the PM this visit routes to.
  const { projectId, pmId: routedPmId } = await resolveVisitProject(
    data,
    user.companyId || 1,
    lead,
  );
  // Last of the checks, so a wrong property or project is still reported as that.
  await assertNoOtherVisitThen(data.lead_id, new Date(data.scheduled_date).getTime());
  // A direct visit: the customer goes to the site on their own, so nobody is
  // routed, nothing waits for acceptance and nothing escalates (see ./direct.ts).
  const direct = data.direct === true;
  // The booker may name who it goes to; otherwise it goes to the project's manager as before.
  const chosen =
    !direct && data.assignee_id ? await resolveAssignee(lead.company_id, data.assignee_id) : null;
  const partnerId = chosen?.kind === 'PARTNER' ? chosen.id : null;
  const pmId = direct || partnerId ? null : chosen ? chosen.id : routedPmId;

  const booked = await withBookingCode((bookingCode) =>
    p.$transaction(async (tx: import('@prisma/client').Prisma.TransactionClient) => {
      const bookingData: any = {
        booking_code: bookingCode,
        lead: { connect: { id: data.lead_id } },
        telecaller: { connect: { id: user.employeeId } },
        scheduled_date: new Date(data.scheduled_date),
        status: 'REQUESTED',
        verification_call_notes: data.notes || 'Site visit booked by telecaller.',
        customer_brief: data.customer_brief?.trim() || null,
        pick_up_requested: data.pick_up_requested === true,
        pick_up_address:
          data.pick_up_requested === true ? data.pick_up_address?.trim() || null : null,
      };

      if (data.opportunity_id) bookingData.opportunity = { connect: { id: data.opportunity_id } };

      if (propertyIds.length > 0) {
        // Single property column kept for backward compatibility (first property).
        bookingData.property = { connect: { id: propertyIds[0] } };
      } else if (projectUnitIds.length > 0) {
        // Same single-column convenience field, unit side (only set when no
        // property is linked — the column is one-or-the-other, same as Booking).
        bookingData.project_unit = { connect: { id: projectUnitIds[0] } };
      }
      if (projectId) {
        bookingData.project = { connect: { id: projectId } };
      }

      if (direct) {
        bookingData.visit_type = 'DIRECT';
        bookingData.status = 'CONFIRMED';
      }
      const booking = await tx.siteVisitBooking.create({ data: bookingData });

      // §2 property/unit links (multi-item outcome capture)
      if (propertyIds.length > 0 || projectUnitIds.length > 0) {
        await tx.siteVisitProperty.createMany({
          data: [
            ...propertyIds.map((pid: number) => ({ visit_id: booking.id, property_id: pid })),
            ...projectUnitIds.map((uid: number) => ({
              visit_id: booking.id,
              project_unit_id: uid,
            })),
          ],
        });
      }

      if (direct) {
        // property/unit links above are kept; nothing to route.
        await tx.leadActivity.create({
          data: {
            lead: { connect: { id: data.lead_id } },
            activity_type: 'SITE_VISIT_REQUESTED',
            notes: 'Direct site visit booked: the customer goes on their own, no project manager.',
            actor: { connect: { id: user.employeeId } },
          },
        });
        return tx.siteVisitBooking.findUniqueOrThrow({
          where: { id: booking.id },
          include: {
            lead: true,
            property: true,
            project_unit: { include: { project: { select: { id: true, name: true } } } },
            project: true,
            telecaller: true,
            project_manager: true,
            assigned_agent: true,
          },
        });
      }

      // Auto-route REQUESTED → PENDING_ACCEPTANCE (to the project's assigned PM)
      const route = WorkflowEngine.canTransition({
        domain: WorkflowDomain.SITE_VISIT,
        currentState: 'REQUESTED',
        action: 'ROUTE',
        actor: user,
        entity: { id: booking.id },
      });
      if (!route.allowed) {
        throw { status: 409, message: route.reason || 'Invalid site visit transition' };
      }

      const updatedBooking = await tx.siteVisitBooking.update({
        where: { id: booking.id },
        data: {
          status: route.nextState as import('@prisma/client').SiteVisitStatus,
          project_manager_id: pmId ?? undefined,
          // A partner is only offered the visit: it waits for them to accept.
          assigned_agent_id: partnerId ?? undefined,
        },
        include: {
          lead: true,
          property: true,
          project_unit: { include: { project: { select: { id: true, name: true } } } },
          project: true,
          telecaller: true,
          project_manager: true,
          assigned_agent: true,
        },
      });

      // Activity log
      await tx.leadActivity.create({
        data: {
          lead: { connect: { id: data.lead_id } },
          activity_type: 'SITE_VISIT_REQUESTED',
          notes: chosen
            ? `Site visit scheduled. Sent to ${chosen.name}${partnerId ? ' (channel partner)' : ''} for acceptance.`
            : `Site visit scheduled. Auto-routed to project PM.`,
          actor: { connect: { id: user.employeeId } },
        },
      });

      // Notifications
      const notifyId = pmId ?? undefined;
      if (notifyId) {
        await tx.notification.create({
          data: {
            employee_id: notifyId,
            type: 'TARGET_ASSIGNED',
            title: 'New Site Visit to Accept',
            message: `Site visit ${updatedBooking.booking_code} requires your acceptance.`,
          },
        });
        // Web push to PM (outside transaction)
        notifyEmployee(
          notifyId,
          {
            type: 'TARGET_ASSIGNED',
            title: 'New Site Visit to Accept',
            message: `Site visit ${updatedBooking.booking_code} requires your acceptance.`,
          },
          { skipDbNotification: true },
        ).catch((err) => logger.error('[WebPush] Site visit route PM:', err));
      } else if (!partnerId) {
        // Immediate Escalation Fallback for unmapped PM
        await tx.siteVisitEscalation.create({
          data: {
            site_visit_booking_id: booking.id,
            managing_director_notified_at: new Date(),
          },
        });

        // No PM could be found: the MD(s) of the lead's company sort it out.
        const mds = await tx.employee.findMany({
          where: {
            roles: { some: { role: { name: Roles.MD } } },
            status: 'ACTIVE',
            company_id: lead.company_id,
          },
          select: { id: true },
        });

        if (mds.length > 0) {
          await tx.notification.createMany({
            data: mds.map((md: any) => ({
              employee_id: md.id,
              type: 'SITE_VISIT_ESCALATED',
              title: 'Unassigned Site Visit',
              message: `Site visit ${updatedBooking.booking_code} has no active project PM. Please reassign manually.`,
            })),
          });
        }
      }

      return updatedBooking;
    }),
  );

  // A booked visit puts the lead at "Site visit scheduled". Nothing used to do this
  // (neither here nor the website), so the lead stayed "Qualified" and completing
  // the visit could not move it on to Negotiation. Only from the stages the
  // workflow allows; never fails the booking itself.
  if (['QUALIFIED', 'DEMO_COMPLETED'].includes(lead.status)) {
    try {
      await LeadService.updateLeadStatus(
        user,
        lead.id,
        'SITE_VISIT_SCHEDULED',
        `Site visit ${booked.booking_code} booked.`,
        undefined,
        { skipPermissionCheck: true },
      );
    } catch (err) {
      logger.error(`[site-visit] lead ${lead.id} not moved to SITE_VISIT_SCHEDULED:`, err);
    }
  }

  if (partnerId) await offerToPartner(partnerId, booked.booking_code);

  return booked;
}
