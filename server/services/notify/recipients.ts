// Resolves a rule's "who" to real people, read-only. Keeps brand isolation: a user tied to an
// OEM only hears about that OEM's work. If nobody active sits at the asked level, the message
// climbs the party's ladder (see LADDER) so it is never silently lost.
import { db } from '../../db';
import { users, oems } from '@shared/schema';
import { eq, inArray } from 'drizzle-orm';
import { LADDER, type Party, type Who } from './rules';

export interface Recipient {
  key: string;             // stable id for dedup: user id, or "customer:<phone|email>"
  userId?: string;
  name?: string;
  email?: string | null;
  phone?: string | null;
}

type U = typeof users.$inferSelect;

const ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'NSM', 'ASM', 'ACCOUNTS', 'PARTNER_ADMIN', 'SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN'] as const;

function excluded(): Set<string> {
  return new Set((process.env.REMINDER_EXCLUDE_EMAILS || '').split(/[\s,]+/).map(e => e.trim().toLowerCase()).filter(Boolean));
}

// One directory per tick / signal: role holders loaded in a single query, plus any directly
// referenced users (assigned detailer, sales person) fetched on demand and memoised. Dropped
// with the tick, so nothing grows across runs.
export class Directory {
  private byRole = new Map<string, U[]>();
  private byId = new Map<string, U | null>();
  private skip = excluded();
  private scope: string[] = [];   // test mode: only users of these OEMs may receive anything
  // Demo brands (oems.is_demo): their work is heard only by users of that same brand, never by
  // company-wide staff, so recording or testing a demo job never messages real people.
  private demoOems = new Set<string>();

  static async load(testOemIds: string[] = []): Promise<Directory> {
    const d = new Directory();
    d.scope = testOemIds;
    const rows = await db.select().from(users).where(inArray(users.role, ROLES as any));
    for (const o of await db.select({ id: oems.id }).from(oems).where(eq(oems.isDemo, true))) d.demoOems.add(o.id);
    for (const u of rows) {
      d.byId.set(u.id, u);
      if (!d.ok(u)) continue;
      const list = d.byRole.get(u.role) || [];
      list.push(u);
      d.byRole.set(u.role, list);
    }
    return d;
  }

  private ok(u: U | null | undefined): u is U {
    return !!u && u.isActive !== false && !(u.email && this.skip.has(u.email.toLowerCase()))
      && (!this.scope.length || (!!u.oemId && this.scope.includes(u.oemId)));
  }

  async user(id?: string | null): Promise<U | null> {
    if (!id) return null;
    if (!this.byId.has(id)) {
      const [u] = await db.select().from(users).where(inArray(users.id, [id]));
      this.byId.set(id, u || null);
    }
    const u = this.byId.get(id) || null;
    return this.ok(u) ? u : null;
  }

  role(role: string, wo: any, scope?: (u: U) => boolean): U[] {
    const demo = !!wo?.oemId && this.demoOems.has(wo.oemId);
    return (this.byRole.get(role) || []).filter(u =>
      (demo ? u.oemId === wo.oemId : (!u.oemId || !wo?.oemId || u.oemId === wo.oemId)) && (!scope || scope(u)));
  }

  /** A demo-brand job may only reach users of that brand (see demoOems). */
  allowsFor(u: U, wo: any): boolean {
    return !wo?.oemId || !this.demoOems.has(wo.oemId) || u.oemId === wo.oemId;
  }
}

const asR = (u: U): Recipient => ({ key: u.id, userId: u.id, name: u.name, email: u.email, phone: u.phone });

async function direct(who: Who, jc: any, wo: any, dir: Directory): Promise<Recipient[]> {
  switch (who) {
    case 'admin': return dir.role('ADMIN', wo).map(asR);
    case 'manager': return dir.role('MANAGER', wo).map(asR);
    case 'super_admin': return dir.role('SUPER_ADMIN', wo).map(asR);
    case 'admin_and_super': return [...dir.role('ADMIN', wo), ...dir.role('SUPER_ADMIN', wo)].map(asR);
    case 'nsm': return dir.role('NSM', wo).map(asR);
    case 'asm': return dir.role('ASM', wo, u => !!wo?.dealershipId && ((u.allowedDealershipIds as string[] | null) || []).includes(wo.dealershipId)).map(asR);
    case 'accounts': return dir.role('ACCOUNTS', wo).map(asR);
    case 'assigned_detailer': {
      const u = await dir.user(jc?.assignedInstallerId);
      return u && dir.allowsFor(u, wo) ? [asR(u)] : [];
    }
    case 'partner_admin': {
      const pid = jc?.partnerId || wo?.assignedPartnerId;
      return pid ? dir.role('PARTNER_ADMIN', wo, u => u.partnerId === pid).map(asR) : [];
    }
    case 'sales': {
      const u = (await dir.user(wo?.salesPersonId)) || (await dir.user(wo?.createdByUserId));
      return u && dir.allowsFor(u, wo) ? [asR(u)] : [];
    }
    case 'showroom_manager': return dir.role('SHOWROOM_MANAGER', wo, u => u.showroomId === wo?.showroomId).map(asR);
    case 'dealership_admin': return dir.role('DEALERSHIP_ADMIN', wo, u => u.dealershipId === wo?.dealershipId).map(asR);
    case 'customer': {
      const phone = wo?.customerPhone, email = wo?.customerEmail;
      if (!phone && !email) return [];
      return [{ key: `customer:${phone || email}`, name: wo?.customerName || 'Customer', phone, email }];
    }
  }
}

// Resolve with ladder climb: asked level first, then each higher level of the same party.
export async function resolve(party: Party, who: Who, jc: any, wo: any, dir: Directory): Promise<Recipient[]> {
  const first = await direct(who, jc, wo, dir);
  if (first.length || who === 'customer') return dedupe(first);
  // Accounts is outside the ladder: with no accounts user, admins get it instead.
  if (who === 'accounts') return dedupe(await direct('admin', jc, wo, dir));
  const ladder = LADDER[party];
  for (let i = ladder.indexOf(who) + 1; i > 0 && i < ladder.length; i++) {
    const next = await direct(ladder[i], jc, wo, dir);
    if (next.length) return dedupe(next);
  }
  return [];
}

function dedupe(list: Recipient[]): Recipient[] {
  const seen = new Set<string>();
  return list.filter(r => !seen.has(r.key) && seen.add(r.key));
}
