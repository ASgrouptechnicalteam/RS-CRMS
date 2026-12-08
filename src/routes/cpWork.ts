import { Router, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { logger } from '../utils/logger';
import {
  Permissions,
  CALL_REASON_VALUES,
  CALL_REASON_LABELS,
  LEAD_EXIT_REASON_LABELS,
} from '../shared';
import {
  CP_CALL_OUTCOMES,
  CP_INTEREST,
  callEffect,
  interestOfRating,
  isDoNotCall,
  stepOf,
  areaList,
  crmPropertyTypes,
  readyForPriceTalk,
} from '../services/cpCustomer';
import { requireCp, requireOwner, asUser, CpRequest } from './cp';
import { projectFactsFor } from '../services/projectFacts';
import { VisitNextStep, VisitNextStepSchema, stageAfterVisit } from '../shared/siteVisit';
import { generateNextLeadCode } from '../services/lead/shared';
import { bookVisit } from '../services/siteVisit/booking';
import { advanceLead } from '../services/siteVisit/direct';
import { rescheduleVisit } from '../services/siteVisit/lifecycle';
import { notifyEmployee } from '../utils/notifyEmployee';
import {
  readCpLeadSheet,
  gridFromObjects,
  normalizeCpPhone,
  CP_LEAD_IMPORT_MAX,
  CP_LEAD_IMPORT_MAX_LINES,
  NO_NAME,
} from '../services/cpLeadImport';

/**
 * The external partner's work area (2026-11-22), mounted at /api/v1/cp next to the sign-in routes.
 * One partner = one group. The group is ALWAYS taken from the signed token (req.cp.id), never from the
 * request, and every query below filters by it. A partner's telecaller (req.cp.user) additionally sees
 * only the leads assigned to them or added by them. Nothing here touches our own lead queries: the
 * partner's leads live in CpLead, and only when a site visit is booked is a normal Lead created in
 * our CRM (with cp_owner_id) so our project manager can run the visit.
 */
import { getISTComponents } from '../utils/time';
const router = Router();
const p = prisma as any;

const handle =
  (fn: (req: CpRequest, res: Response) => Promise<unknown>) =>
  async (req: CpRequest, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (e: any) {
      if (e && typeof e.status === 'number' && e.message) {
        return res.status(e.status).json({ error: e.message });
      }
      logger.error({ err: e }, 'Partner area error');
      next(e);
    }
  };
const fail = (status: number, message: string) => ({ status, message });
const idOf = (raw: unknown) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw fail(400, 'Invalid ID format');
  return n;
};
const actorName = (req: CpRequest) =>
  req.cp!.user?.full_name || req.cp!.full_name || 'Channel partner';
const DEFAULT_TELECALLER_LIMIT = 3;

// ── team ──────────────────────────────────────────────────────

const limitOf = async (cpId: number) => {
  const e = await p.employee.findUnique({
    where: { id: cpId },
    select: { cp_telecaller_limit: true },
  });
  return e?.cp_telecaller_limit ?? DEFAULT_TELECALLER_LIMIT;
};

router.get(
  '/team',
  requireCp,
  requireOwner,
  handle(async (req, res) => {
    const cpId = req.cp!.id;
    const [users, counts, limit] = await Promise.all([
      p.cpUser.findMany({
        where: { cp_id: cpId },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          full_name: true,
          login_id: true,
          is_active: true,
          created_at: true,
          member_role: true,
          employee_id: true,
        },
      }),
      p.cpLead.groupBy({
        by: ['assigned_to_id'],
        where: { cp_id: cpId, assigned_to_id: { not: null } },
        _count: { _all: true },
      }),
      limitOf(cpId),
    ]);
    const byUser = new Map<number, number>(
      counts.map((c: any) => [c.assigned_to_id, c._count._all]),
    );
    const callRows = await p.cpLeadActivity.groupBy({
      by: ['actor_user_id'],
      where: {
        cp_id: cpId,
        kind: 'CALL',
        actor_user_id: { not: null },
        created_at: { gte: new Date(Date.now() - 7 * 86400e3) },
      },
      _count: { _all: true },
    });
    const calls7 = new Map<number, number>(
      callRows.map((c: any) => [c.actor_user_id, c._count._all]),
    );
    return res.status(200).json({
      limit,
      used: users.filter((u: any) => u.is_active).length,
      telecallers: users.map((u: any) => ({
        ...u,
        leads: byUser.get(u.id) ?? 0,
        calls_7d: calls7.get(u.id) ?? 0,
      })),
    });
  }),
);

const NewTelecallerSchema = z.object({
  full_name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(8).max(20),
  password: z.string().min(8, 'The password needs at least 8 characters').max(100),
  // TELECALLER (default) works leads; PM sends listings for the partner.
  member_role: z.enum(['TELECALLER', 'PM']).optional(),
});

router.post(
  '/team',
  requireCp,
  requireOwner,
  handle(async (req, res) => {
    const body = NewTelecallerSchema.safeParse(req.body);
    if (!body.success) throw fail(400, body.error.issues[0]?.message || 'Check the details.');
    const phone = normalizeCpPhone(body.data.phone);
    if (!phone) throw fail(400, 'Enter a valid 10-digit mobile number.');
    const cpId = req.cp!.id;
    const [limit, used] = await Promise.all([
      limitOf(cpId),
      p.cpUser.count({ where: { cp_id: cpId, is_active: true } }),
    ]);
    if (used >= limit) {
      throw fail(409, `Your team can have ${limit} members. Ask the office to raise the limit.`);
    }
    if (await p.cpUser.findUnique({ where: { login_id: phone } })) {
      throw fail(409, 'That phone number already has a login.');
    }
    const made = await p.cpUser.create({
      data: {
        cp_id: cpId,
        full_name: body.data.full_name,
        login_id: phone,
        password_hash: await bcrypt.hash(body.data.password, 12),
        member_role: body.data.member_role ?? 'TELECALLER',
      },
      select: { id: true, full_name: true, login_id: true, is_active: true, member_role: true },
    });
    return res.status(201).json({ telecaller: made });
  }),
);

const EditTelecallerSchema = z.object({
  is_active: z.boolean().optional(),
  password: z.string().min(8).max(100).optional(),
  full_name: z.string().trim().min(2).max(120).optional(),
});

router.patch(
  '/team/:id',
  requireCp,
  requireOwner,
  handle(async (req, res) => {
    const id = idOf(req.params.id);
    const body = EditTelecallerSchema.safeParse(req.body);
    if (!body.success) throw fail(400, body.error.issues[0]?.message || 'Check the details.');
    const cpId = req.cp!.id;
    const u = await p.cpUser.findFirst({ where: { id, cp_id: cpId } });
    if (!u) throw fail(404, 'Telecaller not found');
    const data: Record<string, unknown> = {};
    if (body.data.full_name) data.full_name = body.data.full_name;
    if (body.data.password) {
      data.password_hash = await bcrypt.hash(body.data.password, 12);
      data.token_version = u.token_version + 1;
    }
    if (body.data.is_active !== undefined && body.data.is_active !== u.is_active) {
      if (body.data.is_active) {
        const [limit, used] = await Promise.all([
          limitOf(cpId),
          p.cpUser.count({ where: { cp_id: cpId, is_active: true } }),
        ]);
        if (used >= limit)
          throw fail(409, `Your team can have ${limit} members. Switch another off first.`);
      } else {
        data.token_version = (data.token_version as number | undefined) ?? u.token_version + 1;
        // Their open leads go back to the partner.
        await p.cpLead.updateMany({
          where: { cp_id: cpId, assigned_to_id: id },
          data: { assigned_to_id: null },
        });
      }
      data.is_active = body.data.is_active;
    }
    const saved = await p.cpUser.update({
      where: { id },
      data,
      select: { id: true, full_name: true, login_id: true, is_active: true },
    });
    return res.status(200).json({ telecaller: saved });
  }),
);

// ── leads ─────────────────────────────────────────────────────

/** A PM works for the whole partner group (visits, booking), like the partner; a telecaller only sees their own. */
const isGroupWide = (req: CpRequest) => !req.cp!.user || req.cp!.user.member_role === 'PM';

/** The leads this person may see: the partner and their PM see the group; a telecaller sees theirs. */
const leadScope = (req: CpRequest) => {
  const user = req.cp!.user;
  return user && !isGroupWide(req)
    ? {
        cp_id: req.cp!.id,
        OR: [{ assigned_to_id: user.id }, { assigned_to_id: null, created_by_id: user.id }],
      }
    : { cp_id: req.cp!.id };
};

const LEAD_STATUSES = ['NEW', 'CONTACTED', 'INTERESTED', 'NOT_INTERESTED', 'DROPPED'] as const;
const OPEN_STATUSES = ['NEW', 'CONTACTED', 'INTERESTED', 'VISIT_BOOKED'];

const leadView = (l: any, names: Map<number, string>) => ({
  id: l.id,
  customer_name: l.customer_name,
  phone: l.phone,
  email: l.email,
  status: l.status,
  notes: l.notes,
  source: l.source,
  assigned_to_id: l.assigned_to_id,
  assigned_to_name: l.assigned_to_id ? names.get(l.assigned_to_id) || null : null,
  next_follow_up_at: l.next_follow_up_at,
  last_called_at: l.last_called_at,
  has_visit: !!l.lead_id,
  alt_phone: l.alt_phone ?? null,
  budget_min: l.budget_min ?? null,
  budget_max: l.budget_max ?? null,
  preferred_locations: l.preferred_locations ?? null,
  property_type: l.property_type ?? null,
  created_at: l.created_at,
  step: stepOf(l.status, l.crm_status, l.visited),
  interest: l.shown_interest ?? l.interest ?? null,
  closed_reason: l.exit_reason
    ? ((LEAD_EXIT_REASON_LABELS as Record<string, string>)[l.exit_reason] ?? null)
    : null,
  do_not_call: isDoNotCall(l.exit_reason),
});

/**
 * Adds what our CRM knows about customers who had a visit booked: their stage there, whether the visit is behind
 * them, and the result of a visit that happened after the last call.
 */
