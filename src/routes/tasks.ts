import { logger } from '../utils/logger';
import { Router, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { validateRequestBody } from '../middleware/validate';
import {
  TaskCreateSchema,
  TaskUpdateStatusSchema,
  TaskFinishSchema,
  TaskReviewSchema,
  Roles,
  Permissions,
} from '../shared';
import { notifyEmployee } from '../utils/notifyEmployee';
import { requireAuthz, hasEffectivePermission } from '../middleware/authz';
import { can } from '../authz/authorization';
import { getDownstreamEmployeeIds } from '../utils/hierarchy';
import { deriveTaskSlaStatus } from '../services/task-sla.status';
import { TaskPolicy } from '../policies/task.policy';
import { isTaskOverdue, OPEN_TASK_STATUSES } from '../services/taskOverdue';
import {
  TaskError,
  finishTask,
  reviewTask,
  awardTaskCompletion,
  FINISHED_TASK_STATUSES,
  REVIEWABLE_TASK_STATUSES,
} from '../services/task.service';

const router = Router();

const p = prisma;

// Lead fields a task card needs (name, number to call, current stage).
const TASK_LEAD_SELECT = { id: true, customer_name: true, phone: true, status: true } as const;

/**
 * Adds what the Tasks page needs to every task: who assigned it ("Assigned
 * by" -- Task stores only the creator's id) and whether it is overdue right
 * now, computed from its target time rather than from a stored status that
 * only changes when the overdue sweep runs.
 */
async function decorateTasks<T extends { created_by: number; status: string; target_date: Date }>(
  tasks: T[],
) {
  const creatorIds = [...new Set(tasks.map((t) => t.created_by))];
  const creators = creatorIds.length
    ? await p.employee.findMany({
        where: { id: { in: creatorIds } },
        select: { id: true, full_name: true, employee_code: true },
      })
    : [];
  const byId = new Map(creators.map((c) => [c.id, c]));
  const now = new Date();
  return tasks.map((t) => ({
    ...t,
    creator: byId.get(t.created_by) ?? null,
    is_overdue: isTaskOverdue(t, now),
  }));
}

// GET /api/v1/tasks/all-team-tasks - MD & Management View of All Employee Tasks
// Paged (limit default 200, max 500; offset) with the real total. Read-only:
// tasks are flipped to OVERDUE by the scheduled sweep, never by this request.
router.get(
  '/all-team-tasks',
  authenticateToken,
  requireAuthz(Permissions.REPORTS_READ_TEAM),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const companyId = req.user!.companyId;
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 200, 1), 500);
      const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);
      // ?status=OVERDUE (dashboard links): filtered here, not in the page,
      // so the list is exactly what the count said, whatever the page size.
      const status = typeof req.query.status === 'string' ? req.query.status : '';
      const where = {
        assignee: { company_id: companyId },
        ...(status === 'OVERDUE'
          ? {
              OR: [
                { status: 'OVERDUE' },
                { status: { in: OPEN_TASK_STATUSES }, target_date: { lt: new Date() } },
              ],
            }
          : {}),
      };

      const [rows, total] = await Promise.all([
        p.task.findMany({
          where,
          include: {
            assignee: { select: { id: true, employee_code: true, full_name: true } },
            lead: { select: TASK_LEAD_SELECT },
          },
          // Latest first (owner, 2026-11-14).
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
          take: limit,
          skip: offset,
        }),
        p.task.count({ where }),
      ]);

      return res.status(200).json({ tasks: await decorateTasks(rows), total });
    } catch (error) {
      logger.error('Fetch all team tasks error:', error);
      return res.status(500).json({ error: 'Failed to fetch team tasks' });
    }
  },
);

// GET /api/v1/tasks/my-tasks - the caller's tasks: every open one, plus the
// 100 most recently finished. Read-only (see all-team-tasks above).
router.get(
  '/my-tasks',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const employeeId = req.user!.employeeId;
      const include = { lead: { select: TASK_LEAD_SELECT } };

      const [open, done, toReview] = await Promise.all([
        p.task.findMany({
          where: { assignee_id: employeeId, status: { notIn: FINISHED_TASK_STATUSES } },
          include,
          orderBy: [{ target_date: 'asc' }, { id: 'asc' }],
          take: 2000,
        }),
        p.task.findMany({
          where: { assignee_id: employeeId, status: { in: FINISHED_TASK_STATUSES } },
          include,
          orderBy: [{ updated_at: 'desc' }],
          take: 100,
        }),
        // Reports on tasks THIS person assigned that are waiting for their decision.
        p.task.findMany({
          where: {
            created_by: employeeId,
            assignee_id: { not: employeeId },
            status: { in: REVIEWABLE_TASK_STATUSES },
            reviewed_at: null,
          },
          include: {
            lead: { select: TASK_LEAD_SELECT },
            assignee: { select: { id: true, employee_code: true, full_name: true } },
          },
          orderBy: [{ feedback_at: 'asc' }],
          take: 200,
        }),
      ]);

      return res.status(200).json({
        tasks: await decorateTasks([...open, ...done]),
        to_review: await decorateTasks(toReview),
      });
    } catch (error) {
      logger.error('Fetch tasks error:', error);
      return res.status(500).json({ error: 'Failed to fetch tasks' });
    }
  },
);

