import { z } from 'zod';

export const CompanySchema = z.object({
  id: z.number().int(),
  name: z.string().min(2),
  code: z.string(),
  property_type_group: z.enum(['RADHA_REAL_HOMES', 'SONTHILLU']),
});

export type Company = z.infer<typeof CompanySchema>;

// Bump this number whenever hardcoded permissions change. This will force all existing users to re-login.
export const PERMISSIONS_VERSION = 1;

// Roles
export const Roles = {
  MD: 'Managing director',
  ADMIN: 'Admin (Technical)',
  MARKETING_DIRECTOR: 'marketing director',
  PROJECT_MANAGER: 'project managers',
  DIGITAL_LEAD_OPERATOR: 'Digital lead operator',
  TELECALLER: 'telecallers',
  DIGITAL_MARKETING_HEAD: 'Digital Marketing head(manager)',
  HR_MANAGER: 'HR',
  FINANCE: 'accountant',
  AGENT: 'Agent',
  DIGITAL_MARKETING_EXECUTIVE: 'digital marketing executive',
  SALES_MANAGER: 'Sales manager',
  CHANNEL_PARTNER_MANAGER: 'Channel partner manager',
  // External channel partner (item 5, 2026-11-15): an employee row so visits,
  // drafts and kiosk badges can point at them, but no staff permissions and
  // their own sign-in (routes/cp.ts). Presence-only at the kiosk.
  CHANNEL_PARTNER_EXTERNAL: 'Channel partner (external)',
  STAFF: 'Staff',
  INVENTORY_EXECUTIVE: 'Inventory Executive',
  DATA_ENTRY_OPERATOR: 'Data Entry Operator',
  // Admin's access, but marks attendance and sends daily reports like any
  // employee (2026-11-02). See withRoleAliases.
  TECHNICAL_MANAGER: 'Technical Manager',
} as const;

/**
 * A Technical Manager signs in with Admin's access: Admin is added to the
 * roles in their token, so every Admin check lets them through. Their own
 * role stays Technical Manager in the database, which keeps them a normal
 * employee for attendance and daily reports (check Roles.TECHNICAL_MANAGER
 * wherever Admin is exempted from those).
 */
export const withRoleAliases = (roles: string[]): string[] =>
  roles.includes(Roles.TECHNICAL_MANAGER) && !roles.includes(Roles.ADMIN)
    ? [Roles.ADMIN, ...roles]
    : roles;

export type RoleName = (typeof Roles)[keyof typeof Roles];

// Permanent 2-Letter Department Codes for Employee IDs: RRH-{DEPT_2DIGIT}-{NUMBER_3DIGIT}
// Employee IDs remain static and permanent for life even when promoted!
export const DepartmentCodes: Record<string, string> = {
  [Roles.MD]: 'EX',
  [Roles.ADMIN]: 'EX',
  [Roles.HR_MANAGER]: 'HR',
  [Roles.TELECALLER]: 'SL',
  [Roles.AGENT]: 'SL',
  [Roles.PROJECT_MANAGER]: 'OP',
  [Roles.DIGITAL_MARKETING_EXECUTIVE]: 'MK',
  [Roles.DIGITAL_MARKETING_HEAD]: 'MK',
  [Roles.DIGITAL_LEAD_OPERATOR]: 'MK',
  [Roles.FINANCE]: 'FN',
  [Roles.MARKETING_DIRECTOR]: 'MK',
  [Roles.SALES_MANAGER]: 'SL',
  [Roles.CHANNEL_PARTNER_MANAGER]: 'CP',
  [Roles.CHANNEL_PARTNER_EXTERNAL]: 'CP',
  [Roles.STAFF]: 'ST',
  [Roles.INVENTORY_EXECUTIVE]: 'OP',
  [Roles.DATA_ENTRY_OPERATOR]: 'OP',
  [Roles.TECHNICAL_MANAGER]: 'IT',
};

