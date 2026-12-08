import { logger } from '../utils/logger';
import { Router, Response, NextFunction } from 'express';
import { authenticateToken, AuthenticatedRequest, requirePermission } from '../middleware/auth';
import { z } from 'zod';
import multer from 'multer';
import { Permissions } from '../shared';
import { can } from '../authz/authorization';
import { SiteVisitPolicy } from '../policies/siteVisit.policy';
import { buildSiteVisitScope, getAccessibleCompanyIds } from '../authz/dataScope';
import { VisitNextStepSchema, VisitStage } from '../shared/siteVisit';
import { stepsAfterVisit, reMatchNote } from '../services/siteVisit/afterVisit';
import { Roles } from '../shared';
import { processImageBuffer, getStorageService } from '../services/storage.service';
import {
  SiteVisitCreateSchema,
  SiteVisitAcceptSchema,
  SiteVisitReassignSchema,
  SiteVisitAssignAgentSchema,
  SiteVisitEscalateSchema,
  SiteVisitRescheduleSchema,
  SiteVisitReconfirmSchema,
  SiteVisitCompleteSchema,
  SiteVisitCancelConfirmSchema,
  EmptyBodySchema,
} from '../shared';
import { validateRequestBody } from '../middleware/validate';
import { SiteVisitService } from '../services/siteVisit.service';
import { LeadService } from '../services/lead.service';
import { getVisitBrief, recordBriefOpened } from '../services/siteVisit/brief';
import { prisma } from '../lib/prisma';

const router = Router();

// GET /api/v1/site-visits - List site visits (role and company-aware)
router.get(
  '/',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_READ]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { status, leadId, escalated } = req.query;
      const filters = {
        status: status as string,
        leadId: leadId as string,
        escalated: escalated === 'true',
        since: req.query.since === 'all' ? ('all' as const) : undefined,
      };

      const visits = await SiteVisitService.listVisits(req.user!, filters);
      return res.status(200).json({ visits });
    } catch (error: any) {
      logger.error('Fetch site visits error:', error);
      next(error);
    }
  },
);

// GET /api/v1/site-visits/route-targets - who a PM can pass a visit to (names only).
// /employees shows a PM just their own reports, which left the Route list empty.
router.get(
  '/route-targets',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ASSIGN_AGENT]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const people = await prisma.employee.findMany({
        where: {
          company_id: { in: await getAccessibleCompanyIds(req.user!) },
          status: 'ACTIVE',
          id: { not: req.user!.employeeId },
          roles: {
            some: {
              role: {
                name: {
                  // ?for=run: who can run a visit, external channel partners
                  // included (item 5); otherwise who a visit can be routed to.
                  in: [
                    Roles.PROJECT_MANAGER,
                    Roles.SALES_MANAGER,
                    Roles.AGENT,
                    ...(req.query.for === 'run' ? [Roles.CHANNEL_PARTNER_EXTERNAL] : []),
                  ],
                },
              },
            },
          },
        },
        select: {
          id: true,
          full_name: true,
          employee_code: true,
          roles: { select: { role: { select: { name: true } } } },
        },
        orderBy: { full_name: 'asc' },
      });
      return res.status(200).json({
        employees: people.map((e) => ({
          id: e.id,
          full_name: e.full_name,
          employee_code: e.employee_code,
          roles: e.roles.map((r) => r.role.name),
        })),
      });
    } catch (error: any) {
      logger.error('Fetch route targets error:', error);
      next(error);
    }
  },
);

