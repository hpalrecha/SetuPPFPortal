// Notification engine — the one notification module the web app and the VAS mobile app share.
//
// It never changes job cards or work orders. It is triggered two ways and both are idempotent:
//   1. signal(type, id) — the old notification entry points call this right after a transition,
//      so T+0 messages go out within seconds.
//   2. tick() every NOTIFY_TICK_MINUTES — re-reads active entities (catches anything not
//      signalled, fires timed escalations), drains the outbox, sends the daily digest, cleans up.
// Flow per entity: read row → update notify_entity_state (status + since) → for every matching rule
// whose due time has come (and is not too late) → resolve recipients → enqueue (dedup key).
// The drainer claims rows (SKIP LOCKED), re-checks the entity is still in the rule's state,
// delivers with bounded concurrency + timeout, and retries with backoff.
//
// Env: NOTIFY_ENGINE=legacy (rollback to the old senders) · NOTIFY_DRY_RUN=true (decide + log,
// send nothing) · NOTIFY_TICK_MINUTES (5) · NOTIFY_CONCURRENCY (4) · NOTIFY_DIGEST_HOUR (9)
// · NOTIFY_WHATSAPP_MODE=template|text|off · REMINDER_QUIET_START/END (21/8, WhatsApp only)
// · test mode + runtime switches: see config.ts.
import { db } from '../../db';
import { jobCards, workOrders, notifyEntityState } from '@shared/schema';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { storage } from '../../storage';
import { condsHold, type Rule, type RuleCtx } from './rules';
import * as config from './config';
import { Directory, resolve, type Recipient } from './recipients';
import * as outbox from './outbox';
import { deliver, type Contact } from './channels';
import { nightPaused } from '../nightPause';

const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
export const isEnabled = () => (process.env.NOTIFY_ENGINE || 'v2').toLowerCase() !== 'legacy';
const TICK_MIN = num(process.env.NOTIFY_TICK_MINUTES, 5);
const CONCURRENCY = Math.max(1, num(process.env.NOTIFY_CONCURRENCY, 4));
const SEND_TIMEOUT_MS = 30_000;
const DIGEST_HOUR = num(process.env.NOTIFY_DIGEST_HOUR, 9);
const QUIET_START = num(process.env.REMINDER_QUIET_START, 21);
const QUIET_END = num(process.env.REMINDER_QUIET_END, 8);
const DEFAULT_GRACE_MIN = 360;
const CLOCK_SKEW_MS = 120_000;

// Statuses some live rule cares about (re-read every tick). CLOSED is left out: closed cards are
// only read while recently updated (the 2-day window in tick), so history never grows the scan.
const statusesFor = (rules: Rule[], entity: string) =>
  Array.from(new Set(rules.filter(r => r.entity === entity).flatMap(r => r.statuses))).filter(s => s !== 'CLOSED');

// Test mode: only entities of the test OEM(s) are processed.
const inScope = (wo: any, st: config.Settings) => !st.test.oemIds.length || (!!wo && st.test.oemIds.includes(wo.oemId));

function baseUrl(): string {
  if (process.env.PRODUCTION_URL) return process.env.PRODUCTION_URL;
  if (process.env.REPLIT_DEV_DOMAIN) return `https://${process.env.REPLIT_DEV_DOMAIN}`;
  return process.env.FRONTEND_URL || 'http://localhost:5000';
}

function quietUntil(now = new Date()): Date | null {
  const h = now.getHours();
  const quiet = QUIET_START > QUIET_END ? (h >= QUIET_START || h < QUIET_END) : (h >= QUIET_START && h < QUIET_END);
  if (!quiet) return null;
  const t = new Date(now);
  if (h >= QUIET_START) t.setDate(t.getDate() + 1);
  t.setHours(QUIET_END, 0, 0, 0);
  return t;
}

