import { prisma } from '../lib/prisma';
import { TokenPayload } from '../utils/jwt';
import { AppError } from './lead/errors';
import { notifyEmployee } from '../utils/notifyEmployee';
import { logger } from '../utils/logger';
import { WorkflowEngine } from '../workflows/workflowEngine';
import { WorkflowDomain } from '../workflows/types';
import { Roles } from '../shared';

// TokenPayload.roles holds the real DB role names (e.g. 'Managing director',
// 'Admin (Technical)' — see routes/auth.ts's `roleNames = employee.roles.map(r
// => r.role.name)`), never the literal strings 'MD'/'ADMIN'. Every "only the
// handler or MD/Admin" check below used to compare against those literals —
// comparing role NAMES against enum KEYS — so the override could never match
// a real MD or Admin account; only the exact assigned handler could ever act
// on a demo, full stop.
const isMdOrAdmin = (user: TokenPayload) =>
  user.roles.some((r) => r === Roles.MD || r === Roles.ADMIN);

const p = prisma;

const PROPERTY_FIELDS = {
  select: { id: true, property_code: true, title: true, location: true, final_price: true },
} as const;
const UNIT_FIELDS = {
  select: {
    id: true,
    unit_code: true,
    unit_number: true,
    unit_type: true,
    bhk: true,
    final_price: true,
    project: { select: { id: true, name: true, location: true } },
  },
} as const;

// Everything the person running a demo needs in one place.
const DEMO_DETAILS = {
  lead: {
    select: {
      id: true,
      lead_code: true,
      customer_name: true,
      phone: true,
      email: true,
      status: true,
      source: true,
      enquiry_type: true,
      preferred_contact_time: true,
      preferred_location: true,
      property_type_preference: true,
      budget_min: true,
      budget_max: true,
      notes: true,
      assigned_to_id: true,
      assigned_to: { select: { id: true, full_name: true, employee_code: true } },
      project: { select: { id: true, name: true, location: true } },
      matching_requirement: {
        select: { property_type: true, location: true, max_budget: true, min_bedrooms: true },
      },
      property_interests: {
        where: { is_active: true },
        select: { id: true, property: PROPERTY_FIELDS, project_unit: UNIT_FIELDS },
      },
      // What happened at the demo, as written when it was completed.
      activities: {
        where: { activity_type: 'DEMO_COMPLETED' },
        orderBy: { created_at: 'desc' as const },
        take: 1,
        select: { notes: true, created_at: true },
      },
    },
  },
  handler: {
    select: { id: true, full_name: true, employee_code: true, phone: true },
  },
  interested_properties: {
    include: { property: PROPERTY_FIELDS, project_unit: UNIT_FIELDS },
  },
};

/** The customer's contact details and private notes, for the people working with them. */
function hideCustomerDetails(user: TokenPayload, demo: any) {
  if (
    !demo.lead ||
    demo.handler_id === user.employeeId ||
    demo.lead.assigned_to_id === user.employeeId ||
    isMdOrAdmin(user)
  ) {
    return;
  }
  delete demo.lead.phone;
  delete demo.lead.email;
  delete demo.lead.notes;
}

export async function listDemos(
  user: TokenPayload,
  filters: { status?: string; handler_id?: string; leadId?: string; q?: string },
  /** One page, newest first, with the total. Without it, the whole list. */
  page?: { limit: number; offset: number },
) {
  const whereCondition: any = {
    lead: { company_id: user.companyId },
  };

  if (filters.leadId) {
    whereCondition.lead_id = parseInt(filters.leadId, 10);
  }

  if (filters.status === 'PENDING') {
    whereCondition.accepted_at = null;
    whereCondition.lead.status = 'DEMO_SCHEDULED';
  } else if (filters.status === 'ACCEPTED') {
    whereCondition.accepted_at = { not: null };
    whereCondition.lead.status = 'DEMO_SCHEDULED';
  } else if (filters.status === 'COMPLETED') {
    // A completed demo stays here after the lead moves on to a site visit or a booking.
    whereCondition.status = { not: 'DECLINED' };
    whereCondition.AND = [
      {
        OR: [
          { status: 'COMPLETED' },
          { lead: { status: 'DEMO_COMPLETED' } },
          { lead: { activities: { some: { activity_type: 'DEMO_COMPLETED' } } } },
        ],
      },
    ];
  }

  // Restrict visibility for non-management: PMs/Agents see their own handler assignments.
  // Telecallers see demos for leads they own.
  // We bypass this when fetching for a specific leadId (e.g. LeadDetailModal DEMOS tab).
  if (!isMdOrAdmin(user) && !filters.leadId) {
    whereCondition.OR = [
      { handler_id: user.employeeId },
      { lead: { assigned_to_id: user.employeeId } },
    ];
  }

  if (filters.handler_id) {
    whereCondition.handler_id = parseInt(filters.handler_id, 10);
  }

  const q = filters.q?.trim();
  if (q) {
    whereCondition.AND = [
      ...[whereCondition.AND || []].flat(),
      { lead: { OR: [{ customer_name: { contains: q } }, { phone: { contains: q } }] } },
    ];
  }

  // Finished demos are read newest first; upcoming ones soonest first.
  const newestFirst = filters.status === 'COMPLETED';
  const demos = await p.demo.findMany({
    where: whereCondition,
    include: DEMO_DETAILS,
    orderBy: [{ scheduled_at: newestFirst ? 'desc' : 'asc' }, { id: 'desc' }],
    ...(page ? { take: page.limit, skip: page.offset } : {}),
  });
  const total = page ? await p.demo.count({ where: whereCondition }) : demos.length;

  for (const demo of demos) hideCustomerDetails(user, demo);

  return { demos, total };
}