const withCrm = async (companyId: number, leads: any[]) => {
  const ids = leads.map((l) => l.lead_id).filter(Boolean);
  if (!ids.length) return leads;
  const [ours, visits] = await Promise.all([
    p.lead.findMany({
      where: { id: { in: ids }, company_id: companyId },
      select: { id: true, status: true },
    }),
    p.siteVisitBooking.findMany({
      where: { lead_id: { in: ids }, status: { not: 'CANCELLED' } },
      orderBy: { completed_at: 'asc' },
      select: { lead_id: true, status: true, rating: true, completed_at: true },
    }),
  ]);
  const status = new Map<number, string>(ours.map((x: any) => [x.id, x.status]));
  const visit = new Map<number, any>(
    visits.filter((v: any) => v.status === 'COMPLETED' && v.rating).map((v: any) => [v.lead_id, v]),
  );
  return leads.map((l) => {
    const v = visit.get(l.lead_id);
    const newer = v && (!l.last_called_at || v.completed_at > l.last_called_at);
    const own = visits.filter((x: any) => x.lead_id === l.lead_id);
    const crm = status.get(l.lead_id) ?? null;
    // Another visit still to come shows as "Site visit", even when price talk had started.
    const ahead = own.some((x: any) => x.status !== 'COMPLETED');
    return {
      ...l,
      crm_status: ahead && crm === 'NEGOTIATION' ? null : crm,
      visited: readyForPriceTalk(own),
      shown_interest: newer ? interestOfRating(v.rating) : l.interest,
    };
  });
};

/** Our office sees what the customer is looking for. Only empty boxes are filled: what the office wrote stays. */
const shareNeeds = async (leadId: number, l: any) => {
  const ours = await p.lead.findUnique({
    where: { id: leadId },
    select: {
      budget_min: true,
      budget_max: true,
      property_type_preference: true,
      preferred_location: true,
      preferred_locations: { select: { id: true }, take: 1 },
    },
  });
  if (!ours) return;
  const data: Record<string, unknown> = {};
  // The two ends of a budget go together, so half of the office's own is never overwritten.
  if (ours.budget_min == null && ours.budget_max == null) {
    if (l.budget_min != null) data.budget_min = l.budget_min;
    if (l.budget_max != null) data.budget_max = l.budget_max;
  }
  const types = crmPropertyTypes(l.property_type);
  if (!ours.property_type_preference && types) data.property_type_preference = types;
  const areas = areaList(l.preferred_locations);
  if (areas.length && !ours.preferred_location && !ours.preferred_locations.length) {
    data.preferred_location = areas[0];
    data.preferred_locations = {
      create: areas.map((location, sort_order) => ({ location, sort_order })),
    };
  }
  if (Object.keys(data).length) await p.lead.update({ where: { id: leadId }, data });
};

/** A visit that is still to happen. */
const openVisit = async (leadId: number | null) =>
  leadId
    ? p.siteVisitBooking.findFirst({
        where: { lead_id: leadId, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
        select: { id: true },
      })
    : null;

const namesOf = async (cpId: number) => {
  const users = await p.cpUser.findMany({
    where: { cp_id: cpId },
    select: { id: true, full_name: true },
  });
  return new Map<number, string>(users.map((u: any) => [u.id, u.full_name]));
};

/** The three lists of the Customers screen. "To call": call-backs due today, and customers nobody has called. */
const LISTS: Record<string, (l: any, endOfToday: number) => boolean> = {
  call: (l, endOfToday) =>
    !l.do_not_call &&
    l.step !== 'CLOSED' &&
    l.step !== 'BOOKED' &&
    (l.next_follow_up_at ? l.next_follow_up_at.getTime() <= endOfToday : l.step === 'NEW'),
  all: (l) => l.step !== 'CLOSED',
  closed: (l) => l.step === 'CLOSED',
};

/** A visit our office cancelled leaves no visit to wait for: the customer goes back to "need known". */
const releaseCancelledVisits = async (cpId: number) => {
  const booked = await p.cpLead.findMany({
    where: { cp_id: cpId, status: 'VISIT_BOOKED', lead_id: { not: null } },
    select: { id: true, lead_id: true },
  });
  if (!booked.length) return;
  const live = await p.siteVisitBooking.findMany({
    where: { lead_id: { in: booked.map((l: any) => l.lead_id) }, status: { not: 'CANCELLED' } },
    select: { lead_id: true },
  });
  const has = new Set(live.map((v: any) => v.lead_id));
  const stale = booked.filter((l: any) => !has.has(l.lead_id)).map((l: any) => l.id);
  if (stale.length)
    await p.cpLead.updateMany({ where: { id: { in: stale } }, data: { status: 'INTERESTED' } });
};

router.get(
  '/leads',
  requireCp,
  handle(async (req, res) => {
    const status = String(req.query.status || '');
    const q = String(req.query.q || '').trim();
    const assigned = String(req.query.assigned_to || '');
    const list = String(req.query.list || '');
    const step = String(req.query.step || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 5000);
    await releaseCancelledVisits(req.cp!.id);
    const scope = leadScope(req) as any;
    const where: any = { ...scope };
    const and: any[] = [];
    if (status) where.status = status;
    if (q) {
      and.push({
        OR: [
          { customer_name: { contains: q } },
          { phone: { contains: q.replace(/\D/g, '') || q } },
        ],
      });
    }
    if (!req.cp!.user && assigned) {
      where.assigned_to_id = assigned === 'none' ? null : Number(assigned) || -1;
    }
    if (and.length) where.AND = and;
    // shortcut: reads the person's whole list to count and order it. Fine for some thousands of
    // customers; beyond that, store the step on the row and page in the database.
    const [rows, byStatus, names] = await Promise.all([
      p.cpLead.findMany({ where, orderBy: { id: 'desc' } }),
      p.cpLead.groupBy({ by: ['status'], where: scope, _count: { _all: true } }),
      namesOf(req.cp!.id),
    ]);
    const views = (await withCrm(req.cp!.company_id, rows)).map((l: any) => leadView(l, names));
    const today = getISTComponents(new Date()).dateString;
    const endOfToday = new Date(`${today}T23:59:59.999+05:30`).getTime();
    const picked = views.filter(
      (l: any) => (!LISTS[list] || LISTS[list](l, endOfToday)) && (!step || l.step === step),
    );
    // Promised calls first, the longest waiting on top; then the newest customers.
    const due = (l: any) => l.next_follow_up_at?.getTime() ?? Number.MAX_SAFE_INTEGER;
    picked.sort((a: any, b: any) => due(a) - due(b));
    const page = picked.slice(0, limit);
    const latest = page.length
      ? await p.cpLeadActivity.groupBy({
          by: ['cp_lead_id'],
          where: { cp_id: req.cp!.id, cp_lead_id: { in: page.map((l: any) => l.id) } },
          _max: { id: true },
        })
      : [];
    const lines = latest.length
      ? await p.cpLeadActivity.findMany({
          where: { id: { in: latest.map((x: any) => x._max.id) } },
          select: {
            cp_lead_id: true,
            kind: true,
            outcome: true,
            call_reason: true,
            notes: true,
            created_at: true,
          },
        })
      : [];
    const last = new Map<number, any>(lines.map((a: any) => [a.cp_lead_id, a]));
    return res.status(200).json({
      leads: page.map((l: any) => ({ ...l, last: last.get(l.id) ?? null })),
      total: picked.length,
      lists: Object.fromEntries(
        Object.entries(LISTS).map(([k, is]) => [
          k,
          views.filter((l: any) => is(l, endOfToday)).length,
        ]),
      ),
      counts: Object.fromEntries(byStatus.map((s: any) => [s.status, s._count._all])),
    });
  }),
);

const NewLeadSchema = z.object({
  customer_name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(8).max(20),
  email: z.string().trim().max(120).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
  assign_to_id: z.number().int().positive().optional().nullable(),
});

/** The telecaller id to assign to; only the partner may choose, and only one of their own active telecallers. */
const assignee = async (req: CpRequest, wanted: number | null | undefined) => {
  if (req.cp!.user) return req.cp!.user.id;
  if (!wanted) return null;
  const u = await p.cpUser.findFirst({
    where: { id: wanted, cp_id: req.cp!.id, is_active: true, member_role: 'TELECALLER' },
  });
  if (!u) throw fail(400, 'Pick one of your own active telecallers.');
  return u.id;
};

router.post(
  '/leads',
  requireCp,
  handle(async (req, res) => {
    const body = NewLeadSchema.safeParse(req.body);
    if (!body.success) throw fail(400, body.error.issues[0]?.message || 'Check the details.');
    const phone = normalizeCpPhone(body.data.phone);
    if (!phone) throw fail(400, 'Enter a valid 10-digit mobile number.');
    const cpId = req.cp!.id;
    const dup = await p.cpLead.findUnique({ where: { cp_id_phone: { cp_id: cpId, phone } } });
    if (dup) throw fail(409, 'You already have a lead with this phone number.');
    const toId = await assignee(req, body.data.assign_to_id);
    const lead = await p.cpLead.create({
      data: {
        cp_id: cpId,
        assigned_to_id: toId,
        created_by_id: req.cp!.user?.id ?? null,
        customer_name: body.data.customer_name,
        phone,
        email: body.data.email || null,
        notes: body.data.notes || null,
      },
    });
    await p.cpLeadActivity.create({
      data: {
        cp_lead_id: lead.id,
        cp_id: cpId,
        actor_user_id: req.cp!.user?.id ?? null,
        actor_name: actorName(req),
        kind: 'NOTE',
        notes: 'Customer added.',
      },
    });
    return res.status(201).json({ lead: leadView(lead, await namesOf(cpId)) });
  }),
);

router.post(
  '/leads/import',
  requireCp,
  handle(async (req, res) => {
    // `grid` is the sheet as lines of boxes. `rows` is what the older app sends.
    const grid: unknown[] = Array.isArray(req.body?.grid) ? req.body.grid : [];
    const rows: unknown[] = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const tooMany = `Upload up to ${CP_LEAD_IMPORT_MAX} customers at a time. Split the file into smaller parts.`;
    if (!grid.length && !rows.length) throw fail(400, 'The file has no rows.');
    if (grid.length > 5000 || rows.length > CP_LEAD_IMPORT_MAX) throw fail(400, tooMany);
    const filled = grid.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim()));
    if (filled.length > CP_LEAD_IMPORT_MAX_LINES) throw fail(400, tooMany);
    const cpId = req.cp!.id;
    const toId = await assignee(req, Number(req.body?.assign_to_id) || null);
    const sheet = readCpLeadSheet(
      grid.length ? (grid as unknown[][]) : gridFromObjects(rows as Record<string, unknown>[]),
    );
    if (!sheet.has_phone_column)
      throw fail(
        400,
        'We could not find mobile numbers in this file. Each customer needs a 10-digit mobile number.',
      );
    if (!sheet.rows.length) throw fail(400, 'The file has no customers.');
    if (sheet.rows.length > CP_LEAD_IMPORT_MAX) throw fail(400, tooMany);
    const phones = sheet.rows.filter((r) => r.lead).map((r) => r.lead!.phone);
    const have = phones.length
      ? await p.cpLead.findMany({
          where: { cp_id: cpId, phone: { in: phones } },
          select: { phone: true },
        })
      : [];
    const mine = new Set<string>(have.map((h: any) => h.phone));
    const inFile = new Set<string>();
    const results = sheet.rows.map((r) => {
      const base = { row: r.row, name: r.name };
      if (!r.lead) return { ...base, status: 'ERROR' as const, message: r.error! };
      if (mine.has(r.lead.phone))
        return { ...base, status: 'SKIP' as const, message: 'Already in your customers.' };
      if (inFile.has(r.lead.phone))
        return { ...base, status: 'SKIP' as const, message: 'Same number twice in this file.' };
      inFile.add(r.lead.phone);
      return { ...base, status: 'NEW' as const, lead: r.lead };
    });
    const fresh = results.filter((r) => r.status === 'NEW');
    const summary = {
      new: fresh.length,
      skipped: results.filter((r) => r.status === 'SKIP').length,
      errors: results.filter((r) => r.status === 'ERROR').length,
      no_name: fresh.filter((r: any) => r.lead.customer_name === NO_NAME).length,
    };
    const answer = {
      summary,
      heading_row: sheet.heading_row,
      // A few of them, so the person can see the name and number were read correctly.
      sample: fresh
        .slice(0, 3)
        .map((r: any) => ({ name: r.lead.customer_name, phone: r.lead.phone })),
      rows: results.map(({ lead: _l, ...rest }: any) => rest),
    };
    // Lines with a problem never stop the good ones.
    if (req.body?.dry_run !== false || !fresh.length) {
      return res.status(200).json({ saved: false, ...answer });
    }
    await p.cpLead.createMany({
      data: fresh.map((r: any) => ({
        cp_id: cpId,
        assigned_to_id: toId,
        created_by_id: req.cp!.user?.id ?? null,
        ...r.lead,
        source: 'CP_IMPORT',
      })),
      skipDuplicates: true,
    });
    return res.status(201).json({ saved: true, ...answer });
  }),
);

