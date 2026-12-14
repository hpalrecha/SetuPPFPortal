// Channel registry. A channel is just { name, send(message, contact, ctx) }: add one with
// registerChannel() (e.g. FCM push for the VAS app, Slack, a webhook) and any rule can use it.
// Every (rule × recipient × channel) is its own outbox row, so channels succeed, fail, retry
// or get switched off independently of each other.
// Message = text now (title + body), optional media later (image / document / video URL).
// Built-ins: EMAIL, WHATSAPP, SMS, PUSH (in-app bell row in notification_logs).
import { emailService } from '../email-service';
import { whatsappService } from '../whatsapp-service';
import smsService from '../sms-service';
import { logNotification, type NotificationContext } from '../notificationLog';
import type { Media } from './rules';
import type { Settings } from './config';
import { ensureConsent, isOptedOut } from './consent';

export interface Message { title: string; body: string; media?: Media; vars?: Record<string, any>; wa?: string }
export interface Contact { userId?: string | null; name?: string | null; email?: string | null; phone?: string | null }
export interface SendCtx { log: NotificationContext; settings: Settings }
export type SendResult =
  | { ok: true; channel: string; to?: string }
  | { ok: false; retry: boolean; error: string };

export interface ChannelAdapter { name: string; send(msg: Message, to: Contact, ctx: SendCtx): Promise<SendResult> }

