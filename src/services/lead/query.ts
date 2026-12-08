import { prisma } from '../../lib/prisma';
import { TokenPayload } from '../../utils/jwt';
import { Roles, Permissions } from '../../shared';
import { can } from '../../authz/authorization';
import { buildLeadScope, getAccessibleCompanyIds } from '../../authz/dataScope';
import { LeadPolicy } from '../../policies/lead.policy';
import { AppError } from './errors';

const p = prisma;

/**
 * Leads that fell through auto-distribution entirely (findBestAssigneeForLead
 * found no eligible telecaller at creation/recovery time — see
 * utils/distributionService.ts) and so were never assigned to anyone. Rare in
 * practice, but with no other route to them they'd otherwise sit invisible
 * forever. Scoped to the requester's accessible companies, not their
 * personal team, since by definition no one owns these yet. A channel
 * partner's own customer (cp_owner_id) is not waiting for an owner of ours.
 */
export async function getUnclaimedLeads(user: TokenPayload) {
  const companyIds = await getAccessibleCompanyIds(user);
  return p.lead.findMany({
    where: {
      company_id: user.roles.includes(Roles.ADMIN) ? undefined : { in: companyIds },
      assigned_to_id: null,
      cp_owner_id: null,
      referred_to_cp_id: null,
      status: 'NEW',
    },
    include: {
      created_by: { select: { id: true, employee_code: true, full_name: true } },
      preferred_locations: { orderBy: { sort_order: 'asc' } },
    },
    orderBy: { created_at: 'desc' }, // latest first (owner, 2026-11-14)
    take: 200, // a banner to act on, not an archive
  });
}

export interface LeadListFilters {
  status?: string;
  source?: string;
  /** Why it was dropped (Lead.exit_reason), e.g. OTHER_COMPANY_SALESPERSON. */
  exit_reason?: string;
  q?: string;
  assigned_to_id?: number;
  created_by_id?: number;
  /** Only leads the user owns (assigned to or created by). */
  my_leads?: boolean;
  /** Only these leads (an MD dashboard list). */
  ids?: number[];
  /** Only leads nobody owns yet. */
  unassigned?: boolean;
  /** Only leads created at or after this instant. */
  created_from?: Date;
  /** Only leads created before this instant. */
  created_to?: Date;
}

/**
 * The caller's scope AND the user-chosen filters. Combined with AND (never
 * spread together) because buildLeadScope can itself return an OR, and a
 * spread would let a filter key silently overwrite part of the scope.
 */
async function buildFilteredLeadWhere(user: TokenPayload, filters: LeadListFilters) {
  const scope = await buildLeadScope(user);
  const extra: Record<string, unknown>[] = [];
  if (filters.status) {
    if (filters.status === 'ACTIVE') {
      extra.push({ status: { notIn: ['DROPPED', 'LOST'] } });
    } else {
      const statuses = filters.status.split(',').filter(Boolean);
      extra.push({ status: statuses.length > 1 ? { in: statuses } : statuses[0] });
    }
  }
  if (filters.source) extra.push({ source: filters.source });
  if (filters.exit_reason) extra.push({ exit_reason: filters.exit_reason });
  if (filters.assigned_to_id) extra.push({ assigned_to_id: filters.assigned_to_id });
  if (filters.created_by_id) extra.push({ created_by_id: filters.created_by_id });
  if (filters.my_leads) {
    // Current owner of the lead is the employee currently assigned to it
    extra.push({ assigned_to_id: user.employeeId });
  }
  if (filters.ids) extra.push({ id: { in: filters.ids } });
  if (filters.unassigned)
    extra.push({ assigned_to_id: null, cp_owner_id: null, referred_to_cp_id: null });
  if (filters.created_from) extra.push({ created_at: { gte: filters.created_from } });
  if (filters.created_to) extra.push({ created_at: { lt: filters.created_to } });
  const q = filters.q?.trim();
  if (q) {
    extra.push({
      OR: [
        { customer_name: { contains: q } },
        { phone: { contains: q } },
        { lead_code: { contains: q } },
      ],
    });
  }
  return extra.length ? { AND: [scope, ...extra] } : scope;
}

/** Lead counts by status for the caller's scope -- real totals, not page lengths. */
export async function getLeadSummary(user: TokenPayload, filters: LeadListFilters = {}) {
  const where = await buildFilteredLeadWhere(user, { ...filters, status: undefined });
  const rows = await p.lead.groupBy({ by: ['status'], where, _count: { _all: true } });
  const byStatus: Record<string, number> = {};
  let total = 0;
  let active = 0;
  for (const r of rows) {
    byStatus[r.status] = r._count._all;
    total += r._count._all;
    if (r.status !== 'DROPPED' && r.status !== 'LOST') {
      active += r._count._all;
    }
  }
  return { total, active, byStatus };
}

