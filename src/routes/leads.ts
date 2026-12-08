import { logger } from '../utils/logger';
import { Router, Response } from 'express';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { requireAuthz } from '../middleware/authz';
import { visibleEmployees } from '../authz/dataScope';
import { requirePermission } from '../middleware/auth';
import {
  Roles,
  LeadCreateSchema,
  LeadStatusUpdateSchema,
  LeadReassignSchema,
  Permissions,
  AddPropertyInterestSchema,
  CALL_REASON_VALUES,
  LEAD_UPLOAD_SOURCES,
  LEAD_EXIT_REASON_VALUES,
} from '../shared';
import { validateRequestBody } from '../middleware/validate';
import { LeadService, AppError } from '../services/lead.service';
import type { LeadListFilters } from '../services/lead/query';
import { syncLeadPreferredLocations } from '../services/lead/shared';
import { CALLABLE_STATUSES } from '../services/counts/followUps';
import { OpportunityService } from '../services/opportunity.service';
import prisma from '../lib/prisma';
import { z } from 'zod';
import { getPipelineHealth } from '../services/lead/pipelineHealth';
import { logCall, addLeadFeedback, getCallQueueMeta, splitCalls } from '../services/lead/calls';
import {
  getLeadAssociateReferral,
  listAssociatesForReferral,
  referLeadToAssociate,
  takeBackFromAssociate,
} from '../services/lead/associateReferral';
import { getMyQueue } from '../services/lead/myQueue';
import {
  listPartnersForReferral,
  referLead,
  takeBackLead,
  getLeadReferral,
} from '../services/lead/cpReferral';
import { listUploadBatches, moveUploadBatch, stageTotals } from '../services/lead/batches';
import {
  getTelecallerReport,
  listTelecallersForReport,
  REPORT_LISTS,
  ReportList,
} from '../services/lead/telecallerReport';
import { getISTComponents } from '../utils/time';

import { mdList } from '../services/mdGlance';
import { keptFor } from '../utils/cache';

const router = Router();

// Helper to catch and route AppErrors to HTTP responses
const handleServiceError = (error: any, res: Response) => {
  if (error instanceof AppError || error.name === 'AppError' || error.statusCode) {
    return res
      .status(error.statusCode || 400)
      .json({ error: error.message, code: (error as any).code });
  }
  logger.error('Unhandled route error:', error);
  return res.status(500).json({ error: 'Internal Server Error' });
};