const fill = (s: string, v: Record<string, any>) => s.replace(/\{(\w+)\}/g, (_m, k) => (v[k] != null && v[k] !== '' ? String(v[k]) : '—'));
const fmtWhen = (d?: Date | string | null) =>
  d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';

// Per-run lookup cache for names (partner, showroom, model, service). Lives for one run only.
class Names {
  private m = new Map<string, Promise<any>>();
  get(kind: 'partner' | 'showroom' | 'model' | 'service', id?: string | null): Promise<any> {
    if (!id) return Promise.resolve(null);
    const k = `${kind}:${id}`;
    if (!this.m.has(k)) {
      const p = (kind === 'partner' ? storage.getPartner(id) : kind === 'showroom' ? storage.getShowroom(id)
        : kind === 'model' ? storage.getVehicleModel(id) : storage.getService(id)).catch(() => null);
      this.m.set(k, p);
    }
    return this.m.get(k)!;
  }
}

interface Run { dir: Directory; names: Names; now: Date; rules: Rule[]; settings: config.Settings; states?: Map<string, { status: string; since: Date }> }
async function newRun(): Promise<Run> {
  const settings = await config.settings();
  return { dir: await Directory.load(settings.test.oemIds), names: new Names(), now: new Date(), rules: await config.activeRules(), settings };
}

function rescheduleCount(jc: any): number {
  const trail = Array.isArray(jc?.timelineTrail) ? jc.timelineTrail : [];
  return trail.filter((e: any) => /resched/i.test(String(e?.type || ''))).length;
}

function anchorTime(rule: Rule, jc: any, wo: any, since: Date): Date | null {
  const src = jc || wo;
  const v = rule.anchor === 'status_since' ? since
    : rule.anchor === 'scheduled_at' ? src?.scheduledAt
    : rule.anchor === 'started_at' ? src?.startedAt
    : rule.anchor === 'completed_at' ? src?.completedAt
    : rule.anchor === 'approved_at' ? src?.approvedAt
    : rule.anchor === 'invoice_raised_at' ? src?.invoiceRaisedAt : null;
  return v ? new Date(v) : null;
}

// Record the status we see; returns since-when the entity has been in it. Single atomic upsert,
// so concurrent signals/ticks agree. First sighting uses the row's own updatedAt as "since",
// which (with each rule's grace window) stops a deploy from back-filling old messages.
async function trackState(type: string, id: string, status: string, firstSeen: Date): Promise<Date> {
  // Columns are timestamp WITHOUT time zone holding UTC (like the rest of the schema). Raw SQL
  // must not pass/parse JS Dates (the pg driver would use the server's local zone), so the time
  // goes in and out as epoch milliseconds.
  const res: any = await db.execute(sql`
    INSERT INTO notify_entity_state (entity_type, entity_id, status, since, updated_at)
    VALUES (${type}, ${id}, ${status}, date_trunc('milliseconds', to_timestamp(${firstSeen.getTime()} / 1000.0) AT TIME ZONE 'UTC'), now())
    ON CONFLICT ON CONSTRAINT notify_entity_state_pk DO UPDATE SET
      since = CASE WHEN notify_entity_state.status <> EXCLUDED.status THEN date_trunc('milliseconds', now()) ELSE notify_entity_state.since END,
      status = EXCLUDED.status, updated_at = now()
    RETURNING floor(extract(epoch from since) * 1000)::bigint AS since_ms`);
  const ms = Number(res.rows?.[0]?.since_ms);
  return Number.isFinite(ms) ? new Date(ms) : firstSeen;
}