export async function getLeads(
  user: TokenPayload,
  take: number = 50,
  skip: number = 0,
  filters: LeadListFilters = {},
) {
  const whereCondition = await buildFilteredLeadWhere(user, filters);

  // `total` (of the full scoped set, not just this page) lets a caller with
  // more leads than fit in one response show real "Showing X of Y" text and
  // decide whether to page/load-more, instead of a truncated fetch quietly
  // looking complete — see leads.ts's GET / for the same lesson learned
  // twice already at lower limits (20, then 500).
  const [leads, total] = await Promise.all([
    p.lead.findMany({
      where: whereCondition,
      take,
      skip,
      include: {
        assigned_to: { select: { id: true, employee_code: true, full_name: true, phone: true } },
        created_by: { select: { id: true, employee_code: true, full_name: true } },
        introduced_by: { select: { id: true, employee_code: true, full_name: true } },
        referral_employee: { select: { id: true, employee_code: true, full_name: true } },
        activities: {
          orderBy: { created_at: 'desc' },
          take: 5,
          include: { actor: { select: { id: true, employee_code: true, full_name: true } } },
        },
        preferred_locations: { orderBy: { sort_order: 'asc' } },
        converted_customer: { select: { customer_code: true } },
      },
      // id as a tie-breaker so offset paging never skips or repeats rows that
      // share a created_at (bulk imports create hundreds in the same second).
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }),
    p.lead.count({ where: whereCondition }),
  ]);

  return {
    leads: leads.map((lead) => {
      const canView = LeadPolicy.canView(user, lead);
      return {
        ...lead,
        introduced_by: canView ? lead.introduced_by : null, // RBAC enforcement for introduced_by
        can_edit: LeadPolicy.canMutate(user, lead),
      };
    }),
    total,
  };
}

/**
 * Phase 2.12: previously queried with no scope at all (`where: { id: leadId }`)
 * — any authenticated user holding the base LEADS_READ/LEADS_UPDATE
 * permission could fetch (and, via the PATCH /:id route, mutate) any lead
 * in the entire system, including other companies', since this method's
 * only "authorization" was computing `canView`/`can_edit` as informational
 * response fields, never gating access on them. `getLeads` (the list
 * endpoint) already scopes correctly via `buildLeadScope` — this brings the
 * single-record fetch in line with that established, correct pattern.
 */
export async function getLeadById(user: TokenPayload, leadId: number) {
  const scope = await buildLeadScope(user);
  const lead = await p.lead.findFirst({
    where: { id: leadId, ...scope },
    include: {
      assigned_to: { select: { id: true, employee_code: true, full_name: true, phone: true } },
      created_by: { select: { id: true, employee_code: true, full_name: true } },
      introduced_by: { select: { id: true, employee_code: true, full_name: true } },
      referral_employee: { select: { id: true, employee_code: true, full_name: true } },
      activities: {
        orderBy: { created_at: 'desc' },
        include: { actor: { select: { id: true, employee_code: true, full_name: true } } },
      },
      preferred_locations: { orderBy: { sort_order: 'asc' } },
      converted_customer: { select: { customer_code: true } },
    },
  });
  if (!lead) {
    // AppError (not a plain Error) so routes/leads.ts's handleServiceError
    // maps this to 404, not a generic 500 — matters more now that an
    // out-of-scope lead (wrong company, not on your team) also lands here,
    // not just a genuinely nonexistent id.
    throw new AppError(404, 'Lead not found');
  }

  const canView = LeadPolicy.canView(user, lead);

  return {
    ...lead,
    introduced_by: canView ? lead.introduced_by : null,
    can_edit: LeadPolicy.canMutate(user, lead),
  };
}

