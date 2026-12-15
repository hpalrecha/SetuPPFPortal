// Notification matrix as data — the single source of truth for WHO hears WHAT, WHEN, on WHICH
// channel. Mirrors the shared "Pulse VAS notification matrix" artifact (v2 policy):
//   - EMAIL is the default channel.
//   - WHATSAPP only on major moments (assigned, completed, approved) + the last escalation step.
//   - PUSH (in-app bell today, phone push later) for "your turn" tasks — free.
//   - Minor statuses (acknowledged, reached, in progress) are silent.
// A timed rule (offsetMin > 0) only fires if the entity is STILL in a matching state when it is
// due AND when it is sent — moving on cancels it.

export type Party = 'company' | 'detailer' | 'dealership';
export type Who =
  | 'admin' | 'manager' | 'super_admin' | 'admin_and_super'
  | 'asm' | 'nsm' | 'accounts'   // ASM = only for their dealerships; accounts = billing team
  | 'assigned_detailer' | 'partner_admin'
  | 'sales' | 'showroom_manager' | 'dealership_admin' | 'customer';
// Any channel registered in channels.ts (EMAIL, WHATSAPP, PUSH, SMS built in; more can be added).
export type Channel = string;
export type Anchor =
  | 'status_since'   // when the entity entered its current status (engine-tracked)
  | 'scheduled_at' | 'started_at' | 'completed_at' | 'approved_at' | 'invoice_raised_at';

// Existing Meta-approved templates only (see whatsapp-service.ts). Rules whose WhatsApp has no
// approved template fall back to EMAIL in template mode.
export type WaTemplate = string; // a template name known to channels.ts WA_TEMPLATES

export interface RuleCtx {
  jc: any;          // job card row (null for work-order rules)
  wo: any;          // work order row
  rescheduleCount: number;
}

export interface Rule {
  id: string;
  entity: 'job_card' | 'work_order';
  statuses: string[];                // entity status must be one of these (at enqueue AND at send)
  cond?: CondKey[];                  // extra named conditions (all must hold), re-checked at send
  anchor: Anchor;
  offsetMin: number;                 // minutes after (or before, if negative) the anchor
  party: Party;
  level: 1 | 2 | 3;
  who: Who;
  channels: Channel[];
  event: string;                     // eventType written to notification_logs
  title: string;                     // {placeholders}: jobId vehicle when partner showroom customer service
  body: string;
  wa?: WaTemplate;
  media?: Media;                     // optional attachment (image / document / video) — text-only for now
  graceMin?: number;                 // skip if found this late (default 360) — prevents back-fill blasts
  enabled?: boolean;                 // false = rule switched off (default true)
}

// Rich message part. Channels that cannot carry media send the URL as a link instead.
export interface Media { kind: 'image' | 'document' | 'video'; url: string; caption?: string; filename?: string }

// Named conditions, so rules stay plain JSON (storable in notify_rules, editable from the web/app).
export const CONDITIONS = {
  no_partner: (c: RuleCtx) => !c.wo?.assignedPartnerId,
  not_started: (c: RuleCtx) => !c.jc?.startedAt,
  not_reached: (c: RuleCtx) => !c.jc?.reachedAt,
  reschedule_cap: (c: RuleCtx) => c.rescheduleCount >= 3,
  preinstall_fail: (c: RuleCtx) => c.jc?.preInstallResult === 'FAIL',
  has_installer: (c: RuleCtx) => !!c.jc?.assignedInstallerId,
  is_rework_card: (c: RuleCtx) => !!c.jc?.reworkOfJobCardId,
  is_checkup_card: (c: RuleCtx) => !!c.jc?.checkupOfJobCardId,
} satisfies Record<string, (c: RuleCtx) => boolean>;
export type CondKey = keyof typeof CONDITIONS;

export function condsHold(rule: Rule, c: RuleCtx): boolean {
  return (rule.cond || []).every(k => (CONDITIONS as any)[k]?.(c) ?? false);
}

