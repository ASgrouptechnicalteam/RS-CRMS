import { markReferralBooked } from './lead/cpReferral';
import { markAssociateReferralBooked } from './lead/associateReferral';
import { inr, num } from '../utils/money';
import { pmScope, pmMaySee } from '../authz/pmScope';
import { prisma } from '../lib/prisma';
import { PrismaClient, Prisma } from '@prisma/client';
import { TokenPayload } from '../utils/jwt';
import { AppError } from './lead/errors';
import { BookingPolicy } from '../policies/booking.policy';
import {
  bookingAssociate,
  isManagerOnly,
  managerBookingScope,
  managerMaySee,
} from './managerBookings';
import { Roles } from '../shared';
import { getAccessibleCompanyIds } from '../authz/dataScope';
import { randomBytes } from 'crypto';
import { WorkflowEngine } from '../workflows/workflowEngine';
import { WorkflowDomain } from '../workflows/types';
import { logger } from '../utils/logger';
import { notifyEmployee } from '../utils/notifyEmployee';
import { PaymentService } from './payment.service';
import { cancelVisitsOfDroppedLead } from './siteVisit/leadDropped';
import {
  assertClaimable,
  claimInventoryLock,
  getInventoryPortalDetail,
  getInventoryTitle,
  inventoryConnect,
  lockInventoryRow,
  markInventoryBooked,
  refFromRecord,
  releaseInventoryLock,
  resolveInventoryRef,
  type InventoryRef,
} from './inventory/reference';
import { bookingsForLead, hasConfirmedBooking } from './lead/bookingLink';

const p = prisma;

// Property reservation lock duration (24h), consistent with Phase 9 inventory locking.
const LOCK_DURATION_MS = 24 * 60 * 60 * 1000;
// A booking form waiting for the MD holds its unit until the MD decides
// (decision 2026-10-17): the lock is simply set far ahead, and the MD's
// approve / reject (or a cancellation) ends it.
export const HOLD_UNTIL_DECIDED_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** Collected or recorded money on a cancelled booking is flagged for Finance to refund. */
const REFUNDABLE_PAYMENT_STATES = ['PENDING', 'SUCCESS'];

/**
 * Phase 2.8 (2026-09-06): the commercial Property lifecycle — LIVE → LOCKED
 * (createBooking) → BOOKED (confirmBooking), and released back to LIVE on
 * cancelBooking — deliberately lives here, outside `PropertyWorkflow`, per
 * the matching comment in `workflows/property.workflow.ts`: these
 * transitions are transactionally coupled to Booking/Customer/Opportunity/
 * Lead state in ways that engine's single-entity `canTransition()` can't
 * express. The inline guards in `createBooking` (LOCKED/BOOKED/SOLD/LIVE
 * checks below) are this domain's equivalent of a transition matrix.
 *
 * Found in passing, not fixed here (out of scope for this decision): nothing
 * in the codebase ever sets `Property.status = 'SOLD'` — the lifecycle stops
 * at BOOKED. `SOLD` is checked defensively in several places (this file,
 * `deriveAvailability`, `searchIntentBridge`) as if reachable, but has no
 * actual trigger (e.g. a "registration complete" action). Completing that is
 * a real feature addition needing its own product decision about when a
 * booking should be considered sold, not a workflow-engine question.
 */

interface CreateBookingInput {
  customer_id: number;
  /** Exactly one of property_id / project_unit_id. Validated by resolveInventoryRef. */
  property_id?: number | null;
  project_unit_id?: number | null;
  /** A project or property that is not in the CRM: no property, no unit, nothing to lock. */
  other_inventory?: string | null;
  // Always overwritten from the authenticated caller's own company in
  // createBooking() below — never trust a caller-supplied company_id here.
  company_id?: number;
  agreed_price: number;
  booking_amount: number;
  assigned_employee_id?: number;
  notes?: string;
  source?: string;
  campaign?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
}

/** Full RRH booking form payload — mirrors the physical form fields */
interface BookingFormInput {
  // Identity
  serial_no?: string;
  plot_no?: string;
  // Plot details
  area_sqyd?: number;
  facing?: string;
  // Pricing
  price_per_sqyd?: number;
  sale_price_per_sqyd?: number;
  charges_per_sqyd?: number;
  // Financial summary
  emi_months?: number;
  emi_charges?: number;
  emi_interest_rate?: number;
  total_cost?: number;
  total_cost_words?: string;
  // Booking receipt
  receipt_no?: string;
  receipt_date?: string; // ISO date string
  booking_amount_words?: string;
  // Referral
  referred_by?: string;
  referred_by_code?: string;
  // T&C acceptance
  tc_accepted_by_name?: string;
  // Legacy support
  is_legacy?: boolean;
  legacy_booking_date?: string; // ISO date string
  legacy_notes?: string;
}

/** Payload for the new booking initiation wizard (form + booking fields combined) */
interface InitiateBookingInput extends CreateBookingInput, BookingFormInput {
  /** How the booking amount was paid. */
  payment_method?: string;
  // New customer creation (inline, optional)
  new_customer?: {
    first_name: string;
    last_name?: string;
    phone: string;
    email?: string;
  };
}

// "Every project is a property": a booking is against exactly one of Property
// or ProjectUnit (see services/inventory/reference.ts), so both must be
// included — every caller that reads booking.property expecting it to be
// populated needs the equivalent booking.project_unit branch too. Neither
// getBookings nor getBookingById included ANY relation before this (not even
// customer), so the booking list/detail screens were rendering blank
// customer/property/payment fields for every booking.
const BOOKING_DISPLAY_INCLUDE = {
  customer: {
    select: { id: true, customer_code: true, first_name: true, last_name: true, phone: true },
  },
  property: true,
  project_unit: {
    include: {
      project: { select: { id: true, name: true, project_code: true, location: true, city: true } },
    },
  },
  assigned_employee: { select: { id: true, employee_code: true, full_name: true } },
} satisfies Prisma.BookingInclude;

/**
 * The booking's inventory: a CRM property or unit (locked while the booking
 * stands), or the name of an outside project (nothing to lock).
 */