// GET /api/v1/site-visits/assignees?project_id= - "Assign PM" choices for the booker: project managers and
// channel partners (names only).
router.get(
  '/assignees',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = Number(req.query.project_id) || undefined;
      return res.status(200).json(await SiteVisitService.listAssignees(req.user!, projectId));
    } catch (error: any) {
      logger.error('Fetch visit assignees error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/assign-pm { assignee_id } - after a partner declined, name someone else
const AssignAgainSchema = z.object({ assignee_id: z.number().int().positive() });
router.post(
  '/:id/assign-pm',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  validateRequestBody(AssignAgainSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.assignAgain(req.user!, visitId, req.body.assignee_id);
      return res
        .status(200)
        .json({ message: `Site visit ${visit.booking_code} sent for acceptance.`, visit });
    } catch (error: any) {
      logger.error('Assign visit again error:', error);
      next(error);
    }
  },
);

// GET /api/v1/site-visits/:id/history - Get reassignment/routing history
router.get(
  '/:id/history',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_READ]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });

      // Only people who can see the visit can read its history.
      const visit = await prisma.siteVisitBooking.findFirst({
        where: { id: visitId, ...(await buildSiteVisitScope(req.user!)) },
        select: { id: true },
      });
      if (!visit) throw { status: 404, message: 'Site visit not found' };

      const history = await prisma.siteVisitReassignment.findMany({
        where: { visit_id: visitId },
        include: {
          from_employee: { select: { id: true, full_name: true, employee_code: true } },
          to_employee: { select: { id: true, full_name: true, employee_code: true } },
        },
        orderBy: { created_at: 'asc' },
      });

      // Same masking as the list: the reason behind a hop is for executives only.
      if (!SiteVisitPolicy.canViewReassignmentReason(req.user!)) {
        for (const h of history) delete (h as any).reason;
      }
      return res.status(200).json({ history });
    } catch (error: any) {
      logger.error('Fetch site visit history error:', error);
      next(error);
    }
  },
);

// GET /api/v1/site-visits/:id/brief - what the PM or agent reads before the visit.
// Same visibility as the visit list. Opening it is recorded but never required.
router.get(
  '/:id/brief',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_READ]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const brief = await getVisitBrief(req.user!, visitId);
      if (!brief.customer_hidden) {
        await recordBriefOpened(req.user!, visitId).catch((err) =>
          logger.error('Visit brief open not recorded:', err),
        );
      }
      return res.status(200).json({ brief });
    } catch (error: any) {
      logger.error('Visit brief error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits - Telecaller books site visit (→ REQUESTED → PENDING_ACCEPTANCE)
router.post(
  '/',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  validateRequestBody(SiteVisitCreateSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      // A visit that already happened is recorded as a walk-in (an hour's grace for "right now").
      if (new Date(req.body.scheduled_date).getTime() < Date.now() - 3600e3) {
        return res.status(400).json({
          error:
            'Pick a date and time that has not passed. For a visit that already happened, use "Record a walk-in visit".',
        });
      }
      const booking = await SiteVisitService.bookVisit(req.user!, req.body);
      return res.status(201).json({
        message:
          booking.visit_type === 'DIRECT'
            ? `Direct site visit ${booking.booking_code} booked. The customer goes on their own; record afterwards whether they came.`
            : `Site visit ${booking.booking_code} booked! Awaiting project PM acceptance.`,
        booking,
      });
    } catch (error: any) {
      logger.error('Book site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/walk-in - record a visit the customer made on their own
// (already completed): { lead_id | customer_name + phone, project_id | other_project, visit_date, rating, feedback_notes }
const WalkInSchema = z
  .object({
    lead_id: z.number().int().positive().optional(),
    customer_name: z.string().trim().max(120).optional(),
    phone: z.string().trim().max(20).optional(),
    project_id: z.number().int().positive().optional(),
    other_project: z.string().trim().min(2).max(120).optional(),
    visit_date: z.string().min(1),
    rating: z.string().min(1),
    next_step: VisitNextStepSchema,
    feedback_notes: z.string().trim().max(1000),
  })
  .refine((v) => v.lead_id || (v.customer_name && v.phone), {
    message: 'Pick a lead, or enter the customer name and phone',
  })
  .refine((v) => v.project_id || (v.other_project && v.other_project.trim().length >= 2), {
    message: 'Choose a project or enter the other project name',
  });

router.post(
  '/walk-in',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  validateRequestBody(WalkInSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await SiteVisitService.recordWalkIn(req.user!, req.body);
      return res.status(201).json({
        message: `Walk-in ${result.visit.booking_code} recorded.`,
        ...result,
      });
    } catch (error: any) {
      logger.error('Record walk-in error:', error);
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Direct visits: the customer goes to the site on their own, nobody is assigned.
// The booker / lead owner / management can turn a pending visit into one, move
// it, and record afterwards whether the customer came.
// ---------------------------------------------------------------------------
const visitIdOf = (req: AuthenticatedRequest) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) throw { status: 400, message: 'Invalid ID format' };
  return id;
};

// POST /api/v1/site-visits/:id/make-direct
router.post(
  '/:id/make-direct',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visit = await SiteVisitService.makeVisitDirect(req.user!, visitIdOf(req));
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} is now a direct visit. No project manager is needed.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Make visit direct error:', error);
      next(error);
    }
  },
);

const DirectRescheduleSchema = z.object({ scheduled_date: z.string().min(1) });
// POST /api/v1/site-visits/:id/direct-reschedule { scheduled_date }
router.post(
  '/:id/direct-reschedule',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  validateRequestBody(DirectRescheduleSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visit = await SiteVisitService.rescheduleDirectVisit(
        req.user!,
        visitIdOf(req),
        req.body.scheduled_date,
      );
      return res.status(200).json({ message: 'Visit date changed.', visit });
    } catch (error: any) {
      logger.error('Reschedule direct visit error:', error);
      next(error);
    }
  },
);

const DirectOutcomeSchema = z.object({
  visited: z.boolean(),
  rating: z.string().optional(),
  next_step: VisitNextStepSchema,
  feedback_notes: z.string().trim().max(1000).optional(),
});
// POST /api/v1/site-visits/:id/direct-outcome { visited, rating?, feedback_notes? }
router.post(
  '/:id/direct-outcome',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_CREATE]),
  validateRequestBody(DirectOutcomeSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await SiteVisitService.recordDirectVisitOutcome(
        req.user!,
        visitIdOf(req),
        req.body,
      );
      return res.status(200).json({
        message: req.body.visited
          ? `Visit ${result.visit.booking_code} recorded.`
          : `Visit ${result.visit.booking_code} marked as not visited.`,
        ...result,
      });
    } catch (error: any) {
      logger.error('Direct visit outcome error:', error);
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Visit proof photo (F-5). Uploaded from the phone while the visit is running,
// re-encoded (which also drops the location data in the photo's metadata),
// stored outside the publicly served folders and shown only to people who can
// see the visit.
// ---------------------------------------------------------------------------
const PROOF_PREFIX = '/uploads/visit-proofs/';
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('Upload a JPG, PNG or WebP photo.'), { statusCode: 400 }));
  },
});