export async function getDemo(user: TokenPayload, demoId: number) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: DEMO_DETAILS,
  });

  if (!demo) throw { status: 404, message: 'Demo not found' };

  hideCustomerDetails(user, demo);

  return demo;
}

export async function acceptDemo(user: TokenPayload, demoId: number, notes?: string) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: { lead: true, handler: true },
  });
  if (!demo) throw { status: 404, message: 'Demo not found' };
  if (demo.accepted_at) throw { status: 409, message: 'Demo already accepted' };

  // Only the assigned handler or MD/Admin can accept
  if (demo.handler_id !== user.employeeId && !isMdOrAdmin(user)) {
    throw { status: 403, message: 'Only the assigned demo handler can accept this demo' };
  }

  const updated = await p.demo.update({
    where: { id: demoId },
    data: {
      accepted_at: new Date(),
      accepted_by: user.employeeId,
    },
    include: {
      lead: { select: { id: true, lead_code: true, customer_name: true } },
      handler: { select: { id: true, full_name: true } },
    },
  });

  // Notify the handler that their demo was accepted (self-acceptance already knows)
  await p.notification.create({
    data: {
      employee_id: demo.handler_id,
      type: 'DEMO_ACCEPTED',
      title: `Demo Accepted: ${demo.lead.customer_name}`,
      message: `Your demo for ${demo.lead.customer_name} (${demo.lead.lead_code}) is confirmed for ${new Date(demo.scheduled_at).toLocaleString()}.`,
    },
  });

  // Web push to handler
  notifyEmployee(
    demo.handler_id,
    {
      type: 'DEMO_ACCEPTED',
      title: `Demo Confirmed: ${demo.lead.customer_name}`,
      message: `Your demo is confirmed for ${new Date(demo.scheduled_at).toLocaleString()}. See details in the app.`,
    },
    { skipDbNotification: true },
  ).catch((err: any) => logger.error('[WebPush] Demo accept:', err));

  // Notify telecaller that demo was accepted
  await p.notification.create({
    data: {
      employee_id: demo.lead.assigned_to_id || demo.lead.created_by_id || 1,
      type: 'SYSTEM_ALERT',
      title: `Demo Accepted: ${demo.lead.customer_name}`,
      message: `The demo handler has accepted the demo for ${demo.lead.customer_name}.`,
    },
  });

  return updated;
}

export async function declineDemo(user: TokenPayload, demoId: number, notes?: string) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: { lead: true, handler: true },
  });
  if (!demo) throw { status: 404, message: 'Demo not found' };
  if (demo.accepted_at) throw { status: 409, message: 'Demo already accepted' };

  if (demo.handler_id !== user.employeeId && !isMdOrAdmin(user)) {
    throw { status: 403, message: 'Only the assigned demo handler can decline this demo' };
  }

  const updated = await p.demo.update({
    where: { id: demoId },
    data: { status: 'DECLINED' },
    include: {
      lead: { select: { id: true, lead_code: true, customer_name: true } },
      handler: { select: { id: true, full_name: true } },
    },
  });

  await p.notification.create({
    data: {
      employee_id: demo.lead.assigned_to_id || demo.lead.created_by_id || 1,
      type: 'SYSTEM_ALERT',
      title: `Demo Declined: ${demo.lead.customer_name}`,
      message: `The demo for ${demo.lead.customer_name} was declined by the handler. ${notes ? 'Reason: ' + notes : ''}`,
    },
  });

  return updated;
}

export async function completeDemo(user: TokenPayload, demoId: number, notes?: string) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: { lead: true, handler: true },
  });
  if (!demo) throw { status: 404, message: 'Demo not found' };

  // Was `!['MD', 'ADMIN'].includes(user.roles[0])` — only ever checked the
  // FIRST role in the array, so a multi-role MD/Admin whose token happened to
  // list another role first would be wrongly rejected. Check the whole array.
  if (demo.handler_id !== user.employeeId && !isMdOrAdmin(user)) {
    throw { status: 403, message: 'Only the assigned demo handler can complete this demo' };
  }

  // Was a raw `p.lead.update({ data: { status: 'DEMO_COMPLETED' } } )` with no
  // guard at all — it would force ANY lead status straight to DEMO_COMPLETED
  // (even e.g. BOOKED or NEGOTIATION), bypassing the workflow entirely. Route
  // through the same engine every other transition in this codebase uses.
  await p.$transaction(async (tx: import('@prisma/client').Prisma.TransactionClient) => {
    await WorkflowEngine.transitionLead(tx, demo.lead_id, 'DEMO_COMPLETED', {
      actor: user,
      entity: demo.lead,
    });
  });

  // Add notes to timeline
  await p.leadActivity.create({
    data: {
      lead_id: demo.lead_id,
      actor_id: user.employeeId,
      activity_type: 'DEMO_COMPLETED',
      notes: notes || 'Demo completed successfully.',
    },
  });

  return demo;
}

