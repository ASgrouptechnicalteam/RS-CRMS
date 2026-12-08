import { Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { requireAuthz } from '../middleware/authz';
import { Permissions } from '../shared';
import { BookingService } from '../services/booking.service';
import { mdList } from '../services/mdGlance';
import { prisma } from '../lib/prisma';
import { getISTMidnightInstant } from '../utils/time';

const router = Router();

// Zod schemas for validation
// A booking is against exactly one of property_id / project_unit_id — the
// XOR is enforced again (defense-in-depth) in resolveInventoryRef()
// (services/inventory/reference.ts), which is what actually locks the row;
// this schema-level refine just gives a clean 400 before that ever runs.
const CreateBookingSchema = z
  .object({
    customer_id: z.number().int().positive(),
    property_id: z.number().int().positive().optional(),
    project_unit_id: z.number().int().positive().optional(),
    // A project or property that is not in the CRM (2026-11-20): nothing is locked.
    other_inventory: z.string().trim().min(2).max(160).optional(),
    agreed_price: z.number().positive(),
    booking_amount: z.number().positive(),
    notes: z.string().optional(),
    assigned_employee_id: z.number().int().positive().optional(),
  })
  .refine(
    (data) =>
      [data.property_id, data.project_unit_id, data.other_inventory].filter(Boolean).length === 1,
    {
      message: 'Provide exactly one of property_id, project_unit_id or other_inventory',
    },
  );

const UpdateBookingStatusSchema = z.object({
  status: z.enum(['TOKEN_RECEIVED', 'CONFIRMED', 'CANCELLED', 'COMPLETED']),
  // Required (checked in the service) when status is CANCELLED.
  reason: z.string().trim().max(500).optional(),
});

// ─── Booking Form Wizard Schema ────────────────────────────────────────────────
const NewCustomerSchema = z.object({
  first_name: z.string().min(1),
  last_name: z.string().optional(),
  phone: z.string().min(10),
  email: z.string().email().optional(),
});

const InitiateBookingSchema = z
  .object({
    // Customer — either existing id or new_customer inline
    customer_id: z.number().int().positive().optional(),
    new_customer: NewCustomerSchema.optional(),
    // Inventory
    property_id: z.number().int().positive().optional().nullable(),
    project_unit_id: z.number().int().positive().optional().nullable(),
    other_inventory: z.string().trim().min(2).max(160).optional(),
    assigned_employee_id: z.number().int().positive().optional(),
    // Financial
    agreed_price: z.number().positive(),
    booking_amount: z.number().positive(),
    notes: z.string().optional(),
    payment_method: z.enum(['CASH', 'CHEQUE', 'BANK_TRANSFER', 'ONLINE']).optional(),
    // Form fields
    serial_no: z.string().optional(),
    plot_no: z.string().optional(),
    area_sqyd: z.number().positive().optional(),
    facing: z.string().optional(),
    price_per_sqyd: z.number().optional(),
    sale_price_per_sqyd: z.number().optional(),
    charges_per_sqyd: z.number().optional(),
    emi_months: z.number().int().min(1).optional(),
    emi_charges: z.number().optional(),
    emi_interest_rate: z.number().min(0).max(100).optional(),
    total_cost: z.number().optional(),
    total_cost_words: z.string().optional(),
    receipt_no: z.string().optional(),
    receipt_date: z.string().optional(),
    booking_amount_words: z.string().optional(),
    referred_by: z.string().optional(),
    referred_by_code: z.string().optional(),
    // T&C
    tc_accepted_by_name: z.string().optional(),
    // Legacy mode
    is_legacy: z.boolean().optional(),
    legacy_booking_date: z.string().optional(),
    legacy_notes: z.string().optional(),
  })
  .refine((data) => data.customer_id || data.new_customer, {
    message: 'Either customer_id or new_customer must be provided',
  });

const BookingFormSubmitSchema = z.object({
  serial_no: z.string().optional(),
  plot_no: z.string().optional(),
  area_sqyd: z.number().positive().optional(),
  facing: z.string().optional(),
  price_per_sqyd: z.number().optional(),
  sale_price_per_sqyd: z.number().optional(),
  charges_per_sqyd: z.number().optional(),
  emi_months: z.number().int().min(1).optional(),
  emi_charges: z.number().optional(),
  emi_interest_rate: z.number().min(0).max(100).optional(),
  total_cost: z.number().optional(),
  total_cost_words: z.string().optional(),
  receipt_no: z.string().optional(),
  receipt_date: z.string().optional(),
  booking_amount_words: z.string().optional(),
  referred_by: z.string().optional(),
  referred_by_code: z.string().optional(),
  tc_accepted_by_name: z.string().optional(),
  is_legacy: z.boolean().optional(),
  legacy_booking_date: z.string().optional(),
  legacy_notes: z.string().optional(),
});

const MDRejectSchema = z.object({
  reason: z.string().min(10, 'Rejection reason must be at least 10 characters'),
});

// ─── Auth middleware on all routes ────────────────────────────────────────────
router.use(authenticateToken);

// ─── Standard booking CRUD ────────────────────────────────────────────────────

router.get('/', requireAuthz(Permissions.BOOKINGS_READ as any), async (req: any, res, next) => {
  try {
    // ?limit: the Bookings screen, one page at a time with totals. Without it, the plain list.
    if (req.query.limit && !req.query.md) {
      const day = (v: unknown) =>
        typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? getISTMidnightInstant(v) : null;
      const to = day(req.query.to);
      return res.json(
        await BookingService.pageBookings(req.user, {
          limit: Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 100),
          offset: Math.max(parseInt(req.query.offset as string) || 0, 0),
          q: typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          from: day(req.query.from) || undefined,
          to: to ? new Date(to.getTime() + 24 * 60 * 60 * 1000) : undefined,
        }),
      );
    }
    // ?md=<list>: only the bookings behind that number on the MD dashboard.
    const only = req.query.md ? (await mdList(req.user, req.query)).ids : undefined;
    const bookings = await BookingService.getBookings(req.user, only);
    res.json(bookings);
  } catch (error) {
    next(error);
  }
});