// Canonical Permissions Model (Phase 1 - Stage 2 Blueprint Section 7)
export const Permissions = {
  EMPLOYEES_CREATE: 'employees.create',
  EMPLOYEES_READ: 'employees.read',
  EMPLOYEES_UPDATE: 'employees.update',
  EMPLOYEES_DELETE: 'employees.delete',
  EMPLOYEES_VIEW_SENSITIVE: 'employees.view_sensitive',
  EMPLOYEES_MANAGE_DEFAULT_ALL: 'employees.manage_default:all',
  EMPLOYEES_RESET_PASSWORD: 'employees.reset_password',

  LEADS_CREATE: 'leads.create',
  LEADS_READ: 'leads.read',
  LEADS_UPDATE: 'leads.update',
  LEADS_DELETE: 'leads.delete',
  LEADS_ASSIGN: 'leads.assign',
  LEADS_BULK_UPLOAD: 'leads.bulk_upload',
  LEADS_DISTRIBUTION_MONITOR: 'leads.distribution_monitor',
  // Per-telecaller lead report on the Leads page (MD, Admin, HR).
  LEADS_TELECALLER_REPORT: 'leads.telecaller_report',
  LEADS_WHATSAPP_PROPOSAL: 'leads.whatsapp_proposal',

  CUSTOMERS_CREATE: 'customers.create',
  CUSTOMERS_READ: 'customers.read',
  CUSTOMERS_UPDATE: 'customers.update',
  CUSTOMERS_DELETE: 'customers.delete',
  CUSTOMERS_CONVERT: 'customers.convert',
  CUSTOMERS_KYC_WRITE: 'customers.kyc_write',

  PROPERTIES_CREATE: 'properties.create',
  PROPERTIES_READ: 'properties.read',
  PROPERTIES_UPDATE: 'properties.update',
  PROPERTIES_DELETE: 'properties.delete',
  PROPERTIES_VERIFY: 'properties.verify',
  PROPERTIES_DM_POLISH: 'properties.dm_polish',
  PROPERTIES_MD_APPROVE: 'properties.md_approve',

  SITE_VISITS_CREATE: 'site_visits.create',
  SITE_VISITS_READ: 'site_visits.read',
  SITE_VISITS_VERIFY: 'site_visits.verify',
  SITE_VISITS_ASSIGN_AGENT: 'site_visits.assign_agent',
  SITE_VISITS_ACCEPT: 'site_visits.accept',
  SITE_VISITS_COMPLETE: 'site_visits.complete',

  DEMOS_CREATE: 'demos.create',
  DEMOS_READ: 'demos.read',
  DEMOS_ASSIGN_AGENT: 'demos.assign_agent',
  DEMOS_ACCEPT: 'demos.accept',
  DEMOS_COMPLETE: 'demos.complete',

  PROJECTS_CREATE: 'projects.create',
  PROJECTS_READ: 'projects.read',
  PROJECTS_UPDATE: 'projects.update',
  PROJECTS_DELETE: 'projects.delete',
  PROJECTS_SUBMIT_VERIFY: 'projects.submit_verify', // PM submits project for DM polish
  PROJECTS_DM_POLISH: 'projects.dm_polish', // DM polishes content or verifies as-is, forwards to MD
  PROJECTS_VERIFY: 'projects.verify', // MD approves/rejects (final step)

  BOOKINGS_CREATE: 'bookings.create',
  BOOKINGS_READ: 'bookings.read',
  BOOKINGS_UPDATE: 'bookings.update',
  BOOKINGS_CANCEL: 'bookings.cancel',
  BOOKINGS_CONFIRM: 'bookings.confirm',
  BOOKINGS_FORM_SUBMIT: 'bookings.form_submit', // Digital Lead Operator fills & submits the initiation form
  BOOKINGS_MD_APPROVE: 'bookings.md_approve', // MD-only: approve or reject submitted booking forms
  BOOKINGS_LEGACY_CREATE: 'bookings.legacy_create', // Create backdated legacy/old bookings

  PAYMENTS_CREATE: 'payments.create',
  PAYMENTS_READ: 'payments.read',
  PAYMENTS_UPDATE: 'payments.update',
  PAYMENTS_CANCEL: 'payments.cancel',

  TASKS_CREATE: 'tasks.create',
  TASKS_READ: 'tasks.read',
  TASKS_UPDATE: 'tasks.update',
  TASKS_ASSIGN: 'tasks.assign',

  ATTENDANCE_READ_OWN: 'attendance.read_own',
  ATTENDANCE_SCAN: 'attendance.scan',
  ATTENDANCE_LATE_PROPOSAL: 'attendance.late_proposal',
  ATTENDANCE_LEAVE_PROPOSAL: 'attendance.leave_proposal',
  ATTENDANCE_PROPOSALS_QUEUE: 'attendance.proposals_queue',
  ATTENDANCE_LIVE_MONITOR: 'attendance.live_monitor',
  ATTENDANCE_MANAGE: 'attendance.manage', // Create/edit/delete attendance records directly — the kiosk-is-down fallback

  REPORTS_CREATE: 'reports.create',
  REPORTS_READ_OWN: 'reports.read_own',
  REPORTS_READ_TEAM: 'reports.read_team',
  REPORTS_TARGETS_CONFIGURE: 'reports.targets.configure',

  EXPENSES_CREATE: 'expenses.create',
  EXPENSES_READ_OWN: 'expenses.read_own',
  EXPENSES_REVIEW: 'expenses.review',
  EXPENSES_MD_APPROVE: 'expenses.md_approve',
  EXPENSES_MARK_REFUNDED: 'expenses.mark_refunded',

  PERFORMANCE_READ_OWN: 'performance.read_own',
  PERFORMANCE_READ_TEAM: 'performance.read_team',
  PERFORMANCE_HISTORY: 'performance.history',

  ADMIN_SYSTEM_METRICS: 'admin.system_metrics',
  ADMIN_AUDIT_LOGS: 'admin.audit_logs',
  ADMIN_SECURITY_ALERTS: 'admin.security_alerts',
  ADMIN_EMERGENCY_LOCKDOWN: 'admin.emergency_lockdown',
  MESSAGE_TEMPLATES_MANAGE: 'message_templates.manage', // §5 admin template editor

  PUBLIC_PROPERTIES_READ: 'public.properties.read',
  PUBLIC_LEADS_CREATE: 'public.leads.create',

  AI_SEARCH: 'ai.search',

  DOCUMENTS_CREATE: 'documents.create',
  DOCUMENTS_READ: 'documents.read',
  DOCUMENTS_VERIFY: 'documents.verify',
  DOCUMENTS_DELETE: 'documents.delete',
  COMPLAINTS_CREATE: 'complaints.create',
  COMPLAINTS_READ: 'complaints.read',
  COMPLAINTS_UPDATE: 'complaints.update',
  COMPLAINTS_ASSIGN: 'complaints.assign',
  COMPLAINTS_RESOLVE: 'complaints.resolve',
  COMPLAINTS_CLOSE: 'complaints.close',

  // DraftSubmission module: rough property/project drafts handed to the digital team.
  DRAFTS_SUBMIT: 'drafts.submit', // submit a draft; sees only own drafts
  DRAFTS_REVIEW: 'drafts.review', // digital team: pick up, ask for info, link the real record
  // Petty cash and the monthly budget (item 4, 2026-11-15). Routes also check
  // the role: only the accountant manages and submits, only the MD approves.
  PETTY_CASH_MANAGE: 'petty_cash.manage',
  PETTY_CASH_READ: 'petty_cash.read',
  BUDGETS_SUBMIT: 'budgets.submit',
  BUDGETS_APPROVE: 'budgets.approve',
  // Asset management (2026-11-16): HR manages, the accountant views and exports.
  ASSETS_MANAGE: 'assets.manage',
  ASSETS_READ: 'assets.read',
} as const;