/** One lead of this person's scope, or 404 (a lead of another group looks exactly like a missing one). */
const ownLead = async (req: CpRequest, id: number) => {
  const l = await p.cpLead.findFirst({ where: { id, ...(leadScope(req) as any) } });
  if (!l) throw fail(404, 'Lead not found');
  return l;
};

router.get(
  '/leads/:id',
  requireCp,
  handle(async (req, res) => {
    await releaseCancelledVisits(req.cp!.id);
    const l = await ownLead(req, idOf(req.params.id));
    const [activities, names] = await Promise.all([
      p.cpLeadActivity.findMany({
        where: { cp_lead_id: l.id, cp_id: req.cp!.id },
        orderBy: { id: 'desc' },
        take: 100,
        select: {
          id: true,
          kind: true,
          outcome: true,
          call_reason: true,
          interest: true,
          notes: true,
          actor_name: true,
          created_at: true,
        },
      }),
      namesOf(req.cp!.id),
    ]);
    const tasks = await p.cpTask.findMany({
      where: { cp_lead_id: l.id, cp_id: req.cp!.id },
      orderBy: [{ done_at: 'asc' }, { due_at: 'asc' }],
      take: 50,
      select: { id: true, title: true, due_at: true, done_at: true },
    });
    const [known] = await withCrm(req.cp!.company_id, [l]);
    const v = l.lead_id
      ? await p.siteVisitBooking.findFirst({
          where: { lead_id: l.lead_id, status: { not: 'CANCELLED' } },
          orderBy: { scheduled_date: 'desc' },
          select: visitSelect,
        })
      : null;
    const seen = v ? toCpVisit(v, req.cp!.id) : null;
    const visit = seen && {
      id: seen.id,
      date: seen.scheduled_date,
      status: seen.status,
      place: seen.place,
      run_by: seen.run_by,
      manager: seen.pm,
      can_finish: seen.can_finish,
      can_record: seen.can_record,
      can_change: seen.can_change,
      interest: interestOfRating(seen.rating),
      // Only the partner's own words about a visit they ran; our staff's notes stay in our office.
      feedback: seen.run_by === 'PARTNER' ? v.feedback_notes : null,
    };
    return res.status(200).json({ lead: leadView(known, names), activities, tasks, visit });
  }),
);

const CallSchema = z.object({
  outcome: z.enum(CP_CALL_OUTCOMES),
  reason: z.enum(CALL_REASON_VALUES).optional().nullable(),
  interest: z.enum(CP_INTEREST).optional().nullable(),
  drop_lead: z.boolean().optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
  follow_up_at: z.string().optional().nullable(),
});

const NEVER_CALL = 'This customer asked not to be called again.';
const closedForWork = (l: any) => l.status === 'DROPPED' && !!l.lead_id;

router.post(
  '/leads/:id/calls',
  requireCp,
  handle(async (req, res) => {
    const body = CallSchema.safeParse(req.body);
    if (!body.success) throw fail(400, 'Pick the result of the call.');
    const l = await ownLead(req, idOf(req.params.id));
    if (isDoNotCall(l.exit_reason)) throw fail(409, NEVER_CALL);
    if (closedForWork(l)) throw fail(409, 'This lead is closed.');
    const { outcome, reason } = body.data;
    const effect = callEffect(l.status, body.data);
    if (effect.closes && !effect.doNotCall && (await openVisit(l.lead_id)))
      throw fail(409, 'A visit is booked. Cancel or finish it first.');
    let followUp: Date | null = null;
    if (body.data.follow_up_at && !effect.closes) {
      followUp = new Date(body.data.follow_up_at);
      if (Number.isNaN(followUp.getTime())) throw fail(400, 'The follow-up date is not valid.');
    }
    if (outcome === 'CALL_BACK' && !followUp && !effect.closes)
      throw fail(400, 'Say when to call back.');
    const interest = outcome === 'CONNECTED_NOT_INTERESTED' ? 'COLD' : (body.data.interest ?? null);
    const why = reason ? CALL_REASON_LABELS[reason as keyof typeof CALL_REASON_LABELS] : '';
    await p.$transaction([
      p.cpLead.update({
        where: { id: l.id },
        data: {
          status: effect.status,
          last_called_at: new Date(),
          next_follow_up_at: followUp,
          // A call that did not get through says nothing new about interest.
          ...(interest ? { interest } : {}),
          exit_reason: effect.exit_reason,
        },
      }),
      ...(effect.closes
        ? [
            p.cpTask.updateMany({
              where: { cp_lead_id: l.id, cp_id: req.cp!.id, done_at: null },
              data: { done_at: new Date() },
            }),
          ]
        : []),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'CALL',
          outcome,
          call_reason: reason ?? null,
          interest,
          notes: body.data.notes || null,
        },
      }),
    ]);
    return res.status(201).json({
      ok: true,
      status: effect.status,
      closed: effect.closes,
      do_not_call: effect.doNotCall,
      reason: why || null,
    });
  }),
);

router.post(
  '/leads/:id/status',
  requireCp,
  handle(async (req, res) => {
    const status = String(req.body?.status || '');
    if (!(LEAD_STATUSES as readonly string[]).includes(status))
      throw fail(400, 'Pick a valid status.');
    await releaseCancelledVisits(req.cp!.id);
    const l = await ownLead(req, idOf(req.params.id));
    if (isDoNotCall(l.exit_reason)) throw fail(409, NEVER_CALL);
    if (l.status === 'VISIT_BOOKED')
      throw fail(409, 'A visit is booked for this lead. Manage it from Visits.');
    await p.$transaction([
      p.cpLead.update({ where: { id: l.id }, data: { status, exit_reason: null } }),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'STATUS',
          outcome: status,
          notes: `Status set to ${status.replace(/_/g, ' ').toLowerCase()}.`,
        },
      }),
    ]);
    return res.status(200).json({ ok: true });
  }),
);

router.post(
  '/leads/:id/notes',
  requireCp,
  handle(async (req, res) => {
    const notes = String(req.body?.notes || '').trim();
    if (notes.length < 2 || notes.length > 2000)
      throw fail(400, 'Write a note (up to 2000 characters).');
    const l = await ownLead(req, idOf(req.params.id));
    await p.cpLeadActivity.create({
      data: {
        cp_lead_id: l.id,
        cp_id: req.cp!.id,
        actor_user_id: req.cp!.user?.id ?? null,
        actor_name: actorName(req),
        kind: 'NOTE',
        notes,
      },
    });
    return res.status(201).json({ ok: true });
  }),
);

router.post(
  '/leads/:id/assign',
  requireCp,
  requireOwner,
  handle(async (req, res) => {
    const l = await ownLead(req, idOf(req.params.id));
    const toId = await assignee(req, Number(req.body?.assign_to_id) || null);
    const names = await namesOf(req.cp!.id);
    await p.$transaction([
      p.cpLead.update({ where: { id: l.id }, data: { assigned_to_id: toId } }),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: req.cp!.id,
          actor_user_id: null,
          actor_name: actorName(req),
          kind: 'ASSIGN',
          notes: toId ? `Assigned to ${names.get(toId)}.` : 'Taken back by the channel partner.',
        },
      }),
    ]);
    return res.status(200).json({ ok: true });
  }),
);

// ── lead details: qualification, drop, matches ───────────────

const EditLeadSchema = z.object({
  customer_name: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().max(120).optional().nullable(),
  alt_phone: z.string().trim().max(20).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
  budget_min: z.number().min(0).max(1e11).optional().nullable(),
  budget_max: z.number().min(0).max(1e11).optional().nullable(),
  preferred_locations: z.string().trim().max(255).optional().nullable(),
  property_type: z.string().trim().max(40).optional().nullable(),
});

