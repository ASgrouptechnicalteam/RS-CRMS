import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticateToken, AuthenticatedRequest, requireRole } from '../middleware/auth';
import { validateRequestBody } from '../middleware/validate';
import { getAccessibleCompanyIds } from '../authz/dataScope';
import { Roles } from '../shared';
import { CALL_OUTCOMES, CallOutcome } from '../services/lead/calls';
import { AppError } from '../services/lead/errors';

// The contacts book (2026-12-08): the MD sees every contact; a project manager
// adds contacts and sees only their own. Only the MD removes one.

const router = Router();
router.use(authenticateToken, requireRole([Roles.MD, Roles.PROJECT_MANAGER]));

export const CONTACT_GROUPS = [
  'CONTRACTOR',
  'BUILDER',
  'YOUTUBER',
  'DEVELOPER',
  'INTERIOR',
  'TRAVEL',
  'LOCAL_AGENT',
  'PROPERTY_OWNER',
  'OTHER',
] as const;

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || null);

const ContactSchema = z.object({
  group_key: z.enum(CONTACT_GROUPS),
  name: z.string().trim().min(2, 'Enter the name').max(120),
  phone: z
    .string()
    .trim()
    .max(20)
    .regex(/^\+?[\d\s-]{6,}$/, 'Enter a phone number'),
  firm_name: optional(160),
  property_type: optional(40),
  address: optional(300),
  note: optional(1000),
});

const CallSchema = z.object({
  outcome: z.enum(Object.keys(CALL_OUTCOMES) as [CallOutcome, ...CallOutcome[]]),
  notes: optional(500),
});

const isMD = (req: AuthenticatedRequest) => req.user!.roles.includes(Roles.MD);

/** Property owners have a property type instead of a firm name. */
const tidy = (c: z.infer<typeof ContactSchema>) =>
  c.group_key === 'PROPERTY_OWNER' ? { ...c, firm_name: null } : { ...c, property_type: null };

const mine = async (req: AuthenticatedRequest) => ({
  deleted_at: null,
  company_id: { in: await getAccessibleCompanyIds(req.user!) },
  ...(isMD(req) ? {} : { created_by_id: req.user!.employeeId }),
});

const find = async (req: AuthenticatedRequest) => {
  const id = Number(req.params.id);
  const contact = Number.isInteger(id)
    ? await prisma.contact.findFirst({ where: { id, ...(await mine(req)) } })
    : null;
  if (!contact) throw new AppError(404, 'Contact not found');
  return contact;
};

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  (req: AuthenticatedRequest, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

router.get(
  '/',
  handle(async (req, res) => {
    const scope = await mine(req);
    const q = String(req.query.q || '')
      .trim()
      .slice(0, 80);
    const group = CONTACT_GROUPS.find((g) => g === req.query.group);
    const where = {
      ...scope,
      ...(group ? { group_key: group } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q } },
              { phone: { contains: q } },
              { firm_name: { contains: q } },
            ],
          }
        : {}),
    };
    const page = Math.max(1, Number(req.query.page) || 1);
    const [rows, total, groups] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 50,
        take: 50,
      }),
      prisma.contact.count({ where }),
      prisma.contact.groupBy({ by: ['group_key'], where: scope, _count: { _all: true } }),
    ]);
    const [people, lastCalls] = await Promise.all([
      prisma.employee.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.created_by_id))] } },
        select: { id: true, full_name: true, employee_code: true },
      }),
      prisma.contactCall.groupBy({
        by: ['contact_id'],
        where: { contact_id: { in: rows.map((r) => r.id) } },
        _max: { called_at: true },
      }),
    ]);
    const nameOf = new Map(people.map((x) => [x.id, x.full_name || x.employee_code]));
    const lastOf = new Map(lastCalls.map((c) => [c.contact_id, c._max.called_at]));
    return res.json({
      contacts: rows.map((r) => ({
        ...r,
        added_by: nameOf.get(r.created_by_id) || null,
        last_called_at: lastOf.get(r.id) || null,
      })),
      total,
      page,
      groups: Object.fromEntries(groups.map((g) => [g.group_key, g._count._all])),
      can_delete: isMD(req),
      can_see_partners: isMD(req),
    });
  }),
);

// Every channel partner's card, for the MD only.
router.get(
  '/channel-partners',
  requireRole([Roles.MD]),
  handle(async (req, res) => {
    const firms = await prisma.employee.findMany({
      where: {
        company_id: { in: await getAccessibleCompanyIds(req.user!) },
        status: 'ACTIVE',
        roles: { some: { role: { name: Roles.CHANNEL_PARTNER_EXTERNAL } } },
      },
      select: {
        id: true,
        full_name: true,
        employee_code: true,
        phone: true,
        secondary_phone: true,
      },
      orderBy: { full_name: 'asc' },
    });
    const members = await prisma.cpUser.findMany({
      where: { cp_id: { in: firms.map((f) => f.id) }, is_active: true },
      select: { cp_id: true, full_name: true },
      orderBy: { full_name: 'asc' },
    });
    return res.json({
      partners: firms.map((f) => ({
        ...f,
        team: members.filter((m) => m.cp_id === f.id).map((m) => m.full_name),
      })),
    });
  }),
);

router.post(
  '/',
  validateRequestBody(ContactSchema),
  handle(async (req, res) => {
    const contact = await prisma.contact.create({
      data: {
        ...tidy(req.body),
        company_id: req.user!.companyId,
        created_by_id: req.user!.employeeId,
      },
    });
    return res.status(201).json({ contact });
  }),
);

router.put(
  '/:id',
  validateRequestBody(ContactSchema),
  handle(async (req, res) => {
    const { id } = await find(req);
    return res.json({
      contact: await prisma.contact.update({ where: { id }, data: tidy(req.body) }),
    });
  }),
);

router.delete(
  '/:id',
  requireRole([Roles.MD]),
  handle(async (req, res) => {
    const { id } = await find(req);
    // Kept in the database, so calls already made stay counted.
    await prisma.contact.update({ where: { id }, data: { deleted_at: new Date() } });
    return res.json({ ok: true });
  }),
);

router.post(
  '/:id/calls',
  validateRequestBody(CallSchema),
  handle(async (req, res) => {
    const contact = await find(req);
    // A double tap on Save is one call, not two.
    const justNow = await prisma.contactCall.findFirst({
      where: {
        contact_id: contact.id,
        employee_id: req.user!.employeeId,
        called_at: { gte: new Date(Date.now() - 60_000) },
      },
    });
    if (justNow) throw new AppError(409, 'This call is already saved.');
    await prisma.contactCall.create({
      data: {
        contact_id: contact.id,
        employee_id: req.user!.employeeId,
        outcome: req.body.outcome,
        notes: req.body.notes,
      },
    });
    return res.status(201).json({ ok: true });
  }),
);

export default router;