function bookingInventory(dto: {
  property_id?: number | null;
  project_unit_id?: number | null;
  other_inventory?: string | null;
}): { ref: InventoryRef; other: null } | { ref: null; other: string } {
  const other = dto.other_inventory?.trim() || null;
  if (other) {
    if (dto.property_id != null || dto.project_unit_id != null) {
      throw new AppError(
        400,
        'Choose a property or unit from the CRM, or type an outside project, not both.',
      );
    }
    if (other.length < 2) throw new AppError(400, 'Enter the project or property name.');
    return { ref: null, other: other.slice(0, 160) };
  }
  return { ref: resolveInventoryRef(dto), other: null };
}

/** The money taken at booking can never be more than the price agreed. */
function assertBookingMoney(agreed: unknown, taken: unknown) {
  if (Number(taken) > Number(agreed)) {
    throw new AppError(400, 'The booking amount cannot be more than the agreed price.');
  }
}

export class BookingService {
  /** List bookings scoped to the user's company. */
  static async getBookings(user: TokenPayload, only?: number[]) {
    const bookings = await prisma.booking.findMany({
      // `only`: exactly the records of an MD dashboard list (it covers the MD's companies).
      where: only
        ? { id: { in: only }, company_id: { in: await getAccessibleCompanyIds(user) } }
        : {
            company_id: user.companyId,
            ...pmScope.booking(user),
            AND: [managerBookingScope(user), BookingPolicy.listScope(user)],
          },
      orderBy: { id: 'desc' },
      include: BOOKING_DISPLAY_INCLUDE,
      // Newest 1,000: the list had no limit and grows forever.
      take: 1000,
    });
    return bookings;
  }

