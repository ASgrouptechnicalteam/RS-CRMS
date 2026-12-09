import { z } from 'zod';
import { blankAsAbsent } from './zodHelpers';

// ─────────────────────────────────────────────────────────────
// Site Visit Schemas (§2 Site Visit Sub-Workflow)
// ─────────────────────────────────────────────────────────────

// Full §2 SiteVisitBooking.status state list
export const SiteVisitStatus = {
  REQUESTED: 'REQUESTED',
  PENDING_ACCEPTANCE: 'PENDING_ACCEPTANCE',
  REASSIGNED: 'REASSIGNED',
  ESCALATED_TO_MARKETING_DIRECTOR: 'ESCALATED_TO_MARKETING_DIRECTOR',
  ACCEPTED: 'ACCEPTED',
  PENDING_CUSTOMER_RECONFIRMATION: 'PENDING_CUSTOMER_RECONFIRMATION',
  RESCHEDULE_REQUESTED: 'RESCHEDULE_REQUESTED',
  PENDING_PM_RECONFIRMATION: 'PENDING_PM_RECONFIRMATION',
  CONFIRMED: 'CONFIRMED',
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
} as const;
export type SiteVisitStatusType = (typeof SiteVisitStatus)[keyof typeof SiteVisitStatus];

export const SiteVisitOutcome = {
  INTERESTED: 'INTERESTED',
  NOT_INTERESTED: 'NOT_INTERESTED',
} as const;
export type SiteVisitOutcomeType = (typeof SiteVisitOutcome)[keyof typeof SiteVisitOutcome];

export const SiteVisitCreateSchema = z.object({
  lead_id: z.number().int().positive(),
  // §2: all linked items (properties and/or project units) in a single
  // booking must belong to the same project — a project unit always has
  // one (its own), a standalone property may have none.
  property_ids: z.array(z.number().int().positive()).min(1).optional(),
  project_unit_ids: z.array(z.number().int().positive()).min(1).optional(),
  project_id: z.number().int().positive().optional(),
  scheduled_date: z.string().datetime(),
  opportunity_id: z.number().int().positive().optional(),
  pick_up_requested: z.boolean().optional().default(false),
  pick_up_address: z.string().max(500).optional(),
  // Optional "Tell the PM" note: what the customer wants, worries, who is coming.
  customer_brief: z.string().trim().max(500).optional(),
  // The customer goes to the site on their own: nobody is routed or assigned.
  direct: z.boolean().optional(),
  // "Assign PM": a project manager or a channel partner chosen by the booker (not for a direct visit).
  assignee_id: z.number().int().positive().optional(),
  notes: z.string().max(1000).optional(),
});
export type SiteVisitCreateInput = z.infer<typeof SiteVisitCreateSchema>;

// Accept (PM/Agent accepts the routed visit)
export const SiteVisitAcceptSchema = z.object({
  notes: z.string().optional(),
});
export type SiteVisitAcceptInput = z.infer<typeof SiteVisitAcceptSchema>;

