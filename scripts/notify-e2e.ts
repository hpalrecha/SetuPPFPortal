// End-to-end test of the notification engine on the isolated test tenant (scripts/notify-test-seed.mjs).
//   npx tsx scripts/notify-e2e.ts <testOemId>
// Walks one job through the lifecycle by writing statuses directly (as the routes would), asks the
// engine to process after each step, drains the outbox for real and prints what was sent.
// Only the test OEM is in scope; test users carry the test phones and plus-addresses of the test inbox.
import 'dotenv/config';

const OEM = process.argv[2] || process.env.NOTIFY_TEST_OEM_IDS;
if (!OEM) { console.error('usage: npx tsx scripts/notify-e2e.ts <testOemId>'); process.exit(1); }
// No phone redirect: each test user keeps their own number (company 8871074581; detailer,
// dealership and customer 7975379525), so every party's messages land on the right phone.
const PHONE = process.env.NOTIFY_TEST_FIELD_PHONE || '7975379525';
const INBOX = process.env.NOTIFY_TEST_EMAIL || 'tushar7436@gmail.com';
Object.assign(process.env, {
  NOTIFY_TEST_OEM_IDS: OEM,
  NOTIFY_WHATSAPP_MODE: process.env.NOTIFY_WHATSAPP_MODE || 'text',
});

const { db, pool } = await import('../server/db');
const S = await import('../shared/schema');
const { eq, and, sql } = await import('drizzle-orm');
const engine = await import('../server/services/notify/engine');
const config = await import('../server/services/notify/config');

const one = async <T>(q: Promise<T[]>) => (await q)[0];
const oem = await one(db.select().from(S.oems).where(eq(S.oems.id, OEM)));
if (!oem || oem.brandCode !== 'ZZZNOTIFY') { console.error('refusing: OEM is not the ZZZNOTIFY test OEM'); process.exit(1); }
const showroom = await one(db.select().from(S.showrooms).where(eq(S.showrooms.oemId, OEM)));
const partner = await one(db.select().from(S.partners).where(eq(S.partners.displayName, 'Demo ShinePro Detailing')));
const model = await one(db.select().from(S.vehicleModels).where(eq(S.vehicleModels.oemId, OEM)));
const service = await one(db.select().from(S.services).limit(1));
const user = async (tag: string) => (await one(db.select().from(S.users).where(eq(S.users.username, `zzz_notify_${tag}`))))!;
const sales = await user('sales'), detailer = await user('detailer');

const H = 3_600_000;
const stamp = new Date().toISOString().slice(5, 16).replace(/[-T:]/g, '');
let step = 0;

async function show(label: string, type: 'job_card' | 'work_order', id: string) {
  step++;
  const queued = await engine.processEntity(type, id);
  await engine.drain();
  const rows: any = await db.execute(sql`
    select rule_id, channel, recipient_name, status, coalesce(last_error,'') as err, payload->>'title' as title
    from notify_outbox where entity_id = ${id} and created_at > now() - interval '2 minutes' order by created_at`);
  console.log(`\n── ${step}. ${label}  (queued ${queued})`);
  const fresh = (rows.rows || []).filter((r: any) => !seen.has(`${r.rule_id}|${r.channel}|${r.recipient_name}`));
  if (!fresh.length) console.log('   (no message — silent by policy)');
  for (const r of fresh) {
    seen.add(`${r.rule_id}|${r.channel}|${r.recipient_name}`);
    console.log(`   ${r.status.padEnd(7)} ${r.channel.padEnd(8)} → ${String(r.recipient_name).padEnd(26)} ${r.rule_id.padEnd(24)} ${r.title}${r.err ? `  [${r.err}]` : ''}`);
  }
}
const seen = new Set<string>();