// POST /api/v1/site-visits/:id/proof-photo - multipart field "photo"
router.post(
  '/:id/proof-photo',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_COMPLETE]),
  // `as any` like every other upload route: with yarn and no lockfile (how Render
  // builds), @types/multer brings its own @types/express and the types clash.
  proofUpload.single('photo') as any,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId)) return res.status(400).json({ error: 'Invalid ID format' });
      const file = req.file;
      if (!file) return res.status(400).json({ error: 'Choose a photo to upload.' });

      const visit = await prisma.siteVisitBooking.findFirst({
        where: { id: visitId, lead: { company_id: req.user!.companyId } },
        include: { lead: true },
      });
      if (!visit) return res.status(404).json({ error: 'Site visit booking not found' });
      if (!can(req.user!, Permissions.SITE_VISITS_COMPLETE, visit)) {
        return res
          .status(403)
          .json({ error: 'Only the person running this visit can add its photo.' });
      }
      if (!['ACTIVE', 'COMPLETED'].includes(visit.status)) {
        return res.status(409).json({ error: 'Start the visit before adding its photo.' });
      }

      let processed;
      try {
        processed = await processImageBuffer(file.buffer);
      } catch {
        return res.status(400).json({ error: 'That file is not a valid photo.' });
      }
      const storage = getStorageService('visit-proofs');
      const url = await storage.upload(processed.processedBuffer, processed.filename, 'image/webp');
      await prisma.siteVisitBooking.update({
        where: { id: visitId },
        data: { proof_photo_url: url },
      });
      // FTP storage saves the full site URL (https://.../uploads/visit-proofs/...),
      // so look for the folder anywhere in it, not only at the start.
      if (visit.proof_photo_url && visit.proof_photo_url.includes(PROOF_PREFIX)) {
        await storage
          .delete(visit.proof_photo_url)
          .catch((e: unknown) => logger.warn('Could not delete the replaced visit photo:', e));
      }
      return res.status(201).json({ message: 'Photo saved', proof_photo_url: url });
    } catch (error: any) {
      logger.error('Upload visit photo error:', error);
      next(error);
    }
  },
);