router.patch(
  '/leads/:id',
  requireCp,
  handle(async (req, res) => {
    const body = EditLeadSchema.safeParse(req.body);
    if (!body.success) throw fail(400, body.error.issues[0]?.message || 'Check the details.');
    const l = await ownLead(req, idOf(req.params.id));
    const d = body.data;
    if (d.budget_min != null && d.budget_max != null && d.budget_min > d.budget_max) {
      throw fail(400, 'The lowest budget is higher than the highest.');
    }
    let alt: string | null | undefined = undefined;
    if (d.alt_phone !== undefined) {
      alt = d.alt_phone ? normalizeCpPhone(d.alt_phone) : null;
      if (d.alt_phone && !alt) throw fail(400, 'The other number is not a valid 10-digit mobile.');
    }
    const data: Record<string, unknown> = {};
    if (d.customer_name !== undefined) data.customer_name = d.customer_name;
    if (d.email !== undefined) data.email = d.email || null;
    if (alt !== undefined) data.alt_phone = alt;
    if (d.notes !== undefined) data.notes = d.notes || null;
    if (d.budget_min !== undefined) data.budget_min = d.budget_min;
    if (d.budget_max !== undefined) data.budget_max = d.budget_max;
    if (d.preferred_locations !== undefined)
      data.preferred_locations = d.preferred_locations || null;
    if (d.property_type !== undefined) data.property_type = d.property_type || null;
    if (!Object.keys(data).length) throw fail(400, 'Nothing to change.');
    await p.$transaction([
      p.cpLead.update({ where: { id: l.id }, data }),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'NOTE',
          notes: 'Details updated.',
        },
      }),
    ]);
    return res.status(200).json({ ok: true });
  }),
);

const DROP_REASONS = [
  'Not interested',
  'Budget too low',
  'Bought elsewhere',
  'Wrong number',
  'Not reachable',
  'Looking for something we do not have',
  'Other',
] as const;

/** The older app's words for why a customer is closed. */
const OLDER_REASONS: Record<string, string> = {
  'Not interested': 'OTHER',
  'Budget too low': 'BUDGET_MISMATCH',
  'Bought elsewhere': 'ALREADY_PURCHASED',
  'Wrong number': 'INVALID_CONTACT',
  'Not reachable': 'UNRESPONSIVE',
  'Looking for something we do not have': 'NO_MATCHING_INVENTORY',
  Other: 'OTHER',
};

router.post(
  '/leads/:id/drop',
  requireCp,
  handle(async (req, res) => {
    const reason = String(req.body?.reason || '');
    const labels = LEAD_EXIT_REASON_LABELS as Record<string, string>;
    const older = Object.prototype.hasOwnProperty.call(OLDER_REASONS, reason);
    const exit = older
      ? OLDER_REASONS[reason]
      : Object.prototype.hasOwnProperty.call(labels, reason)
        ? reason
        : '';
    if (!exit) throw fail(400, 'Pick a reason.');
    const detail = String(req.body?.detail || '')
      .trim()
      .slice(0, 500);
    if ((reason === 'Other' || reason === 'OTHER') && detail.length < 3)
      throw fail(400, 'Say what the reason is.');
    const l = await ownLead(req, idOf(req.params.id));
    if (isDoNotCall(l.exit_reason)) throw fail(409, NEVER_CALL);
    if (await openVisit(l.lead_id))
      throw fail(409, 'A visit is booked. Cancel or finish it first.');
    await p.$transaction([
      p.cpLead.update({
        where: { id: l.id },
        data: { status: 'DROPPED', exit_reason: exit, next_follow_up_at: null },
      }),
      p.cpTask.updateMany({
        where: { cp_lead_id: l.id, cp_id: req.cp!.id, done_at: null },
        data: { done_at: new Date() },
      }),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'STATUS',
          outcome: 'DROPPED',
          notes: `Closed: ${older ? reason : labels[exit]}${detail ? `. ${detail}` : ''}`,
        },
      }),
    ]);
    return res.status(200).json({ ok: true });
  }),
);

router.get('/drop-reasons', requireCp, (_req, res) =>
  res.status(200).json({ reasons: DROP_REASONS }),
);

/** Projects and properties that fit what this customer asked for (budget and place). */
router.get(
  '/leads/:id/matches',
  requireCp,
  handle(async (req, res) => {
    const l = await ownLead(req, idOf(req.params.id));
    const words = String(l.preferred_locations || '')
      .split(/[,;/]/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 3)
      .slice(0, 5);
    const min = l.budget_min ?? 0;
    const max = l.budget_max ?? null;
    const place = (fields: string[]) =>
      words.length
        ? { OR: words.flatMap((w) => fields.map((f) => ({ [f]: { contains: w } }))) }
        : {};
    const unitFilter: any = {
      sales_status: 'AVAILABLE',
      final_price: { gt: 0, gte: min, ...(max ? { lte: max } : {}) },
    };
    const projects = await p.project.findMany({
      where: {
        ...liveProject,
        ...place(['location', 'city', 'name']),
        units: { some: unitFilter },
      },
      select: {
        id: true,
        name: true,
        location: true,
        city: true,
        project_type: true,
        cover_image_url: true,
      },
      take: 10,
    });
    const priced = projects.length
      ? await p.projectUnit.groupBy({
          by: ['project_id'],
          where: { project_id: { in: projects.map((x: any) => x.id) }, ...unitFilter },
          _count: { _all: true },
          _min: { final_price: true },
        })
      : [];
    const byProject = new Map<number, any>(priced.map((x: any) => [x.project_id, x]));
    const properties = await p.property.findMany({
      where: {
        status: 'LIVE',
        sales_status: 'AVAILABLE',
        final_price: { gt: 0, gte: min, ...(max ? { lte: max } : {}) },
        ...place(['city', 'locality', 'title']),
        // The customer may want more than one kind.
        ...(l.property_type ? { category: { in: String(l.property_type).split(',') } } : {}),
      },
      select: {
        id: true,
        title: true,
        category: true,
        city: true,
        locality: true,
        final_price: true,
      },
      take: 10,
    });
    return res.status(200).json({
      projects: projects.map((x: any) => ({
        ...x,
        matching_units: byProject.get(x.id)?._count._all ?? 0,
        price_from: Number(byProject.get(x.id)?._min.final_price) || null,
      })),
      properties,
    });
  }),
);

// ── tasks and reminders ──────────────────────────────────────

const taskScope = (req: CpRequest) =>
  req.cp!.user
    ? {
        cp_id: req.cp!.id,
        OR: [{ assigned_to_id: req.cp!.user.id }, { created_by_id: req.cp!.user.id }],
      }
    : { cp_id: req.cp!.id };

router.get(
  '/tasks',
  requireCp,
  handle(async (req, res) => {
    const istNow = new Date(Date.now() + 330 * 60000);
    const today = istNow.toISOString().slice(0, 10);
    const endOfToday = new Date(`${today}T23:59:59+05:30`);
    const scopeName = String(req.query.scope || 'open');
    const where: any = { ...taskScope(req) };
    if (scopeName === 'done') where.done_at = { not: null };
    else where.done_at = null;
    const rows = await p.cpTask.findMany({
      where,
      orderBy: scopeName === 'done' ? { done_at: 'desc' } : { due_at: 'asc' },
      take: 200,
    });
    const leadIds = [
      ...new Set<number>(rows.filter((r: any) => r.cp_lead_id).map((r: any) => r.cp_lead_id)),
    ];
    const leads = leadIds.length
      ? await p.cpLead.findMany({
          where: { id: { in: leadIds }, cp_id: req.cp!.id },
          select: { id: true, customer_name: true, phone: true },
        })
      : [];
    const byLead = new Map<number, any>(leads.map((x: any) => [x.id, x]));
    const names = await namesOf(req.cp!.id);
    return res.status(200).json({
      tasks: rows.map((t: any) => ({
        id: t.id,
        title: t.title,
        due_at: t.due_at,
        done_at: t.done_at,
        overdue: !t.done_at && t.due_at < new Date(),
        due_today: !t.done_at && t.due_at <= endOfToday,
        assigned_to_name: t.assigned_to_id ? names.get(t.assigned_to_id) || null : null,
        lead: t.cp_lead_id ? byLead.get(t.cp_lead_id) || null : null,
      })),
    });
  }),
);

const NewTaskSchema = z.object({
  title: z.string().trim().min(3).max(200),
  due_at: z.string().min(8),
  lead_id: z.number().int().positive().optional().nullable(),
  assign_to_id: z.number().int().positive().optional().nullable(),
});

router.post(
  '/tasks',
  requireCp,
  handle(async (req, res) => {
    const body = NewTaskSchema.safeParse(req.body);
    if (!body.success)
      throw fail(400, body.error.issues[0]?.message || 'Give the task a title and a time.');
    const due = new Date(body.data.due_at);
    if (Number.isNaN(due.getTime())) throw fail(400, 'The time is not valid.');
    if (body.data.lead_id) await ownLead(req, body.data.lead_id);
    const toId = await assignee(req, body.data.assign_to_id);
    const t = await p.cpTask.create({
      data: {
        cp_id: req.cp!.id,
        cp_lead_id: body.data.lead_id ?? null,
        title: body.data.title,
        due_at: due,
        assigned_to_id: toId,
        created_by_id: req.cp!.user?.id ?? null,
      },
    });
    return res.status(201).json({ task: { id: t.id } });
  }),
);

router.post(
  '/tasks/:id/done',
  requireCp,
  handle(async (req, res) => {
    const id = idOf(req.params.id);
    const t = await p.cpTask.findFirst({ where: { id, ...taskScope(req) } });
    if (!t) throw fail(404, 'Task not found');
    await p.cpTask.update({ where: { id }, data: { done_at: req.body?.undo ? null : new Date() } });
    return res.status(200).json({ ok: true });
  }),
);

// ── the bell ─────────────────────────────────────────────────

/** Small counts for the bell in the header: office messages not read, call-backs and reminders due now. */
router.get(
  '/badges',
  requireCp,
  handle(async (req, res) => {
    const cp = req.cp!;
    const now = new Date();
    const open = ['NEW', 'CONTACTED', 'INTERESTED', 'VISIT_BOOKED'];
    const [messages, callBacks, tasks] = await Promise.all([
      cp.user
        ? Promise.resolve(0)
        : p.notification.count({
            where: { employee_id: cp.id, is_read: false, is_dismissed: false },
          }),
      p.cpLead.count({
        where: {
          ...(leadScope(req) as any),
          status: { in: open },
          next_follow_up_at: { lte: now },
        },
      }),
      p.cpTask.count({
        where: { ...(taskScope(req) as any), done_at: null, due_at: { lte: now } },
      }),
    ]);
    return res.status(200).json({
      messages_unread: messages,
      call_backs_due: callBacks,
      tasks_due: tasks,
      total: messages + callBacks + tasks,
    });
  }),
);

// ── home screen ──────────────────────────────────────────────