async function vars(jc: any, wo: any, run: Run) {
  const [partner, showroom, model, service] = await Promise.all([
    run.names.get('partner', jc?.partnerId || wo?.assignedPartnerId), run.names.get('showroom', wo?.showroomId),
    run.names.get('model', wo?.vehicleModelId), run.names.get('service', wo?.serviceId),
  ]);
  const id = (jc?.id || wo?.id || '') as string;
  return {
    jobId: id.slice(0, 8).toUpperCase(),
    vehicle: [model?.modelName, wo?.regNo || wo?.customerName].filter(Boolean).join(' - ') || 'Vehicle',
    when: fmtWhen(jc?.scheduledAt || wo?.appointmentAt),
    partner: partner?.displayName || 'the partner',
    showroom: showroom?.name || 'the showroom',
    service: service?.name || '',
    customer: wo?.customerName || '',
    reason: jc?.reworkReason || '',
    payout: jc?.billingPrice != null ? `Rs ${jc.billingPrice}` : '-',
    payoutAmount: jc?.billingPrice != null ? String(jc.billingPrice) : '-',
    reschedules: String(rescheduleCount(jc)),
    link: jc ? `${baseUrl()}/job-cards/${jc.id}` : `${baseUrl()}/work-orders/${wo?.id}`,
  };
}

// Evaluate one entity: which rules are due right now, for whom. Returns messages enqueued.
async function evaluate(type: 'job_card' | 'work_order', jc: any, wo: any, run: Run): Promise<number> {
  const ent = type === 'job_card' ? jc : wo;
  if (!ent || ent.deletedAt || (wo && wo.deletedAt) || !inScope(wo, run.settings)) return 0;
  const status = String(ent.status || '');
  if (run.settings.disabledStatuses.includes(status)) return 0;
  const known = run.states?.get(`${type}:${ent.id}`);
  const since = known && known.status === status
    ? known.since
    : await trackState(type, ent.id, status, new Date(ent.updatedAt || ent.createdAt || run.now));
  const ctx: RuleCtx = { jc, wo, rescheduleCount: rescheduleCount(jc) };
  const due = run.rules.filter(r => r.entity === type && r.statuses.includes(status) && condsHold(r, ctx));
  if (!due.length) return 0;

  let v: Awaited<ReturnType<typeof vars>> | null = null;
  const msgs: outbox.NewMessage[] = [];
  for (const rule of due) {
    const a = anchorTime(rule, jc, wo, since);
    if (!a) continue;
    const at = a.getTime() + rule.offsetMin * 60_000;
    // "since" is stamped by the DB a moment after run.now was taken (and clocks drift), so allow
    // a small skew before calling a just-entered status "not yet due".
    const late = run.now.getTime() - at;
    if (late < -CLOCK_SKEW_MS || late > (rule.graceMin ?? DEFAULT_GRACE_MIN) * 60_000) continue;
    const people: Recipient[] = await resolve(rule.party, rule.who, jc, wo, run.dir);
    if (!people.length) continue;
    v = v || (await vars(jc, wo, run));
    const payload = { title: fill(rule.title, v), body: fill(rule.body, v), vars: v, wa: rule.wa, media: rule.media, anchorMs: a.getTime() };
    for (const p of people) for (const ch of rule.channels) {
      const quiet = ch === 'WHATSAPP' ? quietUntil(run.now) : null;
      msgs.push({
        // Anchor at whole-second precision: the same moment read via different paths can differ by 1ms.
        dedupKey: `${rule.id}|${ent.id}|${Math.floor(a.getTime() / 1000)}|${p.key}|${ch}`,
        ruleId: rule.id, eventType: rule.event, entityType: type, entityId: ent.id, channel: ch,
        recipientUserId: p.userId, recipientName: p.name,
        recipientAddress: p.userId ? (p.email || p.phone || null) : JSON.stringify({ email: p.email, phone: p.phone }),
        payload, nextAttemptAt: quiet || undefined,
      });
    }
  }
  return outbox.enqueue(msgs);
}

async function loadJobCard(id: string) {
  const [jc] = await db.select().from(jobCards).where(eq(jobCards.id, id));
  if (!jc) return { jc: null, wo: null };
  const [wo] = await db.select().from(workOrders).where(eq(workOrders.id, jc.workOrderId));
  return { jc, wo: wo || null };
}

