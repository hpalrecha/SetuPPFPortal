// Runtime configuration of the engine: live rules + switches. Everything here can change
// without a deploy:
//   - rules:    code defaults (rules.ts) merged with notify_rules rows (replace / add / disable)
//   - settings: system_settings key 'notify' → { disabledChannels, disabledStatuses, whatsappMode }
// Test mode is process-local on purpose (env only), so a test run on one machine can never put
// another server sharing the database into test mode:
//   NOTIFY_TEST_OEM_IDS   only entities (and recipients) of these OEMs are processed
//   NOTIFY_REDIRECT_PHONE every phone delivery goes here instead
//   NOTIFY_REDIRECT_EMAIL every email delivery goes here instead
// Cached for 30s; writes through the API invalidate at once.
import { db } from '../../db';
import { notifyRules, systemSettings } from '@shared/schema';
import { eq } from 'drizzle-orm';
import { DEFAULT_RULES, type Rule } from './rules';

export interface Settings {
  disabledChannels: string[];
  disabledStatuses: string[];
  whatsappMode: 'template' | 'text' | 'off';
  dryRun: boolean;
  test: { oemIds: string[]; redirectPhone?: string; redirectEmail?: string };
}

const list = (v?: string) => (v || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
const TTL = 30_000;
let cache: { at: number; rules: Rule[]; byId: Map<string, Rule>; settings: Settings } | null = null;

function envSettings(): Settings {
  return {
    disabledChannels: list(process.env.NOTIFY_DISABLED_CHANNELS).map(x => x.toUpperCase()),
    disabledStatuses: list(process.env.NOTIFY_DISABLED_STATUSES).map(x => x.toUpperCase()),
    whatsappMode: ((process.env.NOTIFY_WHATSAPP_MODE || 'template').toLowerCase() as Settings['whatsappMode']),
    dryRun: process.env.NOTIFY_DRY_RUN === 'true',
    test: {
      oemIds: list(process.env.NOTIFY_TEST_OEM_IDS),
      redirectPhone: process.env.NOTIFY_REDIRECT_PHONE || undefined,
      redirectEmail: process.env.NOTIFY_REDIRECT_EMAIL || undefined,
    },
  };
}

async function load() {
  const settings = envSettings();
  try {
    const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, 'notify'));
    const v: any = row?.value || {};
    if (Array.isArray(v.disabledChannels)) settings.disabledChannels = Array.from(new Set([...settings.disabledChannels, ...v.disabledChannels.map((x: string) => x.toUpperCase())]));
    if (Array.isArray(v.disabledStatuses)) settings.disabledStatuses = Array.from(new Set([...settings.disabledStatuses, ...v.disabledStatuses.map((x: string) => x.toUpperCase())]));
    if (!process.env.NOTIFY_WHATSAPP_MODE && ['template', 'text', 'off'].includes(v.whatsappMode)) settings.whatsappMode = v.whatsappMode;
  } catch (e) {
    console.error('[notify] settings load failed, using env', e);
  }

  const byId = new Map(DEFAULT_RULES.map(r => [r.id, { ...r }]));
  try {
    for (const o of await db.select().from(notifyRules)) {
      const base = byId.get(o.id);
      const rule = o.rule ? ({ ...(base || {}), ...(o.rule as any), id: o.id } as Rule) : base;
      if (!rule || !validRule(rule)) { if (o.rule) console.warn(`[notify] ignoring invalid rule override ${o.id}`); continue; }
      byId.set(o.id, { ...rule, enabled: o.enabled });
    }
  } catch (e) {
    console.error('[notify] rule overrides load failed, using defaults', e);
  }
  const rules = Array.from(byId.values());
  cache = { at: Date.now(), rules, byId: new Map(rules.map(r => [r.id, r])), settings };
  return cache;
}

async function current() {
  return cache && Date.now() - cache.at < TTL ? cache : load();
}

export async function activeRules(): Promise<Rule[]> {
  const c = await current();
  return c.rules.filter(r => r.enabled !== false && !r.statuses.every(s => c.settings.disabledStatuses.includes(s)));
}
export async function allRules(): Promise<Rule[]> { return (await current()).rules; }
export async function ruleById(id: string): Promise<Rule | undefined> { return (await current()).byId.get(id); }
export async function settings(): Promise<Settings> { return (await current()).settings; }
export function invalidate(): void { cache = null; }

export function validRule(r: any): r is Rule {
  return r && typeof r.id === 'string' && (r.entity === 'job_card' || r.entity === 'work_order')
    && Array.isArray(r.statuses) && r.statuses.length > 0 && typeof r.anchor === 'string'
    && Number.isFinite(r.offsetMin) && typeof r.party === 'string' && typeof r.who === 'string'
    && Array.isArray(r.channels) && r.channels.length > 0 && typeof r.title === 'string' && typeof r.body === 'string';
}

export async function saveRule(id: string, rule: Partial<Rule> | null, enabled: boolean, by?: string): Promise<void> {
  const values = { id, rule: rule as any, enabled, updatedBy: by ?? null, updatedAt: new Date() };
  await db.insert(notifyRules).values(values).onConflictDoUpdate({ target: notifyRules.id, set: values });
  invalidate();
}

export async function resetRule(id: string): Promise<void> {
  await db.delete(notifyRules).where(eq(notifyRules.id, id));
  invalidate();
}

export async function saveSettings(patch: Partial<Pick<Settings, 'disabledChannels' | 'disabledStatuses' | 'whatsappMode'>>): Promise<void> {
  const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, 'notify'));
  const value = { ...((row?.value as any) || {}), ...patch };
  await db.insert(systemSettings).values({ key: 'notify', value } as any)
    .onConflictDoUpdate({ target: systemSettings.key, set: { value } as any });
  invalidate();
}