const registry = new Map<string, ChannelAdapter>();
export function registerChannel(a: ChannelAdapter): void { registry.set(a.name.toUpperCase(), a); }
export function channelNames(): string[] { return Array.from(registry.keys()); }

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const linkify = (s: string) => esc(s).replace(/(https?:\/\/\S+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>');
const testTag = (ctx: SendCtx, original?: string | null) =>
  ctx.settings.test.oemIds.length || ctx.settings.test.redirectEmail || ctx.settings.test.redirectPhone ? `[TEST → ${original || 'n/a'}] ` : '';

// ── EMAIL ──
registerChannel({
  name: 'EMAIL',
  async send(msg, to, ctx) {
    const addr = ctx.settings.test.redirectEmail || to.email;
    if (!addr) return { ok: false, retry: false, error: 'no email address' };
    // Simple format: greeting, the message, a few key details, the link, a one-line sign-off.
    // Same content as plain text and as minimal unstyled HTML (one line per <br>).
    const v = msg.vars || {};
    const details = [
      v.jobId && `Job card: ${v.jobId}`,
      v.vehicle && v.vehicle !== 'Vehicle' && `Vehicle: ${v.vehicle}`,
      v.showroom && v.showroom !== 'the showroom' && `Showroom: ${v.showroom}`,
      v.when && `When: ${v.when}`,
    ].filter(Boolean) as string[];
    const link = v.link && !msg.body.includes(v.link) ? `Open: ${v.link}` : '';
    const lines = [
      `Hi ${to.name || 'there'},`, '',
      msg.body, '',
      ...details, ...(details.length ? [''] : []),
      ...(link ? [link, ''] : []),
      ...(msg.media ? [`Attachment: ${msg.media.url}`, ''] : []),
      '- P91 Pulse VAS',
      '(automated message, please do not reply)',
    ];
    const ok = await emailService.sendEmail({
      to: addr,
      subject: `${testTag(ctx, to.email)}${msg.title}`,
      text: lines.join('\n'),
      html: `<div>${lines.map(l => linkify(l)).join('<br>')}</div>`,
      context: { ...ctx.log, recipientName: to.name || ctx.log.recipientName },
    });
    return ok ? { ok: true, channel: 'EMAIL', to: addr } : { ok: false, retry: true, error: 'email send failed' };
  },
});

// ── PUSH (in-app bell today; the VAS app's FCM adapter can replace this one by name) ──
registerChannel({
  name: 'PUSH',
  async send(msg, to, ctx) {
    if (!to.userId) return { ok: false, retry: false, error: 'push needs a user' };
    await logNotification({
      channel: 'PUSH', status: 'SENT', provider: 'IN_APP', recipient: to.email || to.phone || to.userId,
      subject: msg.title, bodyPreview: msg.body,
      payloadJson: { title: msg.title, message: msg.body, media: msg.media, data: { link: msg.vars?.link } },
      ...ctx.log, recipientUserId: to.userId,
    });
    return { ok: true, channel: 'PUSH', to: to.userId };
  },
});

// ── WHATSAPP ──
// template: only existing Meta-approved templates (params below); no template → caller falls back.
// text:     free-form text / media (Meta delivers it only inside the 24h window after the
//           recipient last messaged the business number).
// Approved templates on the P91 India WABA (checked 2026-12-14) and their body parameter order.
const WA_TEMPLATES: Record<string, { lang: string; params: (v: any, name: string) => string[] }> = {
  job_card_created: { lang: 'en_IN', params: (v, n) => [n, v.jobId, v.vehicle, v.showroom, v.service, v.link] },
  job_card_completed: { lang: 'en', params: (v, n) => [n, v.jobId, v.vehicle, v.partner, v.link] },
  job_card_approved: { lang: 'en', params: (v, n) => [n, v.jobId, v.vehicle, v.payoutAmount, v.link] },
  job_card_pending_approval: { lang: 'en_IN', params: (v, n) => [n, v.jobId, v.vehicle, v.partner, v.link] },
  // UTILITY re-submission of the above (the original was classed MARKETING by Meta).
  job_card_pending_approval_utility: { lang: 'en_IN', params: (v, n) => [n, v.jobId, v.vehicle, v.partner, v.link] },
  job_card_scheduled: { lang: 'en_US', params: v => [v.jobId, v.vehicle, v.when] },
  job_card_rescheduled: { lang: 'en_US', params: v => [v.jobId, v.vehicle, v.when, v.party || 'team', v.reason || 'not given'] },
  job_car_ready_check: { lang: 'en_US', params: v => [v.jobId, v.vehicle, v.when] },
  job_arrival_check: { lang: 'en_US', params: v => [v.jobId, v.vehicle, v.when] },
  job_at_time_check: { lang: 'en_US', params: v => [v.jobId, v.vehicle] },
  job_checkup_due: { lang: 'en_US', params: v => [v.vehicle, v.jobId] },
  job_card_rework: { lang: 'en_US', params: v => [v.vehicle, v.reason || 'see job card'] },
};
export const hasWaTemplate = (name?: string) => !!name && !!WA_TEMPLATES[name];

registerChannel({
  name: 'WHATSAPP',
  async send(msg, to, ctx) {
    const raw = ctx.settings.test.redirectPhone || to.phone;
    if (!raw) return { ok: false, retry: false, error: 'no phone' };
    const phone = whatsappService.formatPhoneNumber(raw);
    const mode = ctx.settings.whatsappMode;
    const log = { ...ctx.log, recipientName: to.name || ctx.log.recipientName };
    let ok: boolean;
    if (mode === 'template') {
      const t = msg.wa ? WA_TEMPLATES[msg.wa] : undefined;
      if (!t) return { ok: false, retry: false, error: 'no approved WhatsApp template' };
      const params = t.params(msg.vars || {}, to.name || 'there').map(x => (x == null || x === '' ? '-' : String(x)));
      ok = await whatsappService.sendMessage({
        to: phone, type: 'template',
        template: { name: msg.wa!, language: { code: t.lang }, components: [{ type: 'body', parameters: params.map(text => ({ type: 'text', text })) }] },
      } as any, log);
    } else if (msg.media) {
      const m = msg.media;
      const caption = `${testTag(ctx, to.phone)}*${msg.title}*\n${msg.body}`;
      ok = await whatsappService.sendMessage({
        to: phone, type: m.kind,
        [m.kind]: { link: m.url, caption, ...(m.kind === 'document' && m.filename ? { filename: m.filename } : {}) },
      } as any, log);
    } else {
      ok = await whatsappService.sendMessage({ to: phone, type: 'text', text: { body: `${testTag(ctx, to.phone)}*${msg.title}*\n\n${msg.body}` } }, log);
    }
    if (!ok) return { ok: false, retry: true, error: 'whatsapp send failed' };
    // First WhatsApp to this phone → follow with the one-time opt-out message (never blocks the send).
    await ensureConsent(phone, log, { name: to.name, jobId: msg.vars?.jobId, vehicle: msg.vars?.vehicle }).catch(e => console.error('[notify] consent send failed', e));
    return { ok: true, channel: 'WHATSAPP', to: phone };
  },
});

// ── SMS (ComBirds; plain text, media as link) ──
registerChannel({
  name: 'SMS',
  async send(msg, to, ctx) {
    const phone = ctx.settings.test.redirectPhone || to.phone;
    if (!phone) return { ok: false, retry: false, error: 'no phone' };
    const ok = await smsService.sendSMS(phone, `${testTag(ctx, to.phone)}${msg.title}: ${msg.body}${msg.media ? ` ${msg.media.url}` : ''}`.slice(0, 600), undefined, ctx.log);
    return ok ? { ok: true, channel: 'SMS', to: phone } : { ok: false, retry: true, error: 'sms send failed' };
  },
});

// Deliver on one channel. A WhatsApp that cannot go (template mode without an approved template,
// channel switched off, or no phone) falls back to EMAIL when the recipient has one — so a major
// message is never silently lost. Every other channel stands alone.
export async function deliver(channel: string, msg: Message, to: Contact, ctx: SendCtx): Promise<SendResult> {
  const name = channel.toUpperCase();
  const disabled = ctx.settings.disabledChannels;
  const adapter = registry.get(name);
  if (name === 'WHATSAPP') {
    const phone = ctx.settings.test.redirectPhone || to.phone;
    const blocked = disabled.includes('WHATSAPP') || ctx.settings.whatsappMode === 'off'
      || (ctx.settings.whatsappMode === 'template' && !hasWaTemplate(msg.wa)) || !phone
      || (await isOptedOut(phone));   // tapped "No" on the opt-out message → WhatsApp stops, email instead
    if (blocked) {
      if (!disabled.includes('EMAIL') && (to.email || ctx.settings.test.redirectEmail)) return registry.get('EMAIL')!.send(msg, to, ctx);
      return { ok: false, retry: false, error: 'WhatsApp not possible and no email fallback' };
    }
  }
  if (disabled.includes(name)) return { ok: false, retry: false, error: `channel ${name} disabled` };
  if (!adapter) return { ok: false, retry: false, error: `unknown channel ${name}` };
  return adapter.send(msg, to, ctx);
}