// ── Event path ─────────────────────────────────────────────────────────────
// Fire-and-forget: callers never wait on, or fail because of, notifications.
// Re-read one entity (a work order also re-reads its job cards) and enqueue what is due.
export async function processEntity(type: 'job_card' | 'work_order', id: string): Promise<number> {
  const run = await newRun();
  let n = 0;
  if (type === 'job_card') {
    const { jc, wo } = await loadJobCard(id);
    if (jc) n += await evaluate('job_card', jc, wo, run);
  } else {
    const [wo] = await db.select().from(workOrders).where(eq(workOrders.id, id));
    if (wo) {
      n += await evaluate('work_order', null, wo, run);
      const cards = await db.select().from(jobCards).where(and(eq(jobCards.workOrderId, id), isNull(jobCards.deletedAt)));
      for (const jc of cards) n += await evaluate('job_card', jc, wo, run);
    }
  }
  return n;
}

export function signal(type: 'job_card' | 'work_order', id?: string | null): void {
  if (!isEnabled() || !id) return;
  void processEntity(type, id).then(() => kickDrain()).catch(e => console.error(`[notify] signal ${type} ${id} failed:`, e));
}

// ── Drain ──────────────────────────────────────────────────────────────────
let draining = false, drainAgain = false, kickTimer: NodeJS.Timeout | null = null;

function kickDrain(): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; void drain(); }, 1500);
  kickTimer.unref?.();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms); })])
    .finally(() => clearTimeout(t));
}

// Is the entity still in the state the rule was about? (A move cancels a pending message.)
async function stillValid(row: any, st: config.Settings): Promise<string | null> {
  if (row.ruleId === 'digest') return null;
  const rule = await config.ruleById(row.ruleId);
  if (!rule) return 'rule removed';
  if (rule.enabled === false) return 'rule switched off';
  let jc: any = null, wo: any = null;
  if (row.entityType === 'job_card') ({ jc, wo } = await loadJobCard(row.entityId));
  else [wo] = await db.select().from(workOrders).where(eq(workOrders.id, row.entityId));
  const ent = rule.entity === 'job_card' ? jc : wo;
  if (!ent || ent.deletedAt) return 'entity gone';
  if (!inScope(wo, st)) return 'outside test scope';
  if (st.disabledStatuses.includes(String(ent.status))) return `status ${ent.status} switched off`;
  if (!rule.statuses.includes(String(ent.status))) return `status moved to ${ent.status}`;
  if (!condsHold(rule, { jc, wo, rescheduleCount: rescheduleCount(jc) })) return 'condition no longer true';
  if (rule.anchor !== 'status_since') {
    const a = anchorTime(rule, jc, wo, new Date());
    if (!a || Math.floor(a.getTime() / 1000) !== Math.floor(Number(row.payload?.anchorMs) / 1000)) return 'anchor time changed';
  }
  return null;
}

// Fresh contact details at send time (a changed phone/email is honoured on retries).
async function contactFor(row: any, dir: Directory): Promise<Contact> {
  if (row.recipientUserId) {
    const u = await dir.user(row.recipientUserId);
    return u ? { userId: u.id, name: u.name, email: u.email, phone: u.phone } : { userId: row.recipientUserId, name: row.recipientName };
  }
  try { return { name: row.recipientName, ...JSON.parse(row.recipientAddress || '{}') }; } catch { return { name: row.recipientName }; }
}

