import { logger } from '../utils/logger';
import { Router, Response } from 'express';
import { prisma } from '../lib/prisma';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { deriveLink } from '../utils/pushDispatch';

const router = Router();

const p = prisma;

// GET /api/v1/notifications - List notifications for logged in user
router.get('/', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.employeeId;
    const scope = req.query.scope as string;
    const isHistory = scope === 'history';

    const whereClause: any = { employee_id: userId, is_dismissed: false };
    if (isHistory) {
      whereClause.is_read = true;
    } else {
      whereClause.is_read = false;
    }

    // 50 to start with; "load older" asks for more.
    const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 50, 1), 500);
    const found = await p.notification.findMany({
      where: whereClause,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const notifications = found.slice(0, limit).map((n) => {
      const link = deriveLink(n.type, n.entity_type, n.entity_id, n.title, n.message);
      return link === '/' ? n : { ...n, link };
    });

    const unreadCount = await p.notification.count({
      where: { employee_id: userId, is_read: false, is_dismissed: false },
    });

    return res.status(200).json({ notifications, unreadCount, hasMore: found.length > limit });
  } catch (error) {
    logger.error('Failed to fetch notifications:', error);
    return res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

// POST /api/v1/notifications/read-all - every unread one, not only those on screen
router.post('/read-all', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { count } = await p.notification.updateMany({
      where: { employee_id: req.user!.employeeId, is_read: false },
      data: { is_read: true },
    });
    return res.status(200).json({ count });
  } catch (error) {
    logger.error('Failed to mark notifications read:', error);
    return res.status(500).json({ error: 'Failed to update notifications' });
  }
});

// PATCH /api/v1/notifications/:id/read - Mark notification as read
router.patch('/:id/read', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const notificationId = parseInt(req.params.id, 10);
    const userId = req.user!.employeeId;

    const notification = await p.notification.findUnique({
      where: { id: notificationId },
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    if (notification.employee_id !== userId && notification.employee_id !== userId) {
      return res
        .status(403)
        .json({ error: "Forbidden: Cannot access another user's notification" });
    }

    const updated = await p.notification.update({
      where: { id: notificationId },
      data: { is_read: true },
    });

    return res.status(200).json({ message: 'Marked as read', notification: updated });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to update notification' });
  }
});

// PATCH /api/v1/notifications/:id/dismiss - Mark notification as dismissed (soft delete)
router.patch(
  '/:id/dismiss',
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const notificationId = parseInt(req.params.id, 10);
      const userId = req.user!.employeeId;

      const notification = await p.notification.findUnique({
        where: { id: notificationId },
      });

      if (!notification) {
        return res.status(404).json({ error: 'Notification not found' });
      }

      if (notification.employee_id !== userId) {
        return res
          .status(403)
          .json({ error: "Forbidden: Cannot access another user's notification" });
      }

      const updated = await p.notification.update({
        where: { id: notificationId },
        data: { is_dismissed: true, dismissed_at: new Date() },
      });

      return res.status(200).json({ message: 'Marked as dismissed', notification: updated });
    } catch (error) {
      return res.status(500).json({ error: 'Failed to dismiss notification' });
    }
  },
);

export default router;