export async function getDistributionMonitor(companyId: number) {
  const telecallers = await p.employee.findMany({
    where: {
      company_id: companyId,
      status: 'ACTIVE',
      roles: {
        some: { role: { name: Roles.TELECALLER } },
      },
    },
    select: { id: true, employee_code: true, full_name: true, department: true },
  });

  // Instead of N+1 queries, use grouping
  const activeLeadCounts = await p.lead.groupBy({
    by: ['assigned_to_id'],
    where: {
      assigned_to_id: { in: telecallers.map((t: any) => t.id) },
      status: {
        in: [
          'NEW',
          'ASSIGNED',
          'CONTACTED',
          'QUALIFIED',
          'DEMO_SCHEDULED',
          'DEMO_COMPLETED',
          'SITE_VISIT_SCHEDULED',
          'SITE_VISIT_COMPLETED',
          'RE_MATCHING',
          'NEGOTIATION',
          'BOOKING_INITIATED',
        ],
      },
    },
    _count: { _all: true },
  });

  const totalAssignedCounts = await p.lead.groupBy({
    by: ['assigned_to_id'],
    where: { assigned_to_id: { in: telecallers.map((t: any) => t.id) } },
    _count: { _all: true },
  });

  const totalWonCounts = await p.lead.groupBy({
    by: ['assigned_to_id'],
    where: { status: 'BOOKED', assigned_to_id: { in: telecallers.map((t: any) => t.id) } },
    _count: { _all: true },
  });

  const activeMap = new Map(activeLeadCounts.map((x: any) => [x.assigned_to_id, x._count._all]));
  const assignedMap = new Map(
    totalAssignedCounts.map((x: any) => [x.assigned_to_id, x._count._all]),
  );
  const wonMap = new Map(totalWonCounts.map((x: any) => [x.assigned_to_id, x._count._all]));

  const monitorData = telecallers.map((emp: any) => {
    const activeLeadCount = Number(activeMap.get(emp.id) || 0);
    const totalAssigned = Number(assignedMap.get(emp.id) || 0);
    const totalWon = Number(wonMap.get(emp.id) || 0);

    return {
      id: emp.id,
      employeeCode: emp.employee_code,
      fullName: emp.full_name || emp.employee_code,
      activeLeadCount,
      totalAssigned,
      totalWon,
      closureRate: totalAssigned > 0 ? ((totalWon / totalAssigned) * 100).toFixed(1) + '%' : '0.0%',
    };
  });

  const totalLeadsCount = await p.lead.count({ where: { company_id: companyId } });
  const unassignedCount = await p.lead.count({
    where: {
      company_id: companyId,
      assigned_to_id: null,
      cp_owner_id: null,
      referred_to_cp_id: null,
    },
  });

  return { totalLeadsCount, unassignedCount, telecallers: monitorData };
}

/**
 * The lead, if the caller may read it -- using the SAME visibility as the
 * lead list (buildLeadScope: every company they have access to, plus their
 * downstream team). These detail endpoints used LeadPolicy.canView instead,
 * which only allows the home company and the caller's own leads, so a
 * manager or team lead could see a lead in the list and then get 403 on its
 * matches / tasks / property interests.
 */
async function findReadableLead(user: TokenPayload, leadId: number) {
  if (!can(user, Permissions.LEADS_READ)) {
    throw new AppError(403, 'Forbidden: You do not have permission to read this lead');
  }
  const scope = await buildLeadScope(user);
  const lead = await p.lead.findFirst({ where: { id: leadId, ...scope } });
  if (!lead) throw new AppError(404, 'Lead not found');
  return lead;
}

export async function getMatches(user: TokenPayload, leadId: number) {
  await findReadableLead(user, leadId);

  // Call the matching engine (defined in matchingEngine.ts)
  // Note: To avoid circular imports or redefining the engine here, we imported it at the top.
  // However, findMatchingPropertiesForLead requires leadId.
  const { findMatchingPropertiesForLead } = require('../../utils/matchingEngine');
  const matches = await findMatchingPropertiesForLead(leadId);
  return matches;
}

export async function getLeadTasks(user: TokenPayload, leadId: number) {
  await findReadableLead(user, leadId);

  const tasks = await p.task.findMany({
    where: { lead_id: leadId },
    include: { assignee: { select: { id: true, full_name: true, employee_code: true } } },
    orderBy: [{ target_date: 'asc' }],
  });

  return tasks;
}

export async function getPropertyInterests(user: TokenPayload, leadId: number) {
  await findReadableLead(user, leadId);

  const interests = await p.leadPropertyInterest.findMany({
    where: { lead_id: leadId, is_active: true },
    include: {
      property: {
        select: {
          id: true,
          property_code: true,
          title: true,
          location: true,
          final_price: true,
          status: true,
          assigned_pm: { select: { id: true, full_name: true } },
        },
      },
      project_unit: {
        select: {
          id: true,
          unit_code: true,
          unit_number: true,
          flat_number: true,
          villa_number: true,
          plot_number: true,
          final_price: true,
          sales_status: true,
          project: { select: { id: true, name: true, location: true, assigned_pm_id: true } },
        },
      },
      creator: { select: { id: true, full_name: true } },
    },
    orderBy: { created_at: 'desc' },
  });

  return interests;
}