// GET /api/v1/tasks/assignees - who the caller can assign a task to.
// The New Task form used to fill its dropdown from GET /employees, which is
// limited to the caller's own reporting team -- a Project Manager with no
// direct reports (reported by a PM in production) saw an empty list, though
// POST /tasks below accepts any active employee of the caller's company.
// Same rule here, picker fields only (no contact/KYC data).
router.get(
  '/assignees',
  authenticateToken,
  requireAuthz(Permissions.TASKS_CREATE),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const employees = await p.employee.findMany({
        where: {
          company_id: req.user!.companyId,
          status: 'ACTIVE',
          deleted_at: null,
          id: { not: req.user!.employeeId },
          roles: { none: { role: { is_invisible: true } } },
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
    } catch (error) {
      logger.error('Fetch task assignees error:', error);
      return res.status(500).json({ error: 'Failed to load assignees' });
    }
  },
);

// POST /api/v1/tasks - Create new task. Anyone may add a task for themselves (their own
// follow-ups); giving one to somebody else needs tasks.create (owner, 2026-12-07).
router.post(
  '/',
  authenticateToken,
  validateRequestBody(TaskCreateSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const {
        title,
        description,
        assignee_id,
        priority,
        deadline,
        lead_id,
        opportunity_id,
        task_type,
      } = req.body;
      const creatorId = req.user!.employeeId;

      if (
        assignee_id !== creatorId &&
        !(await hasEffectivePermission(req.user!, Permissions.TASKS_CREATE))
      ) {
        return res.status(403).json({
          error: 'You can only schedule a task for yourself.',
          code: 'FORBIDDEN',
        });
      }

      // Validate Assignee Company Isolation
      const assignee = await p.employee.findFirst({
        where: { id: assignee_id, company_id: req.user!.companyId },
      });
      if (!assignee) {
        return res.status(400).json({ error: 'Assignee not found or outside your company.' });
      }

      // Validate Lead Access if lead_id is provided
      if (lead_id) {
        const existingLead = await p.lead.findFirst({ where: { id: lead_id } });
        if (!existingLead) {
          return res.status(404).json({ error: 'Lead not found.' });
        }
        if (!can(req.user!, Permissions.LEADS_UPDATE, existingLead)) {
          return res
            .status(403)
            .json({ error: 'Forbidden: You do not have permission to attach tasks to this lead.' });
        }
      }

      // Validate Opportunity Access if opportunity_id is provided
      if (opportunity_id) {
        const existingOpp = await p.opportunity.findFirst({
          where: { id: opportunity_id, company_id: req.user!.companyId },
        });
        if (!existingOpp) {
          return res.status(404).json({ error: 'Opportunity not found.' });
        }
        if (lead_id && existingOpp.lead_id !== lead_id) {
          return res
            .status(400)
            .json({ error: 'Opportunity does not belong to the specified Lead.' });
        }
      }

      const task = await p.task.create({
        data: {
          title,
          description,
          assignee_id,
          priority,
          task_type,
          created_by: creatorId,
          status: 'PENDING',
          target_date: deadline ? new Date(deadline) : new Date(Date.now() + 86400000),
          lead_id: lead_id || null,
          opportunity_id: opportunity_id || null,
        },
      });

      // Notify assignee via universal notifier (in-app + push)
      await notifyEmployee(assignee_id, {
        type: 'TASK_ASSIGNED',
        title: '📋 New Task Assigned to You',
        message: `Task "${title}" has been assigned to you. Deadline: ${new Date(task.target_date).toLocaleDateString('en-IN')}.`,
        link: '/tasks',
      });

      return res.status(201).json({ message: 'Task created successfully', task });
    } catch (error) {
      logger.error('Create task error:', error);
      return res.status(500).json({ error: 'Failed to create task' });
    }
  },
);