// GET /api/v1/site-visits/:id/proof-photo - the photo, for people who can see this visit
router.get(
  '/:id/proof-photo',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId)) return res.status(400).json({ error: 'Invalid ID format' });
      const visit = await prisma.siteVisitBooking.findFirst({
        where: { id: visitId, ...(await buildSiteVisitScope(req.user!)) },
        select: { proof_photo_url: true },
      });
      if (!visit || !visit.proof_photo_url || !visit.proof_photo_url.includes(PROOF_PREFIX)) {
        return res.status(404).json({ error: 'No photo for this visit.' });
      }
      const bytes = await getStorageService('visit-proofs').download(visit.proof_photo_url);
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(bytes);
    } catch (error) {
      logger.error('Fetch visit photo error:', error);
      return res.status(404).json({ error: 'The photo could not be loaded.' });
    }
  },
);

// POST /api/v1/site-visits/:id/accept - PM/Agent accepts the routed visit
router.post(
  '/:id/accept',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ACCEPT]),
  validateRequestBody(SiteVisitAcceptSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { notes } = req.body;
      const visit = await SiteVisitService.acceptVisit(req.user!, visitId, notes);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} accepted!`,
        visit,
      });
    } catch (error: any) {
      logger.error('Accept site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/reassign - Open reassignment chain (logged, §2)
router.post(
  '/:id/reassign',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ASSIGN_AGENT]),
  validateRequestBody(SiteVisitReassignSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { to_employee_id, reason } = req.body;
      const visit = await SiteVisitService.reassignVisit(
        req.user!,
        visitId,
        to_employee_id,
        reason,
      );
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} reassigned.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Reassign site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/assign-agent - the PM names who runs an accepted visit
// ({ agent_id } for a colleague, { self: true } for "I'll do this visit myself")
router.post(
  '/:id/assign-agent',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ASSIGN_AGENT]),
  validateRequestBody(SiteVisitAssignAgentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.assignAgent(req.user!, visitId, req.body);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} agent assigned.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Assign agent error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/escalate - No PM/Agent left → Marketing Director
router.post(
  '/:id/escalate',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ASSIGN_AGENT]),
  validateRequestBody(SiteVisitEscalateSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { reason } = req.body;
      const visit = await SiteVisitService.escalateVisit(req.user!, visitId, reason);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} escalated to Marketing Director.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Escalate site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/reconfirm-customer - Day-before reconfirmation call
router.post(
  '/:id/reconfirm-customer',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_VERIFY]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.reconfirmCustomer(req.user!, visitId);
      return res.status(200).json({
        message: `Reconfirmation call initiated for ${visit.booking_code}.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Reconfirm-customer error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/reschedule - Customer requested reschedule (date/property)