/** What this person needs today, in one call: counts, call-backs due, next visits, and for the partner the team. */
router.get(
  '/overview',
  requireCp,
  handle(async (req, res) => {
    const cp = req.cp!;
    await releaseCancelledVisits(cp.id);
    const scope = leadScope(req) as any;
    const istNow = new Date(Date.now() + 330 * 60000);
    const today = istNow.toISOString().slice(0, 10);
    const endOfToday = new Date(`${today}T23:59:59+05:30`);
    const monthStart = new Date(`${today.slice(0, 7)}-01T00:00:00+05:30`);
    const weekAgo = new Date(Date.now() - 7 * 86400e3);
    const open = ['NEW', 'CONTACTED', 'INTERESTED', 'VISIT_BOOKED'];
    const visitWhere = await visitScope(req);
    const upcoming = {
      scheduled_date: { gte: new Date(Date.now() - 12 * 3600e3) },
      status: { notIn: ['COMPLETED', 'CANCELLED'] },
    };
    const [byStatus, due, dueCount, nextVisits, upcomingCount, doneMonth, bookings] =
      await Promise.all([
        p.cpLead.groupBy({ by: ['status'], where: scope, _count: { _all: true } }),
        p.cpLead.findMany({
          where: { ...scope, status: { in: open }, next_follow_up_at: { lte: endOfToday } },
          orderBy: { next_follow_up_at: 'asc' },
          take: 6,
          select: {
            id: true,
            customer_name: true,
            phone: true,
            status: true,
            next_follow_up_at: true,
          },
        }),
        p.cpLead.count({
          where: { ...scope, status: { in: open }, next_follow_up_at: { lte: endOfToday } },
        }),
        p.siteVisitBooking.findMany({
          where: { AND: [visitWhere, upcoming] },
          orderBy: { scheduled_date: 'asc' },
          take: 3,
          select: visitSelect,
        }),
        p.siteVisitBooking.count({ where: { AND: [visitWhere, upcoming] } }),
        p.siteVisitBooking.count({
          where: { AND: [visitWhere, { status: 'COMPLETED', completed_at: { gte: monthStart } }] },
        }),
        cp.user
          ? Promise.resolve(0)
          : p.booking.count({
              where: {
                ...bookingsOfLeads({ cp_owner_id: cp.id }),
                booking_date: { gte: monthStart },
              },
            }),
      ]);
    const taskWhere = { ...taskScope(req), done_at: null, due_at: { lte: endOfToday } } as any;
    const [tasksDue, taskItems] = await Promise.all([
      p.cpTask.count({ where: taskWhere }),
      p.cpTask.findMany({
        where: taskWhere,
        orderBy: { due_at: 'asc' },
        take: 5,
        select: { id: true, title: true, due_at: true, cp_lead_id: true },
      }),
    ]);
    const counts: Record<string, number> = Object.fromEntries(
      byStatus.map((x: any) => [x.status, x._count._all]),
    );
    let team: unknown[] | undefined;
    if (!cp.user) {
      const [users, assigned, calls] = await Promise.all([
        p.cpUser.findMany({
          where: { cp_id: cp.id, is_active: true },
          select: { id: true, full_name: true },
          orderBy: { id: 'asc' },
        }),
        p.cpLead.groupBy({
          by: ['assigned_to_id'],
          where: { cp_id: cp.id, assigned_to_id: { not: null } },
          _count: { _all: true },
        }),
        p.cpLeadActivity.groupBy({
          by: ['actor_user_id'],
          where: {
            cp_id: cp.id,
            kind: 'CALL',
            actor_user_id: { not: null },
            created_at: { gte: weekAgo },
          },
          _count: { _all: true },
        }),
      ]);
      const a = new Map<number, number>(
        assigned.map((x: any) => [x.assigned_to_id, x._count._all]),
      );
      const c = new Map<number, number>(calls.map((x: any) => [x.actor_user_id, x._count._all]));
      team = users.map((u: any) => ({
        id: u.id,
        full_name: u.full_name,
        leads: a.get(u.id) ?? 0,
        calls_7d: c.get(u.id) ?? 0,
      }));
    }
    return res.status(200).json({
      leads: {
        total: Object.values(counts).reduce((x, y) => x + y, 0),
        open: open.reduce((n, k) => n + (counts[k] || 0), 0),
        new: counts.NEW || 0,
        interested: counts.INTERESTED || 0,
        visit_booked: counts.VISIT_BOOKED || 0,
      },
      follow_ups: { count: dueCount, items: due },
      tasks: { count: tasksDue, items: taskItems },
      visits: {
        upcoming: upcomingCount,
        done_this_month: doneMonth,
        next: nextVisits.map((v: any) => toCpVisit(v, cp.id)),
      },
      bookings_this_month: bookings,
      office_bookings_this_month: cp.user ? 0 : await officeBookings(cp.id, { gte: monthStart }),
      team,
    });
  }),
);

// ── our projects and properties (read only) ───────────────────

const CAT_PROJECT = {
  id: true,
  project_code: true,
  name: true,
  description: true,
  location: true,
  city: true,
  project_type: true,
  status: true,
  project_phase: true,
  total_units: true,
  launch_date: true,
  rera_number: true,
  amenities: true,
  cover_image_url: true,
  maps_link: true,
  approval_authorities: true,
  approval_authority: true,
  rera_status: true,
  key_details: true,
  total_area_value: true,
  total_area_unit: true,
  // Internal only: partners and our team may see these, the public website never does.
  bank_loan_available: true,
  payment_terms: true,
} as const;

/** Acres from a project's total area, or null when the unit cannot be converted. */
const toAcres = (value: number | null, unit: string | null) => {
  if (!value || !unit) return null;
  const perAcre: Record<string, number> = {
    ACRE: 1,
    HECTARE: 2.47105,
    SQFT: 1 / 43560,
    SQYD: 1 / 4840,
    SQM: 1 / 4046.856,
    GUNTA: 1 / 40,
    CENT: 1 / 100,
  };
  const k = perAcre[unit];
  return k ? Math.round(value * k * 100) / 100 : null;
};
const CAT_UNIT = {
  id: true,
  unit_number: true,
  unit_type: true,
  bhk: true,
  area_sqft: true,
  area_sqyd: true,
  facing: true,
  final_price: true,
  sales_status: true,
} as const;
const CAT_PROPERTY = {
  id: true,
  property_code: true,
  title: true,
  category: true,
  listing_type: true,
  city: true,
  locality: true,
  area_sqft: true,
  bedrooms: true,
  final_price: true,
  sales_status: true,
  possession_status: true,
  images: {
    where: { status: { in: ['APPROVED', 'PENDING'] } },
    select: { id: true, image_url: true, is_primary: true },
    orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    take: 6,
  },
} as const;
// Owner contacts, internal notes, who submitted it and GPS are never selected.

const liveProject = {
  verification_status: 'VERIFIED',
  status: { notIn: ['CANCELLED', 'ON_HOLD'] },
};

router.get(
  '/catalog/projects',
  requireCp,
  handle(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const projects = await p.project.findMany({
      where: {
        ...liveProject,
        ...(q
          ? {
              OR: [
                { name: { contains: q } },
                { location: { contains: q } },
                { city: { contains: q } },
              ],
            }
          : {}),
      },
      select: CAT_PROJECT,
      orderBy: { name: 'asc' },
      take: 200,
    });
    const given = new Set<number>(
      (
        await p.cpProjectAssignment.findMany({
          where: { cp_id: req.cp!.id },
          select: { project_id: true },
        })
      ).map((g: any) => g.project_id),
    );
    const factsBy = projectFactsFor(projects);
    return res.status(200).json({
      projects: projects.map((x: any) => ({
        ...x,
        facts: factsBy.get(x.id) ?? null,
        assigned: given.has(x.id),
        // Typed in by our team, not counted from units (empty when nobody has typed them in yet).
        available_units: factsBy.get(x.id)?.units_available ?? null,
        price_from: factsBy.get(x.id)?.price_from ?? null,
        price_to: factsBy.get(x.id)?.price_to ?? null,
      })),
    });
  }),
);

router.get(
  '/catalog/projects/:id',
  requireCp,
  handle(async (req, res) => {
    const id = idOf(req.params.id);
    const project = await p.project.findFirst({
      where: { id, ...liveProject },
      select: CAT_PROJECT,
    });
    if (!project) throw fail(404, 'Project not found');
    const [units, media, amenities, summary] = await Promise.all([
      p.projectUnit.findMany({
        where: { project_id: id },
        select: CAT_UNIT,
        orderBy: [{ sales_status: 'asc' }, { id: 'asc' }],
        take: 400,
      }),
      // Photos, videos and plans only. Legal and approval documents stay with us.
      p.projectMedia.findMany({
        where: { project_id: id },
        select: { id: true, kind: true, url: true, title: true },
        orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
        take: 120,
      }),
      p.projectAmenity.findMany({
        where: { project_id: id },
        select: { amenity: { select: { name: true, category: true } } },
        orderBy: { sort_order: 'asc' },
        take: 80,
      }),
      p.projectUnit.groupBy({
        by: ['sales_status'],
        where: { project_id: id },
        _count: { _all: true },
      }),
    ]);
    // The main details are typed in by hand by our team (assigned PM, MD, Admin, Technical Manager), never counted
    // from units: the team does not keep units up to date.
    const shared = projectFactsFor([project]).get(project.id)!;
    const facts = {
      approved_by: shared.approved_by,
      total_area_acres: toAcres(
        project.total_area_value === null ? null : Number(project.total_area_value),
        project.total_area_unit,
      ),
      number_of_plots: shared.units_total,
      available_plots: shared.units_available,
      sizes: shared.sizes,
      bhk_types: shared.bhk_types,
      price_from: shared.price_from,
      price_to: shared.price_to,
      bank_loan_available: project.bank_loan_available ?? null,
    };
    return res.status(200).json({
      project,
      facts,
      units,
      media,
      amenities: amenities.map((a: any) => a.amenity),
      summary: Object.fromEntries(summary.map((x: any) => [x.sales_status, x._count._all])),
    });
  }),
);

// The projects this partner (or their team) sent us: waiting, being added, or live in our CRM.
router.get(
  '/my-projects',
  requireCp,
  handle(async (req, res) => {
    const drafts = await p.draftSubmission.findMany({
      where: { submitted_by: req.cp!.id, type: 'PROJECT' },
      orderBy: { id: 'desc' },
      take: 100,
      select: {
        id: true,
        title: true,
        location: true,
        city: true,
        status: true,
        created_at: true,
        linked_project: { select: { ...CAT_PROJECT, verification_status: true } },
      },
    });
    const live = drafts
      .map((d: any) => d.linked_project)
      .filter((x: any) => x && x.verification_status === 'VERIFIED');
    const myFacts = projectFactsFor(live);
    return res.status(200).json({
      projects: drafts.map((d: any) => {
        const x =
          d.linked_project && d.linked_project.verification_status === 'VERIFIED'
            ? d.linked_project
            : null;
        return {
          draft_id: d.id,
          name: x?.name ?? d.title,
          location: x?.location ?? d.location,
          city: x?.city ?? d.city,
          status: d.status,
          sent_at: d.created_at,
          // The project is open in the catalog only once it is live in our CRM.
          project: x
            ? {
                ...x,
                facts: myFacts.get(x.id) ?? null,
                available_units: myFacts.get(x.id)?.units_available ?? null,
                price_from: myFacts.get(x.id)?.price_from ?? null,
                price_to: myFacts.get(x.id)?.price_to ?? null,
              }
            : null,
        };
      }),
    });
  }),
);

