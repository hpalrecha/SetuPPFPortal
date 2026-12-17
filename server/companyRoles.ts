// Roles that reuse an existing role's permissions, plus the extra limits each one carries.
//
//   NSM               National Sales Manager: acts like ADMIN on work orders / job cards of every
//                     dealership; no setup (organization, catalog config, users, system) and no
//                     finance (pricing, commissions, payouts).
//   ASM               Area Sales Manager: same as NSM, but only for the dealerships listed in
//                     users.allowed_dealership_ids (read fresh on every request).
//   ACCOUNTS          Accounts team: sees a job card only from APPROVED onwards, plus payout
//                     settlement. Work orders and every earlier status are hidden, server-side.
//   INSTALLER_PARTNER Same access as DETAILING_PARTNER, separate name.
//
// `authenticate` swaps req.user.role to the base role (so every existing role check just works)
// and keeps the real one in req.user.roleName. The guards below add the limits in one place.
import type { Request } from 'express';
import { storage } from './storage.js';
import { db } from './db';
import { sql } from 'drizzle-orm';

export const COMPANY_ROLES = ['NSM', 'ASM', 'ACCOUNTS'] as const;
const BASE_ROLE: Record<string, string> = {
  NSM: 'ADMIN',
  ASM: 'ADMIN',
  ACCOUNTS: 'ADMIN',
  INSTALLER_PARTNER: 'DETAILING_PARTNER',
};

export const baseRole = (role: string): string => BASE_ROLE[role] ?? role;
export const isAliasRole = (role: string): boolean => role in BASE_ROLE;
/** DB-level "is this user a detailer" (DETAILING_PARTNER or its INSTALLER_PARTNER twin). */
export const DETAILER_ROLES = ['DETAILING_PARTNER', 'INSTALLER_PARTNER'];
export const STAFF_DB_ROLES = ['PARTNER_STAFF', ...DETAILER_ROLES];