router.post(
  '/:id/reschedule',
  authenticateToken,
  requirePermission([
    Permissions.SITE_VISITS_VERIFY,
    Permissions.SITE_VISITS_ACCEPT,
    Permissions.SITE_VISITS_COMPLETE,
  ]),
  validateRequestBody(SiteVisitRescheduleSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.rescheduleVisit(req.user!, visitId, req.body);
      const after: Record<string, string> = {
        RESCHEDULE_REQUESTED: 'The person going has to confirm it.',
        PENDING_ACCEPTANCE: 'Waiting to be accepted.',
        REASSIGNED: 'Choose who takes this visit.',
        ESCALATED_TO_MARKETING_DIRECTOR: 'Admin or MD still has to choose who goes.',
      };
      return res.status(200).json({
        message: `New date saved for ${visit.booking_code}. ${after[visit.status] ?? ''}`.trim(),
        visit,
      });
    } catch (error: any) {
      logger.error('Reschedule error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/pm-reconfirm - PM confirms or releases after reschedule
router.post(
  '/:id/pm-reconfirm',
  authenticateToken,
  // Agents hold visits too, and they confirm their own new dates.
  requirePermission([Permissions.SITE_VISITS_ACCEPT]),
  validateRequestBody(SiteVisitReconfirmSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { release } = req.body;
      const visit = await SiteVisitService.pmReconfirm(req.user!, visitId, !!release);
      return res.status(200).json({
        message: release
          ? `Site visit ${visit.booking_code} given back.`
          : `New date for site visit ${visit.booking_code} confirmed.`,
        visit,
      });
    } catch (error: any) {
      logger.error('PM reconfirm error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/confirm - PENDING_CUSTOMER_RECONFIRMATION / RESCHEDULE_REQUESTED → CONFIRMED
router.post(
  '/:id/confirm',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_VERIFY]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.confirmVisit(req.user!, visitId);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} confirmed.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Confirm visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/start - CONFIRMED → ACTIVE (day-of)
router.post(
  '/:id/start',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_COMPLETE]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.startVisit(req.user!, visitId);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} is now ACTIVE.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Start visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/complete - ACTIVE → COMPLETED with per-property outcomes (§2)
router.post(
  '/:id/complete',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_COMPLETE]),
  validateRequestBody(SiteVisitCompleteSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { outcomes, feedback_notes, proof_photo_url, rating, next_step } = req.body;
      // The photo is uploaded separately (POST /:id/proof-photo); a URL typed into
      // the request is ignored.
      void proof_photo_url;
      const visit = await SiteVisitService.completeVisit(
        req.user!,
        visitId,
        outcomes,
        feedback_notes,
        undefined,
        rating,
        next_step,
      );

      // §1: SITE_VISIT_COMPLETED → NEGOTIATION (any INTERESTED) or DROPPED
      // (all NOT_INTERESTED). completeVisit() computes the branch but never
      // advanced Lead.status itself — its own comment says "the caller (route)
      // will advance the Lead accordingly", but nothing here ever did, so
      // every lead going through Site Visits (as opposed to Demo, which does
      // this correctly via its own PATCH /leads/:id/status call) was
      // permanently stuck at SITE_VISIT_SCHEDULED, unable to ever reach
      // Negotiation/Booking/Booked. Mirrors that DEMO_COMPLETED path here.
      //
      // Whoever has site_visits.complete (typically Agent) usually lacks
      // leads.update, and is usually not the lead's own assignee either —
      // this is a system-triggered consequence of an already-authorized
      // action (completing the visit), not a new independent lead edit
      // initiated on the actor's own authority, so the permission check is
      // explicitly skipped for just this call (see updateLeadStatus's opts
      // doc comment).
      const stage = (visit as any)._stage as VisitStage | undefined;
      // Surfaced to the caller when the auto-advance can't complete (e.g. no
      // property outcome was recorded, so there's nothing to base an
      // Opportunity's expected_value on) — this used to be silently
      // swallowed, so a telecaller had no idea the lead was still stuck at
      // SITE_VISIT_COMPLETED after seeing a plain "completed" success toast.
      let cascadeNote: string | undefined;
      // Other visits of this lead still to happen: the lead moves on when the
      // last one is completed (the workflow needs every live visit completed),
      // so this is not a failure and must not look like one.
      const openSiblingVisits = stage
        ? await prisma.siteVisitBooking.count({
            where: {
              lead_id: visit.lead_id,
              id: { not: visit.id },
              status: { notIn: ['COMPLETED', 'CANCELLED'] },
            },
          })
        : 0;
      if (stage && openSiblingVisits > 0) {
        cascadeNote = `Visit recorded. This lead has ${openSiblingVisits} more site visit(s) to complete; it moves on after the last one.`;
      } else if (stage) {
        try {
          const leadNow = await prisma.lead.findUnique({
            where: { id: visit.lead_id },
            select: { status: true },
          });
          const steps = stepsAfterVisit(leadNow?.status || '', stage, !!next_step);
          if (!steps) {
            // Not a failure: the customer has to be qualified before they move on.
            cascadeNote = ['NEW', 'ASSIGNED', 'CONTACTED'].includes(leadNow?.status || '')
              ? 'Visit recorded. The lead is still at an early stage, so it was not moved: qualify it to carry on.'
              : 'Visit recorded. The lead was not moved from its current stage.';
          }
          for (const step of steps || []) {
            await LeadService.updateLeadStatus(
              req.user!,
              visit.lead_id,
              step,
              step === 'DROPPED'
                ? 'Auto-dropped after the site visit: the customer is not interested.'
                : step === 'NEGOTIATION'
                  ? 'Auto-advanced to Negotiation after the completed site visit.'
                  : step === 'RE_MATCHING'
                    ? reMatchNote(next_step, feedback_notes)
                    : undefined,
              // Any -> DROPPED requires a non-empty exit_reason (lead.workflow.ts
              // §1 row 10). Taken from what the customer said (budget, location,
              // ...), or OTHER with that text -- never a reason nobody gave.
              step === 'DROPPED' ? (visit as any)._dropReason : undefined,
              { skipPermissionCheck: true },
            );
          }
        } catch (cascadeError: any) {
          logger.error(
            `[site-visits/complete] Lead ${visit.lead_id} cascade failed after visit ${visit.booking_code} completed:`,
            cascadeError,
          );
          cascadeNote =
            'Visit recorded, but the lead could not be moved on automatically. Move it from the lead page.';
        }
      }

      return res.status(200).json({
        message: `Site visit ${visit.booking_code} completed! Outcomes recorded.`,
        visit,
        cascadeNote,
      });
    } catch (error: any) {
      logger.error('Complete site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/cancel - any active state → CANCELLED
router.post(
  '/:id/cancel',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_COMPLETE, Permissions.SITE_VISITS_ASSIGN_AGENT]),
  validateRequestBody(SiteVisitCancelConfirmSchema.partial()),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { reason } = req.body || {};
      const visit = await SiteVisitService.cancelVisit(req.user!, visitId, reason);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} cancelled.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Cancel site visit error:', error);
      next(error);
    }
  },
);