router.get(
  '/catalog/properties',
  requireCp,
  handle(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const rows = await p.property.findMany({
      where: {
        status: 'LIVE',
        ...(q
          ? {
              OR: [
                { title: { contains: q } },
                { city: { contains: q } },
                { locality: { contains: q } },
              ],
            }
          : {}),
      },
      select: CAT_PROPERTY,
      orderBy: { id: 'desc' },
      take: 200,
    });
    return res.status(200).json({ properties: rows });
  }),
);

router.get(
  '/catalog/properties/:id',
  requireCp,
  handle(async (req, res) => {
    const id = idOf(req.params.id);
    const row = await p.property.findFirst({
      where: { id, status: 'LIVE' },
      select: {
        ...CAT_PROPERTY,
        description: true,
        state: true,
        pincode: true,
        listing_type: true,
      },
    });
    if (!row) throw fail(404, 'Property not found');
    return res.status(200).json({ property: row });
  }),
);

// ── site visits ───────────────────────────────────────────────

const firstName = (name?: string | null) => (name || '').trim().split(/\s+/)[0] || 'Customer';

const visitSelect = {
  id: true,
  booking_code: true,
  scheduled_date: true,
  status: true,
  lead_id: true,
  assigned_agent_id: true,
  project_manager_id: true,
  rating: true,
  feedback_notes: true,
  lead: {
    select: { customer_name: true, phone: true, cp_owner_id: true, referred_to_cp_id: true },
  },
  project: { select: { name: true, location: true, city: true, maps_link: true } },
  property: { select: { title: true, location: true, city: true } },
  project_manager: { select: { full_name: true, phone: true } },
} as const;

/** Accepted and not closed: includes the office's reconfirmation call still being open. */
// ON_HOLD: the office could not reach the customer, but they came anyway.
const PARTNER_FINISHABLE = [
  'ACCEPTED',
  'PENDING_CUSTOMER_RECONFIRMATION',
  'CONFIRMED',
  'ACTIVE',
  'ON_HOLD',
];
/** The visit day (India) has come. */
const dayHasCome = (d: Date) =>
  getISTComponents(d).dateString <= getISTComponents(new Date()).dateString;

/** The partner's own customer, or one our office referred to them. */
const isTheirCustomer = (v: any, cpId: number) =>
  v.lead?.cp_owner_id === cpId || v.lead?.referred_to_cp_id === cpId;

/** A visit our office gave to this partner: they are on it and none of our project managers is. */
const givenToPartner = (v: any, cpId: number) =>
  v.assigned_agent_id === cpId && !v.project_manager_id;

/** Still open, and theirs to move or cancel (an offer is answered with Accept or Decline first). */
const canChange = (v: any, cpId: number) =>
  !['COMPLETED', 'CANCELLED'].includes(v.status) &&
  (isTheirCustomer(v, cpId) || (givenToPartner(v, cpId) && v.status !== 'PENDING_ACCEPTANCE'));

/** The partner's view of a visit: built field by field, never by spreading a record. */
const toCpVisit = (v: any, cpId: number) => {
  // Our office offered you this visit: name and phone show once you accept.
  const offered = givenToPartner(v, cpId) && v.status === 'PENDING_ACCEPTANCE';
  // Your own customers, the customers our office referred to you, and visits you accepted are shown in full.
  const own =
    isTheirCustomer(v, cpId) || (givenToPartner(v, cpId) && v.status !== 'PENDING_ACCEPTANCE');
  return {
    id: v.id,
    booking_code: v.booking_code,
    scheduled_date: v.scheduled_date,
    status: v.status,
    place: v.project
      ? {
          name: v.project.name,
          location: v.project.location,
          city: v.project.city,
          maps_link: v.project.maps_link,
        }
      : v.property
        ? {
            name: v.property.title,
            location: v.property.location,
            city: v.property.city,
            maps_link: null,
          }
        : null,
    customer_first_name: firstName(v.lead?.customer_name),
    // Your own customers are shown in full; a customer our staff handed you is first name only.
    customer_name: own ? v.lead?.customer_name : undefined,
    customer_phone: own ? v.lead?.phone : undefined,
    own,
    run_by: v.assigned_agent_id === cpId ? 'PARTNER' : v.project_manager_id ? 'OUR_PM' : 'NOBODY',
    can_finish: own && v.assigned_agent_id === cpId && PARTNER_FINISHABLE.includes(v.status),
    // The result is entered from the visit day; before that the visit can only be cancelled.
    can_record: dayHasCome(v.scheduled_date),
    can_change: canChange(v, cpId),
    offered,
    rating: own ? v.rating : undefined,
    pm: v.project_manager
      ? { name: v.project_manager.full_name, phone: v.project_manager.phone }
      : null,
  };
};

/** Visits visible to this person: the partner and their PM see the group's; a telecaller sees those of their own leads. */
const visitScope = async (req: CpRequest) => {
  const cpId = req.cp!.id;
  const teamUser = req.cp!.user;
  if (!teamUser || isGroupWide(req)) {
    return {
      OR: [
        { assigned_agent_id: cpId },
        { lead: { cp_owner_id: cpId } },
        { lead: { referred_to_cp_id: cpId } },
      ],
      lead: { company_id: req.cp!.company_id },
    };
  }
  const mine = await p.cpLead.findMany({
    where: { ...(leadScope(req) as any), lead_id: { not: null } },
    select: { lead_id: true },
  });
  const referred = await p.cpReferral.findMany({
    where: {
      cp_id: cpId,
      assigned_to_id: teamUser.id,
      status: { in: ['OFFERED', 'ACCEPTED'] },
    },
    select: { lead_id: true },
  });
  return {
    OR: [
      { lead_id: { in: mine.map((m: any) => m.lead_id) }, lead: { cp_owner_id: cpId } },
      { lead_id: { in: referred.map((m: any) => m.lead_id) }, lead: { referred_to_cp_id: cpId } },
    ],
  };
};

router.get(
  '/visits',
  requireCp,
  handle(async (req, res) => {
    const past = req.query.scope === 'past';
    const now = new Date();
    const scope = await visitScope(req);
    // The time filter is combined with the scope using AND: spreading both would let the time
    // filter's own OR replace the scope's OR and show every visit of the company.
    const timeFilter = past
      ? { OR: [{ scheduled_date: { lt: now } }, { status: { in: ['COMPLETED', 'CANCELLED'] } }] }
      : {
          scheduled_date: { gte: new Date(now.getTime() - 12 * 3600e3) },
          status: { notIn: ['COMPLETED', 'CANCELLED'] },
        };
    const visits = await p.siteVisitBooking.findMany({
      where: { AND: [scope, timeFilter] },
      select: visitSelect,
      orderBy: { scheduled_date: past ? 'desc' : 'asc' },
      take: 100,
    });
    return res.status(200).json({ visits: visits.map((v: any) => toCpVisit(v, req.cp!.id)) });
  }),
);

router.get(
  '/visits/:id',
  requireCp,
  handle(async (req, res) => {
    const id = idOf(req.params.id);
    const scope = await visitScope(req);
    const v = await p.siteVisitBooking.findFirst({ where: { id, ...scope }, select: visitSelect });
    if (!v) throw fail(404, 'Visit not found');
    return res.status(200).json({ visit: toCpVisit(v, req.cp!.id) });
  }),
);