async function sendOne(row: any, dir: Directory, st: config.Settings): Promise<void> {
  try {
    const why = await stillValid(row, st);
    if (why) return outbox.markSkipped(row.id, why);
    if (st.dryRun) return outbox.markSkipped(row.id, 'dry run');
    const contact = await contactFor(row, dir);
    const p: any = row.payload || {};
    const res = await withTimeout(deliver(row.channel, { title: p.title, body: p.body, media: p.media, vars: p.vars, wa: p.wa }, contact, {
      settings: st,
      log: { eventType: row.eventType, recipientUserId: row.recipientUserId || undefined, recipientName: row.recipientName || undefined,
        relatedEntityType: row.entityType, relatedEntityId: row.entityId },
    }), SEND_TIMEOUT_MS);
    if (res.ok) await outbox.markSent(row.id, res.channel);
    else if (res.retry) await outbox.markFailed(row, res.error);
    else await outbox.markSkipped(row.id, res.error);
  } catch (e: any) {
    await outbox.markFailed(row, e?.message || String(e)).catch(err => console.error('[notify] markFailed', err));
  }
}

export async function drain(maxRows = 300): Promise<number> {
  if (draining) { drainAgain = true; return 0; }
  draining = true;
  let done = 0;
  try {
    do {
      drainAgain = false;
      const st = await config.settings();
      const dir = await Directory.load(st.test.oemIds);
      while (done < maxRows) {
        const batch = await outbox.claim(Math.min(25, maxRows - done));
        if (!batch.length) break;
        // Bounded concurrency: CONCURRENCY workers pull from the batch.
        let i = 0;
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, async () => {
          while (i < batch.length) await sendOne(batch[i++], dir, st);
        }));
        done += batch.length;
      }
    } while (drainAgain && done < maxRows);
  } catch (e) {
    console.error('[notify] drain failed:', e);
  } finally {
    draining = false;
  }
  return done;
}