router.get(
  '/pending-md-approval',
  requireAuthz(Permissions.BOOKINGS_MD_APPROVE as any),
  async (req: any, res, next) => {
    try {
      const bookings = await BookingService.getPendingMDApprovals(req.user);
      res.json(bookings);
    } catch (error) {
      next(error);
    }
  },
);

router.get('/:id', requireAuthz(Permissions.BOOKINGS_READ as any), async (req: any, res, next) => {
  try {
    const booking = await BookingService.getBookingById(req.user, parseInt(req.params.id, 10));
    // Whether the customer's PAN and Aadhaar are on file (approval needs both); never the values.
    const kyc = await prisma.customer.findUnique({
      where: { id: booking.customer_id },
      select: { pan_number: true, aadhaar_number: true },
    });
    res.json({
      ...booking,
      customer_kyc: { has_pan: !!kyc?.pan_number, has_aadhaar: !!kyc?.aadhaar_number },
    });
  } catch (error) {
    next(error);
  }
});

router.get(
  '/:id/handoff-status',
  requireAuthz(Permissions.BOOKINGS_READ as any),
  async (req: any, res, next) => {
    try {
      const handoff = await BookingService.getHandoffStatus(req.user, parseInt(req.params.id, 10));
      res.json(handoff);
    } catch (error) {
      next(error);
    }
  },
);

router.post('/', requireAuthz(Permissions.BOOKINGS_CREATE as any), async (req: any, res, next) => {
  try {
    const dto = CreateBookingSchema.parse(req.body);
    const booking = await BookingService.createBooking(req.user, dto);
    res.status(201).json(booking);
  } catch (error) {
    next(error);
  }
});