// GET /api/v1/tasks/:id/sla - Read SLA status for a Task (Phase 15 V1)
router.get(
  '/:id/sla',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const taskId = parseInt(req.params.id, 10);
      if (isNaN(taskId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });

      // Locate the Task within the user's company scope
      const task = await p.task.findFirst({
        where: { id: taskId, assignee: { company_id: req.user!.companyId } },
        include: { assignee: { select: { company_id: true } } },
      });

      // Someone else's task looks the same as a missing one. Allowed: the
      // assignee, the creator, their managers, MD/Admin.
      if (!task || !(await TaskPolicy.canMutate(req.user!, task))) {
        return res.status(404).json({ error: 'Task not found' });
      }

      // Call deriveTaskSlaStatus using existing helper
      const slaStatus = deriveTaskSlaStatus(
        {
          status: task.status,
          target_date: task.target_date,
          completed_at: task.completed_at,
        },
        new Date(),
      );

      return res.status(200).json({
        task_id: task.id,
        target_date: task.target_date,
        completed_at: task.completed_at,
        status: task.status,
        sla_status: slaStatus,
      });
    } catch (error) {
      logger.error('Read task SLA error:', error);
      return res.status(500).json({ error: 'Failed to read task SLA status' });
    }
  },
);

// PATCH /api/v1/tasks/:id/status - Update Task Status & Cheer-up Event
router.patch(
  '/:id/status',
  authenticateToken,
  requireAuthz(Permissions.TASKS_UPDATE),
  validateRequestBody(TaskUpdateStatusSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const taskId = parseInt(req.params.id, 10);
      if (isNaN(taskId))
        return next({ name: 'AppError', statusCode: 400, message: 'Invalid ID format' });
      const { status } = req.body;
      const employeeId = req.user!.employeeId;

      const existingTask = await p.task.findFirst({
        where: { id: taskId },
        include: { assignee: { select: { company_id: true } } },
      });

      if (!existingTask) {
        return res.status(404).json({ error: 'Task not found' });
      }

      // Embed context for authorization.ts
      const downstreamIds = await getDownstreamEmployeeIds(req.user!.companyId, employeeId);
      const taskContext = {
        ...existingTask,
        assignee: {
          ...existingTask.assignee,
          company_id: existingTask.assignee?.company_id,
        },
        _isSubordinate: downstreamIds.includes(existingTask.assignee_id),
      };

      if (!can(req.user!, Permissions.TASKS_UPDATE, taskContext)) {
        return res.status(403).json({ error: 'Forbidden: Cannot update this task' });
      }

      if (REVIEWABLE_TASK_STATUSES.includes(existingTask.status)) {
        return res.status(409).json({
          error:
            'This task was reported as not done. The person who assigned it decides what happens next.',
        });
      }

      const isCompleting = status === 'COMPLETED' && existingTask.status !== 'COMPLETED';

      const updatedTask = await p.task.update({
        where: { id: taskId },
        data: {
          status,
          completed_at: isCompleting ? new Date() : existingTask.completed_at,
        },
      });

      // +1.0 once per task for manager-assigned tasks; nothing for self-assigned
      // ones (see awardTaskCompletion).
      if (isCompleting) await awardTaskCompletion(existingTask, updatedTask.title, employeeId);

      return res.status(200).json({
        message: `Task status updated to ${status}`,
        task: updatedTask,
        cheerUp: isCompleting,
      });
    } catch (error) {
      logger.error('Update task status error:', error);
      return res.status(500).json({ error: 'Failed to update task status' });
    }
  },
);

const sendTaskError = (error: unknown, res: Response, fallback: string) => {
  if (error instanceof TaskError) return res.status(error.status).json({ error: error.message });
  logger.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

// POST /api/v1/tasks/:id/finish - finish with an outcome and a note
// ({ outcome: COMPLETED | NOT_COMPLETED | BLOCKED | NEED_MORE_TIME, feedback, reschedule_to })
router.post(
  '/:id/finish',
  authenticateToken,
  requireAuthz(Permissions.TASKS_UPDATE),
  validateRequestBody(TaskFinishSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const taskId = parseInt(req.params.id, 10);
      if (isNaN(taskId)) return res.status(400).json({ error: 'Invalid ID format' });
      const { task, cheerUp } = await finishTask(req.user!, taskId, req.body);
      return res.status(200).json({ message: 'Task updated', task, cheerUp });
    } catch (error) {
      return sendTaskError(error, res, 'Failed to finish task');
    }
  },
);

// POST /api/v1/tasks/:id/review - the assigner accepts a "not completed" /
// "blocked" report or sends the task back ({ action: ACCEPT | REOPEN, note, new_date })
router.post(
  '/:id/review',
  authenticateToken,
  validateRequestBody(TaskReviewSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const taskId = parseInt(req.params.id, 10);
      if (isNaN(taskId)) return res.status(400).json({ error: 'Invalid ID format' });
      const task = await reviewTask(req.user!, taskId, req.body);
      return res.status(200).json({ message: 'Review saved', task });
    } catch (error) {
      return sendTaskError(error, res, 'Failed to review task');
    }
  },
);

export default router;
