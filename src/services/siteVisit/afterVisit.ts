import { VISIT_NEXT_STEPS, VisitNextStep, VisitStage } from '../../shared/siteVisit';

/**
 * The stage moves a lead makes once its visit is done, in workflow order.
 * Empty: it stays where it is. Null: it is not at a stage a visit moves.
 * `chosen` is false for older screens that send no "what happens next": a later
 * visit of a customer already in price talk then leaves the lead alone.
 */
export function stepsAfterVisit(status: string, to: VisitStage, chosen: boolean): string[] | null {
  if (status === 'QUALIFIED' || status === 'DEMO_COMPLETED')
    return ['SITE_VISIT_SCHEDULED', 'SITE_VISIT_COMPLETED', to];
  if (status === 'SITE_VISIT_SCHEDULED') return ['SITE_VISIT_COMPLETED', to];
  if (status === 'SITE_VISIT_COMPLETED') return [to];
  if (status === 'RE_MATCHING') return to === status ? [] : [to];
  if (status === 'NEGOTIATION') return to === status || !chosen ? [] : [to];
  if (status === 'BOOKING_INITIATED' || status === 'BOOKED') return [];
  return null;
}

/** The timeline note for a move to Re-matching: what they want instead, then what was written. */
export const reMatchNote = (next: VisitNextStep | undefined, notes?: string) =>
  `After the site visit: ${next ? VISIT_NEXT_STEPS[next].label : 'looking at other options'}.${notes ? ` ${notes}` : ''}`.slice(
    0,
    900,
  );