try {
  // 1. Booking with no partner → company admin
  const [wo] = await db.insert(S.workOrders).values({
    oemId: OEM, dealershipId: showroom.dealershipId, showroomId: showroom.id, createdByUserId: sales.id, salesPersonId: sales.id,
    vehicleModelId: model.id, serviceId: service.id, status: 'SUBMITTED', regNo: `ZZTEST${stamp}`,
    customerName: 'Test Customer', customerPhone: PHONE, customerEmail: INBOX.replace('@', '+customer@'),
  } as any).returning();
  await show('Booked, no default partner → Admin', 'work_order', wo.id);

  // 2. Assigned → job card AWAITING_ACK → Partner Admin (WhatsApp + push)
  await db.update(S.workOrders).set({ assignedPartnerId: partner.id, status: 'ASSIGNED' } as any).where(eq(S.workOrders.id, wo.id));
  const [jc] = await db.insert(S.jobCards).values({ workOrderId: wo.id, partnerId: partner.id, status: 'AWAITING_ACK' } as any).returning();
  await db.update(S.workOrders).set({ assignedJobCardId: jc.id } as any).where(eq(S.workOrders.id, wo.id));
  await show('Assigned to partner → Partner Admin', 'job_card', jc.id);

  // 3. Nobody accepts for 4h05m → escalations (simulated by moving "since" back)
  await db.execute(sql`update notify_entity_state set since = now() - interval '245 minutes' where entity_id = ${jc.id}`);
  await show('Not accepted for 4h → reminder + Admin escalation', 'job_card', jc.id);

  // 4. Accept = team + slot (slot in 2h50m, so the 3h check-in is due now)
  await db.update(S.jobCards).set({ status: 'SCHEDULED', assignedInstallerId: detailer.id, acknowledgedAt: new Date(), scheduledAt: new Date(Date.now() + 2.83 * H) } as any).where(eq(S.jobCards.id, jc.id));
  await show('Accepted + scheduled (and 3h check-in due)', 'job_card', jc.id);

  // 5. Start → silent
  await db.update(S.jobCards).set({ status: 'IN_PROGRESS', reachedAt: new Date(), startedAt: new Date(), preInstallResult: 'PASS' } as any).where(eq(S.jobCards.id, jc.id));
  await show('Started (silent)', 'job_card', jc.id);

  // 6. Finished → sales (approve) + customer
  await db.update(S.jobCards).set({ status: 'PENDING_APPROVAL', completedAt: new Date() } as any).where(eq(S.jobCards.id, jc.id));
  await show('Completed → Sales + Customer', 'job_card', jc.id);

  // 7. Approved → Partner Admin
  await db.update(S.jobCards).set({ status: 'APPROVED', approvedAt: new Date(), billingPrice: '4500' } as any).where(eq(S.jobCards.id, jc.id));
  await show('Approved → Partner Admin', 'job_card', jc.id);

  // 8. Flexibility: switch a default rule off, add a new rule from data, and switch the PUSH channel off.
  await config.saveRule('bl_closed_pa', null, false);
  await config.saveRule('zzz_e2e_custom', {
    id: 'zzz_e2e_custom', entity: 'job_card', statuses: ['CLOSED'], anchor: 'status_since', offsetMin: 0,
    party: 'dealership', level: 2, who: 'showroom_manager', channels: ['WHATSAPP', 'PUSH'],
    event: 'e2e_custom', title: 'Custom rule from data — {vehicle}', body: 'This rule was added at runtime (no deploy). PUSH is switched off for this step.',
  }, true);
  process.env.NOTIFY_DISABLED_CHANNELS = 'PUSH';
  config.invalidate();
  await db.update(S.jobCards).set({ status: 'CLOSED' } as any).where(eq(S.jobCards.id, jc.id));
  await show('Closed: default rule off, runtime rule on, PUSH channel off', 'job_card', jc.id);

  const stats = await engine.outbox.stats();
  console.log('\noutbox totals:', stats);
  console.log(`test job card: ${jc.id}  work order: ${wo.id}`);
} finally {
  await config.resetRule('zzz_e2e_custom').catch(() => {});
  await config.resetRule('bl_closed_pa').catch(() => {});
  await pool.end();
}