// ─── Booking Initiation Form endpoints (Phase 2026-09-08) ────────────────────

/**
 * POST /bookings/initiate
 * Digital Lead Operator submits the full 4-step booking initiation form.
 * Creates the booking + locks inventory in one transaction.
 */
router.post(
  '/initiate',
  requireAuthz(Permissions.BOOKINGS_FORM_SUBMIT as any),
  async (req: any, res, next) => {
    try {
      const dto = InitiateBookingSchema.parse(req.body);
      // A backdated "legacy" booking (an old sale entered after the fact) needs its own
      // permission; booking-form submitters used to be able to set is_legacy freely.
      if (
        dto.is_legacy &&
        !(req.user.permissions || []).includes(Permissions.BOOKINGS_LEGACY_CREATE)
      ) {
        return res.status(403).json({
          error: 'Entering an old (backdated) booking needs the legacy-booking permission.',
        });
      }
      const booking = await BookingService.initiateBooking(req.user, dto as any);
      res.status(201).json(booking);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /bookings/:id/submit-form
 * Resubmit/update form data for a DRAFT or MD_REJECTED booking.
 */
router.post(
  '/:id/submit-form',
  requireAuthz(Permissions.BOOKINGS_FORM_SUBMIT as any),
  async (req: any, res, next) => {
    try {
      const formData = BookingFormSubmitSchema.parse(req.body);
      if (
        (formData as any).is_legacy &&
        !(req.user.permissions || []).includes(Permissions.BOOKINGS_LEGACY_CREATE)
      ) {
        return res.status(403).json({
          error: 'Entering an old (backdated) booking needs the legacy-booking permission.',
        });
      }
      const booking = await BookingService.submitBookingForm(
        req.user,
        parseInt(req.params.id, 10),
        formData,
      );
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /bookings/:id/md-approve
 * MD approves a SUBMITTED booking form → triggers full confirmation flow.
 */
router.post(
  '/:id/md-approve',
  requireAuthz(Permissions.BOOKINGS_MD_APPROVE as any),
  async (req: any, res, next) => {
    try {
      const booking = await BookingService.mdApproveBooking(req.user, parseInt(req.params.id, 10));
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /bookings/:id/md-reject
 * MD rejects a SUBMITTED booking form with a mandatory reason.
 */
router.post(
  '/:id/md-reject',
  requireAuthz(Permissions.BOOKINGS_MD_APPROVE as any),
  async (req: any, res, next) => {
    try {
      const { reason } = MDRejectSchema.parse(req.body);
      const booking = await BookingService.mdRejectBooking(
        req.user,
        parseInt(req.params.id, 10),
        reason,
      );
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

// ─── Existing status management ───────────────────────────────────────────────

router.post(
  '/:id/confirm',
  requireAuthz(Permissions.BOOKINGS_CONFIRM as any),
  async (req: any, res, next) => {
    try {
      const booking = await BookingService.confirmBooking(req.user, parseInt(req.params.id, 10));
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/:id/cancel',
  // Who may cancel depends on the booking (MD for a confirmed one; the MD or
  // the person who made it otherwise) -- checked in BookingService.assertCanCancel.
  requireAuthz(Permissions.BOOKINGS_READ as any),
  async (req: any, res, next) => {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
      const booking = await BookingService.cancelBooking(
        req.user,
        parseInt(req.params.id, 10),
        reason,
      );
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/:id/status',
  requireAuthz(Permissions.BOOKINGS_UPDATE as any),
  async (req: any, res, next) => {
    try {
      const { status, reason } = UpdateBookingStatusSchema.parse(req.body);
      const booking = await BookingService.updateBookingStatus(
        req.user,
        parseInt(req.params.id, 10),
        status,
        reason,
      );
      res.json(booking);
    } catch (error) {
      next(error);
    }
  },
);

export default router;