const BookVisitSchema = z
  .object({
    project_id: z.number().int().positive().optional().nullable(),
    property_id: z.number().int().positive().optional().nullable(),
    unit_ids: z.array(z.number().int().positive()).max(10).optional(),
    scheduled_date: z.string().min(8),
    mode: z.enum(['SELF', 'OUR_PM']),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .refine((v) => !!v.project_id || !!v.property_id, {
    message: 'Pick the project or property to visit.',
  });

router.post(
  '/leads/:id/visit',
  requireCp,
  handle(async (req, res) => {
    const body = BookVisitSchema.safeParse(req.body);
    if (!body.success) throw fail(400, body.error.issues[0]?.message || 'Check the visit details.');
    const when = new Date(body.data.scheduled_date);
    if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 3600e3) {
      throw fail(400, 'Pick a date and time that has not passed.');
    }
    const cp = req.cp!;
    const l = await ownLead(req, idOf(req.params.id));
    if (['NOT_INTERESTED', 'DROPPED'].includes(l.status)) throw fail(409, 'This lead is closed.');
    // The place must be one the partner can see.
    if (body.data.project_id) {
      const ok = await p.project.findFirst({
        where: { id: body.data.project_id, ...liveProject },
        select: { id: true },
      });
      if (!ok) throw fail(404, 'Project not found');
    } else {
      const ok = await p.property.findFirst({
        where: { id: body.data.property_id, status: 'LIVE' },
        select: { id: true },
      });
      if (!ok) throw fail(404, 'Property not found');
    }
    // Units of this project the customer wants to see (optional).
    let unitIds: number[] = [];
    if (body.data.unit_ids?.length) {
      if (!body.data.project_id) throw fail(400, 'Units belong to a project.');
      const found = await p.projectUnit.findMany({
        where: { id: { in: body.data.unit_ids }, project_id: body.data.project_id },
        select: { id: true },
      });
      if (found.length !== body.data.unit_ids.length)
        throw fail(404, 'One of the units was not found.');
      unitIds = found.map((u: any) => u.id);
    }
    // Our CRM gets the customer only now.
    let ourLeadId: number | null = l.lead_id;
    if (!ourLeadId) {
      const clash = await p.lead.findFirst({
        where: { company_id: cp.company_id, phone: l.phone },
        select: { id: true },
      });
      if (clash) {
        throw fail(
          409,
          'This customer is already known to our office. Please contact the office before booking a visit.',
        );
      }
      const made = await p.lead.create({
        data: {
          lead_code: await generateNextLeadCode(),
          company_id: cp.company_id,
          customer_name: l.customer_name,
          phone: l.phone,
          email: l.email,
          source: 'OTHER',
          source_detail: `Channel partner: ${cp.full_name || cp.employee_code}`.slice(0, 80),
          ownership_type: 'DIRECT',
          status: 'NEW',
          created_by_id: cp.id,
          cp_owner_id: cp.id,
        },
      });
      ourLeadId = made.id;
      await p.cpLead.update({ where: { id: l.id }, data: { lead_id: ourLeadId } });
    }
    await shareNeeds(ourLeadId!, l);
    const user = { ...asUser(req), permissions: [Permissions.SITE_VISITS_CREATE] };
    const self = body.data.mode === 'SELF';
    const visit: any = await bookVisit(user as any, {
      lead_id: ourLeadId,
      scheduled_date: when.toISOString(),
      project_id: body.data.project_id || undefined,
      property_id: body.data.property_id || undefined,
      project_unit_ids: unitIds.length ? unitIds : undefined,
      notes:
        `Booked by ${actorName(req)} (channel partner ${cp.full_name || cp.employee_code}). ${body.data.notes || ''}`.trim(),
      direct: self,
    });
    if (self) {
      // The partner runs it themselves.
      await p.siteVisitBooking.update({
        where: { id: visit.id },
        data: { assigned_agent_id: cp.id },
      });
    }
    await p.$transaction([
      p.cpLead.update({ where: { id: l.id }, data: { status: 'VISIT_BOOKED' } }),
      p.cpLeadActivity.create({
        data: {
          cp_lead_id: l.id,
          cp_id: cp.id,
          actor_user_id: cp.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'VISIT',
          outcome: self ? 'SELF' : 'OUR_PM',
          notes: `Site visit ${visit.booking_code} booked (${self ? 'you run it' : 'our project manager runs it'}).`,
        },
      }),
    ]);
    return res
      .status(201)
      .json({ visit: { id: visit.id, booking_code: visit.booking_code, status: visit.status } });
  }),
);

/**
 * A visit our office offered to this partner and is still waiting for an answer. Only the partner and their
 * project manager answer for the group.
 */
const offeredVisit = async (req: CpRequest, id: number) => {
  if (!isGroupWide(req))
    throw fail(403, 'Only the channel partner or their manager can answer this.');
  const v = await p.siteVisitBooking.findFirst({
    where: {
      id,
      assigned_agent_id: req.cp!.id,
      project_manager_id: null,
      status: 'PENDING_ACCEPTANCE',
      lead: { company_id: req.cp!.company_id },
    },
    select: { id: true, lead_id: true, booking_code: true, telecaller_id: true },
  });
  if (!v) throw fail(404, 'This visit is not waiting for your answer.');
  return v;
};

/** Writes the answer on the lead and tells the person who booked the visit. */
const answerOffer = async (req: CpRequest, v: any, data: any, note: string, title: string) => {
  const partner = req.cp!.full_name || req.cp!.employee_code;
  await p.$transaction(async (tx: any) => {
    // Only while it is still waiting: a second tap, or the office taking it back, changes nothing.
    const done = await tx.siteVisitBooking.updateMany({
      where: { id: v.id, assigned_agent_id: req.cp!.id, status: 'PENDING_ACCEPTANCE' },
      data,
    });
    if (!done.count) throw fail(409, 'This visit is not waiting for your answer.');
    await tx.leadActivity.create({
      data: {
        lead_id: v.lead_id,
        actor_id: req.cp!.id,
        activity_type: data.status === 'ACCEPTED' ? 'SITE_VISIT_ACCEPTED' : 'SITE_VISIT_REASSIGNED',
        notes: `Site visit ${v.booking_code} ${note}`.slice(0, 1000),
      },
    });
  });
  await notifyEmployee(v.telecaller_id, {
    type: 'SYSTEM_ALERT',
    title,
    message: `${partner}: site visit ${v.booking_code} ${note}`.slice(0, 500),
    link: '/site-visits',
  }).catch((err) => logger.error('[cp-visit] notify booker:', err));
};

router.post(
  '/visits/:id/accept',
  requireCp,
  handle(async (req, res) => {
    const v = await offeredVisit(req, idOf(req.params.id));
    await answerOffer(
      req,
      v,
      { status: 'ACCEPTED' },
      'accepted by the channel partner.',
      'Channel partner accepted the visit',
    );
    return res.status(200).json({ ok: true });
  }),
);

router.post(
  '/visits/:id/decline',
  requireCp,
  handle(async (req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) throw fail(400, 'Say why you cannot take this visit.');
    const v = await offeredVisit(req, idOf(req.params.id));
    await answerOffer(
      req,
      v,
      { status: 'REASSIGNED', assigned_agent_id: null },
      `declined by the channel partner: ${reason.slice(0, 300)}. Assign it to someone else.`,
      'Channel partner declined the visit',
    );
    return res.status(200).json({ ok: true });
  }),
);

const FinishSchema = z.object({
  rating: z.enum(['HOT_INTERESTED', 'WARM', 'COLD', 'NOT_INTERESTED']),
  next_step: VisitNextStepSchema,
  feedback_notes: z.string().trim().min(3).max(1000),
});

/**
 * Tells our people on this visit what the channel partner did: the project manager (of the visit, else of
 * the project or property), whoever runs it, the lead's owner and the booker.
 */
const tellOurPeople = async (req: CpRequest, visitId: number, title: string, what: string) => {
  const v = await p.siteVisitBooking.findUnique({
    where: { id: visitId },
    select: {
      booking_code: true,
      telecaller_id: true,
      assigned_agent_id: true,
      project_manager_id: true,
      project: { select: { assigned_pm_id: true } },
      property: { select: { assigned_pm_id: true } },
      lead: { select: { assigned_to_id: true, customer_name: true } },
    },
  });
  if (!v) return;
  const pm = v.project_manager_id ?? v.project?.assigned_pm_id ?? v.property?.assigned_pm_id;
  const ids = [pm, v.assigned_agent_id, v.lead?.assigned_to_id, v.telecaller_id].filter(
    (id, i, all): id is number => !!id && id !== req.cp!.id && all.indexOf(id) === i,
  );
  if (!ids.length) return;
  await notifyEmployee(ids, {
    type: 'SYSTEM_ALERT',
    title,
    message:
      `Site visit ${v.booking_code} (${v.lead?.customer_name}), channel partner ${req.cp!.full_name || req.cp!.employee_code}: ${what}`.slice(
        0,
        500,
      ),
    link: '/site-visits',
  }).catch((err) => logger.error('[cp-visit] notify our side:', err));
};

/** The channel partner's own customer has visited: our lead moves on too. It is never dropped here. */
const moveOwnLeadOn = async (
  leadId: number,
  visitId: number,
  rating: string,
  cpId: number,
  next?: VisitNextStep,
) => {
  const more = await p.siteVisitBooking.count({
    where: { lead_id: leadId, id: { not: visitId }, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
  });
  if (more) return;
  const stage = stageAfterVisit(next, rating === 'NOT_INTERESTED');
  const to = stage === 'DROPPED' ? 'SITE_VISIT_COMPLETED' : stage;
  const early = [
    'NEW',
    'CONTACTED',
    'QUALIFIED',
    'DEMO_SCHEDULED',
    'DEMO_COMPLETED',
    'SITE_VISIT_SCHEDULED',
    ...(to !== 'SITE_VISIT_COMPLETED' ? ['SITE_VISIT_COMPLETED'] : []),
    ...(next && to === 'NEGOTIATION' ? ['RE_MATCHING'] : []),
    ...(next && to === 'RE_MATCHING' ? ['NEGOTIATION'] : []),
  ];
  const moved = await p.lead.updateMany({
    where: { id: leadId, status: { in: early } },
    data: { status: to },
  });
  if (moved.count)
    await p.leadActivity.create({
      data: {
        lead_id: leadId,
        actor_id: cpId,
        activity_type: 'STATUS_CHANGE',
        notes: `Moved to ${to.replace(/_/g, ' ').toLowerCase()} after the channel partner's site visit.`,
      },
    });
};

const RATING_WORDS: Record<string, string> = {
  HOT_INTERESTED: 'very interested',
  WARM: 'maybe',
  COLD: 'not much interested',
  NOT_INTERESTED: 'not interested',
};

router.post(
  '/visits/:id/finish',
  requireCp,
  handle(async (req, res) => {
    const body = FinishSchema.safeParse(req.body);
    if (!body.success) throw fail(400, 'Give the result and a short note.');
    const id = idOf(req.params.id);
    const scope = await visitScope(req);
    const v = await p.siteVisitBooking.findFirst({ where: { id, ...scope }, select: visitSelect });
    // Whoever runs it may record it: their own or referred customer, or a visit our office gave them.
    const me = req.cp!.id;
    if (!v || v.assigned_agent_id !== me || !(isTheirCustomer(v, me) || givenToPartner(v, me))) {
      throw fail(404, 'Visit not found');
    }
    if (!PARTNER_FINISHABLE.includes(v.status))
      throw fail(409, 'This visit cannot be finished now.');
    if (!dayHasCome(v.scheduled_date))
      throw fail(409, 'This visit is on a later day. Record it on that day.');
    await p.$transaction([
      p.siteVisitBooking.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          completed_at: new Date(),
          rating: body.data.rating,
          next_step: body.data.next_step || null,
          feedback_notes: body.data.feedback_notes,
        },
      }),
      p.leadActivity.create({
        data: {
          lead_id: v.lead_id,
          actor_id: req.cp!.id,
          activity_type: 'SITE_VISIT_COMPLETED',
          notes:
            `Visit run by the channel partner. ${body.data.rating}: ${body.data.feedback_notes}`.slice(
              0,
              1000,
            ),
        },
      }),
    ]);
    const mine = await p.cpLead.findFirst({ where: { cp_id: req.cp!.id, lead_id: v.lead_id } });
    if (mine) {
      const interest = interestOfRating(body.data.rating);
      await p.$transaction([
        p.cpLead.update({
          where: { id: mine.id },
          data: { interest, last_called_at: new Date() },
        }),
        p.cpLeadActivity.create({
          data: {
            cp_lead_id: mine.id,
            cp_id: req.cp!.id,
            actor_user_id: req.cp!.user?.id ?? null,
            actor_name: actorName(req),
            kind: 'VISIT',
            outcome: 'DONE',
            interest,
            notes: body.data.feedback_notes,
          },
        }),
      ]);
    }
    if (v.lead?.cp_owner_id === me) {
      await moveOwnLeadOn(v.lead_id, id, body.data.rating, me, body.data.next_step).catch((err) =>
        logger.error('[cp-visit] lead not moved on:', err),
      );
    }
    await tellOurPeople(
      req,
      id,
      'Channel partner recorded a visit',
      `visit done, customer ${RATING_WORDS[body.data.rating]}. ${body.data.feedback_notes}`,
    );
    // A customer of ours (not the partner's): our lead moves on as it does when our staff record a visit.
    if (!isTheirCustomer(v, me)) {
      await advanceLead(
        { ...asUser(req), permissions: [] } as any,
        v.lead_id,
        id,
        body.data.rating,
        body.data.feedback_notes,
        body.data.next_step,
      ).catch((err) => logger.error('[cp-visit] lead not moved on:', err));
    }
    return res.status(200).json({ ok: true });
  }),
);