const H = 60, D = 24 * H;
const DURATION_H = Number(process.env.NOTIFY_JOB_DURATION_H || 6); // expected job length (D)
const SCHED = ['SCHEDULED', 'RESCHEDULED'];
const DONE = ['COMPLETED', 'PENDING_APPROVAL'];

const r = (x: Rule) => x;

// Code defaults. Live rules = these merged with notify_rules rows (see config.ts).
export const DEFAULT_RULES: Rule[] = [
  // ── Work order ────────────────────────────────────────────────────────
  r({ id: 'wo_submitted_unassigned', entity: 'work_order', statuses: ['SUBMITTED'], cond: ['no_partner'],
      anchor: 'status_since', offsetMin: 0, party: 'company', level: 1, who: 'admin', channels: ['PUSH', 'EMAIL'],
      event: 'wo_needs_partner', title: 'Assign a partner — {vehicle}', body: 'Booking {vehicle} at {showroom} has no partner. Please assign one.' }),
  r({ id: 'wo_submitted_unassigned_4h', entity: 'work_order', statuses: ['SUBMITTED'], cond: ['no_partner'],
      anchor: 'status_since', offsetMin: 4 * H, party: 'company', level: 2, who: 'asm', channels: ['EMAIL'],
      event: 'wo_needs_partner_escalation', title: 'Booking unassigned 4h — {vehicle}', body: 'Booking {vehicle} at {showroom} is still without a partner after 4 hours.' }),

  // ── Job card: assigned → accept ──────────────────────────────────────
  r({ id: 'jc_assigned', entity: 'job_card', statuses: ['AWAITING_ACK'], anchor: 'status_since', offsetMin: 0,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['WHATSAPP', 'PUSH'], wa: 'job_card_created',
      event: 'job_card_assigned', title: 'New job — {vehicle}', body: 'New job {jobId}: {vehicle} at {showroom} ({service}). Open the app and Accept: pick team + slot.' }),
  r({ id: 'jc_ack_2h', entity: 'job_card', statuses: ['AWAITING_ACK'], anchor: 'status_since', offsetMin: 2 * H,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['PUSH'],
      event: 'job_card_ack_reminder', title: 'Reminder: accept job — {vehicle}', body: 'Job {jobId} ({vehicle}) is waiting for you to accept.' }),
  r({ id: 'jc_ack_4h', entity: 'job_card', statuses: ['AWAITING_ACK'], anchor: 'status_since', offsetMin: 4 * H,
      party: 'company', level: 1, who: 'admin', channels: ['EMAIL'],
      event: 'job_card_ack_overdue', title: 'Not accepted in 4h — {vehicle}', body: '{partner} has not accepted job {jobId} ({vehicle}) in 4 hours.' }),
  r({ id: 'jc_ack_8h', entity: 'job_card', statuses: ['AWAITING_ACK'], anchor: 'status_since', offsetMin: 8 * H,
      party: 'company', level: 3, who: 'super_admin', channels: ['WHATSAPP'],
      event: 'job_card_ack_overdue_final', title: 'Not accepted in 8h — {vehicle}', body: '{partner} has not accepted job {jobId} ({vehicle}) in 8 hours. Reassign partner?' }),

  // ── Scheduled ────────────────────────────────────────────────────────
  r({ id: 'jc_scheduled_detailer', entity: 'job_card', statuses: ['SCHEDULED'], anchor: 'status_since', offsetMin: 0,
      party: 'detailer', level: 1, who: 'assigned_detailer', channels: ['PUSH'],
      event: 'job_card_scheduled', title: 'New job in My jobs — {vehicle}', body: '{vehicle} at {showroom} on {when}.' }),
  r({ id: 'jc_scheduled_sales', entity: 'job_card', statuses: ['SCHEDULED'], anchor: 'status_since', offsetMin: 0,
      party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_card_scheduled', title: 'Team arriving {when} — {vehicle}', body: '{partner} team will arrive for {vehicle} on {when}.' }),
  r({ id: 'jc_pre3h_detailer', entity: 'job_card', statuses: SCHED, cond: ['not_started'], anchor: 'scheduled_at', offsetMin: -3 * H, graceMin: 150,
      party: 'detailer', level: 1, who: 'assigned_detailer', channels: ['PUSH'],
      event: 'job_arrival_check', title: 'Job in 3h — {vehicle}', body: '{vehicle} at {showroom} at {when}.' }),
  r({ id: 'jc_pre3h_sales', entity: 'job_card', statuses: SCHED, cond: ['not_started'], anchor: 'scheduled_at', offsetMin: -3 * H, graceMin: 150,
      party: 'dealership', level: 1, who: 'sales', channels: ['WHATSAPP'], wa: 'job_car_ready_check',
      event: 'job_car_ready_check', title: 'Is the car ready? — {vehicle}', body: 'Team arrives at {when} for {vehicle}. Is the car ready? Reply Ready or Not ready.' }),
  r({ id: 'jc_at_slot', entity: 'job_card', statuses: SCHED, cond: ['not_started'], anchor: 'scheduled_at', offsetMin: 0, graceMin: 120,
      party: 'detailer', level: 1, who: 'assigned_detailer', channels: ['PUSH'],
      event: 'job_at_time_check', title: 'Tap Start job — {vehicle}', body: 'It is time for {vehicle} at {showroom}. Tap Start job when you reach.' }),
  r({ id: 'jc_slot_60m', entity: 'job_card', statuses: SCHED, cond: ['not_started', 'not_reached'], anchor: 'scheduled_at', offsetMin: 60,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['PUSH'],
      event: 'job_not_started', title: 'Team has not started — {vehicle}', body: 'Job {jobId} ({vehicle}) has not started 1h after the slot.' }),
  r({ id: 'jc_slot_2h', entity: 'job_card', statuses: SCHED, cond: ['not_started', 'not_reached'], anchor: 'scheduled_at', offsetMin: 2 * H,
      party: 'company', level: 1, who: 'admin', channels: ['EMAIL'],
      event: 'job_not_started_escalation', title: 'Not started 2h after slot — {vehicle}', body: '{partner} has not started job {jobId} ({vehicle}) 2 hours after the slot ({when}).' }),

  // ── Rescheduled / pre-install fail ───────────────────────────────────
  r({ id: 'jc_resched_detailer', entity: 'job_card', statuses: ['RESCHEDULED'], anchor: 'status_since', offsetMin: 0,
      party: 'detailer', level: 1, who: 'assigned_detailer', channels: ['PUSH'],
      event: 'job_card_rescheduled', title: 'New slot — {vehicle}', body: '{vehicle} moved to {when}.' }),
  r({ id: 'jc_resched_sales', entity: 'job_card', statuses: ['RESCHEDULED'], anchor: 'status_since', offsetMin: 0,
      party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_card_rescheduled', title: 'New slot {when} — {vehicle}', body: 'Job for {vehicle} moved to {when}. Reason: {reason}' }),
  r({ id: 'jc_resched_cap', entity: 'job_card', statuses: ['RESCHEDULED'], cond: ['reschedule_cap'], anchor: 'status_since', offsetMin: 0,
      party: 'company', level: 2, who: 'asm', channels: ['EMAIL'],
      event: 'job_card_reschedule_cap', title: 'Reschedule cap hit — {vehicle}', body: 'Job {jobId} ({vehicle}) has been rescheduled {reschedules} times.' }),
  r({ id: 'jc_preinstall_fail_pa', entity: 'job_card', statuses: [...SCHED, 'REACHED'], cond: ['preinstall_fail', 'not_started'],
      anchor: 'status_since', offsetMin: 0, party: 'detailer', level: 2, who: 'partner_admin', channels: ['PUSH'],
      event: 'job_preinstall_fail', title: 'Car not ready — pick new slot', body: 'Pre-install check failed for {vehicle}. Pick a new slot.' }),
  r({ id: 'jc_preinstall_fail_sales', entity: 'job_card', statuses: [...SCHED, 'REACHED'], cond: ['preinstall_fail', 'not_started'],
      anchor: 'status_since', offsetMin: 0, party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_preinstall_fail', title: 'Car not ready — {vehicle}', body: 'The team found {vehicle} not ready at {showroom}. A new slot will be set.' }),

  // ── In progress (silent) + overdue ───────────────────────────────────
  r({ id: 'jc_overdue_pa', entity: 'job_card', statuses: ['IN_PROGRESS'], anchor: 'started_at', offsetMin: (DURATION_H + 2) * H,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['PUSH'],
      event: 'job_completion_overdue', title: 'Completion overdue — {vehicle}', body: 'Job {jobId} ({vehicle}) is running past its expected time.' }),
  r({ id: 'jc_overdue_admin', entity: 'job_card', statuses: ['IN_PROGRESS'], anchor: 'started_at', offsetMin: (DURATION_H + 4) * H,
      party: 'company', level: 1, who: 'admin', channels: ['EMAIL'],
      event: 'job_completion_overdue', title: 'Completion overdue — {vehicle}', body: 'Job {jobId} ({vehicle}) by {partner} is well past its expected time.' }),
  r({ id: 'jc_parts_admin', entity: 'job_card', statuses: ['PARTS_PENDING'], anchor: 'status_since', offsetMin: 0,
      party: 'company', level: 1, who: 'admin', channels: ['EMAIL'],
      event: 'job_parts_pending', title: 'Supply needed — {vehicle}', body: 'Job {jobId} ({vehicle}) by {partner} is waiting for film or parts.' }),
  r({ id: 'jc_parts_sales', entity: 'job_card', statuses: ['PARTS_PENDING'], anchor: 'status_since', offsetMin: 0,
      party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_parts_pending', title: 'Delay: parts awaited — {vehicle}', body: 'Work on {vehicle} is paused while parts arrive. We will update you.' }),

  // ── Completed → approval ─────────────────────────────────────────────
  r({ id: 'jc_completed_sales', entity: 'job_card', statuses: DONE, anchor: 'completed_at', offsetMin: 0,
      party: 'dealership', level: 1, who: 'sales', channels: ['WHATSAPP'], wa: 'job_card_completed',
      event: 'job_card_completed', title: 'Job done — please approve {vehicle}', body: '{vehicle} is done by {partner}. Please Approve or ask for Rework: {link}' }),
  r({ id: 'jc_completed_customer', entity: 'job_card', statuses: DONE, anchor: 'completed_at', offsetMin: 0,
      // No approved customer-facing "car ready" template yet (job_card_completed asks to approve),
      // so in template mode this falls back to email. Add the template name here once approved.
      party: 'dealership', level: 1, who: 'customer', channels: ['WHATSAPP'],
      event: 'job_card_completed_customer', title: 'Your car is ready — {vehicle}', body: 'Your {vehicle} is done. Any issue within 15 days is reviewed free, then a free checkup.' }),
  r({ id: 'jc_approval_24h', entity: 'job_card', statuses: DONE, anchor: 'completed_at', offsetMin: 24 * H,
      party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_approval_reminder', title: 'Reminder: approve {vehicle}', body: '{vehicle} was finished a day ago and is waiting for your approval: {link}' }),
  r({ id: 'jc_approval_48h', entity: 'job_card', statuses: DONE, anchor: 'completed_at', offsetMin: 48 * H,
      party: 'dealership', level: 2, who: 'showroom_manager', channels: ['EMAIL'],
      event: 'job_approval_overdue', title: 'Approval pending 2 days — {vehicle}', body: '{vehicle} has waited 2 days for approval: {link}' }),
  r({ id: 'jc_approval_72h', entity: 'job_card', statuses: DONE, anchor: 'completed_at', offsetMin: 72 * H,
      party: 'dealership', level: 3, who: 'dealership_admin', channels: ['WHATSAPP'], wa: 'job_card_pending_approval_utility',
      event: 'job_approval_overdue_final', title: 'Approval pending 3 days — {vehicle}', body: '{vehicle} at {showroom} has waited 3 days for approval: {link}' }),
  r({ id: 'jc_approved_pa', entity: 'job_card', statuses: ['APPROVED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING'],
      anchor: 'approved_at', offsetMin: 0, party: 'detailer', level: 2, who: 'partner_admin', channels: ['WHATSAPP'], wa: 'job_card_approved',
      event: 'job_card_approved', title: 'Approved — {vehicle}', body: 'Job {jobId} ({vehicle}) is approved. Payout is queued.' }),
  r({ id: 'jc_approved_accounts', entity: 'job_card', statuses: ['APPROVED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING'],
      anchor: 'approved_at', offsetMin: 0, party: 'company', level: 2, who: 'accounts', channels: ['PUSH', 'EMAIL'],
      event: 'job_card_approved_billing', title: 'Approved, ready for billing — {vehicle}', body: 'Job {jobId} ({vehicle}) at {showroom} is approved and ready for billing: {link}' }),

  // ── Rework ───────────────────────────────────────────────────────────
  r({ id: 'rw_permission_admin', entity: 'job_card', statuses: ['REWORK_PERMISSION_REQUESTED'], anchor: 'status_since', offsetMin: 0,
      party: 'company', level: 1, who: 'admin', channels: ['PUSH', 'EMAIL'],
      event: 'rework_permission', title: 'Permit rework — {vehicle}', body: 'Rework asked for {vehicle}: {reason}. Review parts (FOC or cost): {link}' }),
  r({ id: 'rw_permission_24h', entity: 'job_card', statuses: ['REWORK_PERMISSION_REQUESTED'], anchor: 'status_since', offsetMin: 24 * H,
      party: 'company', level: 3, who: 'super_admin', channels: ['EMAIL'],
      event: 'rework_permission_overdue', title: 'Rework permission waiting 24h — {vehicle}', body: 'Rework for {vehicle} has waited 24h for permission: {link}' }),
  r({ id: 'rw_requested_pa', entity: 'job_card', statuses: ['REWORK_REQUESTED'], anchor: 'status_since', offsetMin: 0,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['PUSH'],
      event: 'job_card_rework', title: 'Accept rework — {vehicle}', body: 'Rework on {vehicle}: {reason}. Pick team + slot.' }),
  r({ id: 'rw_requested_sales', entity: 'job_card', statuses: ['REWORK_REQUESTED'], anchor: 'status_since', offsetMin: 0,
      party: 'dealership', level: 1, who: 'sales', channels: ['EMAIL'],
      event: 'job_card_rework', title: 'Rework approved — {vehicle}', body: 'Rework on {vehicle} is approved. The slot will follow.' }),
  r({ id: 'rw_requested_48h', entity: 'job_card', statuses: ['REWORK_REQUESTED'], anchor: 'status_since', offsetMin: 48 * H,
      party: 'company', level: 1, who: 'admin', channels: ['EMAIL'],
      event: 'rework_not_scheduled', title: 'Rework not scheduled in 48h — {vehicle}', body: '{partner} has not scheduled rework on {vehicle} in 48 hours.' }),
  r({ id: 'ck_detailer', entity: 'job_card', statuses: ['CHECKUP_SCHEDULED'], anchor: 'scheduled_at', offsetMin: -D, graceMin: 12 * H,
      party: 'detailer', level: 1, who: 'assigned_detailer', channels: ['PUSH'],
      event: 'job_checkup_due', title: 'Checkup tomorrow — {vehicle}', body: 'Checkup for {vehicle} at {showroom} on {when}.' }),
  r({ id: 'ck_customer', entity: 'job_card', statuses: ['CHECKUP_SCHEDULED'], anchor: 'scheduled_at', offsetMin: -D, graceMin: 12 * H,
      party: 'dealership', level: 1, who: 'customer', channels: ['WHATSAPP'],
      event: 'job_checkup_due', title: 'Free checkup tomorrow — {vehicle}', body: 'Your free checkup for {vehicle} is on {when} at {showroom}.' }),

  // ── Billing ──────────────────────────────────────────────────────────
  r({ id: 'bl_invoice_sm', entity: 'job_card', statuses: ['PENDING_SALES_INVOICE'], anchor: 'status_since', offsetMin: 0,
      party: 'dealership', level: 2, who: 'showroom_manager', channels: ['EMAIL'],
      event: 'invoice_needed', title: 'Upload sales invoice — {vehicle}', body: 'Please upload the sales invoice for {vehicle}: {link}' }),
  r({ id: 'bl_invoice_7d', entity: 'job_card', statuses: ['PENDING_SALES_INVOICE'], anchor: 'status_since', offsetMin: 7 * D,
      party: 'dealership', level: 3, who: 'dealership_admin', channels: ['EMAIL'],
      event: 'invoice_missing', title: 'Invoice missing 7 days — {vehicle}', body: 'Sales invoice for {vehicle} at {showroom} is missing for 7 days.' }),
  r({ id: 'bl_raised_da', entity: 'job_card', statuses: ['INVOICE_RAISED', 'PAYMENT_PENDING'], anchor: 'invoice_raised_at', offsetMin: 0,
      party: 'dealership', level: 3, who: 'dealership_admin', channels: ['EMAIL'],
      event: 'invoice_raised', title: 'Invoice raised — {vehicle}', body: 'Invoice for {vehicle} ({showroom}) is raised.' }),
  r({ id: 'bl_raised_accounts', entity: 'job_card', statuses: ['INVOICE_RAISED', 'PAYMENT_PENDING'], anchor: 'invoice_raised_at', offsetMin: 0,
      party: 'company', level: 2, who: 'accounts', channels: ['EMAIL'],
      event: 'invoice_raised', title: 'Invoice raised — {vehicle}', body: 'Invoice for {vehicle} ({showroom}) is raised. Track payment: {link}' }),
  r({ id: 'bl_payment_15d', entity: 'job_card', statuses: ['INVOICE_RAISED', 'PAYMENT_PENDING'], anchor: 'invoice_raised_at', offsetMin: 15 * D,
      party: 'dealership', level: 3, who: 'dealership_admin', channels: ['EMAIL'],
      event: 'payment_reminder', title: 'Payment reminder — {vehicle}', body: 'Payment for {vehicle} ({showroom}) is due.' }),
  r({ id: 'bl_payment_30d', entity: 'job_card', statuses: ['INVOICE_RAISED', 'PAYMENT_PENDING'], anchor: 'invoice_raised_at', offsetMin: 30 * D,
      party: 'company', level: 2, who: 'accounts', channels: ['EMAIL'],
      event: 'payment_overdue', title: 'Payment overdue 30 days — {vehicle}', body: 'Payment for {vehicle} ({showroom}) is 30 days overdue.' }),
  r({ id: 'bl_closed_pa', entity: 'job_card', statuses: ['CLOSED'], anchor: 'status_since', offsetMin: 0,
      party: 'detailer', level: 2, who: 'partner_admin', channels: ['EMAIL'],
      event: 'job_closed', title: 'Closed — {vehicle}', body: 'Job {jobId} ({vehicle}) is closed.' }),
];


// Ladder per party: when a level has nobody active, the message climbs to the next one.
export const LADDER: Record<Party, Who[]> = {
  // Company: ASM (their dealerships) → NSM → manager → super admin. Accounts sits outside the
  // ladder; with no accounts user its messages go to admins (see recipients.ts).
  company: ['admin', 'asm', 'nsm', 'manager', 'super_admin'],
  detailer: ['assigned_detailer', 'partner_admin', 'super_admin'],
  dealership: ['sales', 'showroom_manager', 'dealership_admin'],
};
