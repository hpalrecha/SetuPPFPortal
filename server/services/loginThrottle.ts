// In-memory brute-force throttle for POST /api/auth/login.
//
// attempt() is called BEFORE the password is checked (and before any ERP call
// on the Director path). If the identifier or client IP is over its limit it
// answers "blocked" (429); otherwise it COUNTS the attempt right away, so a
// burst of parallel requests cannot all slip past the check before the first
// slow login finishes. A successful login refunds it (recordSuccess). Limits:
// 5 attempts per identifier and 20 per client IP in a fixed 15-minute window.
// The repo's validateRateLimit counts every request per IP only, so it cannot
// do this.
//
// The table is bounded (maxEntries). When full, expired entries go first, then
// the oldest NON-blocked ones; a blocked entry is never evicted. If everything
// left is blocked, a NEW key is let through UNCOUNTED (fail open, with a
// rate-limited [security] warning): refusing it would let anyone lock almost
// every user out by filling the table with junk names. Protected identifiers
// (the allowlisted Director login emails, see isProtected) live in their own
// small map that never fills and is never evicted, so they are always counted.
//
// Per-IP counting needs the real client IP. Behind nginx/an AWS LB, req.ip is
// the proxy's address unless TRUST_PROXY is set (server/index.ts); counting the
// proxy would let 20 bad logins lock EVERYONE out, so private/loopback
// addresses are not IP-limited (throttleIp -> null). Per-identifier limits
// still apply. Single-process memory: limits are per server instance.

export interface ThrottleOptions {
  maxPerIdentifier?: number;
  maxPerIp?: number;
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
  /** Identifiers that must always be counted (Director logins). */
  isProtected?: (identifier: string) => boolean;
  /** Where the "table full" warning goes (default console.warn), at most once a minute. */
  warn?: (message: string) => void;
}

export type ThrottleVerdict = { blocked: false } | { blocked: true; retryAfterSec: number };

interface Bucket {
  count: number;
  resetAt: number;
}

export function normalizeLoginIdentifier(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Client IP to count, or null when it is a private/loopback (proxy) address. */
export function throttleIp(ip: string | undefined | null): string | null {
  if (!ip) return null;
  let v = ip.trim().toLowerCase();
  if (v.startsWith('::ffff:')) v = v.slice(7);
  if (!v) return null;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(v);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 127 || a === 10 || a === 0) return null;
    if (a === 172 && b >= 16 && b <= 31) return null;
    if (a === 192 && b === 168) return null;
    if (a === 169 && b === 254) return null;
    return v;
  }
  if (v === '::1' || v === '::' || /^f[cd][0-9a-f]{2}:/.test(v) || /^fe[89ab][0-9a-f]:/.test(v)) return null;
  return v;
}

/**
 * TRUST_PROXY env value -> Express "trust proxy" setting. "true"/"false" are
 * booleans (a literal "true" string would make Express throw at boot), digits
 * are a hop count, anything else is passed through (e.g. "loopback, uniquelocal").
 * Blank/unset -> undefined (leave Express's default).
 */