const queryString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined;
const queryId = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const parseDate = (v: unknown): Date | undefined => {
  if (typeof v !== 'string') return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

// `created_by_id=me` / `assigned_to_id=me` are shortcuts for the caller.
const parseLeadFilters = (req: AuthenticatedRequest): LeadListFilters => {
  const idOrMe = (v: unknown) => (v === 'me' ? req.user!.employeeId : queryId(v));
  return {
    status: queryString(req.query.status),
    source: queryString(req.query.source),
    exit_reason: (() => {
      const v = queryString(req.query.exit_reason);
      return v && (LEAD_EXIT_REASON_VALUES as readonly string[]).includes(v) ? v : undefined;
    })(),
    q: queryString(req.query.q),
    assigned_to_id: idOrMe(req.query.assigned_to_id),
    created_by_id: idOrMe(req.query.created_by_id),
    my_leads: req.query.my_leads === 'true' || req.query.owner === 'me',
    unassigned: req.query.unassigned === 'true',
    created_from: parseDate(req.query.created_from),
    created_to: parseDate(req.query.created_to),
  };
};

// ---- Refer a lead to an external channel partner (2026-11-23) -----------------------------
// GET /leads/cp-partners - active partners to pick from (registered before /:id routes).
router.get(
  '/cp-partners',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      return res.json({ partners: await listPartnersForReferral(req.user!) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

const ReferSchema = z.object({
  cp_id: z.number().int().positive(),
  brief: z.string().trim().max(1500).optional(),
});
router.post(
  '/:id/refer-to-partner',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(ReferSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      await referLead(req.user!, leadId, req.body);
      return res.status(200).json({ message: 'Lead transferred to the channel partner' });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

router.post(
  '/:id/take-back-from-partner',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      await takeBackLead(req.user!, leadId, req.body.reason);
      return res.status(200).json({ message: 'Lead taken back' });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// ---- Forward a lead to an associate (2026-11-23), registered before the /:id routes -------------
router.get(
  '/associate-targets',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      return res.json({ associates: await listAssociatesForReferral(req.user!) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);
router.post(
  '/:id/refer-to-associate',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(
    z.object({
      associate_id: z.number().int().positive(),
      brief: z.string().trim().max(1500).optional(),
    }),
  ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      await referLeadToAssociate(req.user!, leadId, req.body);
      return res.status(200).json({ message: 'Lead forwarded to the associate' });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);
router.post(
  '/:id/take-back-from-associate',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      await takeBackFromAssociate(req.user!, leadId, req.body.reason);
      return res.status(200).json({ message: 'Lead taken back' });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);
router.get(
  '/:id/associate-referral',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      return res.json({ referral: await getLeadAssociateReferral(req.user!, leadId) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

router.get(
  '/:id/partner-referral',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      return res.json({ referral: await getLeadReferral(req.user!, leadId) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/assignees - colleagues a lead can be handed to when it is added
// (company-wide, names only, and only people whose role can work leads).
router.get(
  '/assignees',
  authenticateToken,
  requirePermission([Permissions.LEADS_CREATE, Permissions.LEADS_UPDATE]),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const employees = await prisma.employee.findMany({
        where: {
          company_id: req.user!.companyId,
          status: 'ACTIVE',
          deleted_at: null,
          id: { not: req.user!.employeeId },
          ...visibleEmployees,
          roles: {
            some: {
              role: { permissions: { some: { permission: { name: Permissions.LEADS_UPDATE } } } },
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
        employees: employees.map((e) => ({
          id: e.id,
          fullName: e.full_name,
          employeeCode: e.employee_code,
          roles: e.roles.map((r) => r.role.name),
        })),
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads - Fetch leads list (Role-aware)
router.get(
  '/',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      // Default was 20 with a 100 max and no `total` in the response — the
      // frontend's own list fetch (LeadManagement.tsx) never passes a limit
      // at all, so any telecaller/company with more than 20 leads had the
      // rest silently invisible, while the page's own "Showing N of N" text
      // just echoed the truncated count back, looking complete. Same class
      // of bug as employees/list.ts's identical default — raised the same
      // way, for the same reason.
      //
      // Raised again (500 -> 2000 default, 1000 -> 5000 max): every
      // personal dashboard (Telecaller/Agent/CPM/Digital Lead Operator/
      // Staff) fetches this same endpoint with no limit at all, and for
      // those non-management roles buildLeadScope already restricts the
      // query to just that employee's own assigned+created leads — so this
      // is never an unbounded company-wide dump, only a personal list that
      // can legitimately run into the thousands after a large bulk import
      // gets auto-distributed. assigned_to_id is indexed, so the larger
      // scan is cheap.
      //
      // Max raised again to 100,000: a single bulk import can now be that
      // large (see bulk-upload's chunking), and after weighted
      // auto-distribution one telecaller's own scoped query could
      // legitimately need to return most of it. The default stays at 2000
      // — callers that actually need more (e.g. a "load more" UI) ask for
      // it explicitly via ?limit=, rather than every dashboard paying for
      // a 100k-row fetch by default. `total` (below) tells any caller
      // whether they got everything or should ask for more.
      // Explicit page size: default 50, never more than 100 per request.
      // Callers page with ?offset= and read the real `total`; the old
      // limit=100000 requests were silently clamped to 100 by the global
      // pagination middleware anyway, so this makes the real limit visible.
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 100);
      const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);

      const filters = parseLeadFilters(req);
      // ?md=<list>: only the leads behind that number on the MD dashboard.
      if (req.query.md) filters.ids = (await mdList(req.user!, req.query)).ids;
      const { leads, total } = await LeadService.getLeads(req.user!, limit, offset, filters);
      return res.status(200).json({ leads, total, pagination: { limit, offset, total } });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/summary - counts by status for the caller's scope. Dashboards
// and the Leads page tiles read this instead of counting a truncated page.
router.get(
  '/summary',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const summary = await LeadService.getLeadSummary(req.user!, parseLeadFilters(req));
      return res.status(200).json(summary);
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/pipeline-health?status=&employee_id= - where the leads are stuck, in every open stage
router.get(
  '/pipeline-health',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const employeeId = Number(req.query.employee_id) || undefined;
      const key = `dash:pipeline:${req.user!.employeeId}:${status || ''}:${employeeId || ''}`;
      const health = await keptFor(60, key, () =>
        getPipelineHealth(req.user!, { status, employeeId }),
      );
      return res.status(200).json(health);
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/unclaimed - Leads that fell through auto-distribution
// entirely (no eligible telecaller existed at creation/recovery time) and so
// were never assigned to anyone. A safety net, not the primary intake path —
// most leads are auto-assigned instantly and never appear here.
// GET /api/v1/leads/my-queue?tab=new|followups|all&batch=&limit=&offset= - the caller's
// calling list sorted on the server, one page of leads (with their call history)
// plus the tab counts and batches (FIX-1c; replaces fetching every page + call-queue).
router.get(
  '/my-queue',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tab = ['new', 'followups', 'all'].includes(String(req.query.tab))
        ? (String(req.query.tab) as 'new' | 'followups' | 'all')
        : undefined;
      const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 500);
      const offset = Math.max(parseInt(String(req.query.offset || '0'), 10) || 0, 0);
      const batch =
        typeof req.query.batch === 'string' && req.query.batch ? req.query.batch : undefined;
      return res.status(200).json(await getMyQueue(req.user!, { tab, batch, limit, offset }));
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/call-queue - the caller's own active leads' call history
// (calls logged, last outcome, next call-back) and today's calls split into
// new calls vs follow-ups. The telecaller dashboard uses it to separate
// never-called leads from follow-ups.
const CALL_QUEUE_STATUSES = CALLABLE_STATUSES;
router.get(
  '/call-queue',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { dateString } = getISTComponents(new Date());
      const start = new Date(`${dateString}T00:00:00+05:30`);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      const [leads, today] = await Promise.all([
        getCallQueueMeta(req.user!, CALL_QUEUE_STATUSES),
        splitCalls(req.user!.employeeId, start, end),
      ]);
      return res.status(200).json({ leads, today });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/visit-handlers - active employees who can run a site
// visit (for "Visit handled by" when adding a lead at a visit stage).
router.get(
  '/visit-handlers',
  authenticateToken,
  requireAuthz(Permissions.LEADS_CREATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const employees = await prisma.employee.findMany({
        where: { company_id: req.user!.companyId, status: 'ACTIVE', ...visibleEmployees },
        select: {
          id: true,
          full_name: true,
          employee_code: true,
          roles: { select: { role: { select: { name: true } } } },
        },
        orderBy: { full_name: 'asc' },
      });
      return res.status(200).json({
        employees: employees.map((e) => ({
          id: e.id,
          name: e.full_name || e.employee_code,
          code: e.employee_code,
          roles: e.roles.map((r) => r.role.name),
        })),
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/telecaller-report - telecallers with headline counts;
// GET /api/v1/leads/telecaller-report/:employeeId - one telecaller's full
// lead picture (MD, Admin, HR).
router.get(
  '/telecaller-report',
  authenticateToken,
  requireAuthz(Permissions.LEADS_TELECALLER_REPORT),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      return res.status(200).json({ telecallers: await listTelecallersForReport(req.user!) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);
router.get(
  '/telecaller-report/:employeeId',
  authenticateToken,
  requireAuthz(Permissions.LEADS_TELECALLER_REPORT),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const employeeId = parseInt(req.params.employeeId, 10);
      if (isNaN(employeeId)) return res.status(400).json({ error: 'Invalid employee' });
      const list = (REPORT_LISTS as readonly string[]).includes(String(req.query.list))
        ? (req.query.list as ReportList)
        : 'all';
      const historyOffset = Math.max(0, parseInt(String(req.query.history_offset), 10) || 0);
      return res
        .status(200)
        .json(await getTelecallerReport(req.user!, employeeId, { list, historyOffset }));
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/upload-batches?employee_id= - not-yet-called leads with
// an employee, grouped by upload (uploader, source, day).
router.get(
  '/upload-batches',
  authenticateToken,
  requireAuthz(Permissions.LEADS_ASSIGN),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const employeeId = parseInt(String(req.query.employee_id), 10);
      const uploaderId = parseInt(String(req.query.uploader_id), 10);
      if (isNaN(employeeId) && isNaN(uploaderId)) {
        return res.status(400).json({ error: 'employee_id or uploader_id required' });
      }
      const kind = req.query.kind === 'contacted' ? 'contacted' : 'uncalled';
      const batches = await listUploadBatches(
        req.user!,
        isNaN(uploaderId) ? { employeeId } : { uploaderId },
        kind,
      );
      return res.status(200).json({ batches, kind, by_stage: stageTotals(batches) });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/move-batch - move one upload batch's uncalled leads
// to another employee (e.g. an upload sent to the pool by mistake).
const MoveBatchSchema = z.object({
  from_employee_id: z.number().int().positive().nullable(),
  to_employee_id: z.number().int().positive(),
  created_by_id: z.number().int().positive().nullable(),
  source: z.string().min(1).max(100),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(3).max(300),
  // Only this many, oldest first. Left out: the whole upload.
  count: z.number().int().positive().optional(),
  // 'contacted': the person's active leads somebody has worked, keeping their stage.
  kind: z.enum(['uncalled', 'contacted']).optional(),
  // contacted only: take from the whole book, not one upload.
  whole_book: z.boolean().optional(),
});
router.post(
  '/move-batch',
  authenticateToken,
  requireAuthz(Permissions.LEADS_ASSIGN),
  validateRequestBody(MoveBatchSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await moveUploadBatch(req.user!, req.body);
      return res.status(200).json({
        message: `Moved ${result.moved} leads to ${result.to}`,
        ...result,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

router.get(
  '/unclaimed',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leads = await LeadService.getUnclaimedLeads(req.user!);
      return res.status(200).json({ leads });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/claim - Self-claim an unclaimed lead
router.post(
  '/:id/claim',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const lead = await LeadService.claimLead(req.user!, leadId);
      return res.status(200).json({ lead });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/distribution-monitor - Telecaller load & intake monitor
router.get(
  '/distribution-monitor',
  authenticateToken,
  requireAuthz(Permissions.LEADS_DISTRIBUTION_MONITOR),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const data = await LeadService.getDistributionMonitor(req.user!.companyId);
      return res.status(200).json(data);
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads - Telecaller creates new lead
router.post(
  '/',
  authenticateToken,
  requireAuthz(Permissions.LEADS_CREATE),
  validateRequestBody(LeadCreateSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await LeadService.createLead(req.user!, req.body);
      return res.status(201).json({
        message: ('notice' in result && result.notice) || 'Lead created successfully',
        ...result,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/transfer - the owner (or management) hands a lead to a
// colleague with a reason; call-backs, opportunity owner and open visits move with it.
const TransferSchema = z.object({
  to_employee_id: z.number().int().positive(),
  reason: z.string().trim().min(3).max(500),
});
router.post(
  '/:id/transfer',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(TransferSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      const lead = await LeadService.transferLead(
        req.user!,
        leadId,
        req.body.to_employee_id,
        req.body.reason,
      );
      return res.status(200).json({ message: 'Lead transferred', lead });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/bulk-upload - Bulk CSV/Excel importer (Digital Lead Operator / MD / Admin)
router.post(
  '/bulk-upload',
  authenticateToken,
  requireAuthz(Permissions.LEADS_BULK_UPLOAD),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { leads: rawLeads, ownership_type, source, source_detail } = req.body;
      if (!Array.isArray(rawLeads) || rawLeads.length === 0) {
        return res.status(400).json({ error: 'Array of lead rows required in body under "leads"' });
      }

      // DIRECT: every uploaded lead is assigned to the uploader themselves,
      // same as the single-lead "Assign to me" option — so someone bulk
      // importing their own sourced contacts never has one handed off to a
      // teammate by the distribution engine. POOL (default, unchanged):
      // performance-weighted auto-distribution across telecallers.
      const isDirect = ownership_type === 'DIRECT';

      // One source for the whole file (optional; the file's own column is used otherwise).
      if (source !== undefined && source !== null && source !== '') {
        if (!(LEAD_UPLOAD_SOURCES as readonly string[]).includes(source)) {
          return res.status(400).json({ error: 'Unknown source for this upload' });
        }
        if (source === 'OTHER' && !(typeof source_detail === 'string' && source_detail.trim())) {
          return res.status(400).json({ error: 'Enter the name of the source' });
        }
      }
      const uploadSource =
        source && source !== ''
          ? {
              source: String(source),
              source_detail:
                source === 'OTHER' ? String(source_detail).trim().slice(0, 80) : undefined,
            }
          : {};

      const result = await LeadService.bulkUploadLeads(req.user!, rawLeads, isDirect, uploadSource);
      return res.status(200).json({
        message: `Successfully processed and auto-distributed ${result.successful_imports} leads`,
        count: result.successful_imports,
        // Previously dropped on the floor -- a partial failure (duplicates,
        // missing fields, etc.) was invisible to the uploader beyond a lower
        // count than expected, with no explanation of which rows or why.
        total_rows: result.total_rows,
        duplicates: result.duplicates,
        failed_rows: result.failed_rows,
        errors: result.errors,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/assign - Manual Re-assignment Override (Audited)
router.post(
  '/:id/assign',
  authenticateToken,
  requireAuthz(Permissions.LEADS_ASSIGN),
  validateRequestBody(LeadReassignSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const { assigned_to_id, reason } = req.body;

      const updated = await LeadService.reassignLead(req.user!, leadId, assigned_to_id, reason);

      return res.status(200).json({
        message: `Lead ${updated.lead_code} reassigned successfully`,
        lead: updated,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/calls - Log a call attempt and its outcome
// (optionally with a dated call-back, which becomes a follow-up task).
const LogCallSchema = z.object({
  outcome: z.enum([
    'CONNECTED_INTERESTED',
    'CONNECTED_NOT_INTERESTED',
    'CALL_BACK',
    'NO_ANSWER',
    'BUSY_OR_SWITCHED_OFF',
    'WRONG_NUMBER',
  ]),
  // Why the call ended as "not interested" / "wrong number" (see CALL_REASONS_BY_OUTCOME).
  reason: z.enum(CALL_REASON_VALUES).optional(),
  // Also drop the lead, using the exit reason that matches `reason`.
  drop_lead: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
  follow_up_at: z.string().optional(),
});

router.post(
  '/:id/calls',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(LogCallSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      const result = await logCall(req.user!, leadId, req.body);
      return res.status(201).json({ message: 'Call logged', ...result });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/feedback - feedback on the lead at any time
router.post(
  '/:id/feedback',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(z.object({ feedback: z.string().trim().min(3).max(1000) })),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) return res.status(400).json({ error: 'Invalid Lead ID' });
      const activity = await addLeadFeedback(req.user!, leadId, req.body.feedback);
      return res.status(201).json({ message: 'Feedback saved', activity });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// PATCH /api/v1/leads/:id/status - Update lead status (through the workflow engine)
router.patch(
  '/:id/status',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(LeadStatusUpdateSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const {
        status,
        notes,
        exit_reason,
        exit_reason_detail,
        demo_scheduled_at,
        demo_handler_id,
        qualification,
        next_call_at,
      } = req.body;

      const updated = await LeadService.updateLeadStatus(req.user!, leadId, status, notes, {
        exit_reason,
        exit_reason_detail,
        demo_scheduled_at,
        demo_handler_id,
        qualification,
        next_call_at,
      });

      return res.status(200).json({
        message: `Lead ${updated.lead_code} status updated to ${status}`,
        lead: updated,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// Validated body for the generic lead edit -- it used to pass req.body straight
// through (a string budget or a non-array preferred_locations reached Prisma
// or produced a one-letter "location").
const LeadGenericUpdateSchema = z.object({
  // A lead that came with only a number is "Unknown 1"; the telecaller asks for the name and edits it.
  customer_name: z.string().trim().min(2, 'Enter the customer name').max(120).optional(),
  budget_min: z.number().nonnegative().nullable().optional(),
  budget_max: z.number().nonnegative().nullable().optional(),
  property_type_preference: z.string().nullable().optional(),
  preferred_location: z.string().nullable().optional(),
  preferred_locations: z.array(z.string()).optional(),
  notes: z.string().max(5000).nullable().optional(),
});

// PATCH /api/v1/leads/:id - Generic lead update (for qualification, budget, notes, etc.)
router.patch(
  '/:id',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);

      const existingLead = await LeadService.getLeadById(req.user!, leadId);
      if (!existingLead) {
        return res.status(404).json({ error: 'Lead not found' });
      }
      // Same rule as every other lead mutation: the assigned telecaller or
      // management. Being able to SEE a lead (e.g. a team lead viewing a
      // subordinate's) used to be enough to edit it here.
      if (!existingLead.can_edit) {
        return res.status(403).json({ error: 'Only the assigned telecaller can edit this lead' });
      }
      const parsed = LeadGenericUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join(', '),
        });
      }
      const updateData = parsed.data;

      // Basic update using prisma
      const updated = await prisma.$transaction(
        async (tx: import('@prisma/client').Prisma.TransactionClient) => {
          if (
            updateData.customer_name !== undefined &&
            updateData.customer_name !== existingLead.customer_name
          ) {
            await tx.leadActivity.create({
              data: {
                lead_id: leadId,
                actor_id: req.user!.employeeId,
                activity_type: 'NOTE_ADDED',
                notes: `Name changed from "${existingLead.customer_name}" to "${updateData.customer_name}".`,
              },
            });
          }
          const lead = await tx.lead.update({
            where: { id: leadId },
            data: {
              customer_name: updateData.customer_name,
              budget_min: updateData.budget_min !== undefined ? updateData.budget_min : undefined,
              budget_max: updateData.budget_max !== undefined ? updateData.budget_max : undefined,
              property_type_preference:
                updateData.property_type_preference !== undefined
                  ? updateData.property_type_preference
                  : undefined,
              // Full multi-location list (§ Phase 2) wins over the legacy single
              // field when both are sent — its first entry becomes the primary.
              preferred_location:
                updateData.preferred_locations && updateData.preferred_locations.length > 0
                  ? updateData.preferred_locations[0]
                  : updateData.preferred_location !== undefined
                    ? updateData.preferred_location
                    : undefined,
              notes: updateData.notes !== undefined ? updateData.notes : undefined,
            },
          });

          if (updateData.preferred_locations !== undefined) {
            await syncLeadPreferredLocations(tx, leadId, updateData.preferred_locations || []);
          }

          return lead;
        },
      );

      // Record what changed (old -> new), not just that something did. This is a
      // plain edit: it never touches the lead's status.
      const was = existingLead as any;
      const show = (v: unknown) =>
        v === null || v === undefined || v === '' ? 'not set' : String(v);
      const changes: string[] = [];
      const track = (label: string, before: unknown, after: unknown) => {
        if (after !== undefined && String(before ?? '') !== String(after ?? '')) {
          changes.push(`${label}: ${show(before)} → ${show(after)}`);
        }
      };
      track('Budget min', was.budget_min, updated.budget_min);
      track('Budget max', was.budget_max, updated.budget_max);
      track('Property type', was.property_type_preference, updated.property_type_preference);
      track('Location', was.preferred_location, updated.preferred_location);
      if (updateData.notes !== undefined && (was.notes ?? '') !== (updated.notes ?? '')) {
        changes.push('Notes edited');
      }
      if (changes.length > 0) {
        await prisma.leadActivity.create({
          data: {
            lead_id: leadId,
            actor_id: req.user!.employeeId,
            activity_type: 'DETAILS_EDITED',
            notes: `Details edited. ${changes.join('; ')}`.slice(0, 1000),
          },
        });
      }

      return res.status(200).json({
        message: `Lead ${updated.lead_code} updated successfully`,
        lead: updated,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/:id - Fetch single lead
router.get(
  '/:id',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      if (isNaN(leadId)) {
        return res.status(400).json({ error: 'Invalid Lead ID' });
      }

      const lead = await LeadService.getLeadById(req.user!, leadId);
      if (!lead) {
        return res.status(404).json({ error: 'Lead not found' });
      }

      // Authorization already passed at middleware level (role-based)
      // and getLeadById enforces tenant isolation.
      return res.status(200).json({ lead });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

router.get('/:id/matches', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const leadId = parseInt(req.params.id, 10);
    const matches = await LeadService.getMatches(req.user!, leadId);
    return res.status(200).json({ matches });
  } catch (error: any) {
    return handleServiceError(error, res);
  }
});

// GET /api/v1/leads/:id/opportunities
router.get(
  '/:id/opportunities',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      // Enforce Lead read authorization (ensure Lead belongs to company, etc)
      const existingLead = await LeadService.getLeadById(req.user!, leadId);
      if (!existingLead) {
        return res.status(404).json({ error: 'Lead not found' });
      }
      const opportunities = await OpportunityService.getOpportunitiesByLead(req.user!, leadId);
      return res.status(200).json({ opportunities });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/whatsapp-proposal/:propertyId - Send WhatsApp Proposal Payload & Log Activity.
// ?kind=UNIT treats :propertyId as a project_unit_id instead (Matches tab
// now surfaces project units alongside properties — see matchingEngine.ts).
router.post(
  '/:id/whatsapp-proposal/:propertyId',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const id = parseInt(req.params.propertyId, 10);
      const isUnit = req.query.kind === 'UNIT';

      const result = await LeadService.sendWhatsAppProposal(
        req.user!,
        leadId,
        isUnit ? { projectUnitId: id } : { propertyId: id },
      );

      return res.status(200).json({
        message: 'WhatsApp proposal generated',
        ...result,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/properties - Add a property (or project unit) interest
router.post(
  '/:id/properties',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  validateRequestBody(AddPropertyInterestSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const { property_id, project_unit_id } = req.body;

      const interest = await LeadService.addPropertyInterest(req.user!, leadId, {
        propertyId: property_id,
        projectUnitId: project_unit_id,
      });

      return res.status(201).json({
        message: 'Property interest added successfully',
        interest,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// DELETE /api/v1/leads/:id/properties/:propertyId - Remove a property (or, with
// ?kind=UNIT, a project unit) interest
router.delete(
  '/:id/properties/:propertyId',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const id = parseInt(req.params.propertyId, 10);
      const isUnit = req.query.kind === 'UNIT';

      const result = await LeadService.removePropertyInterest(
        req.user!,
        leadId,
        isUnit ? { projectUnitId: id } : { propertyId: id },
      );

      return res.status(200).json(result);
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/:id/properties - Get properties the lead is interested in
router.get(
  '/:id/properties',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const interests = await LeadService.getPropertyInterests(req.user!, leadId);

      return res.status(200).json({ interests });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// GET /api/v1/leads/:id/tasks - Get tasks associated with the lead
router.get(
  '/:id/tasks',
  authenticateToken,
  requireAuthz(Permissions.LEADS_READ),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const tasks = await LeadService.getLeadTasks(req.user!, leadId);

      return res.status(200).json({ tasks });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/recover-manual - Manually recover a dropped/cancelled lead (Same ID)
router.post(
  '/:id/recover-manual',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const recovered = await LeadService.recoverManualLead(req.user!, leadId);

      return res.status(200).json({
        message: 'Lead manually recovered successfully',
        lead: recovered,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

// POST /api/v1/leads/:id/recover-fresh - Start a fresh lead from a dropped/cancelled one (New ID)
router.post(
  '/:id/recover-fresh',
  authenticateToken,
  requireAuthz(Permissions.LEADS_UPDATE), // Or LEADS_CREATE, but practically they need access to the old lead
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const leadId = parseInt(req.params.id, 10);
      const freshLead = await LeadService.recoverFreshLead(req.user!, leadId);

      return res.status(201).json({
        message: 'Fresh lead created successfully from history',
        lead: freshLead,
      });
    } catch (error: any) {
      return handleServiceError(error, res);
    }
  },
);

export default router;