export type Permission = (typeof Permissions)[keyof typeof Permissions];

export const ALL_PERMISSIONS = Object.values(Permissions);

// Role -> Permission Matrix (Phase 1 - Stage 2 Blueprint Section 8)
export const RolePermissionsMatrix: Record<RoleName, string[]> = {
  // MD gets every permission except deleting projects/properties, which is for
  // Admin and Technical Manager only (owner, 2026-11-04).
  [Roles.MD]: ALL_PERMISSIONS.filter(
    (p) => p !== Permissions.PROJECTS_DELETE && p !== Permissions.PROPERTIES_DELETE,
  ),

  [Roles.ADMIN]: ALL_PERMISSIONS, // Admin is a second fully-privileged account alongside MD (2026-09-07 -- previously a curated list that excluded EMPLOYEES_VIEW_SENSITIVE and all LEADS_* permissions, which blocked real Admin usage; product decision was to match MD instead of narrowing the gaps one by one).

  [Roles.TECHNICAL_MANAGER]: ALL_PERMISSIONS, // same access as Admin

  [Roles.HR_MANAGER]: [
    Permissions.ASSETS_MANAGE,
    Permissions.ASSETS_READ,
    Permissions.LEADS_TELECALLER_REPORT,
    Permissions.PROJECTS_READ,
    Permissions.PROPERTIES_READ,
    Permissions.EMPLOYEES_CREATE,
    Permissions.EMPLOYEES_READ,
    Permissions.EMPLOYEES_UPDATE,
    Permissions.EMPLOYEES_RESET_PASSWORD,
    Permissions.EMPLOYEES_VIEW_SENSITIVE,
    Permissions.ATTENDANCE_PROPOSALS_QUEUE,
    Permissions.ATTENDANCE_LIVE_MONITOR,
    // ATTENDANCE_MANAGE deliberately excluded (2026-09-15): direct
    // create/edit/delete of attendance records is MD/Admin-only now, per
    // product decision — HR still gets the read-only live monitor and the
    // proposals queue above.
    Permissions.TASKS_CREATE,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.TASKS_ASSIGN,
    Permissions.REPORTS_READ_TEAM,
    Permissions.PERFORMANCE_READ_TEAM,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    Permissions.CUSTOMERS_KYC_WRITE,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    // Complaints: everyone can file one (2026-09-23 product decision), but
    // only MD/Admin/HR can see the queue — see COMPLAINTS_READ below.
    Permissions.COMPLAINTS_CREATE,
    Permissions.COMPLAINTS_READ,
    Permissions.COMPLAINTS_UPDATE,
    Permissions.COMPLAINTS_ASSIGN,
    Permissions.COMPLAINTS_RESOLVE,
    Permissions.COMPLAINTS_CLOSE,
  ],

  [Roles.FINANCE]: [
    Permissions.ASSETS_READ,
    Permissions.PETTY_CASH_MANAGE,
    Permissions.PETTY_CASH_READ,
    Permissions.BUDGETS_SUBMIT,
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.LEADS_UPDATE,
    Permissions.PROJECTS_READ,
    Permissions.PROPERTIES_READ,
    Permissions.EXPENSES_REVIEW,
    Permissions.EXPENSES_MARK_REFUNDED,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.EMPLOYEES_VIEW_SENSITIVE, // Finance receives authorized sensitive fields
    Permissions.BOOKINGS_READ,
    Permissions.BOOKINGS_UPDATE,
    Permissions.PAYMENTS_CREATE,
    Permissions.PAYMENTS_READ,
    Permissions.PAYMENTS_UPDATE,
    Permissions.PAYMENTS_CANCEL,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    Permissions.DOCUMENTS_VERIFY,
    Permissions.CUSTOMERS_KYC_WRITE,
    // Everyone can file a complaint; viewing the queue is MD/Admin/HR-only
    // (2026-09-23 product decision) — Finance previously had COMPLAINTS_READ,
    // now scoped down to create-only like every other non-management role.
    Permissions.COMPLAINTS_CREATE,
    // Phase-19 audit #4: Finance now sees a "My Active Leads" count on its
    // dashboard, scoped in the query layer to leads assigned to that employee.
    Permissions.LEADS_READ,
  ],

  [Roles.MARKETING_DIRECTOR]: [
    Permissions.PROJECTS_READ,
    Permissions.TASKS_CREATE,
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.LEADS_DELETE,
    Permissions.LEADS_ASSIGN,
    Permissions.LEADS_BULK_UPLOAD,
    Permissions.CUSTOMERS_CREATE,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.CUSTOMERS_DELETE,
    Permissions.CUSTOMERS_CONVERT,
    // EMPLOYEES_READ is required so this role can see the employee list when
    // assigning a property to a Digital Marketing Executive for DM Polish
    // (PropertyManagement.tsx's "Assign to Digital Marketing Executive"
    // dropdown queries GET /employees, which 403s without this).
    Permissions.EMPLOYEES_READ,
    // PROPERTIES_READ is required alongside DM_POLISH/MD_APPROVE, not just the
    // two action permissions — there is no single-property fetch endpoint in
    // this codebase (routes/properties/crud.ts has GET '/' only), so without
    // it GET /properties itself 403s and this role can never even see the
    // list to find a property needing polish or approval. Found via the
    // Phase 5.3 manual QA pass.
    Permissions.PROPERTIES_READ,
    Permissions.PROPERTIES_DM_POLISH,
    Permissions.PROPERTIES_MD_APPROVE, // Per Section 8 participation
    Permissions.SITE_VISITS_READ,
    Permissions.REPORTS_TARGETS_CONFIGURE,
    Permissions.REPORTS_READ_TEAM,
    Permissions.PERFORMANCE_READ_TEAM,
    Permissions.BOOKINGS_READ,
    Permissions.PAYMENTS_READ,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.COMPLAINTS_CREATE,
  ],

  [Roles.PROJECT_MANAGER]: [
    // Hands rough drafts to the digital team (DraftSubmission module).
    Permissions.DRAFTS_SUBMIT,
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.LEADS_UPDATE,
    Permissions.PROJECTS_CREATE,
    Permissions.PROJECTS_READ,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROJECTS_SUBMIT_VERIFY,
    Permissions.PROPERTIES_CREATE,
    Permissions.PROPERTIES_VERIFY,
    Permissions.PROPERTIES_READ,
    Permissions.PROPERTIES_UPDATE,
    Permissions.SITE_VISITS_READ,
    Permissions.SITE_VISITS_VERIFY,
    Permissions.SITE_VISITS_ASSIGN_AGENT,
    Permissions.SITE_VISITS_ACCEPT,
    Permissions.SITE_VISITS_COMPLETE, // PMs run their own visits (start / record feedback)
    Permissions.DEMOS_READ,
    Permissions.DEMOS_ASSIGN_AGENT,
    Permissions.DEMOS_ACCEPT,
    Permissions.DEMOS_COMPLETE,
    Permissions.TASKS_CREATE,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.TASKS_ASSIGN,
    Permissions.LEADS_READ,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.REPORTS_READ_OWN,
    // PM is in TaskManager.tsx's canViewTeam role array, which fetches
    // GET /tasks/all-team-tasks (requires REPORTS_READ_TEAM) — without this
    // the "Team Tasks" tab silently stays empty for every PM.
    Permissions.REPORTS_READ_TEAM,
    Permissions.BOOKINGS_READ,
    Permissions.PAYMENTS_READ,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    // Everyone can file a complaint; viewing/working the queue is now
    // MD/Admin/HR-only (2026-09-23 product decision) — PM previously had
    // the full read/assign/resolve/close set, scoped down to create-only.
    Permissions.COMPLAINTS_CREATE,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    // Without this, GET /employees 403s, which empties three unrelated
    // dropdowns PM actually uses: PropertyManagement.tsx's "Assign to PM"
    // list, PMBlindApprovalQueue.tsx's "Route" (reassign) list, and
    // TaskManager.tsx's New Task assignee list.
    Permissions.EMPLOYEES_READ,
  ],

  [Roles.DIGITAL_LEAD_OPERATOR]: [
    Permissions.PROJECTS_READ,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROPERTIES_READ,
    Permissions.PROPERTIES_UPDATE,
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.LEADS_ASSIGN,
    Permissions.LEADS_BULK_UPLOAD,
    Permissions.LEADS_DISTRIBUTION_MONITOR,
    Permissions.CUSTOMERS_CREATE,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.CUSTOMERS_DELETE,
    Permissions.CUSTOMERS_CONVERT,
    Permissions.SITE_VISITS_CREATE,
    Permissions.SITE_VISITS_VERIFY,
    Permissions.REPORTS_TARGETS_CONFIGURE,
    Permissions.BOOKINGS_CREATE,
    Permissions.BOOKINGS_READ,
    Permissions.BOOKINGS_UPDATE,
    Permissions.BOOKINGS_FORM_SUBMIT,
    Permissions.BOOKINGS_LEGACY_CREATE,
    Permissions.PAYMENTS_CREATE,
    Permissions.PAYMENTS_READ,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    // Everyone can file a complaint; viewing the queue is MD/Admin/HR-only
    // (2026-09-23 product decision) — this role previously had READ/UPDATE.
    Permissions.COMPLAINTS_CREATE,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.EMPLOYEES_READ,
    // TaskManager.tsx's canCreateTask role array already includes this role
    // (they see and can fill out the New Task form), but POST /tasks
    // requires TASKS_CREATE, which was never actually granted here — every
    // submission 403'd.
    Permissions.TASKS_CREATE,
  ],

  [Roles.TELECALLER]: [
    Permissions.PROPERTIES_READ,
    Permissions.PROJECTS_READ,
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    // Telecallers upload their own lists (owner, 2026-12-07).
    Permissions.LEADS_BULK_UPLOAD,
    Permissions.LEADS_WHATSAPP_PROPOSAL,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.CUSTOMERS_CONVERT,
    Permissions.SITE_VISITS_CREATE,
    Permissions.SITE_VISITS_READ,
    // Telecaller needs VERIFY to act on visits AFTER a PM accepts:
    // reconfirm-customer, reschedule, confirm, hold, initiate-cancel all gate
    // on this permission. Without it every post-acceptance button 403s.
    // canVerify() in SiteVisitPolicy only checks company_id isolation — it
    // does NOT restrict to any ownership subset — so this is safe to grant
    // to all Telecallers. canList() already filters by telecaller_id, so
    // they can only see (and act on) their own visits anyway.
    Permissions.SITE_VISITS_VERIFY,
    // TelecallerDashboard.tsx fetches GET /demos unconditionally to populate
    // a per-lead "N Demo(s)" badge — without this it 403'd silently and the
    // badge never rendered even when a telecaller's own lead had one.
    Permissions.DEMOS_READ,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.ATTENDANCE_LATE_PROPOSAL,
    Permissions.ATTENDANCE_LEAVE_PROPOSAL,
    Permissions.REPORTS_CREATE,
    Permissions.REPORTS_READ_OWN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.BOOKINGS_READ,
    Permissions.PAYMENTS_READ,
    Permissions.DOCUMENTS_READ,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.COMPLAINTS_CREATE,
  ],

  [Roles.DIGITAL_MARKETING_HEAD]: [
    // Reviews drafts and builds the real record from them (DraftSubmission;
    // create/update come from item 3 above).
    Permissions.DRAFTS_REVIEW,
    Permissions.PROJECTS_READ,
    // Item 3 (2026-11-15): the digital team adds projects and properties.
    // Edits follow ProjectPolicy / PropertyPolicy.canUpdate (an Executive only
    // until the MD approves; the Head stays unlocked, audited).
    Permissions.PROJECTS_CREATE,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROPERTIES_CREATE,
    Permissions.PROPERTIES_UPDATE,
    Permissions.PROJECTS_DM_POLISH,
    Permissions.PROPERTIES_DM_POLISH,
    Permissions.PROPERTIES_READ,
    Permissions.LEADS_READ,
    Permissions.REPORTS_TARGETS_CONFIGURE,
    Permissions.PERFORMANCE_READ_TEAM,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.EMPLOYEES_READ,
    Permissions.COMPLAINTS_CREATE,
  ],

  [Roles.AGENT]: [
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.LEADS_UPDATE,
    Permissions.PROJECTS_READ,
    Permissions.PROPERTIES_READ,
    Permissions.SITE_VISITS_READ,
    Permissions.SITE_VISITS_ACCEPT,
    Permissions.SITE_VISITS_COMPLETE,
    Permissions.DEMOS_READ,
    Permissions.DEMOS_COMPLETE,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.CUSTOMERS_CONVERT,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.REPORTS_CREATE,
    Permissions.REPORTS_READ_OWN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.BOOKINGS_READ,
    Permissions.PAYMENTS_READ,
    Permissions.DOCUMENTS_READ,
    // Everyone can file a complaint; viewing/working the queue is now
    // MD/Admin/HR-only (2026-09-23 product decision) — Agent previously had
    // the full read/assign/resolve/close set, scoped down to create-only.
    Permissions.COMPLAINTS_CREATE,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    // Phase-19 audit #4: Agent now sees a "My Active Leads" count on its
    // dashboard, scoped in the query layer to leads assigned to that employee.
    Permissions.LEADS_READ,
  ],

  [Roles.DIGITAL_MARKETING_EXECUTIVE]: [
    // Reviews drafts and builds the real record from them (DraftSubmission;
    // create/update come from item 3 above).
    Permissions.DRAFTS_REVIEW,
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.PROJECTS_READ,
    // Item 3 (2026-11-15): the digital team adds projects and properties.
    // Edits follow ProjectPolicy / PropertyPolicy.canUpdate (an Executive only
    // until the MD approves; the Head stays unlocked, audited).
    Permissions.PROJECTS_CREATE,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROPERTIES_CREATE,
    Permissions.PROPERTIES_UPDATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    // PROPERTIES_READ is required alongside PROPERTIES_DM_POLISH -- GET
    // /properties 403s without it, which blocks this role from ever seeing
    // the properties assigned to them for content polish (found while
    // verifying the new dedicated DM Executive dashboard, Phase-19 #8/#11).
    Permissions.PROPERTIES_READ,
    Permissions.SITE_VISITS_READ,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.REPORTS_CREATE,
    Permissions.REPORTS_READ_OWN,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.PROPERTIES_DM_POLISH,
    Permissions.PROJECTS_DM_POLISH,
    Permissions.EMPLOYEES_READ,
    Permissions.COMPLAINTS_CREATE,
  ],

  [Roles.SALES_MANAGER]: [
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.PROJECTS_READ,
    Permissions.PROPERTIES_READ,
    Permissions.TASKS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.LEADS_ASSIGN,
    Permissions.LEADS_DISTRIBUTION_MONITOR,
    Permissions.LEADS_WHATSAPP_PROPOSAL,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.SITE_VISITS_READ,
    Permissions.SITE_VISITS_ASSIGN_AGENT,
    Permissions.SITE_VISITS_ACCEPT,
    Permissions.SITE_VISITS_COMPLETE, // they finish the visits they take (2026-11-27)
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.TASKS_ASSIGN,
    Permissions.REPORTS_READ_TEAM,
    Permissions.REPORTS_TARGETS_CONFIGURE,
    Permissions.PERFORMANCE_READ_TEAM,
    Permissions.BOOKINGS_READ,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    // Sales Manager has TASKS_CREATE/TASKS_ASSIGN, but TaskManager.tsx's New
    // Task assignee dropdown is populated from GET /md/employees, which
    // needs EMPLOYEES_READ — without it the dropdown was always empty, so
    // there was no one to actually assign a created task to.
    Permissions.EMPLOYEES_READ,
    Permissions.COMPLAINTS_CREATE,
  ],

  // No staff permissions: every requireAuthz route refuses them, and their
  // token cannot pass authenticateToken at all (utils/cpJwt.ts).
  [Roles.CHANNEL_PARTNER_EXTERNAL]: [],

  [Roles.CHANNEL_PARTNER_MANAGER]: [
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.SITE_VISITS_CREATE,
    Permissions.SITE_VISITS_READ,
    Permissions.SITE_VISITS_COMPLETE,
    Permissions.PROJECTS_READ,
    Permissions.PROPERTIES_READ,
    Permissions.REPORTS_READ_OWN,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.CUSTOMERS_CONVERT,
    // Enters the bookings of associates' customers while the sales portal is not ready.
    Permissions.BOOKINGS_READ,
    Permissions.BOOKINGS_FORM_SUBMIT,
    Permissions.COMPLAINTS_CREATE,
  ],

  // Enters and maintains project/property data on behalf of the (busy)
  // Project Managers. Add + edit only, company-wide: no delete (stays with
  // MD/Admin), no verify, and deliberately NOT PROJECTS_SUBMIT_VERIFY -- the
  // assigned PM reviews what was entered and submits it, so the PM who
  // supplied the data still signs it off. Properties likewise still wait
  // for their assigned PM's on-site verification.
  [Roles.INVENTORY_EXECUTIVE]: [
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.PROJECTS_CREATE,
    Permissions.PROJECTS_READ,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROPERTIES_CREATE,
    Permissions.PROPERTIES_READ,
    Permissions.PROPERTIES_UPDATE,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    // Lets the project wizard list Project Managers to assign.
    Permissions.EMPLOYEES_READ,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.REPORTS_READ_OWN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.ATTENDANCE_LATE_PROPOSAL,
    Permissions.ATTENDANCE_LEAVE_PROPOSAL,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.COMPLAINTS_CREATE,
  ],

  // Data Entry Operator (2026-10-02): enters and maintains projects,
  // properties, leads, customers and booking paperwork company-wide. No
  // deleting, no approvals/verification, no payments or refunds.
  [Roles.DATA_ENTRY_OPERATOR]: [
    Permissions.PROJECTS_CREATE,
    Permissions.PROJECTS_READ,
    Permissions.PROJECTS_UPDATE,
    Permissions.PROPERTIES_CREATE,
    Permissions.PROPERTIES_READ,
    Permissions.PROPERTIES_UPDATE,
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.LEADS_ASSIGN,
    Permissions.LEADS_BULK_UPLOAD,
    Permissions.CUSTOMERS_CREATE,
    Permissions.CUSTOMERS_READ,
    Permissions.CUSTOMERS_UPDATE,
    Permissions.CUSTOMERS_KYC_WRITE,
    Permissions.BOOKINGS_READ,
    Permissions.BOOKINGS_UPDATE,
    Permissions.BOOKINGS_FORM_SUBMIT,
    Permissions.BOOKINGS_LEGACY_CREATE,
    Permissions.DOCUMENTS_CREATE,
    Permissions.DOCUMENTS_READ,
    // Lets the project wizard list Project Managers to assign.
    Permissions.EMPLOYEES_READ,
    Permissions.TASKS_READ,
    Permissions.TASKS_UPDATE,
    Permissions.REPORTS_READ_OWN,
    Permissions.PERFORMANCE_READ_OWN,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.ATTENDANCE_LATE_PROPOSAL,
    Permissions.ATTENDANCE_LEAVE_PROPOSAL,
    Permissions.EXPENSES_CREATE,
    Permissions.EXPENSES_READ_OWN,
    Permissions.COMPLAINTS_CREATE,
  ],

  [Roles.STAFF]: [
    // D10: every role works its own leads (data scope keeps them to their own/team).
    Permissions.LEADS_CREATE,
    Permissions.LEADS_READ,
    Permissions.LEADS_UPDATE,
    Permissions.ATTENDANCE_READ_OWN,
    Permissions.ATTENDANCE_SCAN,
    Permissions.ATTENDANCE_LATE_PROPOSAL,
    Permissions.ATTENDANCE_LEAVE_PROPOSAL,
    Permissions.COMPLAINTS_CREATE,
  ],
};

// Employee Code Regex: e.g. RRH-EX-001 (MD), RRH-EX-002 (Admin), RRH-HR-001 (HR), RRH-SL-001 (Sales/Telecaller), DEV-SM-001
export const EMPLOYEE_CODE_REGEX = /^(RRH|DEV|SON)-[A-Z]{2,5}-\d{3,5}$/;

// Login Request Schema
export const LoginSchema = z.object({
  employee_code: z
    .string()
    .trim()
    .toUpperCase()
    .min(1, 'Employee ID is required')
    .regex(EMPLOYEE_CODE_REGEX, 'Invalid Employee ID format. Expected format: RRH-XX-000'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  // 6-digit authenticator-app code, for accounts with 2-step login on.
  otp: z.string().trim().max(10).optional(),
});

export type LoginInput = z.infer<typeof LoginSchema>;
