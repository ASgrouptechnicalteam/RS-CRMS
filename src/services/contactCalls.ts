import { prisma } from '../lib/prisma';

// Calls to a person's own contacts count exactly like lead calls: daily report,
// Team Today, check-out summary, targets and points (owner, 2026-12-08).

type Who = number | { in: number[] };

export const contactCallsWhere = (who: Who, start?: Date, end?: Date) => ({
  employee_id: who,
  ...(start || end ? { called_at: { gte: start, lt: end } } : {}),
});

export const contactCallCount = (who: Who, start?: Date, end?: Date) =>
  prisma.contactCall.count({ where: contactCallsWhere(who, start, end) });

/** A "new" call is the first call ever made to that contact; every other one is a follow-up. */
export async function splitContactCalls(employeeId: number, start: Date, end: Date) {
  const calls = await prisma.contactCall.findMany({
    where: contactCallsWhere(employeeId, start, end),
    select: { id: true, contact_id: true },
  });
  if (!calls.length) return { total: 0, fresh: 0 };
  const firsts = await prisma.contactCall.groupBy({
    by: ['contact_id'],
    where: { contact_id: { in: [...new Set(calls.map((c) => c.contact_id))] } },
    _min: { id: true },
  });
  const first = new Set(firsts.map((f) => f._min.id));
  return { total: calls.length, fresh: calls.filter((c) => first.has(c.id)).length };
}