/** Job-card statuses the accounts team may see (APPROVED and everything after it). */
export const POST_APPROVAL_STATUSES = [
  'APPROVED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING', 'CLOSED',
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const starts = (path: string, prefixes: string[]) =>
  prefixes.some((p) => path === p || path.startsWith(p + '/') || path.startsWith(p + '?'));

// Setup and system areas: hidden for all three company roles (any method).
const SYSTEM_PREFIXES = [
  '/api/admin', '/api/system-settings', '/api/notify', '/api/notification-templates', '/api/notification-logs',
  '/api/test', '/api/test-email', '/api/test-whatsapp', '/api/audit-logs', '/api/reports',
  '/api/pricing', '/api/pricing-rules', '/api/commission-rules', '/api/oem-royalty-rules',
];
// Setup data they may read (dropdowns, names) but never change.
const READ_ONLY_PREFIXES = [
  '/api/oems', '/api/dealerships', '/api/showrooms', '/api/allocations', '/api/allocations-with-categories',
  '/api/users', '/api/services', '/api/service-categories', '/api/vehicle-models', '/api/vehicle-variants',
  '/api/knowledge-hub', '/api/partners', '/api/sales-persons', '/api/partner-staff', '/api/p91',
  '/api/vehicle-brands', '/api/vehicle-data', '/api/installers', '/api/detailing-partners', '/api/staff',
];
const READ_POSTS = ['/api/partners/bulk', '/api/work-orders/bulk'];
// Money: hidden for NSM / ASM, open for ACCOUNTS.
const FINANCE_PREFIXES = [
  '/api/payouts', '/api/commissions', '/api/commissions-for-settlement', '/api/oem-royalty-calculations',
  '/api/job-card-payouts', '/api/job-card-payout-lines',
];

/** Returns an error message when the request is outside the role's area, else null. */
export async function companyRoleBlock(req: Request, user: { roleName?: string; allowedDealershipIds?: string[] }): Promise<string | null> {
  const role = user.roleName;
  if (!role || !(COMPANY_ROLES as readonly string[]).includes(role)) return null;
  const path = req.originalUrl.split('?')[0];
  // POST endpoints that only read (bulk lookups by id list) count as reads.
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !READ_POSTS.includes(path);

  // A super admin "viewing as" this user must always be able to leave.
  if (path.startsWith('/api/admin/view-as')) return null;
  if (starts(path, SYSTEM_PREFIXES)) return 'Not available for your role';
  if (write && starts(path, READ_ONLY_PREFIXES)) return 'Not available for your role';

  if (role === 'NSM' || role === 'ASM') {
    if (starts(path, FINANCE_PREFIXES)) return 'Not available for your role';
    if (role === 'ASM') {
      if (starts(path, ['/api/customers'])) return 'Not available for your role';
      return asmEntityBlock(req, path, user.allowedDealershipIds ?? []);
    }
    return null;
  }

  // ACCOUNTS
  if (starts(path, ['/api/customers', '/api/dashboard'])) return 'Not available for your role';
  if (starts(path, ['/api/work-orders'])) {
    if (path === '/api/work-orders/bulk') return null;
    const id = path.split('/')[3];
    if (write || !id || !UUID.test(id)) return 'Not available for your role';
    const cards = await storage.getJobCards({ workOrderId: id } as any);
    return cards.some((c: any) => POST_APPROVAL_STATUSES.includes(c.status)) ? null : 'Not available for your role';
  }
  if (starts(path, ['/api/job-cards'])) {
    const id = path.split('/')[3];
    if (id && UUID.test(id)) {
      const card = await storage.getJobCard(id);
      if (card && !POST_APPROVAL_STATUSES.includes(card.status as string)) return 'This job card is not approved yet';
    } else if (write) {
      return 'Not available for your role';
    }
  }
  return null;
}

// ASM: any single work order / job card must belong to one of their dealerships; a new work
// order must be for one of them too. Lists are filtered in their routes (filterRowsForAsm).
async function asmEntityBlock(req: Request, path: string, allowed: string[]): Promise<string | null> {
  const seg = path.split('/');
  const id = seg[3];
  if (starts(path, ['/api/work-orders'])) {
    if (id && UUID.test(id)) {
      const wo = await storage.getWorkOrder(id);
      return !wo || allowed.includes(wo.dealershipId) ? null : 'This dealership is not assigned to you';
    }
    if (req.method === 'POST' && path === '/api/work-orders') {
      const body: any = req.body;
      const ids = (Array.isArray(body) ? body : Array.isArray(body?.workOrders) ? body.workOrders : [body])
        .map((b: any) => b?.dealershipId).filter(Boolean);
      // Body may not be parsed yet for multipart; the dealership check then happens on the next read.
      return ids.every((d: string) => allowed.includes(d)) ? null : 'This dealership is not assigned to you';
    }
    return null;
  }
  if (starts(path, ['/api/job-cards']) && id && UUID.test(id)) {
    const card = await storage.getJobCard(id);
    if (!card) return null;
    const wo = await storage.getWorkOrder(card.workOrderId);
    return wo && allowed.includes(wo.dealershipId) ? null : 'This dealership is not assigned to you';
  }
  return null;
}

/** Narrow a list for ASM (rows with dealershipId or workOrderId) and ACCOUNTS (job-card status). */
export async function scopeJobCardsForRole(user: any, cards: any[]): Promise<any[]> {
  if (user.roleName === 'ACCOUNTS') return cards.filter((c) => POST_APPROVAL_STATUSES.includes(c.status));
  if (user.roleName !== 'ASM') return cards;
  const allowed: string[] = user.allowedDealershipIds ?? [];
  const woIds = Array.from(new Set(cards.map((c) => c.workOrderId).filter(Boolean)));
  if (!woIds.length) return [];
  const wos = await storage.getWorkOrders({ workOrderIds: woIds, limit: woIds.length } as any);
  const ok = new Set(wos.filter((w: any) => allowed.includes(w.dealershipId)).map((w: any) => w.id));
  return cards.filter((c) => ok.has(c.workOrderId));
}

export function scopeWorkOrdersForRole(user: any, rows: any[]): any[] {
  if (user.roleName === 'ASM') {
    const allowed: string[] = user.allowedDealershipIds ?? [];
    return rows.filter((w) => allowed.includes(w.dealershipId));
  }
  if (user.roleName === 'ACCOUNTS') return [];
  return rows;
}

// ---- ASM coverage by state --------------------------------------------------------------------
// An ASM covers the dealerships ticked for them plus every dealership in their states
// (users.allowed_states). Dealership.state is mostly blank, so a dealership is "in" a state when it
// or any of its showrooms is. State names are compared loosely ("AndhraPradesh" = "Andhra Pradesh").
export const stateKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

let stateCache: { at: number; byState: Map<string, { label: string; ids: Set<string> }> } | null = null;

/** state key -> { label, dealership ids }, cached for 60 s. */
export async function dealershipsByState() {
  if (stateCache && Date.now() - stateCache.at < 60_000) return stateCache.byState;
  const r: any = await db.execute(sql`
    SELECT trim(state) AS state, dealership_id AS id FROM showrooms
     WHERE state IS NOT NULL AND trim(state) <> '' AND dealership_id IS NOT NULL
    UNION
    SELECT trim(state), id FROM dealerships WHERE state IS NOT NULL AND trim(state) <> ''`);
  const byState = new Map<string, { label: string; ids: Set<string> }>();
  for (const row of (r?.rows ?? r) as { state: string; id: string }[]) {
    const k = stateKey(row.state);
    if (!k) continue;
    if (!byState.has(k)) byState.set(k, { label: row.state, ids: new Set() });
    const e = byState.get(k)!;
    if (row.state.includes(' ') && !e.label.includes(' ')) e.label = row.state; // prefer "Andhra Pradesh"
    e.ids.add(row.id);
  }
  stateCache = { at: Date.now(), byState };
  return byState;
}

/** Effective dealership ids for an ASM: ticked ids plus everything in their states. */
export async function asmDealershipIds(ids: string[] | null | undefined, states: string[] | null | undefined): Promise<string[]> {
  const out = new Set(ids ?? []);
  if (states?.length) {
    const byState = await dealershipsByState();
    for (const st of states) byState.get(stateKey(st))?.ids.forEach((id) => out.add(id));
  }
  return Array.from(out);
}
