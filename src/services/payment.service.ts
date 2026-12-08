import { readPaymentRows, paymentKey } from './paymentImport';
import { pmScope, pmMaySee } from '../authz/pmScope';
import { logger } from '../utils/logger';
import { prisma } from '../lib/prisma';
import { PrismaClient, Payment } from '@prisma/client';
import { TokenPayload } from '../utils/jwt';
import { PaymentPolicy } from '../policies/payment.policy';
import { BookingPolicy } from '../policies/booking.policy';
import { NotificationService } from './notification.service';
import { PAYMENT_EVENT_TYPE, INSTALLMENT_EVENT_TYPE, Roles } from '../shared';
import { notifyEmployee } from '../utils/notifyEmployee';
import { inr, num, round2 } from '../utils/money';

const p = prisma;

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class PaymentService {
  private static async generateNextPaymentCode(): Promise<string> {
    const currentYear = new Date().getFullYear();
    const count = await p.payment.count();
    const sequentialNum = (count + 1).toString().padStart(5, '0');
    return `RRH-PAY-${currentYear}-${sequentialNum}`;
  }

  static async getPayments(
    user: TokenPayload,
    bookingId?: number,
    opts: { statuses?: string[]; limit?: number } = {},
  ) {
    const whereCondition: any = { company_id: user.companyId };

    if (bookingId) {
      whereCondition.booking_id = bookingId;
    }
    if (opts.statuses && opts.statuses.length > 0) {
      whereCondition.status = { in: opts.statuses };
    }

    // Similar scope restrictions could be applied here if an agent queries all payments
    const isManagement = (user.roles || []).some((r: any) =>
      [
        'Managing director',
        'Admin (Technical)',
        'HR',
        'accountant',
        'marketing director',
        'Digital lead operator',
        'project managers',
      ].includes(r),
    );

    if (!isManagement) {
      whereCondition.recorded_by_id = user.employeeId;
    }

    // PM narrowing (switch): only payments of bookings linked to this PM.
    const pmWhere = pmScope.payment(user);
    if (pmWhere.OR) whereCondition.AND = [pmWhere];

    // A work queue (to verify / to refund) is worked oldest first.
    const isQueue = !!opts.statuses?.length && opts.statuses.every((st) => st !== 'SUCCESS');
    return await p.payment.findMany({
      where: whereCondition,
      include: {
        booking: {
          select: {
            id: true,
            booking_code: true,
            status: true,
            customer: { select: { first_name: true, last_name: true, phone: true } },
          },
        },
        recorded_by: { select: { id: true, full_name: true } },
      },
      orderBy: { payment_date: 'desc' }, // latest first, queue too (owner, 2026-11-14)
      take: Math.min(Math.max(opts.limit ?? 500, 1), 1000),
    });
  }

  /** How many payments wait for Finance: to verify (PENDING) and to refund (REFUND_DUE). */
  static async getQueueCounts(user: TokenPayload) {
    const rows = await p.payment.groupBy({
      by: ['status'],
      where: { company_id: user.companyId, status: { in: ['PENDING', 'REFUND_DUE'] } },
      _count: { _all: true },
      _sum: { amount: true },
    });
    const get = (st: string) => rows.find((r) => r.status === st);
    return {
      to_verify: get('PENDING')?._count._all ?? 0,
      to_verify_amount: get('PENDING')?._sum.amount ?? 0,
      refund_due: get('REFUND_DUE')?._count._all ?? 0,
      refund_due_amount: get('REFUND_DUE')?._sum.amount ?? 0,
    };
  }

  static async recordPayment(user: TokenPayload, dto: any) {
    // Validate booking exists and is accessible
    const booking = await p.booking.findFirst({
      where: { id: dto.booking_id, company_id: user.companyId },
    });

    if (!booking) {
      throw new AppError(404, 'Booking not found');
    }

    if (!BookingPolicy.canView(user, booking) || !(await pmMaySee(user, 'booking', booking.id))) {
      throw new AppError(403, 'You do not have access to record a payment for this booking');
    }

    if (dto.installment_id) {
      const installment = await p.installment.findFirst({
        where: { id: dto.installment_id, booking_id: booking.id },
      });
      if (!installment) {
        throw new AppError(404, 'Installment not found or does not belong to this booking');
      }
      if (
        dto.amount > round2(num(installment.expected_amount) - num(installment.received_amount))
      ) {
        throw new AppError(400, 'Collection amount exceeds remaining installment balance');
      }
      if (dto.amount <= 0) {
        throw new AppError(400, 'Collection amount must be greater than zero');
      }
    }

    if (booking.status === 'CANCELLED') {
      throw new AppError(400, 'Cannot record payment for a cancelled booking');
    }

    // Never more than what is still owed, counting money already waiting to be verified.
    if (!dto.installment_id) {
      const waiting = num(
        (
          await p.payment.aggregate({
            where: { booking_id: booking.id, status: 'PENDING', installment_id: null },
            _sum: { amount: true },
          })
        )._sum.amount,
      );
      const owed = num(booking.balance_amount);
      if (dto.amount > round2(owed - waiting)) {
        throw new AppError(
          400,
          waiting > 0
            ? `${inr(owed)} is owed on this booking and ${inr(waiting)} of it is already waiting to be verified. Record only what is left.`
            : `Only ${inr(owed)} is owed on this booking.`,
        );
      }
    }

    const paymentCode = await this.generateNextPaymentCode();

    const created = await p.$transaction(
      async (tx: import('@prisma/client').Prisma.TransactionClient) => {
        const payment = await tx.payment.create({
          data: {
            payment_code: paymentCode,
            company_id: user.companyId || 1,
            booking_id: booking.id,
            amount: dto.amount,
            payment_method: dto.payment_method,
            reference_number: dto.reference_number,
            notes: dto.notes,
            status: 'PENDING', // All new payments require Finance verification
            recorded_by_id: user.employeeId || 1,
            installment_id: dto.installment_id || null,
          },
        });

        // Update booking balance assuming payment will be verified?
        // Strictly, we only reduce balance when status is SUCCESS.
        // For now, we just create the payment record.

        return payment;
      },
    );

    // Tell Finance there is a payment to verify (it was silent before, 2026-11-15).
    await PaymentService.notifyFinance(user.companyId, user.employeeId, {
      type: 'PAYMENT_TO_VERIFY',
      title: 'Payment to verify',
      message: `${inr(created.amount)} was recorded on booking ${booking.booking_code} (${created.payment_method}). Please verify it.`,
      link: '/finance',
      entity_type: 'PAYMENT',
      entity_id: created.id,
    });
    return created;
  }

  /**
   * Import payments from a checked file (diary D28). Every row is looked up by booking
   * code in the caller's company; cancelled bookings and rows already recorded are not
   * saved. Saved rows are PENDING, so Finance verifies them like any typed-in payment.
   */
  static async importPayments(
    user: TokenPayload,
    rows: Record<string, unknown>[],
    dryRun: boolean,
  ) {
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const parsed = readPaymentRows(rows, today);
    const codes = [...new Set(parsed.filter((r) => r.entry).map((r) => r.entry!.booking_code))];
    const bookings = codes.length
      ? await p.booking.findMany({
          where: { booking_code: { in: codes }, company_id: user.companyId },
        })
      : [];
    const byCode = new Map<string, any>(
      bookings.map((b: any) => [b.booking_code.toUpperCase(), b]),
    );
    const existing = bookings.length
      ? await p.payment.findMany({
          where: { booking_id: { in: bookings.map((b: any) => b.id) } },
          select: {
            booking_id: true,
            status: true,
            installment_id: true,
            amount: true,
            payment_method: true,
            reference_number: true,
            payment_date: true,
          },
        })
      : [];
    const codeById = new Map<number, string>(bookings.map((b: any) => [b.id, b.booking_code]));
    const seen = new Set(
      existing.map((e: any) =>
        paymentKey({
          booking_code: codeById.get(e.booking_id)!,
          payment_date: new Date(e.payment_date.getTime() + 330 * 60000).toISOString().slice(0, 10),
          amount: Number(e.amount),
          payment_method: e.payment_method,
          reference_number: e.reference_number,
        }),
      ),
    );
    // What can still be recorded on each booking.
    const left = new Map<number, number>(
      bookings.map((b: any) => [
        b.id,
        round2(
          num(b.balance_amount) -
            existing
              .filter(
                (e: any) => e.booking_id === b.id && e.status === 'PENDING' && !e.installment_id,
              )
              .reduce((a: number, e: any) => a + num(e.amount), 0),
        ),
      ]),
    );
    const results: {
      row: number;
      status: 'NEW' | 'SKIP' | 'ERROR';
      message?: string;
      entry?: any;
      booking_id?: number;
    }[] = [];
    for (const r of parsed) {
      if (!r.entry) {
        results.push({ row: r.row, status: 'ERROR', message: r.error });
        continue;
      }
      const booking = byCode.get(r.entry.booking_code);
      if (!booking) {
        results.push({
          row: r.row,
          status: 'ERROR',
          message: `No booking ${r.entry.booking_code} in this company.`,
        });
      } else if (booking.status === 'CANCELLED') {
        results.push({
          row: r.row,
          status: 'ERROR',
          message: `Booking ${booking.booking_code} is cancelled.`,
        });
      } else if (
        !BookingPolicy.canView(user, booking) ||
        !(await pmMaySee(user, 'booking', booking.id))
      ) {
        results.push({
          row: r.row,
          status: 'ERROR',
          message: `You cannot record payments on ${booking.booking_code}.`,
        });
      } else if (seen.has(paymentKey(r.entry))) {
        results.push({ row: r.row, status: 'SKIP', message: 'Already recorded.', entry: r.entry });
      } else if (r.entry.amount > left.get(booking.id)!) {
        results.push({
          row: r.row,
          status: 'ERROR',
          message: `More than what is left to pay on ${booking.booking_code}.`,
        });
      } else {
        left.set(booking.id, round2(left.get(booking.id)! - r.entry.amount));
        seen.add(paymentKey(r.entry));
        results.push({ row: r.row, status: 'NEW', entry: r.entry, booking_id: booking.id });
      }
    }
    const fresh = results.filter((r) => r.status === 'NEW');
    const errors = results.filter((r) => r.status === 'ERROR').length;
    const summary = {
      new: fresh.length,
      skipped: results.filter((r) => r.status === 'SKIP').length,
      errors,
      total: round2(fresh.reduce((a, r) => a + r.entry.amount, 0)),
    };
    const publicRows = results.map(({ booking_id: _b, ...rest }) => rest);
    if (dryRun || errors || !fresh.length) return { saved: false, summary, rows: publicRows };

    const year = new Date().getFullYear();
    const start = await p.payment.count();
    await p.$transaction(
      fresh.map((r, i) =>
        p.payment.create({
          data: {
            payment_code: `RRH-PAY-${year}-${String(start + i + 1).padStart(5, '0')}`,
            company_id: user.companyId || 1,
            booking_id: r.booking_id!,
            amount: r.entry.amount,
            payment_method: r.entry.payment_method,
            reference_number: r.entry.reference_number,
            payment_date: new Date(`${r.entry.payment_date}T00:00:00+05:30`),
            notes: r.entry.notes,
            status: 'PENDING',
            recorded_by_id: user.employeeId || 1,
          },
        }),
      ),
    );
    await PaymentService.notifyFinance(user.companyId, user.employeeId, {
      type: 'PAYMENT_TO_VERIFY',
      title: 'Payments to verify',
      message: `${fresh.length} imported payments (${inr(summary.total)}) are waiting for you to verify.`,
      link: '/finance',
      entity_type: 'PAYMENT',
      entity_id: 0,
    });
    return { saved: true, summary, rows: publicRows };
  }

  /** Notify the company's accountants, except the person who did the action. */
  static async notifyFinance(
    companyId: number,
    actorId: number,
    payload: import('../utils/notifyEmployee').NotifyPayload,
  ) {
    try {
      const finance = await p.employee.findMany({
        where: {
          company_id: companyId,
          status: 'ACTIVE',
          roles: { some: { role: { name: Roles.FINANCE } } },
        },
        select: { id: true },
      });
      const ids = finance.map((f) => f.id).filter((x) => x !== actorId);
      if (ids.length) await notifyEmployee(ids, payload);
    } catch (e) {
      logger.warn('Payment notification failed: ' + (e as Error).message);
    }
  }

  static async verifyPayment(
    user: TokenPayload,
    id: number,
    status: string,
    extra: { reference_number?: string; note?: string } = {},
  ) {
    const payment = await p.payment.findFirst({
      where: { id, company_id: user.companyId },
      include: { booking: true },
    });

    if (!payment) {
      throw new AppError(404, 'Payment not found');
    }

    if (!PaymentPolicy.canMutate(user, payment) || !(await pmMaySee(user, 'payment', payment.id))) {
      throw new AppError(403, 'Permission denied');
    }

    // Packet 4: Admin MUST NOT gain financial approval authority merely because PaymentPolicy currently considers ADMIN a management role.
    if (
      (user.roles || []).includes('Admin (Technical)') &&
      !(user.roles || []).some((r: string) =>
        ['Managing director', 'FINANCE', 'accountant'].includes(r),
      )
    ) {
      throw new AppError(403, 'Admin role does not have financial verification authority');
    }

    // Allowed status changes. Before: a SUCCESSFUL payment could never be
    // refunded (blocked by an "already successful" check), while a payment
    // still PENDING could be marked REFUNDED -- which pushed a "refunded"
    // event to the customer portal for money that never arrived.
    const allowed: Record<string, string[]> = {
      PENDING: ['SUCCESS', 'FAILED'],
      FAILED: ['SUCCESS'], // e.g. a cheque that cleared late
      SUCCESS: ['REFUNDED'],
      REFUNDED: [],
      // Set when the booking is cancelled or its form rejected: Finance either
      // returns the money (REFUNDED) or finds it never arrived (FAILED). The
      // booking is cancelled, so no balance or instalment is recalculated.
      REFUND_DUE: ['REFUNDED', 'FAILED'],
    };
    if (!(allowed[payment.status] || []).includes(status)) {
      throw new AppError(
        400,
        payment.status === status
          ? `Payment is already ${status.toLowerCase()}`
          : `A ${payment.status.toLowerCase()} payment cannot be marked ${status.toLowerCase()}`,
      );
    }
    const isRefundOfCollected = payment.status === 'SUCCESS' && status === 'REFUNDED';

    const result = await p.$transaction(
      async (tx: import('@prisma/client').Prisma.TransactionClient) => {
        // Finance can confirm the cheque / UTR number and add a note while deciding.
        const ref = extra.reference_number?.trim();
        const note = extra.note?.trim();
        const stamp = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
        // Two people deciding at once: only the first one counts.
        const claimed = await tx.payment.updateMany({
          where: { id, status: payment.status },
          data: { status },
        });
        if (claimed.count === 0) {
          throw new AppError(409, 'Someone else has just updated this payment. Refresh the page.');
        }
        const updatedPayment = await tx.payment.update({
          where: { id },
          data: {
            status,
            ...(ref ? { reference_number: ref } : {}),
            ...(note
              ? {
                  notes:
                    `${payment.notes ? payment.notes + ' | ' : ''}${status} ${stamp}: ${note}`.slice(
                      0,
                      5000,
                    ),
                }
              : {}),
          },
        });
        await tx.auditEvent.create({
          data: {
            actor_id: user.employeeId,
            action: 'PAYMENT_VERIFIED',
            entity_type: 'Payment',
            entity_id: id,
            old_value: payment.status,
            new_value: status,
            reason: note ? note.slice(0, 500) : null,
            created_at: new Date(),
          },
        });

        // Refunding money that was collected: undo exactly what the SUCCESS
        // step added (installment received amount, or the booking balance).
        if (isRefundOfCollected) {
          if (payment.installment_id) {
            const installment = await tx.installment.findUniqueOrThrow({
              where: { id: payment.installment_id },
            });
            const newReceived = Math.max(
              0,
              round2(num(installment.received_amount) - num(payment.amount)),
            );
            await tx.installment.update({
              where: { id: installment.id },
              data: {
                received_amount: newReceived,
                status: newReceived <= 0 ? 'PENDING' : 'PARTIALLY_RECEIVED',
                received_date: null,
              },
            });
          } else {
            await tx.booking.update({
              where: { id: payment.booking.id },
              data: { balance_amount: { increment: payment.amount } },
            });
          }
          await tx.auditEvent.create({
            data: {
              actor_id: user.employeeId || 1,
              action: 'PAYMENT_REFUNDED',
              entity_type: 'Payment',
              entity_id: payment.id,
              old_value: 'SUCCESS',
              new_value: JSON.stringify({ status: 'REFUNDED', amount: payment.amount }),
            },
          });
        }

        if (status === 'SUCCESS') {
          if (payment.installment_id) {
            // Packet 4 logic: Do NOT modify Booking.balance_amount. Update Installment atomically.
            const installment = await tx.installment.findUniqueOrThrow({
              where: { id: payment.installment_id },
            });

            if (
              num(payment.amount) >
              round2(num(installment.expected_amount) - num(installment.received_amount))
            ) {
              throw new AppError(
                400,
                'Verification failed: Payment amount exceeds remaining installment balance',
              );
            }

            const newReceivedAmount = round2(
              num(installment.received_amount) + num(payment.amount),
            );
            const newStatus =
              newReceivedAmount >= num(installment.expected_amount)
                ? 'RECEIVED'
                : 'PARTIALLY_RECEIVED';

            const updateResult = await tx.installment.updateMany({
              where: { id: installment.id, received_amount: installment.received_amount },
              data: {
                received_amount: newReceivedAmount,
                status: newStatus,
                received_date: newStatus === 'RECEIVED' ? new Date() : undefined,
              },
            });

            if (updateResult.count === 0) {
              throw new AppError(
                409,
                'Concurrency conflict: Installment was modified by another request',
              );
            }

            // Create audit event
            await tx.auditEvent.create({
              data: {
                actor_id: user.employeeId || 1,
                action: 'INSTALLMENT_COLLECTED',
                entity_type: 'Installment',
                entity_id: installment.id,
                old_value: JSON.stringify({
                  received_amount: installment.received_amount,
                  status: installment.status,
                }),
                new_value: JSON.stringify({
                  received_amount: newReceivedAmount,
                  status: newStatus,
                }),
              },
            });

            // Phase 11 Packet 3H — Installment / Financial Status Sync.
            // Emit INSTALLMENT_STATUS_CHANGED only when the installment's persisted
            // financial state genuinely changed (PENDING → PARTIALLY_RECEIVED /
            // RECEIVED, PARTIALLY_RECEIVED → RECEIVED). OVERDUE is read-derived in
            // the CRM and never persisted, so it is never emitted. OVERDUE is not
            // persisted and a FAILED/REFUNDED verify never touches the installment,
            // so the sole trigger here is a successful collection on an
            // installment-linked payment. Atomic with the payment + installment
            // update — one genuine state change yields exactly one event.
            if (newStatus !== installment.status) {
              await tx.integrationEvent.create({
                data: {
                  event_type: INSTALLMENT_EVENT_TYPE,
                  payload: JSON.stringify({
                    event_type: INSTALLMENT_EVENT_TYPE,
                    company_id: user.companyId || 1,
                    crms_customer_id: payment.booking.customer_id,
                    crms_booking_id: payment.booking.id,
                    installment_id: installment.id,
                    installment_number: installment.installment_number,
                    status: newStatus,
                    expected_amount: installment.expected_amount,
                    received_amount: newReceivedAmount,
                    remaining_amount: Math.max(
                      0,
                      round2(num(installment.expected_amount) - newReceivedAmount),
                    ),
                    changed_at: new Date().toISOString(),
                  }),
                  status: 'CREATED',
                  company_id: user.companyId || 1,
                  crms_booking_id: payment.booking.id,
                  crms_customer_id: payment.booking.customer_id,
                },
              });
            }
          } else {
            // No instalment: take it off the booking balance, never below nothing.
            const after = await tx.booking.update({
              where: { id: payment.booking.id },
              data: { balance_amount: { decrement: payment.amount } },
              select: { balance_amount: true },
            });
            if (num(after.balance_amount) < 0) {
              throw new AppError(
                400,
                `This is more than what is owed on booking ${payment.booking.booking_code}. Mark it failed and record the correct amount.`,
              );
            }
          }
        }

        // Phase 11 Packet 3F — Payment Synchronization. Emit a PAYMENT_STATUS_CHANGED
        // outbox event (delivered by PortalWorker to the Portal) whenever a payment
        // reaches a Portal-relevant terminal state. Atomic with the payment/installment
        // update above: a genuine transition yields exactly one event. A duplicate
        // verifyPayment call is blocked earlier (already-SUCCESS guard) so no second
        // event can be emitted for the same payment.
        if (status === 'SUCCESS' || status === 'REFUNDED') {
          await tx.payment.update({
            where: { id },
            data: { sync_status: 'PENDING_SYNC' },
          });

          await tx.integrationEvent.create({
            data: {
              event_type: PAYMENT_EVENT_TYPE,
              payload: JSON.stringify({
                event_type: PAYMENT_EVENT_TYPE,
                company_id: user.companyId,
                crms_customer_id: payment.booking.customer_id,
                crms_booking_id: payment.booking.id,
                payment_id: payment.id,
                payment_code: payment.payment_code,
                installment_id: payment.installment_id ?? null,
                amount: payment.amount,
                status,
                payment_date: payment.payment_date.toISOString(),
                reference_number: payment.reference_number ?? null,
              }),
              status: 'CREATED',
              company_id: user.companyId || 1,
              crms_booking_id: payment.booking.id,
              crms_customer_id: payment.booking.customer_id,
            },
          });

          await tx.auditEvent.create({
            data: {
              actor_id: user.employeeId || 1,
              action: 'PAYMENT_SYNC_INITIATED',
              entity_type: 'Payment',
              entity_id: payment.id,
              old_value: 'LOCAL',
              new_value: 'PENDING_SYNC',
            },
          });

          // Packet 3E CustomerNotification for a genuine confirmed-payment transition.
          // Same transaction; content is LOW sensitivity only.
          if (status === 'SUCCESS') {
            await NotificationService.createCustomerNotificationTx(tx, {
              company_id: user.companyId || 1,
              customer_id: payment.booking.customer_id,
              booking_id: payment.booking.id,
              type: 'PAYMENT_STATUS_UPDATED',
              title: 'Payment Confirmed',
              message: `Your payment of ${payment.amount} for booking ${payment.booking.booking_code} is confirmed.`,
            });
          }
        }

        return updatedPayment;
      },
    );

    if (status === 'SUCCESS') {
      // §7: receipt generation has moved to the customer portal (the document
      // module was removed from CRM). No-op here — the portal owns agreement/receipt docs.
      logger.info('Payment ' + id + ' succeeded; receipt generation is portal-owned (§7).');
    }

    // Tell the person who recorded the payment, and the booking's owner, what
    // Finance decided (nobody was told before, 2026-11-15).
    try {
      const people = new Set<number>(
        [payment.recorded_by_id, payment.booking.assigned_employee_id].filter(
          (x): x is number => !!x && x !== user.employeeId,
        ),
      );
      const WORD: Record<string, string> = {
        SUCCESS: 'verified',
        FAILED: 'marked failed',
        REFUNDED: 'refunded',
      };
      if (people.size && WORD[status]) {
        const note = extra.note?.trim();
        await notifyEmployee([...people], {
          type: `PAYMENT_${status}`,
          title: `Payment ${WORD[status]}`,
          message: `${inr(payment.amount)} on booking ${payment.booking.booking_code} was ${WORD[status]} by Finance.${note ? ` Note: ${note}` : ''}`,
          link: `/bookings/${payment.booking.id}`,
          entity_type: 'PAYMENT',
          entity_id: id,
        });
      }
    } catch (e) {
      logger.warn('Payment notification failed: ' + (e as Error).message);
    }

    return result;
  }
}