/** The visit, if this person may move or cancel it. */
const visitToChange = async (req: CpRequest, id: number) => {
  const scope = await visitScope(req);
  const v = await p.siteVisitBooking.findFirst({ where: { id, ...scope }, select: visitSelect });
  const me = req.cp!.id;
  if (!v || !(isTheirCustomer(v, me) || givenToPartner(v, me))) throw fail(404, 'Visit not found');
  if (['COMPLETED', 'CANCELLED'].includes(v.status))
    throw fail(409, 'This visit is already closed.');
  if (!canChange(v, me)) throw fail(409, 'Accept or decline this visit first.');
  return v;
};

router.post(
  '/visits/:id/move',
  requireCp,
  handle(async (req, res) => {
    const when = new Date(String(req.body?.scheduled_date || ''));
    if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 3600e3)
      throw fail(400, 'Pick a date and time that has not passed.');
    const id = idOf(req.params.id);
    const v = await visitToChange(req, id);
    // Our people on the visit are told by the move itself; the person going confirms the new date.
    await rescheduleVisit(
      asUser(req),
      id,
      { scheduled_date: when.toISOString() },
      { channelPartner: true },
    );
    const mine = await p.cpLead.findFirst({ where: { cp_id: req.cp!.id, lead_id: v.lead_id } });
    if (mine)
      await p.cpLeadActivity.create({
        data: {
          cp_lead_id: mine.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'NOTE',
          notes: `Visit moved to ${when.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}.`,
        },
      });
    return res.status(200).json({ ok: true });
  }),
);

router.post(
  '/visits/:id/cancel',
  requireCp,
  handle(async (req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) throw fail(400, 'Say why the visit is cancelled.');
    const id = idOf(req.params.id);
    const v = await visitToChange(req, id);
    const me = req.cp!.id;
    await p.siteVisitBooking.update({
      where: { id },
      data: { status: 'CANCELLED', cancellation_reason: reason.slice(0, 500) },
    });
    await p.leadActivity.create({
      data: {
        lead_id: v.lead_id,
        actor_id: me,
        activity_type: 'SITE_VISIT_CANCELLED',
        notes: `Cancelled by the channel partner: ${reason}`.slice(0, 1000),
      },
    });
    await tellOurPeople(req, id, 'Channel partner cancelled the visit', `cancelled. ${reason}`);
    const mine = await p.cpLead.findFirst({ where: { cp_id: req.cp!.id, lead_id: v.lead_id } });
    if (mine) {
      // With no other visit to come, the customer goes back to "need known", unless an earlier visit
      // already brought them to price talk.
      if (mine.status === 'VISIT_BOOKED' && !(await openVisit(v.lead_id))) {
        const rest = await p.siteVisitBooking.findMany({
          where: { lead_id: v.lead_id },
          select: { status: true, rating: true, completed_at: true },
        });
        if (!readyForPriceTalk(rest)) {
          await p.cpLead.update({ where: { id: mine.id }, data: { status: 'INTERESTED' } });
        }
      }
      await p.cpLeadActivity.create({
        data: {
          cp_lead_id: mine.id,
          cp_id: req.cp!.id,
          actor_user_id: req.cp!.user?.id ?? null,
          actor_name: actorName(req),
          kind: 'VISIT',
          outcome: 'CANCELLED',
          notes: reason.slice(0, 500),
        },
      });
    }
    return res.status(200).json({ ok: true });
  }),
);

// ── reports (the partner only) ────────────────────────────────

const csvCell = (v: unknown) => {
  let s =
    v === null || v === undefined
      ? ''
      : v instanceof Date
        ? // India time
          new Date(v.getTime() + 330 * 60000).toISOString().slice(0, 16).replace('T', ' ')
        : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
const toCsv = (head: string[], rows: unknown[][]) =>
  '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

/**
 * Live bookings of these leads. A booking is tied to its lead through the deal, or (for the booking form)
 * through the customer made from the lead.
 */
const bookingsOfLeads = (lead: object) => ({
  status: { not: 'CANCELLED' },
  OR: [{ opportunity: { lead } }, { customer: { origin_lead: lead } }],
});

/** Bookings of customers our office gave this channel partner: counted apart from their own. */
const officeBookings = async (cpId: number, booked: { gte: Date; lte?: Date }) => {
  const given = await p.cpReferral.findMany({
    where: { cp_id: cpId, status: { in: ['ACCEPTED', 'BOOKED'] } },
    select: { lead_id: true },
  });
  if (!given.length) return 0;
  return p.booking.count({
    where: {
      ...bookingsOfLeads({
        id: { in: given.map((r: any) => r.lead_id) },
        OR: [{ cp_owner_id: null }, { cp_owner_id: { not: cpId } }],
      }),
      booking_date: booked,
    },
  });
};

const range = (req: CpRequest) => {
  const to = req.query.to ? new Date(`${String(req.query.to)}T23:59:59+05:30`) : new Date();
  const from = req.query.from
    ? new Date(`${String(req.query.from)}T00:00:00+05:30`)
    : new Date(to.getTime() - 30 * 86400e3);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
    throw fail(400, 'The dates are not valid.');
  return { from, to };
};

async function reportData(req: CpRequest) {
  const cpId = req.cp!.id;
  const { from, to } = range(req);
  const [visits, bookings, drafts] = await Promise.all([
    p.siteVisitBooking.findMany({
      where: { lead: { cp_owner_id: cpId }, created_at: { gte: from, lte: to } },
      select: {
        booking_code: true,
        scheduled_date: true,
        status: true,
        rating: true,
        lead_id: true,
        project: { select: { name: true } },
        property: { select: { title: true } },
      },
      orderBy: { scheduled_date: 'desc' },
      take: 2000,
    }),
    p.booking.findMany({
      where: { ...bookingsOfLeads({ cp_owner_id: cpId }), booking_date: { gte: from, lte: to } },
      select: { booking_code: true, status: true, booking_date: true, agreed_price: true },
      orderBy: { booking_date: 'desc' },
      take: 2000,
    }),
    p.draftSubmission.findMany({
      where: { submitted_by: cpId, created_at: { gte: from, lte: to } },
      select: { id: true, type: true, title: true, status: true, created_at: true, ready_at: true },
      orderBy: { id: 'desc' },
      take: 2000,
    }),
  ]);
  // Who booked each visit: the partner's own record of it.
  const leadIds = [...new Set<number>(visits.map((v: any) => v.lead_id))];
  const links = leadIds.length
    ? await p.cpLead.findMany({
        where: { cp_id: cpId, lead_id: { in: leadIds } },
        select: { id: true, lead_id: true },
      })
    : [];
  const byLead = new Map<number, number>(links.map((l: any) => [l.lead_id, l.id]));
  const acts = links.length
    ? await p.cpLeadActivity.findMany({
        where: { cp_id: cpId, kind: 'VISIT', cp_lead_id: { in: links.map((l: any) => l.id) } },
        orderBy: { id: 'asc' },
        select: { cp_lead_id: true, actor_name: true },
      })
    : [];
  const bookedBy = new Map<number, string>();
  for (const a of acts) bookedBy.set(a.cp_lead_id, a.actor_name);
  const countBy = <T>(list: T[], key: (x: T) => string) => {
    const m: Record<string, number> = {};
    for (const x of list) m[key(x)] = (m[key(x)] || 0) + 1;
    return m;
  };
  return {
    range: { from, to },
    visits: {
      total: visits.length,
      by_status: countBy(visits, (v: any) => v.status),
      by_person: countBy(
        visits,
        (v: any) => bookedBy.get(byLead.get(v.lead_id) as number) || 'Channel partner',
      ),
      rows: visits.map((v: any) => ({
        booking_code: v.booking_code,
        scheduled_date: v.scheduled_date,
        status: v.status,
        rating: v.rating,
        place: v.project?.name || v.property?.title || '',
        booked_by: bookedBy.get(byLead.get(v.lead_id) as number) || 'Channel partner',
      })),
    },
    office_bookings: await officeBookings(cpId, { gte: from, lte: to }),
    bookings: {
      total: bookings.length,
      by_status: countBy(bookings, (b: any) => b.status),
      total_value: bookings.reduce((a: number, b: any) => a + Number(b.agreed_price || 0), 0),
      rows: bookings.map((b: any) => ({
        booking_code: b.booking_code,
        status: b.status,
        booking_date: b.booking_date,
        agreed_price: Number(b.agreed_price || 0),
      })),
    },
    listings: {
      total: drafts.length,
      by_status: countBy(drafts, (d: any) => d.status),
      rows: drafts,
    },
  };
}

router.get(
  '/reports',
  requireCp,
  requireOwner,
  handle(async (req, res) => res.status(200).json(await reportData(req))),
);

router.get(
  '/reports/export',
  requireCp,
  requireOwner,
  handle(async (req, res) => {
    const kind = String(req.query.kind || '');
    const data = await reportData(req);
    let body = '';
    if (kind === 'visits') {
      body = toCsv(
        ['Visit', 'Date', 'Status', 'Result', 'Place', 'Booked by'],
        data.visits.rows.map((r: any) => [
          r.booking_code,
          r.scheduled_date,
          r.status,
          r.rating,
          r.place,
          r.booked_by,
        ]),
      );
    } else if (kind === 'bookings') {
      body = toCsv(
        ['Booking', 'Status', 'Date', 'Agreed price'],
        data.bookings.rows.map((r: any) => [
          r.booking_code,
          r.status,
          r.booking_date,
          r.agreed_price,
        ]),
      );
    } else if (kind === 'listings') {
      body = toCsv(
        ['Id', 'Type', 'Title', 'Status', 'Sent on', 'Ready on'],
        data.listings.rows.map((r: any) => [
          r.id,
          r.type,
          r.title,
          r.status,
          r.created_at,
          r.ready_at,
        ]),
      );
    } else throw fail(400, 'Pick visits, bookings or listings.');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="channel-partner-${kind}.csv"`);
    return res.status(200).send(body);
  }),
);

export default router;