export function parseTrustProxy(raw: string | undefined): boolean | number | string | undefined {
  const v = (raw || '').trim();
  if (!v) return undefined;
  const lower = v.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

export class LoginThrottle {
  private readonly byId = new Map<string, Bucket>();
  private readonly byIp = new Map<string, Bucket>();
  /** Protected identifiers only: bounded by the allowlist, never evicted. */
  private readonly byProtected = new Map<string, Bucket>();
  private readonly maxPerIdentifier: number;
  private readonly maxPerIp: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly isProtected: (identifier: string) => boolean;
  private readonly warn: (message: string) => void;
  private lastWarnAt = -Infinity;
  /** After a scan finds no room, skip re-scanning a full map until this time. */
  private readonly noRoomUntil = new WeakMap<Map<string, Bucket>, number>();

  constructor(opts: ThrottleOptions = {}) {
    this.maxPerIdentifier = opts.maxPerIdentifier ?? 5;
    this.maxPerIp = opts.maxPerIp ?? 20;
    this.windowMs = opts.windowMs ?? 15 * 60_000;
    this.maxEntries = opts.maxEntries ?? 50_000;
    this.now = opts.now ?? Date.now;
    this.isProtected = opts.isProtected ?? (() => false);
    this.warn = opts.warn ?? ((m) => console.warn(m));
  }

  /** Blocked -> answer 429. Otherwise the attempt is counted NOW (refunded by recordSuccess). */
  attempt(identifier: string, ip: string | null): ThrottleVerdict {
    const now = this.now();
    let retryAt = 0;
    const idMap = identifier && this.isProtected(identifier) ? this.byProtected : this.byId;
    const id = identifier ? this.live(idMap, identifier, now) : undefined;
    if (id && id.count >= this.maxPerIdentifier) retryAt = Math.max(retryAt, id.resetAt);
    const byIp = ip ? this.live(this.byIp, ip, now) : undefined;
    if (byIp && byIp.count >= this.maxPerIp) retryAt = Math.max(retryAt, byIp.resetAt);
    if (retryAt) return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((retryAt - now) / 1000)) };

    // Count the attempt. A NEW key that does not fit (table full of blocked
    // entries) goes through uncounted rather than being refused.
    if (identifier) {
      if (id || idMap === this.byProtected || this.makeRoom(this.byId, this.maxPerIdentifier, now)) {
        this.bump(idMap, identifier, id, now);
      } else {
        this.warnFull('identifier', now);
      }
    }
    if (ip) {
      if (byIp || this.makeRoom(this.byIp, this.maxPerIp, now)) this.bump(this.byIp, ip, byIp, now);
      else this.warnFull('IP', now);
    }
    return { blocked: false };
  }

  /** A successful login: clear the identifier and refund this attempt's IP slot. */
  recordSuccess(identifier: string, ip: string | null): void {
    if (identifier) {
      this.byId.delete(identifier);
      this.byProtected.delete(identifier);
    }
    if (ip) {
      const b = this.byIp.get(ip);
      if (b) {
        b.count--;
        if (b.count <= 0) this.byIp.delete(ip);
      }
    }
  }

  /** Size of the bounded (unprotected) tables. */
  size(): number {
    return Math.max(this.byId.size, this.byIp.size);
  }

  private warnFull(kind: string, now: number): void {
    if (now - this.lastWarnAt < 60_000) return;
    this.lastWarnAt = now;
    this.warn(
      `[security] login throttle ${kind} table is full of blocked entries (${this.maxEntries}); ` +
        'new names are let through uncounted. Possible identifier-spraying attack.',
    );
  }

  private live(map: Map<string, Bucket>, key: string, now: number): Bucket | undefined {
    const b = map.get(key);
    if (b && b.resetAt <= now) {
      map.delete(key);
      return undefined;
    }
    return b;
  }

  private bump(map: Map<string, Bucket>, key: string, existing: Bucket | undefined, now: number): void {
    if (existing) existing.count++;
    else map.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  /**
   * Ensure there is room for one new key. Drops expired buckets, then the
   * oldest NON-blocked ones (Map keeps insertion order). Never evicts a
   * blocked bucket; returns false when only blocked buckets remain (and then
   * does not re-scan for a second, so a full table cannot be used to burn CPU).
   */
  private makeRoom(map: Map<string, Bucket>, limit: number, now: number): boolean {
    if (map.size < this.maxEntries) return true;
    if ((this.noRoomUntil.get(map) ?? 0) > now) return false; // scanned < 1 s ago
    const doomed: string[] = [];
    map.forEach((b, k) => {
      if (b.resetAt <= now) doomed.push(k);
    });
    doomed.forEach((k) => map.delete(k));
    if (map.size < this.maxEntries) return true;
    // Free ~10% at once so a full table is not re-scanned on every request.
    const target = Math.max(0, this.maxEntries - Math.max(1, Math.floor(this.maxEntries / 10)));
    const evict: string[] = [];
    let remaining = map.size;
    map.forEach((b, k) => {
      if (remaining > target && b.count < limit) {
        evict.push(k);
        remaining--;
      }
    });
    evict.forEach((k) => map.delete(k));
    if (map.size < this.maxEntries) return true;
    this.noRoomUntil.set(map, now + 1000);
    return false;
  }
}
