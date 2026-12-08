import { pmScope, pmMaySee } from '../authz/pmScope';
import { prisma } from '../lib/prisma';
import { PrismaClient, Opportunity, Prisma } from '@prisma/client';
import { TokenPayload } from '../utils/jwt';
import { OpportunityPolicy } from '../policies/opportunity.policy';
// AppError straight from lead/errors: importing lead.service here closes an
// import loop (lead/status -> opportunity.service -> lead.service) that left
// LeadService.updateLeadStatus undefined when md.ts loaded first (2026-11-16).
import { AppError } from './lead/errors';
import { WorkflowEngine } from '../workflows/workflowEngine';
import { WorkflowDomain } from '../workflows/types';
import { CustomerService } from './customer.service';
import { BookingService } from './booking.service';
import { buildSiteVisitScope } from '../authz/dataScope';

export class OpportunityService {
  /**
   * 1. Create an Opportunity from a Lead.
   */
  static async createFromLead(
    user: TokenPayload,
    data: {
      lead_id: number;
      owner_id?: number;
      project_id?: number;
      property_id?: number;
      project_unit_id?: number;
      expected_value?: number;
      probability?: number;
      budget_min?: number;
      budget_max?: number;
    },
  ) {
    const { lead_id, project_id, property_id, project_unit_id, ...opportunityData } = data;
    const owner_id = data.owner_id || user.employeeId;

    // 1. Validate Lead and Company Association
    const lead = await prisma.lead.findFirst({
      where: { id: lead_id, company_id: user.companyId },
    });
    if (!lead) {
      throw new AppError(404, 'Lead not found');
    }

    // Check if user has permission to mutate this Lead
    // Typically verified by LeadPolicy, but for now we enforce company boundary strictly

    // 2. Validate Owner (Employee)
    const owner = await prisma.employee.findFirst({
      where: { id: owner_id, company_id: user.companyId },
    });
    if (!owner) {
      throw new AppError(400, 'Owner assignment not allowed or not found');
    }

    // 3. Validate Project (if provided)
    if (project_id) {
      const project = await prisma.project.findFirst({
        where: { id: project_id, company_id: user.companyId },
      });
      if (!project) {
        throw new AppError(404, 'Project not found');
      }
    }

    // 4. Validate Property (if provided)
    if (property_id) {
      const property = await prisma.property.findFirst({
        where: { id: property_id, company_id: user.companyId },
        include: { project: true },
      });
      if (!property) {
        throw new AppError(404, 'Property not found');
      }

      // Ensure property and project match if both are provided
      if (project_id && property.project_id !== project_id) {
        throw new AppError(400, 'Property does not belong to the specified Project');
      }
    }

    // 4b. Validate Project Unit (if provided) — a unit always belongs to
    // exactly one project, so it's simpler than the property case: no
    // "project matches" check needed, its own project_id is authoritative.
    if (project_unit_id) {
      const unit = await prisma.projectUnit.findFirst({
        where: { id: project_unit_id, company_id: user.companyId },
      });
      if (!unit) {
        throw new AppError(404, 'Project unit not found');
      }
      if (project_id && unit.project_id !== project_id) {
        throw new AppError(400, 'Project unit does not belong to the specified Project');
      }
    }

    // Proceed to create Opportunity within a transaction to also update Lead status and create History
    const result = await prisma.$transaction(async (tx) => {
      const opportunity = await tx.opportunity.create({
        data: {
          company_id: user.companyId || 1,
          opportunity_code: `OPP-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          lead_id: lead_id,
          source: lead.source,
          campaign: lead.campaign,
          utm_source: lead.utm_source,
          utm_medium: lead.utm_medium,
          utm_campaign: lead.utm_campaign,
          owner_id: owner_id || 1,
          project_id: project_id,
          property_id: property_id,
          project_unit_id: project_unit_id,
          budget_min: opportunityData.budget_min,
          budget_max: opportunityData.budget_max,
          expected_value: opportunityData.expected_value,
          probability: opportunityData.probability,
        },
      });

      // §4: the Opportunity is a subordinate commercial record, not a competing
      // pipeline. Per §1, the lead enters NEGOTIATION from SITE_VISIT_COMPLETED
      // when an interested outcome exists. We advance it through the workflow
      // engine (the only authority allowed to write Lead.status) rather than a
      // raw update. OPPORTUNITY_OPEN no longer exists.
      if (lead.status === 'SITE_VISIT_COMPLETED') {
        await WorkflowEngine.transitionLead(tx, lead_id, 'NEGOTIATION', {
          actor: user,
          entity: { ...lead, opportunities: [opportunity] },
        });
      }

      return opportunity;
    });

    return result;
  }

  /**
   * §4 (transaction-scoped): auto-create an Opportunity when a Lead enters
   * NEGOTIATION, inside the caller's existing Prisma transaction.
   *
   * Unlike the public `createFromLead` (which is a standalone route handler),
   * this is invoked by LeadService.updateLeadStatus after the workflow engine
   * has approved the SITE_VISIT_COMPLETED → NEGOTIATION transition. Opportunity
   * is a subordinate commercial record (spec §0): Lead.status stays the only
   * macro-status source of truth.
   */
  static async createFromLeadTx(
    tx: Prisma.TransactionClient,
    lead: {
      id: number;
      company_id: number;
      source?: string | null;
      campaign?: string | null;
      utm_source?: string | null;
      utm_medium?: string | null;
      utm_campaign?: string | null;
    },
    actingEmployeeId: number,
    interestedPropertyId?: number | null,
    interestedProjectUnitId?: number | null,
    opts?: {
      /** Used when no property/unit price is available. */
      expectedValue?: number | null;
      /** True when expectedValue is a guess (e.g. the lead's budget), not a unit's price. */
      estimate?: boolean;
      projectId?: number | null;
      budgetMin?: number | null;
      budgetMax?: number | null;
    },
  ) {
    // Avoid duplicates if an Opportunity was already created for this lead.
    const existing = await tx.opportunity.findFirst({ where: { lead_id: lead.id } });
    if (existing) return existing;

    const property = interestedPropertyId
      ? await tx.property.findFirst({ where: { id: interestedPropertyId } })
      : null;
    const projectUnit = interestedProjectUnitId
      ? await tx.projectUnit.findFirst({ where: { id: interestedProjectUnitId } })
      : null;

    const currentYear = new Date().getFullYear();
    const seq = await tx.opportunity.count({
      where: { company_id: lead.company_id, created_at: { gte: new Date(`${currentYear}-01-01`) } },
    });

    return await tx.opportunity.create({
      data: {
        opportunity_code: `RRH-OPP-${currentYear}-${(seq + 1).toString().padStart(4, '0')}`,
        company_id: lead.company_id,
        lead_id: lead.id,
        owner_id: actingEmployeeId,
        // A price of 0 means "not priced yet", not "worth nothing".
        expected_value:
          (property?.final_price || null) ??
          (projectUnit?.final_price || null) ??
          opts?.expectedValue ??
          null,
        // An estimated value starts at the lowest confidence.
        probability: opts?.estimate ? 10 : 30,
        project_id: opts?.projectId ?? projectUnit?.project_id ?? null,
        budget_min: opts?.budgetMin ?? null,
        budget_max: opts?.budgetMax ?? null,
        expected_close_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        source: lead.source ?? null,
        campaign: lead.campaign ?? null,
        utm_source: lead.utm_source ?? null,
        utm_medium: lead.utm_medium ?? null,
        utm_campaign: lead.utm_campaign ?? null,
        ...(interestedPropertyId
          ? { property_id: interestedPropertyId }
          : interestedProjectUnitId
            ? { project_unit_id: interestedProjectUnitId }
            : {}),
      },
    });
  }

  /**
   * 2. Update Opportunity Commercial Fields
   */
  static async updateOpportunity(
    user: TokenPayload,
    id: number,
    data: {
      project_id?: number;
      property_id?: number;
      project_unit_id?: number;
      other_inventory?: string | null;
      expected_value?: number;
      probability?: number;
      budget_min?: number;
      budget_max?: number;
      expected_close_date?: Date;
    },
  ) {
    const opp = await prisma.opportunity.findFirst({ where: { id, company_id: user.companyId } });
    if (!opp) throw new AppError(404, 'Opportunity not found');

    if (!OpportunityPolicy.canMutate(user, opp) || !(await pmMaySee(user, 'opportunity', id))) {
      throw new AppError(403, 'Unauthorized to update this Opportunity');
    }

    // Validate Project
    if (data.project_id) {
      const project = await prisma.project.findFirst({
        where: { id: data.project_id, company_id: user.companyId },
      });
      if (!project) {
        throw new AppError(404, 'Project not found');
      }
    }

    // Validate Property
    if (data.property_id) {
      const property = await prisma.property.findFirst({
        where: { id: data.property_id, company_id: user.companyId },
      });
      if (!property) {
        throw new AppError(404, 'Property not found');
      }
    }

    // Validate Project Unit
    if (data.project_unit_id) {
      const unit = await prisma.projectUnit.findFirst({
        where: { id: data.project_unit_id, company_id: user.companyId },
      });
      if (!unit) {
        throw new AppError(404, 'Project unit not found');
      }
    }

    const otherInventory =
      typeof data.other_inventory === 'string' ? data.other_inventory.trim() : null;
    if (otherInventory && otherInventory.length < 2) {
      throw new AppError(400, 'Enter the project or property name.');
    }
    const choosingOther = !!otherInventory;

    return await prisma.opportunity.update({
      where: { id },
      data: {
        project_id: choosingOther ? null : data.project_id,
        // An outside project replaces any CRM property or unit; picking a CRM
        // one clears the outside name.
        ...(choosingOther
          ? {
              other_inventory: otherInventory!.slice(0, 160),
              property_id: null,
              project_unit_id: null,
            }
          : data.property_id !== undefined || data.project_unit_id !== undefined
            ? { other_inventory: null }
            : {}),
        // Switching the target (property <-> unit) clears whichever one
        // wasn't just provided, so the record never ends up pointing at a
        // stale item from before the switch.
        ...(!choosingOther && data.property_id !== undefined
          ? { property_id: data.property_id, project_unit_id: null }
          : {}),
        ...(!choosingOther && data.project_unit_id !== undefined
          ? { project_unit_id: data.project_unit_id, property_id: null }
          : {}),
        expected_value: data.expected_value,
        probability: data.probability,
        budget_min: data.budget_min,
        budget_max: data.budget_max,
        expected_close_date: data.expected_close_date,
      },
    });
  }

  /**
   * Get all Opportunities for a given Lead, enforcing company isolation.
   */
  static async getOpportunitiesByLead(user: TokenPayload, lead_id: number) {
    const opps = await prisma.opportunity.findMany({
      where: {
        lead_id,
        company_id: user.companyId,
        ...pmScope.opportunity(user),
      },
      include: {
        project: { select: { id: true, name: true } },
        property: { select: { id: true, title: true, property_code: true } },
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
        owner: { select: { id: true, full_name: true, employee_code: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    // Check visibility via OpportunityPolicy
    return opps.filter((opp) => OpportunityPolicy.canView(user, opp));
  }

  /**
   * 4. List Opportunities with Company Scope, Filtering, Sorting, and Pagination
   */
  static async getOpportunities(
    user: TokenPayload,
    filters: {
      owner_id?: string | number;
      project_id?: string | number;
      property_id?: string | number;
      date_from?: string;
      date_to?: string;
      expected_close_from?: string;
      expected_close_to?: string;
      sort_by?: string;
      sort_order?: string;
      limit?: string | number;
      offset?: string | number;
    } = {},
  ) {
    const policyWhere = OpportunityPolicy.canList(user);

    const where: any = {
      AND: [policyWhere],
    };

    if (filters.owner_id) where.AND.push({ owner_id: Number(filters.owner_id) });
    if (filters.project_id) where.AND.push({ project_id: Number(filters.project_id) });
    if (filters.property_id) where.AND.push({ property_id: Number(filters.property_id) });

    // Date range filters
    if (filters.date_from || filters.date_to) {
      const dateFilter: any = {};
      if (filters.date_from) dateFilter.gte = new Date(filters.date_from);
      if (filters.date_to) dateFilter.lte = new Date(filters.date_to);
      where.AND.push({ created_at: dateFilter });
    }

    if (filters.expected_close_from || filters.expected_close_to) {
      const closeFilter: any = {};
      if (filters.expected_close_from) closeFilter.gte = new Date(filters.expected_close_from);
      if (filters.expected_close_to) closeFilter.lte = new Date(filters.expected_close_to);
      where.AND.push({ expected_close_date: closeFilter });
    }

    // Sorting
    const allowedSortFields = [
      'created_at',
      'updated_at',
      'expected_value',
      'probability',
      'expected_close_date',
    ];
    const sortBy = allowedSortFields.includes(filters.sort_by || '')
      ? filters.sort_by!
      : 'updated_at';
    const sortOrder = filters.sort_order === 'asc' ? 'asc' : 'desc';

    // Pagination
    const limit = Math.min(Math.max(Number(filters.limit) || 50, 1), 200);
    const offset = Math.max(Number(filters.offset) || 0, 0);

    const [opportunities, total] = await Promise.all([
      prisma.opportunity.findMany({
        where,
        include: {
          lead: { select: { id: true, customer_name: true, phone: true, status: true } },
          owner: { select: { id: true, full_name: true, employee_code: true } },
          project: { select: { id: true, name: true } },
          property: { select: { id: true, title: true, property_code: true } },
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
        orderBy: { [sortBy]: sortOrder },
        take: limit,
        skip: offset,
      }),
      prisma.opportunity.count({ where }),
    ]);

    return { opportunities, total, limit, offset };
  }

  /**
   * 5. Get Single Opportunity Dossier
   */
  static async getOpportunityById(user: TokenPayload, id: number) {
    const opp = await prisma.opportunity.findFirst({
      where: { id, company_id: user.companyId },
      include: {
        lead: true,
        owner: { select: { id: true, full_name: true, employee_code: true } },
        project: true,
        property: true,
        project_unit: { include: { project: { select: { id: true, name: true } } } },
        tasks: true,
        // Only the visits the caller may see, not every visit of the opportunity.
        site_visits: { where: await buildSiteVisitScope(user) },
      },
    });

    if (!opp || opp.company_id !== user.companyId) throw new AppError(404, 'Opportunity not found');

    if (!OpportunityPolicy.canView(user, opp) || !(await pmMaySee(user, 'opportunity', opp.id))) {
      throw new AppError(403, 'Unauthorized to view this Opportunity');
    }

    return opp;
  }

  /**
   * 6. Comprehensive Pipeline Metrics (Company + Policy Scoped)
   */
  static async getPipelineMetrics(user: TokenPayload) {
    const policyWhere = OpportunityPolicy.canList(user);

    // Fetch all opportunities the user can see (scoped at DB level)
    const allOpps = await prisma.opportunity.findMany({
      where: policyWhere,
      select: {
        id: true,
        lead: { select: { status: true } },
        expected_value: true,
        probability: true,
        drop_reason: true,
        owner_id: true,
        project_id: true,
        property_id: true,
        created_at: true,
        owner: { select: { id: true, full_name: true } },
        project: { select: { id: true, name: true } },
        property: { select: { id: true, title: true } },
      },
    });

    const TERMINAL_STAGES = ['BOOKED', 'DROPPED'];
    // A customer in Re-matching has no property yet: not part of the open value until they do.
    const activeOpps = allOpps.filter(
      (o) => ![...TERMINAL_STAGES, 'RE_MATCHING'].includes(o.lead?.status || ''),
    );
    const now = Date.now();

    // --- Count by stage ---
    const countByStage: Record<string, number> = {};
    allOpps.forEach((o) => {
      const stage = o.lead?.status || 'UNKNOWN';
      countByStage[stage] = (countByStage[stage] || 0) + 1;
    });

    // --- Pipeline values ---
    let totalExpectedValue = 0;
    let totalWeightedValue = 0;
    activeOpps.forEach((o) => {
      const val = Number(o.expected_value || 0);
      const prob = Number(o.probability || 0);
      totalExpectedValue += val;
      totalWeightedValue += val * (prob / 100);
    });

    // --- Owner segmentation ---
    const ownerMap = new Map<
      number,
      { name: string; count: number; value: number; weighted: number }
    >();
    activeOpps.forEach((o) => {
      const entry = ownerMap.get(o.owner_id) || {
        name: o.owner?.full_name || 'Unknown',
        count: 0,
        value: 0,
        weighted: 0,
      };
      entry.count++;
      entry.value += Number(o.expected_value || 0);
      entry.weighted += (Number(o.expected_value || 0) * Number(o.probability || 0)) / 100;
      ownerMap.set(o.owner_id, entry);
    });

    // --- Project segmentation ---
    const projectMap = new Map<number, { name: string; count: number; value: number }>();
    activeOpps
      .filter((o) => o.project_id)
      .forEach((o) => {
        const entry = projectMap.get(o.project_id!) || {
          name: o.project?.name || 'Unknown',
          count: 0,
          value: 0,
        };
        entry.count++;
        entry.value += Number(o.expected_value || 0);
        projectMap.set(o.project_id!, entry);
      });

    // --- Property segmentation ---
    const propertyMap = new Map<number, { title: string; count: number; value: number }>();
    activeOpps
      .filter((o) => o.property_id)
      .forEach((o) => {
        const entry = propertyMap.get(o.property_id!) || {
          title: o.property?.title || 'Unknown',
          count: 0,
          value: 0,
        };
        entry.count++;
        entry.value += Number(o.expected_value || 0);
        propertyMap.set(o.property_id!, entry);
      });

    // --- Terminal states ---
    const droppedOpps = allOpps.filter((o) => o.lead?.status === 'DROPPED');
    const droppedReasons: Record<string, number> = {};
    droppedOpps.forEach((o) => {
      const reason = o.drop_reason || 'No reason provided';
      droppedReasons[reason] = (droppedReasons[reason] || 0) + 1;
    });

    const bookingInitiatedCount = allOpps.filter(
      (o) => o.lead?.status === 'BOOKING_INITIATED',
    ).length;
    const bookedCount = allOpps.filter((o) => o.lead?.status === 'BOOKED').length;

    // --- Opportunity age ---
    const ages = activeOpps.map((o) =>
      Math.round((now - new Date(o.created_at).getTime()) / 86400000),
    );
    const avgAgeDays =
      ages.length > 0 ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length) : 0;

    return {
      activeCount: activeOpps.length,
      totalCount: allOpps.length,
      totalExpectedValue,
      totalWeightedValue,
      countByStage,
      byOwner: Array.from(ownerMap.entries()).map(([id, d]) => ({ owner_id: id, ...d })),
      byProject: Array.from(projectMap.entries()).map(([id, d]) => ({ project_id: id, ...d })),
      byProperty: Array.from(propertyMap.entries()).map(([id, d]) => ({ property_id: id, ...d })),
      droppedCount: droppedOpps.length,
      droppedReasons,
      bookingInitiatedCount,
      bookedCount,
      avgAgeDays,
    };
  }

  /**
   * Phase 9 Packet 3 - Opportunity -> Customer -> Booking Integration
   * Convert an Opportunity into a Booking atomically.
   */
  static async convertToBooking(user: TokenPayload, opportunityId: number, dto: any) {
    // 1. Verify Opportunity exists and is accessible
    const opp = await prisma.opportunity.findFirst({
      where: { id: opportunityId, company_id: user.companyId },
      include: { property: true, lead: true },
    });

    if (!opp) {
      throw new AppError(404, 'Opportunity not found or access denied');
    }

    if (!OpportunityPolicy.canMutate(user, opp) || !(await pmMaySee(user, 'opportunity', opp.id))) {
      throw new AppError(403, 'Unauthorized to convert this Opportunity');
    }

    // 2. Validate Stage (via Lead)
    if (opp.lead.status !== 'BOOKING_INITIATED') {
      throw new AppError(
        400,
        'Lead must be in BOOKING_INITIATED status to convert Opportunity to booking',
      );
    }

    // 3. Check existing booking (Idempotency)
    if (opp.booking_id) {
      const existingBooking = await BookingService.getBookingById(user, opp.booking_id);
      return existingBooking; // safely return existing booking
    }

    if (!opp.property_id && !opp.project_unit_id && !opp.other_inventory) {
      throw new AppError(
        400,
        'Opportunity must have a property or project unit assigned before booking',
      );
    }

    // 4. Atomic Transaction Envelope
    return await prisma.$transaction(async (tx) => {
      // Step A: Resolve Customer
      const customer = await CustomerService.upsertFromLead(user, opp.lead_id, tx);

      // Step B: Create Booking (with Packet 2 property/unit lock — see
      // services/inventory/reference.ts's resolveInventoryRef for the XOR)
      const bookingDto = {
        ...dto,
        customer_id: customer.id,
        property_id: opp.property_id,
        project_unit_id: opp.project_unit_id,
        other_inventory: opp.other_inventory,
        // Phase 12-1: propagate the Opportunity's attribution onto the Booking
        // (DTO overrides if explicitly provided, else inherit from the Opportunity).
        source: dto.source ?? opp.source ?? null,
        campaign: dto.campaign ?? opp.campaign ?? null,
        utm_source: dto.utm_source ?? opp.utm_source ?? null,
        utm_medium: dto.utm_medium ?? opp.utm_medium ?? null,
        utm_campaign: dto.utm_campaign ?? opp.utm_campaign ?? null,
        // Override any provided amounts with the agreed opportunity value if needed,
        // but typically DTO provides exact booking token/agreed price.
      };

      const booking = await BookingService.createBooking(user, bookingDto, tx);

      // Step C: Atomically link Booking to Opportunity
      const oppUpdate = await tx.opportunity.updateMany({
        where: { id: opportunityId, booking_id: null },
        data: { booking_id: booking.id },
      });

      if (oppUpdate.count === 0) {
        // Another concurrent request beat us to it
        throw new AppError(409, 'Opportunity has already been converted to a booking');
      }

      return booking;
    });
  }
}
