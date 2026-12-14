// Durable outbox. All concurrency safety lives here:
//   - enqueue is idempotent (unique dedup_key, ON CONFLICT DO NOTHING) — the event path, the
//     reconcile tick and a second server process can all propose the same message; one row wins.
//   - claim uses FOR UPDATE SKIP LOCKED + a lease (locked_until), so parallel drainers never take
//     the same row, and a row held by a crashed worker becomes claimable again after the lease.
//   - failures back off exponentially; after max_attempts the row is DEAD (kept for inspection).
//   - cleanup prunes old rows so the table (and every scan of it) stays small.
import { db } from '../../db';
import { notifyOutbox, type NotifyOutboxRow } from '@shared/schema';
import { sql, eq } from 'drizzle-orm';

export interface NewMessage {
  dedupKey: string;
  ruleId: string;
  eventType: string;
  entityType: string;
  entityId: string;
  channel: string;
  recipientUserId?: string;
  recipientName?: string;
  recipientAddress?: string | null;
  payload: any;
  nextAttemptAt?: Date;
}

const LEASE_SEC = 120;
const BACKOFF_MIN = [1, 5, 15, 60, 180]; // after attempt 1,2,3,4,5

export async function enqueue(msgs: NewMessage[]): Promise<number> {
  if (!msgs.length) return 0;
  const rows = await db.insert(notifyOutbox).values(msgs.map(m => ({
    dedupKey: m.dedupKey, ruleId: m.ruleId, eventType: m.eventType, entityType: m.entityType, entityId: m.entityId,
    channel: m.channel, recipientUserId: m.recipientUserId ?? null, recipientName: m.recipientName ?? null,
    recipientAddress: m.recipientAddress ?? null, payload: m.payload, nextAttemptAt: m.nextAttemptAt ?? new Date(),
  }))).onConflictDoNothing({ target: notifyOutbox.dedupKey }).returning({ id: notifyOutbox.id });
  return rows.length;
}

// Atomically take up to `limit` due rows (PENDING and due, or SENDING with an expired lease).
export async function claim(limit: number): Promise<NotifyOutboxRow[]> {
  const res: any = await db.execute(sql`
    UPDATE notify_outbox SET status = 'SENDING', attempts = attempts + 1,
           locked_until = now() + make_interval(secs => ${LEASE_SEC})
    WHERE id IN (
      SELECT id FROM notify_outbox
      WHERE (status = 'PENDING' AND next_attempt_at <= now())
         OR (status = 'SENDING' AND locked_until < now())
      ORDER BY next_attempt_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING id, rule_id, event_type, entity_type, entity_id, channel, recipient_user_id, recipient_name,
              recipient_address, payload, attempts, max_attempts`);
  return (res.rows || []).map((r: any) => ({
    id: r.id, ruleId: r.rule_id, eventType: r.event_type, entityType: r.entity_type, entityId: r.entity_id,
    channel: r.channel, recipientUserId: r.recipient_user_id, recipientName: r.recipient_name,
    recipientAddress: r.recipient_address, payload: r.payload, attempts: r.attempts, maxAttempts: r.max_attempts,
  })) as NotifyOutboxRow[];
}

export async function markSent(id: string, channelUsed?: string): Promise<void> {
  await db.update(notifyOutbox).set({ status: 'SENT', sentAt: new Date(), lockedUntil: null, lastError: null,
    ...(channelUsed ? { channel: channelUsed } : {}) }).where(eq(notifyOutbox.id, id));
}

export async function markSkipped(id: string, reason: string): Promise<void> {
  await db.update(notifyOutbox).set({ status: 'SKIPPED', lockedUntil: null, lastError: reason }).where(eq(notifyOutbox.id, id));
}

export async function markFailed(row: Pick<NotifyOutboxRow, 'id' | 'attempts' | 'maxAttempts'>, error: string): Promise<void> {
  const dead = row.attempts >= row.maxAttempts;
  const waitMin = BACKOFF_MIN[Math.min(row.attempts, BACKOFF_MIN.length) - 1] ?? 180;
  await db.update(notifyOutbox).set({
    status: dead ? 'DEAD' : 'PENDING',
    lockedUntil: null,
    lastError: error.slice(0, 1000),
    nextAttemptAt: new Date(Date.now() + waitMin * 60_000),
  }).where(eq(notifyOutbox.id, row.id));
}

// Retention: SENT/SKIPPED 30 days, DEAD 90 days. Entity state for long-finished entities 90 days.
export async function cleanup(): Promise<{ outbox: number; state: number }> {
  const a: any = await db.execute(sql`
    DELETE FROM notify_outbox
    WHERE (status IN ('SENT','SKIPPED') AND created_at < now() - interval '30 days')
       OR (status = 'DEAD' AND created_at < now() - interval '90 days')`);
  const b: any = await db.execute(sql`
    DELETE FROM notify_entity_state
    WHERE status IN ('CLOSED','CANCELLED','CANCELLED_BY_CUSTOMER','NO_SHOW','CHECKUP_DONE')
      AND updated_at < now() - interval '90 days'`);
  return { outbox: a.rowCount ?? 0, state: b.rowCount ?? 0 };
}

export async function stats(): Promise<Record<string, number>> {
  const res: any = await db.execute(sql`SELECT status, count(*)::int AS n FROM notify_outbox GROUP BY status`);
  return Object.fromEntries((res.rows || []).map((r: any) => [r.status, r.n]));
}