// Reassign (open chain during initial acceptance) — reason required
export const SiteVisitReassignSchema = z.object({
  to_employee_id: z.number().int().positive(),
  reason: z.string().min(3, 'Reassignment reason is required'),
});
export type SiteVisitReassignInput = z.infer<typeof SiteVisitReassignSchema>;
// Assign who physically runs an accepted visit: a named PM/Agent, or the
// caller themselves ("I'll do this visit myself").
export const SiteVisitAssignAgentSchema = z
  .object({
    agent_id: z.number().int().positive().optional(),
    self: z.boolean().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.self === true || v.agent_id !== undefined, {
    message: 'Pick an agent, or choose to do the visit yourself',
  });
export type SiteVisitAssignAgentInput = z.infer<typeof SiteVisitAssignAgentSchema>;

// Escalate to Marketing Director (no PM/Agent left to try)
export const SiteVisitEscalateSchema = z.object({
  reason: z.string().min(3, 'Escalation reason is required'),
});
export type SiteVisitEscalateInput = z.infer<typeof SiteVisitEscalateSchema>;

// Reschedule (customer requested a date/property change) or release
export const SiteVisitRescheduleSchema = z.object({
  scheduled_date: blankAsAbsent(z.string().datetime().optional()),
  property_ids: z.array(z.number().int().positive()).min(1).optional(),
  project_unit_ids: z.array(z.number().int().positive()).min(1).optional(),
});
export type SiteVisitRescheduleInput = z.infer<typeof SiteVisitRescheduleSchema>;

// Confirm PM reconfirmation after a reschedule (or release back to open chain)
export const SiteVisitReconfirmSchema = z.object({
  release: z.boolean().optional().default(false),
});
export type SiteVisitReconfirmInput = z.infer<typeof SiteVisitReconfirmSchema>;

// Complete — one outcome row per linked property or project unit
// (outcome_reason required if NOT_INTERESTED). Exactly one of property_id /
// project_unit_id, matching whichever SiteVisitProperty row this outcome is for.
export const SiteVisitOutcomeSchema = z
  .object({
    property_id: z.number().int().positive().optional(),
    project_unit_id: z.number().int().positive().optional(),
    outcome: z.enum(['INTERESTED', 'NOT_INTERESTED']),
    outcome_reason: z.string().optional(),
  })
  .refine((data) => !!data.property_id !== !!data.project_unit_id, {
    message: 'Provide exactly one of property_id or project_unit_id',
  });
export type SiteVisitOutcomeInput = z.infer<typeof SiteVisitOutcomeSchema>;

// What the customer wants after a site visit, and the lead stage that follows.
export const VISIT_NEXT_STEPS = {
  READY_TO_BOOK: { label: 'Ready to book', stage: 'NEGOTIATION' },
  PRICE_TALK: { label: 'Interested, talking about price', stage: 'NEGOTIATION' },
  FAMILY_VISIT: { label: 'Will come again with family', stage: 'NEGOTIATION' },
  NEEDS_TIME: { label: 'Needs time to decide', stage: 'NEGOTIATION' },
  HOME_LOAN: { label: 'Checking home loan', stage: 'NEGOTIATION' },
  DIFFERENT_PRICE: { label: 'Wants a different price range', stage: 'RE_MATCHING' },
  DIFFERENT_LOCATION: { label: 'Wants a different location', stage: 'RE_MATCHING' },
  DIFFERENT_TYPE: { label: 'Wants a different property type or size', stage: 'RE_MATCHING' },
  LAYOUT_VASTU: { label: 'Did not like the facing, vastu or layout', stage: 'RE_MATCHING' },
  COMPARING: { label: 'Comparing with other builders', stage: 'RE_MATCHING' },
  NOT_INTERESTED: { label: 'Not interested at all', stage: 'DROPPED' },
} as const;
export type VisitNextStep = keyof typeof VISIT_NEXT_STEPS;
export type VisitStage = 'NEGOTIATION' | 'RE_MATCHING' | 'DROPPED';
export const VisitNextStepSchema = z
  .enum(Object.keys(VISIT_NEXT_STEPS) as [VisitNextStep, ...VisitNextStep[]])
  .optional();
/** The stage the choice leads to; older screens send no choice, only the rating. */
export const stageAfterVisit = (next: VisitNextStep | undefined, notInterested: boolean) =>
  (next ? VISIT_NEXT_STEPS[next].stage : notInterested ? 'DROPPED' : 'NEGOTIATION') as VisitStage;

export const SiteVisitCompleteSchema = z.object({
  // No .min(1): a visit with no property attached (a valid, real booking
  // state — see SiteVisitCreateSchema's optional property_id) has nothing to
  // record an outcome for, and requiring at least one made every such visit's
  // completion permanently reject with "outcomes: Required" from the real UI,
  // which never collected/sent this field at all until it was wired up.
  outcomes: z.array(SiteVisitOutcomeSchema).default([]),
  feedback_notes: z.string().optional(),
  proof_photo_url: z.string().optional(),
  rating: z.string().optional(),
  next_step: VisitNextStepSchema,
});
export type SiteVisitCompleteInput = z.infer<typeof SiteVisitCompleteSchema>;

export const SiteVisitCancelConfirmSchema = z.object({
  reason: z.string().trim().min(3, 'Say why the visit is cancelled (at least 3 letters)'),
});
export type SiteVisitCancelConfirmInput = z.infer<typeof SiteVisitCancelConfirmSchema>;

// Generic update (used by older/aux endpoints; status is free-form here but
// routed through the §2 workflow engine in the service layer).
export const SiteVisitUpdateSchema = z.object({
  scheduled_date: blankAsAbsent(z.string().datetime().optional()),
  status: z.string().optional(),
  notes: z.string().optional(),
  confirmed: z.boolean().optional(),
  verification_notes: z.string().optional(),
  agent_id: z.number().int().positive().optional(),
  rating: z.string().optional(),
  feedback_notes: z.string().optional(),
  proof_photo_url: z.string().optional(),
});
export type SiteVisitUpdateInput = z.infer<typeof SiteVisitUpdateSchema>;