  /**
   * One page of bookings with search, status and booking dates, plus totals worked out by the
   * database over every booking the person may see (not just the rows on screen).
   */
  static async pageBookings(
    user: TokenPayload,
    options: {
      limit: number;
      offset: number;
      q?: string;
      status?: string;
      from?: Date;
      to?: Date;
    },
  ) {
    const scope = {
      company_id: user.companyId,
      ...pmScope.booking(user),
      AND: [managerBookingScope(user), BookingPolicy.listScope(user)],
    };
    const filters: Prisma.BookingWhereInput[] = [];
    if (options.status) filters.push({ status: options.status });
    if (options.from) filters.push({ booking_date: { gte: options.from } });
    if (options.to) filters.push({ booking_date: { lt: options.to } });
    const q = options.q?.trim();
    if (q) {
      filters.push({
        OR: [
          { booking_code: { contains: q } },
          { plot_no: { contains: q } },
          { customer: { first_name: { contains: q } } },
          { customer: { last_name: { contains: q } } },
          { customer: { phone: { contains: q } } },
        ],
      });
    }
    const where = { AND: [scope, ...filters] };
    const [bookings, total, byStatus, withBalance, earned, outstanding] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { id: 'desc' },
        include: BOOKING_DISPLAY_INCLUDE,
        take: options.limit,
        skip: options.offset,
      }),
      prisma.booking.count({ where }),
      prisma.booking.groupBy({ by: ['status'], where: scope, _count: { _all: true } }),
      prisma.booking.count({
        where: { AND: [scope, { balance_amount: { gt: 0 }, status: { not: 'CANCELLED' } }] },
      }),
      prisma.booking.aggregate({
        where: { AND: [scope, { status: { in: ['CONFIRMED', 'COMPLETED'] } }] },
        _sum: { agreed_price: true, balance_amount: true },
      }),
      prisma.booking.aggregate({
        where: { AND: [scope, { balance_amount: { gt: 0 }, status: { not: 'CANCELLED' } }] },
        _sum: { balance_amount: true },
      }),
    ]);
    const counts: Record<string, number> = Object.fromEntries(
      byStatus.map((r) => [r.status, r._count._all]),
    );
    return {
      bookings,
      total,
      stats: {
        all: Object.values(counts).reduce((a, b) => a + b, 0),
        counts,
        with_balance: withBalance,
        revenue: Number(earned._sum.agreed_price || 0) - Number(earned._sum.balance_amount || 0),
        outstanding: Number(outstanding._sum.balance_amount || 0),
      },
    };
  }

  /** Fetch a single booking with company + policy scoping. */
  static async getBookingById(user: TokenPayload, id: number) {
    const booking = await prisma.booking.findFirst({
      where: { id },
      include: { ...BOOKING_DISPLAY_INCLUDE, payments: { orderBy: { payment_date: 'desc' } } },
    });
    if (!booking) {
      throw new AppError(404, 'Booking not found');
    }
    const allowed = isManagerOnly(user)
      ? await managerMaySee(user, id)
      : BookingPolicy.canView(user, booking) && (await pmMaySee(user, 'booking', id));
    if (!allowed) {
      throw new AppError(403, 'Unauthorized to view this booking');
    }
    return booking;
  }

  /** Phase 11 Portal handoff status for a booking. */
  static async getHandoffStatus(user: TokenPayload, id: number) {
    const booking = await BookingService.getBookingById(user, id);
    const mapping = await p.bookingPortalMapping.findFirst({
      where: { crms_booking_id: id },
    });
    return {
      crms_booking_id: id,
      crms_customer_id: booking.customer_id,
      handoff_status: mapping ? mapping.handoff_status : 'CREATED',
      portal_customer_id: mapping?.portal_customer_id ?? null,
      portal_booking_id: mapping?.portal_booking_id ?? null,
    };
  }

  /**
   * Create a booking atomically with concurrency-safe property claiming.
   * - When `tx` is supplied (opportunity conversion), operates inside that transaction.
   * - Otherwise it opens its own transaction with a bounded P2002 retry.
   */
  static async createBooking(
    user: TokenPayload,
    dto: CreateBookingInput,
    tx?: Prisma.TransactionClient,
  ) {
    // Tenant scope is ALWAYS derived from the authenticated caller, never trusted
    // from client/caller input — a caller-supplied company_id would let a user
    // (or a buggy internal caller) create a booking, and lock a property, under
    // a company they don't belong to.
    const scopedDto: CreateBookingInput & { company_id: number } = {
      ...dto,
      company_id: user.companyId,
    };

    if (tx) {
      return BookingService.claimAndCreate(tx, user, scopedDto);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await prisma.$transaction((client) =>
          BookingService.claimAndCreate(client, user, scopedDto),
        );
      } catch (err: any) {
        if ((err?.code === 'P2002' || err?.code === 'P2034') && attempt < 2) continue;
        throw err;
      }
    }
    throw new AppError(500, 'Failed to create booking after retries');
  }

  // company_id is guaranteed set by createBooking() before this internal method ever runs.
  private static async claimAndCreate(
    client: Prisma.TransactionClient,
    user: TokenPayload,
    dto: CreateBookingInput & { company_id: number },
  ) {
    // Serialize concurrent requests and read the property state via the same locking
    // (FOR UPDATE) read. A locking read always returns the latest committed row, so the
    // claim decision is never stale behind a REPEATABLE-READ snapshot (needed when this
    // runs inside an outer transaction that has already performed consistent reads).
    // A booking is against exactly one saleable item: a standalone Property or a
    // ProjectUnit. resolveInventoryRef rejects both-or-neither before any row is
    // touched — a booking pointing at two items is unrecoverable once money is
    // attached to it.
    const { ref, other } = bookingInventory(dto);
    const now = new Date();
    if (ref) {
      const locked = await lockInventoryRow(client, ref);

      // Never let a booking be created against another company's inventory, even
      // though company_id above is now always the caller's own — without this,
      // a staff member could still book/lock an item that belongs to the
      // other company under their own company's booking record.
      if (locked.company_id !== dto.company_id) {
        throw new AppError(404, `${locked.label} not found`);
      }
      assertClaimable(locked, now);
    }

    // Company-scope the customer. A non-existent customer is intentionally NOT
    // rejected here so the booking FK constraint surfaces a Prisma error (500),
    // matching the existing transaction rollback contract (lock is reverted).
    // An existing customer from another company is rejected, though -- the
    // lookup used to be fetched and then never checked.
    const customer = await client.customer.findUnique({ where: { id: dto.customer_id } });
    if (customer && customer.company_id !== dto.company_id) {
      throw new AppError(404, 'Customer not found');
    }

    let assignedEmployeeId = dto.assigned_employee_id ?? user.employeeId ?? null;
    if (assignedEmployeeId) {
      const emp = await client.employee.findUnique({ where: { id: assignedEmployeeId } });
    }

    assertBookingMoney(dto.agreed_price, dto.booking_amount);
    const balance = Math.max(0, Number(dto.agreed_price) - Number(dto.booking_amount));
    const count = await client.booking.count({ where: { company_id: dto.company_id } });
    const booking_code = `RRH-BK-${now.getFullYear()}-${String(count + 1).padStart(4, '0')}-${randomBytes(3).toString('hex')}`;

    const booking = await client.booking.create({
      data: {
        booking_code,
        company: { connect: { id: dto.company_id } },
        customer: { connect: { id: dto.customer_id } },
        ...(ref ? inventoryConnect(ref) : { other_inventory: other }),
        ...(assignedEmployeeId
          ? { assigned_employee: { connect: { id: assignedEmployeeId } } }
          : {}),
        agreed_price: Number(dto.agreed_price),
        booking_amount: Number(dto.booking_amount),
        balance_amount: balance,
        status: 'PENDING',
        notes: dto.notes ?? null,
        // Phase 12-1: carry attribution forward from the Opportunity/Lead so it
        // survives the Opportunity -> Booking conversion.
        source: dto.source ?? null,
        campaign: dto.campaign ?? null,
        utm_source: dto.utm_source ?? null,
        utm_medium: dto.utm_medium ?? null,
        utm_campaign: dto.utm_campaign ?? null,
      },
    });

    // Claim the lock on whichever item this booking is against.
    if (ref) {
      await claimInventoryLock(client, ref, booking.id, new Date(now.getTime() + LOCK_DURATION_MS));
    }

    return booking;
  }

  static async updateBookingStatus(
    user: TokenPayload,
    id: number,
    status: string,
    reason?: string,
  ) {
    // Route CONFIRMED transitions through the MD-authority/KYC/opportunity path.
    if (status === 'CONFIRMED') {
      return BookingService.confirmBooking(user, id);
    }
    // Likewise CANCELLED goes through the real cancellation, which releases
    // the inventory it holds -- a plain status write here left the unit
    // locked/BOOKED against a cancelled booking.
    if (status === 'CANCELLED') {
      return BookingService.cancelBooking(user, id, reason);
    }

    const booking = await BookingService.getBookingById(user, id);
    const allowedFrom: Record<string, string[]> = {
      TOKEN_RECEIVED: ['PENDING'],
      COMPLETED: ['CONFIRMED'],
    };
    const allowed = allowedFrom[status];
    if (allowed && !allowed.includes(booking.status)) {
      throw new AppError(409, `Cannot move a ${booking.status} booking to ${status}`);
    }
    return prisma.booking.update({ where: { id }, data: { status } });
  }

  static async confirmBooking(user: TokenPayload, id: number) {
    // Phase 9 Packet 5 — Transaction authority: only the MD may confirm a booking.
    if (!user.roles.includes(Roles.MD)) {
      throw new AppError(403, 'Forbidden: Only the Managing Director can confirm a booking');
    }

    const booking = await BookingService.getBookingById(user, id);

    // Only a live, not-yet-confirmed booking can be confirmed. Without this a
    // CANCELLED booking could be confirmed (re-marking its released unit as
    // BOOKED), and re-confirming a CONFIRMED one wrote a fresh set of
    // PROPERTY_BOOKED_CONTRIBUTION events each time, inflating performance.
    if (!['PENDING', 'TOKEN_RECEIVED'].includes(booking.status)) {
      throw new AppError(409, `Cannot confirm a booking that is ${booking.status}`);
    }

    const customer = await p.customer.findUnique({ where: { id: booking.customer_id } });

    // KYC gate: confirmation requires the customer to have both PAN and Aadhaar.
    if (!customer?.pan_number || !customer?.aadhaar_number) {
      throw new AppError(400, 'KYC (PAN and Aadhaar) is required before booking confirmation');
    }

    const bookedRef = refFromRecord(booking);
    const bookedTitle = bookedRef
      ? await getInventoryTitle(p, bookedRef)
      : (booking as any).other_inventory || null;
    // Full property/project/company detail for the Portal's UI (consolidation
    // plan Decision 1) — the portal has no catalog of its own and needs these
    // fields at handoff time, not just a display title.
    const inventoryDetail = bookedRef
      ? await getInventoryPortalDetail(p, bookedRef)
      : { property: null, projectUnit: null, project: null, company: null };

    // Build a strict, approved-field-only outbound payload (no KYC/bank/password data).
    const payload = {
      company_id: booking.company_id,
      customer: customer
        ? {
            crms_customer_id: customer.id,
            customer_code: customer.customer_code,
            first_name: customer.first_name,
            phone: customer.phone,
          }
        : null,
      booking: {
        crms_booking_id: booking.id,
        booking_code: booking.booking_code,
        agreed_price: booking.agreed_price,
        booking_amount: booking.booking_amount,
        balance_amount: booking.balance_amount,
        // EMI-relevant fields — the Portal generates its own local Installment
        // schedule from these rather than duplicating the CRM's EMI logic.
        emi_months: booking.emi_months,
        emi_charges: booking.emi_charges,
        emi_interest_rate: (booking as any).emi_interest_rate,
        total_cost: booking.total_cost,
      },
      property: bookedTitle ? { title: bookedTitle } : null,
      inventory: inventoryDetail,
    };

    // Atomically confirm the booking, transition the property to BOOKED, emit the
    // Phase 11 portal-handoff outbox event, and create the portal mapping.
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.booking.update({ where: { id }, data: { status: 'CONFIRMED' } });

      const confirmRef = refFromRecord(booking);
      if (confirmRef) {
        await markInventoryBooked(tx, confirmRef, booking.company_id, id);
      }

      const existingEvent = await tx.integrationEvent.findFirst({
        where: { crms_booking_id: id, event_type: 'BOOKING_PORTAL_HANDOFF' },
      });
      if (!existingEvent) {
        await tx.integrationEvent.create({
          data: {
            event_type: 'BOOKING_PORTAL_HANDOFF',
            payload: JSON.stringify(payload),
            status: 'CREATED',
            company_id: booking.company_id,
            crms_booking_id: id,
          },
        });
      }

      const existingMapping = await tx.bookingPortalMapping.findFirst({
        where: { crms_booking_id: id },
      });
      if (!existingMapping) {
        await tx.bookingPortalMapping.create({
          data: {
            company_id: booking.company_id,
            crms_booking_id: id,
            crms_customer_id: booking.customer_id,
            handoff_status: 'CREATED',
          },
        });
      }

      // Customer + originating lead, fetched once and reused below both to
      // sync the lead's status and to find performance-point contributors.
      const cust = await tx.customer.findUnique({ where: { id: booking.customer_id } });
      const leadId = cust?.origin_lead_id;

      // Update the associated Opportunity values (transactionally atomic with confirmation).
      const opp = await tx.opportunity.findFirst({ where: { booking_id: id } });
      if (opp) {
        await tx.opportunity.update({
          where: { id: opp.id },
          data: {
            expected_value: num(booking.agreed_price),
            probability: 100,
          },
        });

        const oppLead = await tx.lead.findUnique({ where: { id: opp.lead_id } });
        if (oppLead && oppLead.status !== 'BOOKED') {
          await WorkflowEngine.transitionLead(tx, opp.lead_id, 'BOOKED', {
            actor: user,
            entity: oppLead,
          });
        }
      } else if (leadId) {
        // Booking Initiation Wizard path: no Opportunity link exists, but the
        // customer being booked did originate from a Lead. A confirmed,
        // MD-approved, KYC-cleared booking is stronger ground truth than the
        // Lead's intermediate pipeline stage, so it's allowed to close the
        // Lead out as BOOKED from any active stage — see the widened
        // transition matrix in lead.workflow.ts for why this is safe (the
        // manual status-change buttons in the UI are unaffected; they build
        // their own menu and never offer this jump).
        const wizardLead = await tx.lead.findUnique({ where: { id: leadId } });
        if (wizardLead && !['BOOKED', 'DROPPED', 'RECOVERED_TO_POOL'].includes(wizardLead.status)) {
          await WorkflowEngine.transitionLead(tx, leadId, 'BOOKED', {
            actor: user,
            entity: wizardLead,
          });
        }
      }

      // Phase 9 Packet 5 — golden rule audit trail for the confirmation decision.
      await tx.auditEvent.create({
        data: {
          actor_id: user.employeeId,
          action: 'BOOKING_CONFIRMED',
          entity_type: 'Booking',
          entity_id: id,
          old_value: booking.status,
          new_value: 'CONFIRMED',
          created_at: new Date(),
        },
      });

      // Reward booking contributors with Performance Metric boost (+10pts per booking)
      // Who added the lead and who is handling it (owner, 2026-12-07).
      const contributorIds = new Set<number>();
      const lead = leadId ? await tx.lead.findUnique({ where: { id: leadId } }) : null;
      if (lead?.created_by_id) contributorIds.add(lead.created_by_id);
      const handler = lead?.assigned_to_id ?? booking.assigned_employee_id;
      if (handler) contributorIds.add(handler);

      for (const empId of contributorIds) {
        await tx.auditEvent.create({
          data: {
            actor_id: empId,
            action: 'PROPERTY_BOOKED_CONTRIBUTION',
            entity_type: 'Booking',
            entity_id: id,
            reason: 'Contributed to a Lead/Opportunity that converted to a CONFIRMED Booking.',
            created_at: new Date(),
          },
        });
      }

      return { updated, contributorIds: [...contributorIds] };
    });

    // A lead that was with a channel partner: close the referral and tell everyone.
    await markReferralBooked(id, booking.customer_id);
    // ...or with an associate.
    await markAssociateReferralBooked(id, booking.customer_id);

    if (result.contributorIds.length > 0) {
      await notifyEmployee(result.contributorIds, {
        type: 'BOOKING_CONFIRMED',
        title: '✅ Booking Confirmed',
        message: `Booking ${booking.booking_code} has been confirmed.`,
        link: '/bookings',
      });
    }

    return result.updated;
  }

  /**
   * Who may cancel (decisions 2026-10-17): a CONFIRMED (or completed) booking
   * only the MD; one not yet confirmed the MD or the person who made it
   * (submitted the form / is assigned to it). A reason is always required.
   */
  static assertCanCancel(
    user: TokenPayload,
    booking: {
      status: string;
      assigned_employee_id: number | null;
      form_submitted_by_id?: number | null;
    },
  ) {
    const isMD = user.roles.includes(Roles.MD);
    if (['CONFIRMED', 'COMPLETED'].includes(booking.status)) {
      if (!isMD) {
        throw new AppError(403, 'Only the Managing Director can cancel a confirmed booking.');
      }
      return;
    }
    const madeIt =
      booking.assigned_employee_id === user.employeeId ||
      booking.form_submitted_by_id === user.employeeId;
    if (!isMD && !madeIt) {
      throw new AppError(
        403,
        'Only the Managing Director or the person who made this booking can cancel it.',
      );
    }
  }

  /** Tell Finance which payments of a cancelled booking must be refunded. */
  static async notifyRefundDue(
    booking: { id: number; company_id: number; booking_code: string },
    refundDue: { amount: unknown }[],
  ) {
    if (refundDue.length === 0) return;
    const total = refundDue.reduce((sum, r) => sum + Number(r.amount), 0);
    const finance = await p.employee.findMany({
      where: {
        company_id: booking.company_id,
        status: 'ACTIVE',
        roles: { some: { role: { name: Roles.FINANCE } } },
      },
      select: { id: true },
    });
    if (finance.length === 0) return;
    await notifyEmployee(
      finance.map((f) => f.id),
      {
        type: 'BOOKING_REFUND_DUE',
        title: 'Refund due on a cancelled booking',
        message: `Booking ${booking.booking_code} was cancelled. ${refundDue.length} payment(s), ₹${total.toLocaleString('en-IN')} in all, to refund. Open the booking and mark each one refunded.`,
        link: `/bookings/${booking.id}`,
      },
    );
  }

  static async cancelBooking(user: TokenPayload, id: number, reason?: string) {
    const booking = await BookingService.getBookingById(user, id);
    if (booking.status === 'CANCELLED') {
      return booking; // already cancelled -- nothing to release or notify
    }
    BookingService.assertCanCancel(user, booking as any);
    reason = (reason || '').trim();
    if (reason.length < 3) {
      throw new AppError(400, 'Write why the booking is being cancelled.');
    }

    // Cancelling the booking and releasing the inventory it holds must succeed or
    // fail together: previously these were two independent writes, so a failure
    // between them left a cancelled booking still holding a locked property.
    // The lead is dropped together with the cancellation (same transaction), so
    // a failure can no longer leave a cancelled booking behind an error
    // response, a still-"Booked" lead and no notification. The lookup and the
    // permission-free workflow check happen BEFORE the transaction because every
    // extra query inside it counts toward the remote database's time limit.
    // exit_reason is an enum: the free-text reason goes in exit_reason_detail.
    const opp = await p.opportunity.findFirst({
      where: { booking_id: id },
      include: { lead: true },
    });
    // A booking made with the booking form has no deal link: its lead is the one the customer came from. That
    // lead is closed here only if this booking had made it Booked and no other booking keeps it so.
    let linked: any = opp?.lead ?? null;
    if (!linked) {
      const from = await p.customer.findUnique({
        where: { id: booking.customer_id },
        select: { origin_lead_id: true },
      });
      const lead = from?.origin_lead_id
        ? await p.lead.findUnique({ where: { id: from.origin_lead_id } })
        : null;
      if (lead?.status === 'BOOKED') {
        const others = (await bookingsForLead(p, lead.id)).filter((b) => b.id !== id);
        if (!hasConfirmedBooking(others)) linked = lead;
      }
    }
    const dropEntity = linked ? { ...linked, exit_reason: 'OTHER', booking_cancelled: true } : null;
    const dropCheck =
      linked && linked.status !== 'DROPPED' && dropEntity
        ? WorkflowEngine.canTransition({
            domain: WorkflowDomain.LEAD,
            currentState: linked.status,
            action: 'DROPPED',
            actor: user,
            entity: dropEntity,
          })
        : null;
    if (dropCheck && !dropCheck.allowed) {
      logger.warn(
        `[booking] Booking ${booking.booking_code} cancelled; lead ${linked?.id} left at ${linked?.status}: ${dropCheck.reason}`,
      );
    }

    const updated = await prisma.$transaction(
      async (tx) => {
        const cancelled = await tx.booking.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            notes: `${booking.notes ? booking.notes + ' | ' : ''}Cancelled: ${reason}`.slice(
              0,
              5000,
            ),
          },
        });
        // Money recorded on the booking is now owed back: flag it for Finance.
        const refundDue = await tx.payment.findMany({
          where: { booking_id: id, status: { in: REFUNDABLE_PAYMENT_STATES } },
          select: { id: true, amount: true },
        });
        if (refundDue.length > 0) {
          await tx.payment.updateMany({
            where: { id: { in: refundDue.map((r) => r.id) } },
            data: { status: 'REFUND_DUE' },
          });
        }
        (cancelled as any)._refundDue = refundDue;
        await tx.auditEvent.create({
          data: {
            actor_id: user.employeeId,
            action: 'BOOKING_CANCELLED',
            entity_type: 'Booking',
            entity_id: id,
            old_value: booking.status,
            new_value: 'CANCELLED',
            reason: reason.slice(0, 500),
            created_at: new Date(),
          },
        });
        const cancelRef = refFromRecord(booking);
        if (cancelRef) {
          await releaseInventoryLock(tx, cancelRef, id);
        }
        if (linked && dropEntity && dropCheck?.allowed) {
          await WorkflowEngine.transitionLead(
            tx,
            linked.id,
            'DROPPED',
            { actor: user, entity: dropEntity },
            {
              exit_reason: 'OTHER',
              exit_reason_detail: `Booking ${booking.booking_code} cancelled: ${reason}`.slice(
                0,
                500,
              ),
              exited_from_status: linked.status,
            },
          );
          await tx.leadActivity.create({
            data: {
              lead: { connect: { id: linked.id } },
              actor: { connect: { id: user.employeeId } },
              activity_type: 'LEAD_DROPPED',
              notes: `Dropped: booking ${booking.booking_code} was cancelled (${reason}).`.slice(
                0,
                1000,
              ),
            },
          });
        }
        return cancelled;
      },
      { maxWait: 10000, timeout: 30000 },
    );

    if (linked && dropEntity && dropCheck?.allowed) {
      await cancelVisitsOfDroppedLead(linked.id, user.employeeId);
    }

    if (booking.assigned_employee_id && booking.assigned_employee_id !== user.employeeId) {
      await notifyEmployee(booking.assigned_employee_id, {
        type: 'BOOKING_CANCELLED',
        title: '🚫 Booking Cancelled',
        message: `Booking ${booking.booking_code} was cancelled: ${reason}`,
        link: `/bookings/${id}`,
      });
    }

    const refundDue: { id: number; amount: number }[] = (updated as any)._refundDue || [];
    delete (updated as any)._refundDue;
    await BookingService.notifyRefundDue(booking, refundDue);

    return { ...updated, refund_due_count: refundDue.length };
  }

  // ===========================================================================
  // BOOKING INITIATION FORM — Phase 2026-09-08
  // Full RRH physical form digitization with MD approval workflow.
  // ===========================================================================

  /**
   * Initiate a new booking via the 4-step wizard.
   * - Optionally creates a new customer inline (when new_customer is supplied).
   * - Creates the Booking with form_status = SUBMITTED and status = PENDING.
   * - Atomically locks the inventory (same as createBooking).
   * - Requires BOOKINGS_FORM_SUBMIT or BOOKINGS_LEGACY_CREATE permission (checked at route).
   */
  static async initiateBooking(user: TokenPayload, dto: InitiateBookingInput) {
    assertBookingMoney(dto.agreed_price, dto.booking_amount);
    if (isManagerOnly(user)) {
      const associate = await bookingAssociate(user, dto.referred_by_code);
      dto = {
        ...dto,
        referred_by: associate.name,
        referred_by_code: associate.code,
        assigned_employee_id: user.employeeId,
      };
    }

    let existingCustomer: string | null = null;
    const booking = await prisma.$transaction(async (tx) => {
      // 1. Inline customer creation if requested. A number we already have means the same customer.
      let customerId = dto.customer_id;
      if (!customerId && dto.new_customer) {
        const nc = dto.new_customer;
        const digits = nc.phone.replace(/\D/g, '').slice(-10);
        const known = await tx.customer.findFirst({
          where: { company_id: user.companyId, phone: { endsWith: digits } },
          orderBy: { id: 'asc' },
        });
        if (known) {
          customerId = known.id;
          existingCustomer = [known.first_name, known.last_name].filter(Boolean).join(' ');
        }
      }
      if (!customerId && dto.new_customer) {
        const nc = dto.new_customer;
        // Their lead, if we have one: approval then marks it Booked and credits the right people.
        const lead = await tx.lead.findFirst({
          where: {
            company_id: user.companyId,
            phone: { endsWith: nc.phone.replace(/\D/g, '').slice(-10) },
            status: { not: 'DROPPED' },
            converted_customer: { is: null },
          },
          orderBy: { id: 'desc' },
          select: { id: true },
        });
        const count = await tx.customer.count({ where: { company_id: user.companyId } });
        const customer_code = `CUST-${user.companyId}-${String(count + 1).padStart(5, '0')}`;
        const created = await tx.customer.create({
          data: {
            customer_code,
            company_id: user.companyId,
            first_name: nc.first_name,
            last_name: nc.last_name ?? null,
            phone: nc.phone,
            email: nc.email ?? null,
            source: dto.is_legacy ? 'LEGACY_IMPORT' : 'BOOKING_WIZARD',
            origin_lead_id: lead?.id ?? null,
          },
        });
        customerId = created.id;
      }

      if (!customerId) throw new AppError(400, 'customer_id or new_customer is required');
      const buyer = await tx.customer.findUnique({
        where: { id: customerId },
        select: {
          company_id: true,
          origin_lead: {
            select: {
              assigned_to: {
                select: {
                  id: true,
                  status: true,
                  roles: { select: { role: { select: { name: true } } } },
                },
              },
            },
          },
        },
      });
      if (!buyer || buyer.company_id !== user.companyId) {
        throw new AppError(404, 'Customer not found');
      }
      // The salesperson is whoever handles the customer's lead (staff only).
      const handler = buyer.origin_lead?.assigned_to;
      const salesperson =
        dto.assigned_employee_id ??
        (handler?.status === 'ACTIVE' &&
        !handler.roles.some((r) => r.role.name === Roles.CHANNEL_PARTNER_EXTERNAL)
          ? handler.id
          : null);

      // 2. Inventory lock (same logic as createBooking)
      const { ref, other } = bookingInventory({
        property_id: dto.property_id,
        project_unit_id: dto.project_unit_id,
        other_inventory: dto.other_inventory,
      });
      const now = new Date();
      if (ref) {
        const locked = await lockInventoryRow(tx, ref);
        if (locked.company_id !== user.companyId) {
          throw new AppError(404, `${locked.label} not found`);
        }
        assertClaimable(locked, now);
      }

      // 3. Calculate financials. Nothing is off the balance until the accountant verifies the money.
      const balance = Number(dto.agreed_price);
      const count = await tx.booking.count({ where: { company_id: user.companyId } });
      const booking_code = `RRH-BK-${now.getFullYear()}-${String(count + 1).padStart(4, '0')}-${randomBytes(3).toString('hex')}`;

      // 4. Create booking in PENDING status with form SUBMITTED
      // NOTE: `as any` cast is intentional — Prisma client types lag behind the schema
      // until the server restarts and regenerates the client (DLL was locked at migration time).
      const booking = await tx.booking.create({
        data: {
          booking_code,
          company: { connect: { id: user.companyId } },
          customer: { connect: { id: customerId } },
          ...(ref ? inventoryConnect(ref) : { other_inventory: other }),
          ...(salesperson ? { assigned_employee: { connect: { id: salesperson } } } : {}),
          agreed_price: Number(dto.agreed_price),
          booking_amount: Number(dto.booking_amount),
          balance_amount: balance,
          status: 'PENDING',
          notes: dto.notes ?? null,
          source: dto.source ?? 'BOOKING_FORM',
          // Form fields
          serial_no: dto.serial_no ?? null,
          plot_no: dto.plot_no ?? null,
          area_sqyd: dto.area_sqyd ?? null,
          facing: dto.facing ?? null,
          price_per_sqyd: dto.price_per_sqyd ?? null,
          sale_price_per_sqyd: dto.sale_price_per_sqyd ?? null,
          charges_per_sqyd: dto.charges_per_sqyd ?? null,
          emi_months: dto.emi_months ?? null,
          emi_charges: dto.emi_charges ?? null,
          emi_interest_rate: dto.emi_interest_rate ?? null,
          total_cost: dto.total_cost ?? null,
          total_cost_words: dto.total_cost_words ?? null,
          receipt_no: dto.receipt_no ?? null,
          receipt_date: dto.receipt_date ? new Date(dto.receipt_date) : null,
          booking_amount_words: dto.booking_amount_words ?? null,
          referred_by: dto.referred_by ?? null,
          referred_by_code: dto.referred_by_code ?? null,
          // Workflow
          form_status: 'SUBMITTED',
          form_submitted_at: now,
          ...(user.employeeId ? { form_submitted_by: { connect: { id: user.employeeId } } } : {}),
          tc_accepted_at: dto.tc_accepted_by_name ? now : null,
          tc_accepted_by_name: dto.tc_accepted_by_name ?? null,
          // Legacy
          is_legacy: dto.is_legacy ?? false,
          legacy_booking_date: dto.legacy_booking_date ? new Date(dto.legacy_booking_date) : null,
          legacy_notes: dto.legacy_notes ?? null,
        } as any,
      });

      // 5. Claim inventory lock -- held until the MD approves or rejects the form.
      if (ref) {
        await claimInventoryLock(
          tx,
          ref,
          booking.id,
          new Date(now.getTime() + HOLD_UNTIL_DECIDED_MS),
        );
      }

      // The booking amount goes to the accountant as a payment to verify.
      await tx.payment.create({
        data: {
          payment_code: `RRH-PAY-${now.getFullYear()}-B${booking.id}`,
          company_id: user.companyId,
          booking_id: booking.id,
          amount: Number(dto.booking_amount),
          payment_method: dto.payment_method ?? 'CASH',
          reference_number: dto.receipt_no ? `Receipt ${dto.receipt_no}` : null,
          payment_date: new Date(dto.receipt_date || dto.legacy_booking_date || now),
          notes: 'Booking amount from the booking form',
          status: 'PENDING',
          recorded_by_id: user.employeeId,
        },
      });

      // 6. Audit trail
      await tx.auditEvent.create({
        data: {
          actor_id: user.employeeId,
          action: 'BOOKING_FORM_SUBMITTED',
          entity_type: 'Booking',
          entity_id: booking.id,
          old_value: null,
          new_value: 'SUBMITTED',
          created_at: now,
        },
      });

      return booking;
    });

    await BookingService.askMDToApprove(user.companyId, booking.booking_code);
    await PaymentService.notifyFinance(user.companyId, user.employeeId, {
      type: 'PAYMENT_TO_VERIFY',
      title: 'Payment to verify',
      message: `${inr(dto.booking_amount)} booking amount on ${booking.booking_code}. Please verify it.`,
      link: '/finance',
    });
    return { ...booking, existing_customer: existingCustomer };
  }

  private static async askMDToApprove(companyId: number, bookingCode: string) {
    const mds = await prisma.employee.findMany({
      where: {
        company_id: companyId,
        status: 'ACTIVE',
        roles: { some: { role: { name: Roles.MD } } },
      },
      select: { id: true },
    });
    if (mds.length === 0) return;
    await notifyEmployee(
      mds.map((m) => m.id),
      {
        type: 'BOOKING_FORM_SUBMITTED',
        title: '📋 Booking Awaiting Your Approval',
        message: `Booking ${bookingCode} was submitted and needs your review.`,
        link: '/bookings',
      },
    ).catch((err) => logger.error({ err }, '[booking] MD not told of a new form'));
  }

  /**
   * Update an existing DRAFT/REJECTED booking form and resubmit it for MD approval.
   */
  static async submitBookingForm(user: TokenPayload, id: number, formData: BookingFormInput) {
    const booking = await BookingService.getBookingById(user, id);

    if (booking.status === 'CANCELLED') {
      throw new AppError(
        409,
        'This booking is cancelled (a rejected form releases the unit). Start a new booking instead.',
      );
    }
    if (!['DRAFT', 'MD_REJECTED'].includes(booking.form_status as string)) {
      throw new AppError(400, `Cannot resubmit a booking with form_status: ${booking.form_status}`);
    }

    if (isManagerOnly(user) && formData.referred_by_code !== undefined) {
      const associate = await bookingAssociate(user, formData.referred_by_code);
      formData = { ...formData, referred_by: associate.name, referred_by_code: associate.code };
    }

    const now = new Date();
    const updated = await prisma.booking.update({
      where: { id },
      data: {
        ...formData,
        receipt_date: formData.receipt_date ? new Date(formData.receipt_date) : undefined,
        legacy_booking_date: formData.legacy_booking_date
          ? new Date(formData.legacy_booking_date)
          : undefined,
        form_status: 'SUBMITTED',
        form_submitted_at: now,
        ...(user.employeeId ? { form_submitted_by: { connect: { id: user.employeeId } } } : {}),
        tc_accepted_at: formData.tc_accepted_by_name ? now : undefined,
        md_rejection_reason: null, // clear any previous rejection
      } as any,
    });
    // Now waiting for the MD: keep the unit until the MD decides.
    const heldRef = refFromRecord(booking);
    if (heldRef) {
      const until = new Date(now.getTime() + HOLD_UNTIL_DECIDED_MS);
      if (heldRef.kind === 'PROPERTY') {
        await prisma.property.updateMany({
          where: { id: heldRef.id, locked_by_booking_id: id },
          data: { locked_until: until },
        });
      } else {
        await prisma.projectUnit.updateMany({
          where: { id: heldRef.id, locked_by_booking_id: id },
          data: { locked_until: until },
        });
      }
    }

    await prisma.auditEvent.create({
      data: {
        actor_id: user.employeeId,
        action: 'BOOKING_FORM_RESUBMITTED',
        entity_type: 'Booking',
        entity_id: id,
        old_value: booking.form_status as string,
        new_value: 'SUBMITTED',
        created_at: now,
      },
    });

    await BookingService.askMDToApprove(user.companyId, updated.booking_code);

    return updated;
  }

  /**
   * Returns all bookings with form_status = SUBMITTED awaiting MD approval.
   * Scoped to the user's company.
   */
  static async getPendingMDApprovals(user: TokenPayload) {
    const waiting = await prisma.booking.findMany({
      where: {
        company_id: user.companyId,
        form_status: 'SUBMITTED',
      },
      include: {
        customer: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            phone: true,
            pan_number: true,
            aadhaar_number: true,
          },
        },
        property: { select: { id: true, title: true, status: true } },
        project_unit: { select: { id: true, unit_number: true } },
        form_submitted_by: { select: { id: true, full_name: true, employee_code: true } },
      },
      orderBy: { form_submitted_at: 'desc' }, // latest first (owner, 2026-11-14)
    });
    return waiting.map((b: any) => {
      const { pan_number, aadhaar_number, ...customer } = b.customer ?? {};
      return {
        ...b,
        customer: b.customer
          ? { ...customer, has_pan: !!pan_number, has_aadhaar: !!aadhaar_number }
          : b.customer,
      };
    });
  }

  /**
   * MD approves a submitted booking form.
   * This also triggers the full confirmation flow (KYC gate, inventory BOOKED, portal handoff).
   */
  static async mdApproveBooking(user: TokenPayload, id: number) {
    if (!user.roles.includes(Roles.MD)) {
      throw new AppError(403, 'Forbidden: Only the Managing Director can approve a booking form');
    }

    const booking = await BookingService.getBookingById(user, id);

    if (booking.form_status !== 'SUBMITTED') {
      throw new AppError(
        400,
        `Booking form is not in SUBMITTED state (current: ${booking.form_status})`,
      );
    }

    // Delegate to the existing confirmBooking which handles KYC gate, portal handoff, etc.
    // First set form_status = MD_APPROVED, then confirm.
    const now = new Date();
    await prisma.booking.update({
      where: { id },
      data: {
        form_status: 'MD_APPROVED',
        md_approved_at: now,
        ...(user.employeeId ? { md_approved_by: { connect: { id: user.employeeId } } } : {}),
      } as any,
    });

    // Run the full confirmation (KYC gate, inventory BOOKED, audit, portal handoff).
    // If it fails (missing KYC, item now held by another booking, ...) put the
    // form back to SUBMITTED -- otherwise it sat "MD_APPROVED" but unconfirmed,
    // and the SUBMITTED check above blocked any retry.
    try {
      return await BookingService.confirmBooking(user, id);
    } catch (err) {
      await prisma.booking.update({
        where: { id },
        data: { form_status: 'SUBMITTED', md_approved_at: null } as any,
      });
      throw err;
    }
  }

  /**
   * MD rejects a submitted booking form with a mandatory reason.
   */
  static async mdRejectBooking(user: TokenPayload, id: number, reason: string) {
    if (!user.roles.includes(Roles.MD)) {
      throw new AppError(403, 'Forbidden: Only the Managing Director can reject a booking form');
    }

    const booking = await BookingService.getBookingById(user, id);

    if (booking.form_status !== 'SUBMITTED') {
      throw new AppError(400, `Cannot reject a booking that is not in SUBMITTED state`);
    }

    if (!reason?.trim()) {
      throw new AppError(400, 'Rejection reason is required');
    }

    // A rejected form releases the unit straight away and the booking ends
    // (decision 2026-10-17); a corrected form is a fresh booking. The lead is
    // left as it is -- the customer may still buy.
    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.booking.update({
        where: { id },
        data: {
          form_status: 'MD_REJECTED',
          md_rejection_reason: reason,
          status: 'CANCELLED',
          notes:
            `${booking.notes ? booking.notes + ' | ' : ''}Form rejected by the MD: ${reason}`.slice(
              0,
              5000,
            ),
        } as any,
      });
      const ref = refFromRecord(booking);
      if (ref) await releaseInventoryLock(tx, ref, id);
      const refundDue = await tx.payment.findMany({
        where: { booking_id: id, status: { in: REFUNDABLE_PAYMENT_STATES } },
        select: { id: true, amount: true },
      });
      if (refundDue.length > 0) {
        await tx.payment.updateMany({
          where: { id: { in: refundDue.map((r) => r.id) } },
          data: { status: 'REFUND_DUE' },
        });
      }
      return { u, refundDue };
    });
    await BookingService.notifyRefundDue(booking, updated.refundDue);

    await prisma.auditEvent.create({
      data: {
        actor_id: user.employeeId,
        action: 'BOOKING_FORM_REJECTED',
        entity_type: 'Booking',
        entity_id: id,
        old_value: 'SUBMITTED',
        new_value: 'MD_REJECTED',
        reason,
        created_at: now,
      },
    });

    const rejectRecipients = new Set<number>();
    if ((booking as any).form_submitted_by_id)
      rejectRecipients.add((booking as any).form_submitted_by_id);
    if (booking.assigned_employee_id) rejectRecipients.add(booking.assigned_employee_id);
    if (rejectRecipients.size > 0) {
      await notifyEmployee([...rejectRecipients], {
        type: 'BOOKING_FORM_REJECTED',
        title: '❌ Booking Form Rejected',
        message: `Booking ${booking.booking_code} was rejected by the MD: ${reason}. The unit is released; make a new booking once the form is corrected.`,
        link: '/bookings',
      });
    }

    return updated.u;
  }
}