// ==========================================
// Phase D: Hold/Cancel Flow Endpoints
// ==========================================

// POST /api/v1/site-visits/:id/hold - Reconfirmation fails → ON_HOLD
router.post(
  '/:id/hold',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_VERIFY]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.holdVisit(req.user!, visitId);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} placed on hold.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Hold site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/initiate-cancel - Telecaller requests PM cross-check
router.post(
  '/:id/initiate-cancel',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_VERIFY]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.initiateCancellation(req.user!, visitId);
      return res.status(200).json({
        message: `Cancellation cross-check initiated for ${visit.booking_code}.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Initiate cancel site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/reject-cancel - PM indicates customer responded
router.post(
  '/:id/reject-cancel',
  authenticateToken,
  requirePermission([Permissions.SITE_VISITS_ASSIGN_AGENT]),
  validateRequestBody(EmptyBodySchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const visit = await SiteVisitService.rejectCancellation(req.user!, visitId);
      return res.status(200).json({
        message: `Cancellation rejected for ${visit.booking_code}. Reverted to active reconfirmation.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Reject cancel site visit error:', error);
      next(error);
    }
  },
);

// POST /api/v1/site-visits/:id/confirm-cancel - PM explicitly confirms cancellation
router.post(
  '/:id/confirm-cancel',
  authenticateToken,
  requirePermission([
    Permissions.SITE_VISITS_ASSIGN_AGENT,
    Permissions.SITE_VISITS_COMPLETE,
    Permissions.SITE_VISITS_VERIFY,
  ]),
  validateRequestBody(SiteVisitCancelConfirmSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const visitId = parseInt(req.params.id, 10);
      if (isNaN(visitId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { reason } = req.body;
      const visit = await SiteVisitService.confirmCancellation(req.user!, visitId, reason);
      return res.status(200).json({
        message: `Site visit ${visit.booking_code} cancellation confirmed.`,
        visit,
      });
    } catch (error: any) {
      logger.error('Confirm cancel site visit error:', error);
      next(error);
    }
  },
);

export default router;
