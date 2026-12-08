import { prisma } from '../../lib/prisma';
import { notifyEmployee } from '../../utils/notifyEmployee';
import { logger } from '../../utils/logger';

/**
 * A dropped lead has no visit to make: every visit still waiting to happen is cancelled and the people on it
 * are told, so nobody travels for it (audit, 2026-12-07). A visit already in progress is left to be finished.
 * Never fails the drop itself.
 */
export async function cancelVisitsOfDroppedLead(leadId: number, actorId: number) {
  try {
    const visits = await prisma.siteVisitBooking.findMany({
      where: { lead_id: leadId, status: { notIn: ['COMPLETED', 'CANCELLED', 'ACTIVE'] } },
    });
    for (const visit of visits) {
      await prisma.siteVisitBooking.update({
        where: { id: visit.id },
        data: { status: 'CANCELLED', cancellation_reason: 'The lead was dropped.' },
      });
      await prisma.leadActivity.create({
        data: {
          lead_id: leadId,
          actor_id: actorId,
          activity_type: 'SITE_VISIT_CANCELLED',
          notes: `Site visit ${visit.booking_code} cancelled because the lead was dropped.`,
        },
      });
      const people = [
        visit.project_manager_id,
        visit.assigned_agent_id,
        visit.telecaller_id,
      ].filter((id, i, all): id is number => !!id && id !== actorId && all.indexOf(id) === i);
      if (people.length) {
        await notifyEmployee(people, {
          type: 'SYSTEM_ALERT',
          title: 'Site Visit Cancelled',
          message: `Site visit ${visit.booking_code} is cancelled because the lead was dropped. Nobody needs to go.`,
          link: '/site-visits',
        });
      }
    }
  } catch (err) {
    logger.error(`[site-visit] visits of dropped lead ${leadId} not cancelled:`, err);
  }
}