export async function cancelDemo(user: TokenPayload, demoId: number, notes?: string) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: { lead: true, handler: true },
  });
  if (!demo) throw { status: 404, message: 'Demo not found' };

  if (demo.handler_id !== user.employeeId && !isMdOrAdmin(user)) {
    throw { status: 403, message: 'Only the assigned demo handler can cancel this demo' };
  }

  // Delete the demo record
  await p.demo.delete({
    where: { id: demoId },
  });

  // Revert Lead status to QUALIFIED
  await p.lead.update({
    where: { id: demo.lead_id },
    data: { status: 'QUALIFIED' },
  });

  // Add notes to timeline
  await p.leadActivity.create({
    data: {
      lead_id: demo.lead_id,
      actor_id: user.employeeId,
      activity_type: 'STATUS_CHANGED',
      notes: `Demo cancelled by handler. ${notes ? 'Reason: ' + notes : ''}`,
    },
  });

  // Notify telecaller
  await p.notification.create({
    data: {
      employee_id: demo.lead.assigned_to_id || demo.lead.created_by_id || 1,
      type: 'SYSTEM_ALERT',
      title: `Demo Cancelled: ${demo.lead.customer_name}`,
      message: `The demo for ${demo.lead.customer_name} was cancelled by the handler.`,
    },
  });

  return demo;
}

// reassignDemo: route a PENDING demo to a different handler
export async function reassignDemo(
  user: TokenPayload,
  demoId: number,
  newHandlerId: number,
  reason?: string,
) {
  const demo = await p.demo.findFirst({
    where: { id: demoId, lead: { company_id: user.companyId } },
    include: { lead: true, handler: true },
  });
  if (!demo) throw { status: 404, message: 'Demo not found' };
  if (demo.status !== 'PENDING') throw { status: 409, message: 'Can only reassign PENDING demos' };

  const newHandler = await p.employee.findFirst({
    where: { id: newHandlerId, company_id: user.companyId },
  });
  if (!newHandler) throw { status: 404, message: 'Target handler not found' };

  // Update the demo handler
  await p.demo.update({
    where: { id: demoId },
    data: {
      handler_id: newHandlerId,
      status: 'PENDING', // stays pending for new handler
    },
  });

  // Activity log
  await p.leadActivity.create({
    data: {
      lead_id: demo.lead_id,
      actor_id: user.employeeId,
      activity_type: 'DEMO_REASSIGNED',
      notes: reason
        ? `Demo reassigned from ${demo.handler?.full_name || 'unknown'} to ${newHandler.full_name}. Reason: ${reason}`
        : `Demo reassigned from ${demo.handler?.full_name || 'unknown'} to ${newHandler.full_name}.`,
    },
  });

  // Notify new handler
  await p.notification.create({
    data: {
      employee_id: newHandlerId,
      type: 'DEMO_ASSIGNED',
      title: `Demo Assigned to You: ${demo.lead.customer_name}`,
      message: `A demo for ${demo.lead.customer_name} (${demo.lead.lead_code}) has been routed to you. Scheduled: ${new Date(demo.scheduled_at).toLocaleString()}.`,
    },
  });

  // Notify old handler
  if (demo.handler_id && demo.handler_id !== newHandlerId) {
    await p.notification.create({
      data: {
        employee_id: demo.handler_id,
        type: 'SYSTEM_ALERT',
        title: `Demo Reassigned: ${demo.lead.customer_name}`,
        message: `Your demo for ${demo.lead.customer_name} has been reassigned to ${newHandler.full_name}.`,
      },
    });
    // Web push to old handler
    notifyEmployee(
      demo.handler_id,
      {
        type: 'SYSTEM_ALERT',
        title: `Demo Reassigned: ${demo.lead.customer_name}`,
        message: `Your demo has been reassigned to ${newHandler.full_name}.`,
      },
      { skipDbNotification: true },
    ).catch((err: any) => logger.error('[WebPush] Demo reassign old:', err));
  }

  // Web push to new handler
  notifyEmployee(
    newHandlerId,
    {
      type: 'DEMO_ASSIGNED',
      title: `Demo Assigned to You: ${demo.lead.customer_name}`,
      message: `A demo for ${demo.lead.customer_name} (${demo.lead.lead_code}) has been routed to you.`,
    },
    { skipDbNotification: true },
  ).catch((err: any) => logger.error('[WebPush] Demo reassign new:', err));

  return await p.demo.findFirst({
    where: { id: demoId },
    include: { lead: true, handler: true },
  });
}
