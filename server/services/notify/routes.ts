// HTTP surface of the notification engine — shared by the web app and the VAS mobile app.
// The bell / inbox stays on the existing /api/notifications/mine (engine PUSH rows land there).
import type { Express } from 'express';
import { db } from '../../db';
import { notifyOutbox } from '@shared/schema';
import { and, desc, eq, sql } from 'drizzle-orm';
import { authenticate, requireRole } from '../../middleware';
import { CONDITIONS } from './rules';
import * as config from './config';
import { channelNames } from './channels';
import * as engine from './engine';
import crypto from 'crypto';
import { notifyContactPrefs } from '@shared/schema';
import { buttonReplies, recordReply, normPhone } from './consent';

const ADMINS = ['SUPER_ADMIN', 'ADMIN'];

export function registerNotifyRoutes(app: Express): void {
  // The matrix as data (functions dropped) — any signed-in client can show "who hears what".
  app.get('/api/notify/rules', authenticate, async (_req, res) => {
    try {
      const st = await config.settings();
      res.json({
        enabled: engine.isEnabled(),
        settings: { disabledChannels: st.disabledChannels, disabledStatuses: st.disabledStatuses, whatsappMode: st.whatsappMode, dryRun: st.dryRun, testMode: st.test.oemIds.length > 0 },
        channels: channelNames(),
        conditions: Object.keys(CONDITIONS),
        rules: await config.allRules(),
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'failed to load rules' });
    }
  });

  // Change a rule (any field), add a new one, or switch it on/off. Body: { rule?: Partial<Rule>, enabled?: boolean }
  app.put('/api/notify/rules/:id', authenticate, requireRole(ADMINS), async (req: any, res) => {
    try {
      const id = req.params.id;
      const current = await config.ruleById(id);
      const patch = req.body?.rule ?? null;
      const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : current?.enabled !== false;
      if (patch) {
        const merged = { ...(current || {}), ...patch, id };
        if (!config.validRule(merged)) return res.status(400).json({ error: 'rule needs entity, statuses[], anchor, offsetMin, party, who, channels[], title, body' });
        const bad = (merged.channels as string[]).filter(c => !channelNames().includes(String(c).toUpperCase()));
        if (bad.length) return res.status(400).json({ error: `unknown channel(s): ${bad.join(', ')}` });
        const badCond = (merged.cond || []).filter((c: string) => !(c in CONDITIONS));
        if (badCond.length) return res.status(400).json({ error: `unknown condition(s): ${badCond.join(', ')}` });
      } else if (!current) {
        return res.status(404).json({ error: 'unknown rule; send { rule } to create it' });
      }
      await config.saveRule(id, patch, enabled, req.user?.id);
      res.json({ rule: await config.ruleById(id) });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'save failed' });
    }
  });

  // Drop the override: a default rule goes back to its code version, an added rule disappears.
  app.delete('/api/notify/rules/:id', authenticate, requireRole(ADMINS), async (req, res) => {
    try { await config.resetRule(req.params.id); res.json({ reset: req.params.id }); }
    catch (e: any) { res.status(500).json({ error: e?.message || 'reset failed' }); }
  });

  // Switch whole channels or statuses off/on, or change WhatsApp mode. Body: { disabledChannels?, disabledStatuses?, whatsappMode? }
  app.put('/api/notify/settings', authenticate, requireRole(['SUPER_ADMIN']), async (req, res) => {
    try {
      const { disabledChannels, disabledStatuses, whatsappMode } = req.body || {};
      const patch: any = {};
      if (Array.isArray(disabledChannels)) patch.disabledChannels = disabledChannels.map((x: any) => String(x).toUpperCase());
      if (Array.isArray(disabledStatuses)) patch.disabledStatuses = disabledStatuses.map((x: any) => String(x).toUpperCase());
      if (['template', 'text', 'off'].includes(whatsappMode)) patch.whatsappMode = whatsappMode;
      await config.saveSettings(patch);
      res.json({ settings: await config.settings() });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'save failed' });
    }
  });

  // ── WhatsApp replies (opt-out buttons) ──
  // Works two ways: (1) the server that owns the P91 India webhook forwards the raw Meta body with
  // header X-Notify-Secret = NOTIFY_WEBHOOK_SECRET; (2) this URL is set as the Meta webhook itself
  // (GET verify with NOTIFY_WA_VERIFY_TOKEN, POST signed with NOTIFY_META_APP_SECRET).
  app.get('/api/notify/whatsapp/reply', (req, res) => {
    const q: any = req.query;
    if (q['hub.mode'] === 'subscribe' && process.env.NOTIFY_WA_VERIFY_TOKEN && q['hub.verify_token'] === process.env.NOTIFY_WA_VERIFY_TOKEN) {
      return res.status(200).send(String(q['hub.challenge'] ?? ''));
    }
    res.sendStatus(403);
  });

  app.post('/api/notify/whatsapp/reply', async (req: any, res) => {
    const secret = process.env.NOTIFY_WEBHOOK_SECRET;
    const appSecret = process.env.NOTIFY_META_APP_SECRET;
    const sig = String(req.headers['x-hub-signature-256'] || '');
    const raw: Buffer | undefined = req.rawBody;
    const bySecret = !!secret && req.headers['x-notify-secret'] === secret;
    const bySignature = !!appSecret && !!raw && sig === 'sha256=' + crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
    if (!bySecret && !bySignature) return res.sendStatus(401);
    try {
      const results = [];
      for (const r of buttonReplies(req.body)) results.push({ phone: r.phone, status: await recordReply(r.phone, r.answer) });
      res.json({ ok: true, results });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'reply handling failed' });
    }
  });

  // Who opted out / got the consent message. ?status=OPTED_OUT
  app.get('/api/notify/contacts', authenticate, requireRole(ADMINS), async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const rows = await db.select().from(notifyContactPrefs).where(status ? eq(notifyContactPrefs.status, status) : undefined)
        .orderBy(desc(notifyContactPrefs.updatedAt)).limit(1000);
      res.json({ rows });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'failed' });
    }
  });

  // Admin override, e.g. someone asks to get WhatsApp again: { status: 'OPTED_IN' | 'OPTED_OUT' }
  app.put('/api/notify/contacts/:phone', authenticate, requireRole(ADMINS), async (req, res) => {
    const status = req.body?.status;
    if (!['OPTED_IN', 'OPTED_OUT'].includes(status)) return res.status(400).json({ error: 'status must be OPTED_IN or OPTED_OUT' });
    try {
      const phone = normPhone(req.params.phone);
      await db.insert(notifyContactPrefs).values({ phone, status, reply: 'admin', repliedAt: new Date() })
        .onConflictDoUpdate({ target: notifyContactPrefs.phone, set: { status, reply: 'admin', repliedAt: new Date(), updatedAt: new Date() } });
      res.json({ phone, status });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'failed' });
    }
  });

  // A client (app / other service) reports that an entity changed; the engine re-reads it.
  app.post('/api/notify/signal', authenticate, (req, res) => {
    const { type, id } = req.body || {};
    if ((type !== 'job_card' && type !== 'work_order') || typeof id !== 'string') {
      return res.status(400).json({ error: "body must be { type: 'job_card' | 'work_order', id }" });
    }
    engine.signal(type, id);
    res.status(202).json({ queued: true });
  });

  app.get('/api/notify/outbox', authenticate, requireRole(ADMINS), async (req, res) => {
    try {
      const { status, entityId } = req.query as Record<string, string | undefined>;
      const limit = Math.min(Number(req.query.limit) || 100, 500);
      const conds = [status ? eq(notifyOutbox.status, status) : undefined, entityId ? eq(notifyOutbox.entityId, entityId) : undefined].filter(Boolean) as any[];
      const rows = await db.select().from(notifyOutbox).where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(notifyOutbox.createdAt)).limit(limit);
      res.json({ stats: await engine.outbox.stats(), rows });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'failed to read outbox' });
    }
  });

  // Run one tick now (reconcile + escalations + drain). Super admin only.
  app.post('/api/notify/run', authenticate, requireRole(['SUPER_ADMIN']), async (_req, res) => {
    try {
      const s = await engine.tick();
      res.json(s ?? { busy: true });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'tick failed' });
    }
  });

  // Give a DEAD (or FAILED-and-waiting) message another go.
  app.post('/api/notify/outbox/:id/retry', authenticate, requireRole(ADMINS), async (req, res) => {
    try {
      const rows = await db.update(notifyOutbox)
        .set({ status: 'PENDING', nextAttemptAt: new Date(), lockedUntil: null, maxAttempts: sql`${notifyOutbox.attempts} + 3` })
        .where(and(eq(notifyOutbox.id, req.params.id), sql`${notifyOutbox.status} IN ('DEAD','PENDING')`))
        .returning({ id: notifyOutbox.id });
      if (!rows.length) return res.status(404).json({ error: 'not found or not retryable' });
      void engine.drain();
      res.json({ retried: rows[0].id });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'retry failed' });
    }
  });
}
