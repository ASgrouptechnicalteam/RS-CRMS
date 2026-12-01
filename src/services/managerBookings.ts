/**
 * A Channel Partner Manager enters the bookings of associates' customers while the sales portal is not ready
 * (owner, 2026-12-01). With no wider role they see only the bookings they entered and those of customers an
 * associate brought, and every booking they enter names a registered associate.
 */
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { TokenPayload } from '../utils/jwt';
import { Roles } from '../shared';
import { AppError } from './lead/errors';
import { LOGIN_STAGES } from './associate.service';

export const isManagerOnly = (user: TokenPayload) =>
  user.roles.length > 0 && user.roles.every((r) => r === Roles.CHANNEL_PARTNER_MANAGER);

/** Put inside an AND. Empty for everyone else. */
export const managerBookingScope = (user: TokenPayload): Prisma.BookingWhereInput =>
  isManagerOnly(user)
    ? {
        OR: [
          { assigned_employee_id: user.employeeId },
          { customer: { origin_lead: { associate_id: { not: null } } } },
        ],
      }
    : {};

export const managerMaySee = async (user: TokenPayload, bookingId: number) =>
  (await prisma.booking.count({
    where: { id: bookingId, company_id: user.companyId, AND: [managerBookingScope(user)] },
  })) > 0;

/** The registered associate named by their ID or mobile number. */
export async function bookingAssociate(user: TokenPayload, code: string | null | undefined) {
  const key = (code || '').trim();
  const digits = key.replace(/\D/g, '').slice(-10);
  const found = key
    ? await prisma.associate.findFirst({
        where: {
          company_id: user.companyId,
          pipeline: { in: LOGIN_STAGES },
          OR: [
            { associate_code: key.toUpperCase() },
            ...(digits.length === 10 ? [{ phone: digits }] : []),
          ],
        },
        select: { full_name: true, phone: true, associate_code: true },
      })
    : null;
  if (!found) {
    throw new AppError(400, 'Choose the registered associate who brought this booking.');
  }
  return { name: found.full_name, code: found.associate_code || found.phone };
}