// ── Daily digest (company): one email per Admin / Super Admin listing every pending card ────
const DIGEST_STATUSES = ['AWAITING_ACK', 'PENDING_APPROVAL', 'COMPLETED', 'REWORK_PERMISSION_REQUESTED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'PAYMENT_PENDING'];

async function digest(run: Run): Promise<number> {
  const day = run.now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const cards = await db.select({ id: jobCards.id, status: jobCards.status, workOrderId: jobCards.workOrderId })
    .from(jobCards).where(and(inArray(jobCards.status, DIGEST_STATUSES as any), isNull(jobCards.deletedAt)));
  if (!cards.length) return 0;
  const woIds = Array.from(new Set(cards.map(c => c.workOrderId)));
  const wos = woIds.length ? await db.select().from(workOrders).where(inArray(workOrders.id, woIds)) : [];
  const woById = new Map(wos.map(w => [w.id, w]));
  const admins = await resolve('company', 'admin_and_super', null, null, run.dir);
  const msgs: outbox.NewMessage[] = [];
  for (const a of admins) {
    const u = await run.dir.user(a.userId);
    const mine = cards.filter(c => { const w: any = woById.get(c.workOrderId); return w && !w.deletedAt && inScope(w, run.settings) && (!u?.oemId || u.oemId === w.oemId); });
    if (!mine.length) continue;
    const counts = mine.reduce((m: Record<string, number>, c) => ((m[String(c.status)] = (m[String(c.status)] || 0) + 1), m), {});
    const lines = Object.entries(counts).map(([s, n]) => `${s.replace(/_/g, ' ')}: ${n}`).join('\n');
    msgs.push({
      dedupKey: `digest|${day}|${a.key}`, ruleId: 'digest', eventType: 'pending_digest', entityType: 'digest', entityId: day,
      channel: 'EMAIL', recipientUserId: a.userId, recipientName: a.name, recipientAddress: a.email,
      payload: { title: `Pending job cards — ${mine.length} waiting`, body: `${lines}\n\nOpen: ${baseUrl()}/job-cards`, vars: {} },
    });
  }
  return outbox.enqueue(msgs);
}

// ── Tick ───────────────────────────────────────────────────────────────────
let ticking = false;
let lastDigestDay = '', lastCleanupDay = '';

export interface TickSummary { jobCards: number; workOrders: number; enqueued: number; sent: number; digest: number; cleanup?: { outbox: number; state: number } }

export async function tick(): Promise<TickSummary | null> {
  if (ticking) return null;
  ticking = true;
  try {
    const run = await newRun();
    const recent = new Date(run.now.getTime() - 2 * 86_400_000);
    const JC = statusesFor(run.rules, 'job_card'), WO = statusesFor(run.rules, 'work_order');
    const cards = await db.select().from(jobCards).where(and(isNull(jobCards.deletedAt),
      JC.length ? or(inArray(jobCards.status, JC as any), gt(jobCards.updatedAt, recent)) : gt(jobCards.updatedAt, recent)));
    const woIds = Array.from(new Set(cards.map(c => c.workOrderId)));
    const wos = woIds.length ? await db.select().from(workOrders).where(inArray(workOrders.id, woIds)) : [];
    const woById = new Map(wos.map(w => [w.id, w]));
    const openWos = WO.length
      ? await db.select().from(workOrders).where(and(isNull(workOrders.deletedAt), inArray(workOrders.status, WO as any)))
      : [];

    // One read of every known state, so unchanged entities cost no write.
    run.states = new Map();
    const ids = [...cards.map(c => c.id), ...openWos.map(w => w.id)];
    for (let i = 0; i < ids.length; i += 500) {
      const part = await db.select().from(notifyEntityState).where(inArray(notifyEntityState.entityId, ids.slice(i, i + 500)));
      for (const r of part) run.states.set(`${r.entityType}:${r.entityId}`, { status: r.status, since: new Date(r.since) });
    }

    let enqueued = 0;
    for (const jc of cards) {
      try { enqueued += await evaluate('job_card', jc, woById.get(jc.workOrderId) || null, run); }
      catch (e) { console.error(`[notify] evaluate job_card ${jc.id}:`, e); }
    }
    for (const wo of openWos) {
      try { enqueued += await evaluate('work_order', null, wo, run); }
      catch (e) { console.error(`[notify] evaluate work_order ${wo.id}:`, e); }
    }

    const day = run.now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const hourIST = Number(run.now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }));
    let dg = 0;
    if (hourIST >= DIGEST_HOUR && lastDigestDay !== day) { dg = await digest(run); lastDigestDay = day; }

    const sent = await drain();

    let cleanup;
    if (lastCleanupDay !== day) { cleanup = await outbox.cleanup(); lastCleanupDay = day; }

    const s = { jobCards: cards.length, workOrders: openWos.length, enqueued, sent, digest: dg, cleanup };
    if (enqueued || sent || dg) console.log('[notify] tick', JSON.stringify(s));
    return s;
  } catch (e) {
    console.error('[notify] tick failed:', e);
    return null;
  } finally {
    ticking = false;
  }
}

// ── Lifecycle ──────────────────────────────────────────────────────────────
let timer: NodeJS.Timeout | null = null, firstTimer: NodeJS.Timeout | null = null;

export function start(): void {
  if (!isEnabled() || timer) return;
  firstTimer = setTimeout(() => void tick(), 60_000);
  timer = setInterval(() => { if (!nightPaused()) void tick(); }, TICK_MIN * 60_000);
  firstTimer.unref?.(); timer.unref?.();
  void config.settings().then(st => console.log(`[notify] engine started — tick every ${TICK_MIN} min, concurrency ${CONCURRENCY}, WhatsApp ${st.whatsappMode}`
    + `${st.dryRun ? ', DRY RUN' : ''}${st.test.oemIds.length ? `, TEST MODE oem=${st.test.oemIds.join(',')} → ${st.test.redirectPhone || '-'} / ${st.test.redirectEmail || '-'}` : ''}`));
}

export function stop(): void {
  for (const t of [timer, firstTimer, kickTimer]) if (t) clearTimeout(t as any);
  if (timer) clearInterval(timer);
  timer = firstTimer = kickTimer = null;
}

export { outbox };
