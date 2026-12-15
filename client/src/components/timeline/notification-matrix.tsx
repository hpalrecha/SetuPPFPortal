import { Fragment, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Mail, MessageCircle, Smartphone, Bell, BellOff, ArrowUpRight, Building2, Users, Store,
  ClipboardList, Wrench, AlertTriangle, Receipt, Clock, Power,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Notification matrix — LIVE view of the notification engine's rules (/api/notify/rules).
// Five columns: Process · Status · Company (P91) · Detailer · Dealership. Each card is one rule:
// who (level + role), when (on the event, or an escalation after a delay), channels, message.
// What you see here is exactly what the engine sends; admins can switch a rule off/on in place.
// ---------------------------------------------------------------------------

type PartyKey = 'company' | 'detailer' | 'dealership';
type ProcessKey = 'WO' | 'JC' | 'RW' | 'BL';

interface Rule {
  id: string; entity: 'job_card' | 'work_order'; statuses: string[]; cond?: string[];
  anchor: string; offsetMin: number; party: PartyKey; level: 1 | 2 | 3; who: string;
  channels: string[]; event: string; title: string; body: string; wa?: string; enabled?: boolean;
}
interface RulesResponse {
  enabled: boolean;
  settings: { disabledChannels: string[]; disabledStatuses: string[]; whatsappMode: string; dryRun: boolean; testMode: boolean };
  rules: Rule[];
}

// Every status in lifecycle order, so silent ones (no rule) still show as a row.
const LIFECYCLE: { process: ProcessKey; status: string; label: string }[] = [
  { process: 'WO', status: 'DRAFT', label: 'Draft saved' },
  { process: 'WO', status: 'SUBMITTED', label: 'Booked (submitted)' },
  { process: 'WO', status: 'CANCELLED', label: 'Booking cancelled' },
  { process: 'JC', status: 'AWAITING_ACK', label: 'Assigned → partner must accept' },
  { process: 'JC', status: 'ACKNOWLEDGED', label: 'Accepted, team assigned' },
  { process: 'JC', status: 'SCHEDULED', label: 'Scheduled (+ slot reminders)' },
  { process: 'JC', status: 'RESCHEDULED', label: 'Rescheduled (same card)' },
  { process: 'JC', status: 'REACHED', label: 'Team reached site' },
  { process: 'JC', status: 'IN_PROGRESS', label: 'Work in progress' },
  { process: 'JC', status: 'PARTS_PENDING', label: 'Waiting for parts' },
  { process: 'JC', status: 'COMPLETED', label: 'Work finished' },
  { process: 'JC', status: 'PENDING_APPROVAL', label: 'Waiting for dealership approval' },
  { process: 'JC', status: 'APPROVED', label: 'Approved' },
  { process: 'RW', status: 'REWORK_PERMISSION_REQUESTED', label: 'Rework asked — company must permit' },
  { process: 'RW', status: 'REWORK_REQUESTED', label: 'Rework permitted' },
  { process: 'RW', status: 'CHECKUP_SCHEDULED', label: '15-day checkup' },
  { process: 'BL', status: 'PENDING_SALES_INVOICE', label: 'Dealer must upload invoice' },
  { process: 'BL', status: 'INVOICE_RAISED', label: 'Invoice raised' },
  { process: 'BL', status: 'PAYMENT_PENDING', label: 'Payment pending' },
  { process: 'BL', status: 'CLOSED', label: 'Closed + payout' },
];

const PARTY_META: Record<PartyKey, { label: string; sub: string; icon: any; color: string; ladder: string[]; note?: string }> = {
  company: { label: 'Company (P91)', sub: 'us — platform owner', icon: Building2, color: '#008a58',
    ladder: ['Admin (ops)', 'ASM (their dealerships)', 'NSM', 'Manager', 'Super Admin'],
    note: 'Accounts sits outside the ladder: billing messages only, from APPROVED onwards (admins get them if there is no Accounts user).' },
  detailer: { label: 'Detailer', sub: 'detailing shop / person', icon: Users, color: '#c2185b', ladder: ['Assigned detailer / installer', 'Partner Admin', '→ Company Super Admin'],
    note: 'Assigned detailer = Detailing Partner or Installer Partner (same access) or Partner Staff.' },
  dealership: { label: 'Dealership', sub: 'where the work happens', icon: Store, color: '#334155', ladder: ['Sales Person · Customer', 'Showroom Manager', 'Dealership Admin'] },
};
// Company-side roles (see server/companyRoles.ts). Kept in step with the sidebar and the server limits.
const COMPANY_ROLES: { role: string; name: string; scope: string; hidden: string; notified: string }[] = [
  { role: 'Super Admin', name: 'owner', scope: 'everything, every dealership', hidden: 'nothing', notified: 'last escalation step (WhatsApp on the biggest ones)' },
  { role: 'Admin', name: 'operations', scope: 'everything except super-admin-only actions', hidden: 'nothing', notified: 'L1: unassigned bookings, not accepted, overdue, rework permission' },
  { role: 'Manager', name: 'state manager', scope: 'dealerships in the states given to them', hidden: '—', notified: 'company escalations when no ASM / NSM' },
  { role: 'NSM', name: 'National Sales Manager', scope: 'work orders + job cards of every dealership, same actions as Admin', hidden: 'Organization, Catalog, Finance, System pages', notified: 'company escalations when the dealership has no ASM' },
  { role: 'ASM', name: 'Area Sales Manager', scope: 'only the dealerships assigned to them (Users page → Edit → dealerships)', hidden: 'Organization, Catalog, Finance, System, Customers', notified: 'company escalations for their dealerships (first stop)' },
  { role: 'Accounts', name: 'billing team', scope: 'job cards from APPROVED onwards + Payout Settlement + billing dashboard', hidden: 'work orders and every job card before APPROVED (blocked on the server too)', notified: 'approved & ready for billing, invoice raised, payment overdue 30 days' },
];

const PROCESS_META: Record<ProcessKey, { label: string; icon: any; color: string }> = {
  WO: { label: 'Work order', icon: ClipboardList, color: '#7c3aed' },
  JC: { label: 'Job card', icon: Wrench, color: '#2563eb' },
  RW: { label: 'Rework & checkup', icon: AlertTriangle, color: '#c026d3' },
  BL: { label: 'Billing & close', icon: Receipt, color: '#059669' },
};
const WHO: Record<string, string> = {
  admin: 'Admin (ops)', manager: 'Manager', super_admin: 'Super Admin', admin_and_super: 'Admin + Super Admin', asm: 'ASM (their dealerships)', nsm: 'NSM', accounts: 'Accounts',
  assigned_detailer: 'Assigned detailer', partner_admin: 'Partner Admin',
  sales: 'Sales Person', showroom_manager: 'Showroom Manager', dealership_admin: 'Dealership Admin', customer: 'Customer',
};
const LEVEL_COLOR: Record<number, string> = { 1: '#0369a1', 2: '#b45309', 3: '#b91c1c' };
const CH_ICON: Record<string, any> = { WHATSAPP: MessageCircle, EMAIL: Mail, PUSH: Bell, SMS: Smartphone };
const CH_LABEL: Record<string, string> = { WHATSAPP: 'WhatsApp', EMAIL: 'Email', PUSH: 'In-app', SMS: 'SMS' };

const dur = (min: number) => {
  const m = Math.abs(min);
  return m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`;
};
const ANCHOR: Record<string, string> = {
  status_since: 'status', scheduled_at: 'slot', started_at: 'start', completed_at: 'completion', approved_at: 'approval', invoice_raised_at: 'invoice',
};
function whenLabel(r: Rule): { text: string; escalation: boolean } {
  const a = ANCHOR[r.anchor] || r.anchor;
  if (r.offsetMin === 0) return { text: r.anchor === 'status_since' ? 'On the event' : r.anchor === 'scheduled_at' ? 'At the slot' : `On ${a}`, escalation: false };
  if (r.offsetMin < 0) return { text: `${dur(r.offsetMin)} before ${a}`, escalation: false };
  return { text: `${dur(r.offsetMin)} after ${a}${r.anchor === 'status_since' ? ', if not moved' : ''}`, escalation: true };
}

function RuleCard({ r, canEdit, onToggle, busy, settings }: { r: Rule; canEdit: boolean; onToggle: (r: Rule) => void; busy: boolean; settings: RulesResponse['settings'] }) {
  const w = whenLabel(r);
  const off = r.enabled === false;
  const lc = LEVEL_COLOR[r.level] || '#475569';
  const waFallback = r.channels.includes('WHATSAPP') && settings.whatsappMode === 'template' && !r.wa;
  return (
    <div className={`rounded-md border bg-background px-2 py-1.5 space-y-1 ${off ? 'opacity-50' : ''} ${w.escalation ? 'border-l-4 border-l-amber-500' : r.channels.includes('WHATSAPP') ? 'border-l-4 border-l-emerald-600' : ''}`}>
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="text-[10px] font-bold px-1 rounded border" style={{ color: lc, borderColor: lc }}>L{r.level}</span>
        <span className="text-xs font-semibold leading-tight">{WHO[r.who] || r.who}</span>
        <span className={`ml-auto inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap ${w.escalation ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300' : 'bg-muted text-muted-foreground'}`}>
          {w.escalation ? <ArrowUpRight className="h-2.5 w-2.5" /> : <Clock className="h-2.5 w-2.5" />}{w.text}
        </span>
      </div>
      <div className="text-[11px] font-medium leading-snug">{r.title}</div>
      <div className="text-[11px] text-muted-foreground leading-snug">{r.body}</div>
      <div className="flex items-center gap-2 flex-wrap">
        {r.channels.map((c) => {
          const Icon = CH_ICON[c] || Bell;
          const disabled = settings.disabledChannels.includes(c);
          return (
            <span key={c} className={`inline-flex items-center gap-0.5 text-[10px] ${c === 'WHATSAPP' ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-muted-foreground'} ${disabled ? 'line-through' : ''}`}>
              <Icon className="h-3 w-3" />{CH_LABEL[c] || c}
            </span>
          );
        })}
        {r.wa && <span className="text-[10px] text-muted-foreground">tpl: {r.wa}</span>}
        {waFallback && <span className="text-[10px] text-amber-700 dark:text-amber-400">no template → email</span>}
        {r.cond?.length ? <span className="text-[10px] text-muted-foreground">if {r.cond.join(' & ').replace(/_/g, ' ')}</span> : null}
        {canEdit && (
          <button type="button" disabled={busy} onClick={() => onToggle(r)}
            className={`ml-auto inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${off ? 'text-muted-foreground' : 'text-emerald-700 border-emerald-600 dark:text-emerald-400'}`}
            data-testid={`rule-toggle-${r.id}`} title={off ? 'Switch this message on' : 'Switch this message off'}>
            <Power className="h-2.5 w-2.5" />{off ? 'Off' : 'On'}
          </button>
        )}
      </div>
    </div>
  );
}

export function NotificationMatrix() {
  const { user } = useAuth();
  const canEdit = user?.role === 'SUPER_ADMIN' || user?.role === 'ADMIN';
  const [processFilter, setProcessFilter] = useState<ProcessKey | 'ALL'>('ALL');
  const [escalationsOnly, setEscalationsOnly] = useState(false);
  const [hideSilent, setHideSilent] = useState(false);

  const { data, isLoading, error } = useQuery<RulesResponse>({
    queryKey: ['/api/notify/rules'],
    queryFn: async () => (await apiRequest('GET', '/api/notify/rules')).json(),
  });

  const toggle = useMutation({
    mutationFn: async (r: Rule) => (await apiRequest('PUT', `/api/notify/rules/${r.id}`, { enabled: r.enabled === false })).json(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['/api/notify/rules'] }),
  });

  // Rule → its first status (rules spanning several statuses show once, where they start).
  const rows = useMemo(() => {
    const rules = data?.rules || [];
    const byStatus = new Map<string, Rule[]>();
    for (const r of rules) {
      if (escalationsOnly && !whenLabel(r).escalation) continue;
      const k = `${r.entity === 'work_order' ? 'WO' : 'JC'}:${r.statuses[0]}`;
      byStatus.set(k, [...(byStatus.get(k) || []), r]);
    }
    const known = new Set(LIFECYCLE.map((l) => `${l.process === 'WO' ? 'WO' : 'JC'}:${l.status}`));
    const extra = Array.from(byStatus.keys()).filter((k) => !known.has(k)).map((k) => {
      const [ent, status] = k.split(':');
      return { process: (ent === 'WO' ? 'WO' : 'JC') as ProcessKey, status, label: 'Custom' };
    });
    return [...LIFECYCLE, ...extra]
      .filter((l) => processFilter === 'ALL' || l.process === processFilter)
      .map((l) => ({ ...l, rules: byStatus.get(`${l.process === 'WO' ? 'WO' : 'JC'}:${l.status}`) || [] }))
      .filter((l) => !(hideSilent || escalationsOnly) || l.rules.length > 0);
  }, [data, processFilter, escalationsOnly, hideSilent]);

  const groups = useMemo(() => {
    const out: { process: ProcessKey; rows: typeof rows }[] = [];
    for (const r of rows) {
      const last = out[out.length - 1];
      if (last && last.process === r.process) last.rows.push(r);
      else out.push({ process: r.process, rows: [r] });
    }
    return out;
  }, [rows]);

  const parties: PartyKey[] = ['company', 'detailer', 'dealership'];
  const counts = useMemo(() => {
    const rs = (data?.rules || []).filter((r) => r.enabled !== false);
    return { total: rs.length, whatsapp: rs.filter((r) => r.channels.includes('WHATSAPP')).length, escalations: rs.filter((r) => whenLabel(r).escalation).length };
  }, [data]);

  if (isLoading) return <div className="py-10 text-center text-muted-foreground">Loading live rules…</div>;
  if (error || !data) return <div className="py-10 text-center text-muted-foreground">Could not load the notification rules.</div>;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        {parties.map((p) => {
          const m = PARTY_META[p];
          const Icon = m.icon;
          return (
            <Card key={p} style={{ borderTopColor: m.color, borderTopWidth: 3 }}>
              <CardContent className="py-3 space-y-2">
                <div className="flex items-center gap-2">
                  <span className="h-7 w-7 rounded-full flex items-center justify-center" style={{ backgroundColor: m.color }}><Icon className="h-4 w-4 text-white" /></span>
                  <div>
                    <div className="text-sm font-semibold leading-tight">{m.label}</div>
                    <div className="text-[11px] text-muted-foreground">{m.sub}</div>
                  </div>
                </div>
                <div className="flex items-center gap-1 flex-wrap text-[11px]">
                  {m.ladder.map((role, i) => (
                    <Fragment key={role}>
                      {i > 0 && <ArrowUpRight className="h-3 w-3 text-muted-foreground" />}
                      <span className="rounded px-1.5 py-0.5 border" style={{ color: LEVEL_COLOR[Math.min(i + 1, 3)], borderColor: `${LEVEL_COLOR[Math.min(i + 1, 3)]}55` }}><b>L{i + 1}</b> {role}</span>
                    </Fragment>
                  ))}
                </div>
                {m.note && <div className="text-[11px] text-muted-foreground">{m.note}</div>}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Card className="bg-sky-50 border-sky-200 dark:bg-sky-950/30 dark:border-sky-900" style={{ borderLeftColor: PARTY_META.company.color, borderLeftWidth: 3 }} data-testid="company-roles-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2"><Building2 className="h-4 w-4" /> Company roles — who sees and does what</CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-3 text-xs">
            {COMPANY_ROLES.map((r) => (
              <div key={r.role} className="rounded-md border border-sky-200 bg-white p-2.5 shadow-sm dark:bg-sky-950/40 dark:border-sky-900">
                <div className="font-semibold text-sm">{r.role} <span className="font-normal text-muted-foreground">· {r.name}</span></div>
                <div className="mt-1"><b>Sees / acts on:</b> {r.scope}</div>
                <div><b>Hidden:</b> {r.hidden}</div>
                <div><b>Notified:</b> {r.notified}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base flex items-center gap-2"><Bell className="h-4 w-4" /> Notification center — live rules</CardTitle>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(['ALL', 'WO', 'JC', 'RW', 'BL'] as const).map((k) => (
                <button key={k} type="button" onClick={() => setProcessFilter(k)}
                  className={`px-2 py-1 rounded-md border font-medium ${processFilter === k ? 'bg-foreground text-background' : 'hover:bg-muted'}`} data-testid={`matrix-filter-${k}`}>
                  {k === 'ALL' ? 'All' : PROCESS_META[k].label}
                </button>
              ))}
              <button type="button" onClick={() => setEscalationsOnly((v) => !v)}
                className={`px-2 py-1 rounded-md border font-medium inline-flex items-center gap-1 ${escalationsOnly ? 'bg-amber-500 text-white border-amber-500' : 'hover:bg-muted'}`} data-testid="matrix-escalations-only">
                <ArrowUpRight className="h-3 w-3" /> Escalations only
              </button>
              <button type="button" onClick={() => setHideSilent((v) => !v)}
                className={`px-2 py-1 rounded-md border font-medium inline-flex items-center gap-1 ${hideSilent ? 'bg-foreground text-background' : 'hover:bg-muted'}`} data-testid="matrix-hide-silent">
                <BellOff className="h-3 w-3" /> Hide silent
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground pt-1">
            <span><b>{counts.total}</b> active rules · <b>{counts.whatsapp}</b> use WhatsApp · <b>{counts.escalations}</b> escalations</span>
            <span>Engine: <b>{data.enabled ? 'on' : 'legacy'}</b> · WhatsApp mode <b>{data.settings.whatsappMode}</b>{data.settings.dryRun ? ' · DRY RUN' : ''}{data.settings.testMode ? ' · TEST MODE (test OEM only)' : ''}</span>
            {data.settings.disabledChannels.length > 0 && <span className="text-amber-700">Channels off: {data.settings.disabledChannels.join(', ')}</span>}
            <span className="inline-flex items-center gap-1"><span className="h-3 w-1 bg-emerald-600 rounded" /> WhatsApp (paid)</span>
            <span className="inline-flex items-center gap-1"><span className="h-3 w-1 bg-amber-500 rounded" /> escalation — fires only if the status has not moved</span>
            <span>WhatsApp: one opt-out message per phone; "No" → email instead</span>
          </div>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          <table className="w-full min-w-[1150px] text-sm border-collapse">
            <thead className="bg-muted/50">
              <tr className="text-left text-xs">
                <th className="p-2 w-[120px] font-semibold">Process</th>
                <th className="p-2 w-[210px] font-semibold">Status</th>
                {parties.map((p) => {
                  const m = PARTY_META[p];
                  const Icon = m.icon;
                  return <th key={p} className="p-2 font-semibold" style={{ color: m.color }}><span className="inline-flex items-center gap-1.5"><Icon className="h-3.5 w-3.5" /> {m.label}</span></th>;
                })}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const pm = PROCESS_META[g.process];
                const PIcon = pm.icon;
                return g.rows.map((row, i) => {
                  const silent = row.rules.length === 0;
                  const statusOff = data.settings.disabledStatuses.includes(row.status);
                  return (
                    <tr key={`${g.process}-${row.status}`} className={`align-top ${i === 0 ? 'border-t-2' : 'border-t'}`}>
                      {i === 0 && (
                        <td rowSpan={g.rows.length} className="p-2 border-r" style={{ backgroundColor: `${pm.color}0a` }}>
                          <div className="flex flex-col items-start gap-1.5">
                            <span className="h-7 w-7 rounded-full flex items-center justify-center" style={{ backgroundColor: pm.color }}><PIcon className="h-4 w-4 text-white" /></span>
                            <span className="text-xs font-semibold" style={{ color: pm.color }}>{pm.label}</span>
                          </div>
                        </td>
                      )}
                      <td className={`p-2 border-r ${silent ? 'opacity-60' : ''}`}>
                        <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded" style={{ color: pm.color, backgroundColor: `${pm.color}1a` }}>
                          {row.status.replace(/_/g, ' ')}
                        </span>
                        <div className="text-xs font-medium mt-1.5 leading-snug">{row.label}</div>
                        {(silent || statusOff) && (
                          <div className="text-[10px] text-muted-foreground mt-1 inline-flex items-center gap-1"><BellOff className="h-2.5 w-2.5" />{statusOff ? 'Status switched off' : 'Silent — timeline only'}</div>
                        )}
                      </td>
                      {parties.map((p) => {
                        const rs = row.rules.filter((r) => r.party === p).sort((a, b) => a.offsetMin - b.offsetMin || a.level - b.level);
                        return (
                          <td key={p} className="p-2 border-r last:border-r-0 min-w-[250px]">
                            {rs.length === 0 ? <span className="text-[11px] text-muted-foreground/60">—</span> : (
                              <div className="space-y-1.5 border-l-2 pl-2" style={{ borderColor: `${PARTY_META[p].color}55` }}>
                                {rs.map((r) => <RuleCard key={r.id} r={r} canEdit={canEdit} busy={toggle.isPending} onToggle={(x) => toggle.mutate(x)} settings={data.settings} />)}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                });
              })}
            </tbody>
          </table>
        </CardContent>
      </Card>
      <p className="text-[11px] text-muted-foreground">
        Live from the notification engine — changing a rule here changes what is sent, with no deploy. A rule spanning several statuses shows under the first one.
        Plus a daily 09:00 email digest of pending cards to Admins and Super Admins.
      </p>
    </div>
  );
}
