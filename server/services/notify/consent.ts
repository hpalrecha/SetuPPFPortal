// WhatsApp consent: every phone gets ONE opt-out message (template with Yes / No buttons), right
// after its first engine WhatsApp. "No" → OPTED_OUT: WhatsApp stops for that phone (the engine
// sends email instead). "Yes" or no reply → WhatsApp continues as usual.
// Concurrency: the INSERT ... ON CONFLICT DO NOTHING decides which sender (of many parallel ones)
// owns the consent send, so a phone never gets it twice.
import { db } from '../../db';
import { notifyContactPrefs } from '@shared/schema';
import { eq, sql } from 'drizzle-orm';
import { whatsappService } from '../whatsapp-service';

// UTILITY template (submitted with allow_category_change=false). Body: Hi {{1}} … job card {{2}} ({{3}}) … + Yes/No buttons.
export const CONSENT_TEMPLATE = process.env.NOTIFY_CONSENT_TEMPLATE || 'pulse_vas_jobcard_updates_optout';
const CONSENT_LANG = process.env.NOTIFY_CONSENT_LANG || 'en';
const RETRY_AFTER_FAIL_MS = 30 * 60_000;   // e.g. template still pending approval
let lastFailAt = 0;                        // single number, no per-phone memory

export const normPhone = (p: string) => whatsappService.formatPhoneNumber(p).replace(/\D/g, '');

export async function isOptedOut(phone: string): Promise<boolean> {
  const [row] = await db.select({ status: notifyContactPrefs.status }).from(notifyContactPrefs).where(eq(notifyContactPrefs.phone, normPhone(phone)));
  return row?.status === 'OPTED_OUT';
}

// Call after a successful engine WhatsApp. Sends the opt-out message once per phone.
export async function ensureConsent(phone: string, log: Record<string, any>, ctx: { name?: string | null; jobId?: string; vehicle?: string } = {}): Promise<void> {
  if (process.env.NOTIFY_CONSENT === 'off' || Date.now() - lastFailAt < RETRY_AFTER_FAIL_MS) return;
  const p = normPhone(phone);
  const won = await db.insert(notifyContactPrefs).values({ phone: p, status: 'CONSENT_SENDING' })
    .onConflictDoNothing({ target: notifyContactPrefs.phone }).returning({ phone: notifyContactPrefs.phone });
  if (!won.length) return;
  const ok = await whatsappService.sendMessage({
    to: p, type: 'template',
    template: {
      name: CONSENT_TEMPLATE, language: { code: CONSENT_LANG },
      components: [{ type: 'body', parameters: [ctx.name || 'there', ctx.jobId || '-', ctx.vehicle || '-'].map(text => ({ type: 'text', text: String(text) })) }],
    },
  } as any, { ...log, eventType: 'whatsapp_consent' });
  if (ok) {
    await db.update(notifyContactPrefs).set({ status: 'CONSENT_SENT', consentSentAt: new Date(), updatedAt: new Date() }).where(eq(notifyContactPrefs.phone, p));
  } else {
    lastFailAt = Date.now();
    await db.delete(notifyContactPrefs).where(eq(notifyContactPrefs.phone, p)); // free it so a later send retries
  }
}

// A button reply came back (forwarded Meta webhook). Only "Yes"/"No" button taps count.
export async function recordReply(phone: string, answer: string): Promise<string | null> {
  const a = answer.trim().toLowerCase();
  const status = a === 'no' ? 'OPTED_OUT' : a === 'yes' ? 'OPTED_IN' : null;
  if (!status) return null;
  const p = normPhone(phone);
  await db.insert(notifyContactPrefs).values({ phone: p, status, reply: answer, repliedAt: new Date() })
    .onConflictDoUpdate({ target: notifyContactPrefs.phone, set: { status, reply: answer, repliedAt: new Date(), updatedAt: sql`now()` } });
  return status;
}

// Pull button replies out of a Meta webhook body (template quick reply = type "button";
// interactive buttons = type "interactive").
export function buttonReplies(body: any): { phone: string; answer: string }[] {
  const out: { phone: string; answer: string }[] = [];
  for (const e of body?.entry || []) for (const c of e?.changes || []) for (const m of c?.value?.messages || []) {
    const answer = m?.type === 'button' ? (m.button?.text || m.button?.payload)
      : m?.type === 'interactive' ? (m.interactive?.button_reply?.title || m.interactive?.button_reply?.id) : null;
    if (m?.from && answer) out.push({ phone: String(m.from), answer: String(answer) });
  }
  return out;
}
