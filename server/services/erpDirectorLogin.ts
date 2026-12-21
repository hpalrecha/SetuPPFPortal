// ERP-backed sign-in for P91's Director / Managing Director ONLY.
//
// VAS keeps its own users table with bcrypt passwords. The MD and Director must
// get SUPER_ADMIN in VAS from their ERPNext designation without someone
// hand-creating their account. When a normal VAS login fails, AuthService.login
// asks this module once, and it walks these gates in order (any "no" = today's
// 401):
//
//   0. Feature on? Needs VAS_DIRECTOR_EMAILS plus at least one complete ERP
//      site: Just Signs (ERP_BASE_URL + ERPNEXT_API_KEY + ERPNEXT_API_SECRET)
//      and/or P91 (ERP_P91_BASE_URL + ERP_P91_API_KEY + ERP_P91_API_SECRET),
//      https only. A half-configured or http site turns the feature OFF.
//   1. Is the typed identifier a login email on the VAS_DIRECTOR_EMAILS
//      allowlist? If not, stop here: NO ERP call is made, no password leaves
//      VAS. Each entry pins the ERP site AND user whose password may unlock it:
//      "login@x=justsigns:erpuser@y" or "login@x=p91:erpuser@y". An entry
//      without a site is a config error (feature off).
//      Only one director check per login email runs at a time.
//   2. With each site's API key, query EVERY configured site. Across all sites
//      exactly ONE active Employee may have user_id or company_email equal to
//      that email; it must have a designation of exactly "Director" or
//      "Managing Director" and a user_id EXACTLY equal to the pinned ERP user.
//      0 or >1 matches, a failed site lookup, a non-director, or a different
//      user_id (e.g. HR re-linked the Employee) -> refused + audited. (No
//      password is sent for this.)
//   3. Only then: on the SAME site where that Employee was found, does ERP
//      accept the password when logging in AS the pinned user_id (200 +
//      "Logged In"), and does get_logged_user return that same user_id? Fail
//      closed on anything else. The ERP session is always logged out again.
//      The VAS account email is the allowlisted login email.
//   4. The VAS account, matched on the email column only (never username or
//      phone):
//        - none              -> create it as SUPER_ADMIN (unusable password hash)
//        - SUPER_ADMIN/ADMIN -> sign in as that row, role unchanged
//        - any other role    -> REFUSE + audit/alert; never promoted. An admin
//                               resolves the conflict by hand.
//        - deactivated       -> stays locked out
//      Created accounts and ERP-path sign-ins are written to the audit log.
//
// NOTE: ERP_BASE_URL / ERPNEXT_API_* point at the Just Signs ERPNext site
// (where HP and Nidhi are); ERP_P91_* at the P91 ERPNext site.
//
// The ERP password is never stored or logged. This module imports nothing that
// touches the database; storage is injected (DirectorLoginDeps) so it is
// unit-testable.

export const DIRECTOR_VAS_ROLE = 'SUPER_ADMIN';

const DIRECTOR_DESIGNATIONS = new Set(['director', 'managing director']);

/** Exact "Director" / "Managing Director", ignoring case and runs of whitespace. */
export function isDirectorDesignation(designation: unknown): boolean {
  if (typeof designation !== 'string') return false;
  const normalized = designation.trim().replace(/\s+/g, ' ').toLowerCase();
  return DIRECTOR_DESIGNATIONS.has(normalized);
}

/** Lower-cased, trimmed email, or '' when the value is not an email. */
export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') return '';
  const v = value.trim().toLowerCase();
  return /^[^\s@,]+@[^\s@,]+$/.test(v) ? v : '';
}

// ------------------------------------------------------------------ config

type Env = Record<string, string | undefined>;

/**
 * ERP_BASE_URL (same name Pulse uses). Only an https:// URL is accepted; an
 * unset, malformed or plain-http value turns the feature off.
 */
export function erpBaseUrlFromEnv(env: Env = process.env): string | null {
  const raw = (env.ERP_BASE_URL || '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/** ERPNEXT_API_KEY + ERPNEXT_API_SECRET (same names as Pulse's ERP sync). */
export function erpApiTokenFromEnv(env: Env = process.env): string | undefined {
  const key = (env.ERPNEXT_API_KEY || '').trim();
  const secret = (env.ERPNEXT_API_SECRET || '').trim();
  return key && secret ? `${key}:${secret}` : undefined;
}

export type ErpSiteName = 'justsigns' | 'p91';
const SITE_NAMES: ErpSiteName[] = ['justsigns', 'p91'];

/** Where a Director's ERP login lives: the site AND the user id on that site. */
export interface DirectorPin {
  site: ErpSiteName;
  userId: string;
}

/**
 * VAS_DIRECTOR_EMAILS: comma-separated "loginEmail=site:erpUserId" entries, e.g.
 *   hp@justsigns.co.in=justsigns:hp@justsigns.co.in,
 *   nidhi@justsigns.co.in=justsigns:nidhipalrecha6@gmail.com,
 *   tushar7436@gmail.com=p91:tushar7436@gmail.com
 * site: "justsigns" = the ERP_BASE_URL site, "p91" = the ERP_P91_* site.
 * Frappe user ids are per site, so BOTH are pinned. Trimmed, lower-cased.
 * Any malformed entry (no "=", no site prefix, unknown site, bad email, the
 * same login twice) is an error and turns the whole feature off (fail closed).
 * `loginEmails` lists every login email named, valid or not (they stay
 * reserved and throttle-protected even when the setting is broken).
 */
export function parseDirectorAllowlist(raw: string | undefined): {
  entries: Map<string, DirectorPin>;
  loginEmails: Set<string>;
  errors: string[];
} {
  const entries = new Map<string, DirectorPin>();
  const loginEmails = new Set<string>();
  const errors: string[] = [];
  (raw || '').split(',').forEach((entry, i) => {
    const text = entry.trim();
    if (!text) return;
    const where = `VAS_DIRECTOR_EMAILS entry ${i + 1} ("${text}")`;
    const eq = text.indexOf('=');
    const login = normalizeEmail(eq === -1 ? text : text.slice(0, eq));
    if (login) loginEmails.add(login);
    if (eq === -1) {
      errors.push(`${where}: missing "=site:erpUserId" (the ERP site must be pinned)`);
      return;
    }
    if (!login) {
      errors.push(`${where}: login is not an email`);
      return;
    }
    const pin = text.slice(eq + 1).trim();
    const colon = pin.indexOf(':');
    if (colon === -1) {
      errors.push(`${where}: missing ERP site prefix, expected "justsigns:" or "p91:"`);
      return;
    }
    const site = pin.slice(0, colon).trim().toLowerCase() as ErpSiteName;
    if (!SITE_NAMES.includes(site)) {
      errors.push(`${where}: unknown ERP site "${site}", expected justsigns or p91`);
      return;
    }
    const userId = normalizeEmail(pin.slice(colon + 1));
    if (!userId) {
      errors.push(`${where}: ERP user id is not an email`);
      return;
    }
    if (entries.has(login)) {
      errors.push(`${where}: ${login} is listed twice`);
      return;
    }
    entries.set(login, { site, userId });
  });
  return { entries, loginEmails, errors };
}

/** The valid allowlist entries (login email -> pinned site + ERP user id). */
export function directorAllowlistFromEnv(env: Env = process.env): Map<string, DirectorPin> {
  return parseDirectorAllowlist(env.VAS_DIRECTOR_EMAILS).entries;
}

/** Every login email named in VAS_DIRECTOR_EMAILS (for reservation / throttle protection). */
export function directorLoginEmailsFromEnv(env: Env = process.env): Set<string> {
  return parseDirectorAllowlist(env.VAS_DIRECTOR_EMAILS).loginEmails;
}

export interface ErpSite {
  site: ErpSiteName;
  baseUrl: string;
  apiToken: string;
}

export interface DirectorLoginConfig {
  /** Every configured ERP site; all are searched on each director login. */
  sites: ErpSite[];
  /** Allowlisted login email -> the ERP site + user id whose password may unlock it. */
  allowlist: Map<string, DirectorPin>;
}

/** Env names per site. Just Signs keeps the original (Pulse-compatible) names. */
export const ERP_SITE_ENV: Record<ErpSiteName, { base: string; key: string; secret: string }> = {
  justsigns: { base: 'ERP_BASE_URL', key: 'ERPNEXT_API_KEY', secret: 'ERPNEXT_API_SECRET' },
  p91: { base: 'ERP_P91_BASE_URL', key: 'ERP_P91_API_KEY', secret: 'ERP_P91_API_SECRET' },
};

/**
 * Configured sites. A site whose three variables are all unset is simply not
 * used. A site that is partly set, or whose URL is not https, makes the whole
 * result `invalid`: ignoring it could hide a duplicate Employee there.
 */
export function erpSitesFromEnv(env: Env = process.env): { sites: ErpSite[]; invalid: boolean } {
  const sites: ErpSite[] = [];
  let invalid = false;
  for (const site of ['justsigns', 'p91'] as ErpSiteName[]) {
    const names = ERP_SITE_ENV[site];
    const raw = [names.base, names.key, names.secret].map((n) => (env[n] || '').trim());
    if (raw.every((v) => !v)) continue;
    const baseUrl = erpBaseUrlFromEnv({ ERP_BASE_URL: env[names.base] });
    const apiToken = erpApiTokenFromEnv({ ERPNEXT_API_KEY: env[names.key], ERPNEXT_API_SECRET: env[names.secret] });
    if (!baseUrl || !apiToken) {
      invalid = true;
      continue;
    }
    sites.push({ site, baseUrl, apiToken });
  }
  return { sites, invalid };
}

/** Why the feature is off (empty when the settings are valid or simply unset). */
export function directorConfigErrors(env: Env = process.env): string[] {
  const errors = [...parseDirectorAllowlist(env.VAS_DIRECTOR_EMAILS).errors];
  if (erpSitesFromEnv(env).invalid) {
    errors.push('an ERP site is half-configured or not https (ERP_BASE_URL/ERPNEXT_API_* or ERP_P91_*)');
  }
  return errors;
}

/** At least one complete site + a valid, non-empty allowlist, and no broken site; else null (feature off). */
export function directorLoginConfigFromEnv(env: Env = process.env): DirectorLoginConfig | null {
  const { sites, invalid } = erpSitesFromEnv(env);
  const parsed = parseDirectorAllowlist(env.VAS_DIRECTOR_EMAILS);
  if (invalid || parsed.errors.length > 0 || sites.length === 0 || parsed.entries.size === 0) return null;
  return { sites, allowlist: parsed.entries };
}

// ---------------------------------------------------------- ERPNext calls

export const ERP_TIMEOUT_MS = 8_000;

/** Every ERP request: never follow redirects (a 30x must not re-send the body), bounded time. */
function erpInit(init: RequestInit): RequestInit {
  return { ...init, redirect: 'error', signal: AbortSignal.timeout(ERP_TIMEOUT_MS) };
}

function sessionIdFrom(res: Response): string | null {
  const h = res.headers as any;
  const cookies: string[] =
    typeof h.getSetCookie === 'function' ? h.getSetCookie() : [res.headers.get('set-cookie') || ''];
  for (const c of cookies) {
    const m = /(?:^|[;,]\s*)sid=([^;,\s]+)/.exec(c);
    if (m && m[1] !== 'Guest') return m[1];
  }
  return null;
}

export interface ErpDirectorEmployee {
  /** ERP Employee id, e.g. HR-EMP-00001. */
  employeeId: string;
  name: string;
  designation: string;
  /** The Employee's linked ERP login (User id), lower-cased ('' if none). The password is checked AS this user. */
  userId: string;
}

/** An Active Employee matching the email on one site (any designation). */
export interface ErpEmployeeMatch extends ErpDirectorEmployee {
  site: ErpSiteName;
}

/**
 * With the API key (no user password involved), every distinct ACTIVE
 * Employee on this site whose user_id OR company_email equals `email`, any
 * designation. Rows are re-checked locally, so an ERP that ignored the filters
 * cannot widen the match. Null if the site could not be read (fail closed).
 */
export async function findErpEmployeesByEmail(
  baseUrl: string,
  email: string,
  opts: { apiToken: string; fetchImpl?: typeof fetch },
): Promise<ErpDirectorEmployee[] | null> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = baseUrl.replace(/\/+$/, '');
  try {
    const matches = new Map<string, Record<string, unknown>>();
    for (const field of ['user_id', 'company_email'] as const) {
      const params = new URLSearchParams({
        filters: JSON.stringify([[field, '=', email], ['status', '=', 'Active']]),
        fields: JSON.stringify(['name', 'employee_name', 'designation', 'user_id', 'company_email', 'status']),
        limit_page_length: '20',
      });
      const res = await doFetch(
        `${base}/api/resource/Employee?${params.toString()}`,
        erpInit({ headers: { Authorization: `token ${opts.apiToken}`, Accept: 'application/json' } }),
      );
      if (!res.ok) return null; // cannot see the whole picture -> fail closed
      const body = (await res.json().catch(() => ({}))) as { data?: unknown };
      const rows = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
      for (const r of rows) {
        const id = typeof r.name === 'string' ? r.name.trim() : '';
        if (!id || r.status !== 'Active') continue;
        if (normalizeEmail(r.user_id) !== email && normalizeEmail(r.company_email) !== email) continue;
        matches.set(id, r);
      }
    }
    return Array.from(matches.entries()).map(([employeeId, hit]) => ({
      employeeId,
      name: typeof hit.employee_name === 'string' && hit.employee_name.trim() ? hit.employee_name.trim() : email,
      designation: typeof hit.designation === 'string' ? hit.designation : '',
      userId: typeof hit.user_id === 'string' ? hit.user_id.trim().toLowerCase() : '',
    }));
  } catch {
    return null;
  }
}

/**
 * Search every configured site (in parallel). All matches, tagged with their
 * site; null if ANY site could not be read (cannot prove uniqueness).
 */
export async function findEmployeesAcrossSites(
  sites: ErpSite[],
  email: string,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<ErpEmployeeMatch[] | null> {
  const perSite = await Promise.all(
    sites.map((s) => findErpEmployeesByEmail(s.baseUrl, email, { apiToken: s.apiToken, fetchImpl: opts.fetchImpl })),
  );
  if (perSite.some((m) => m === null)) return null;
  return perSite.flatMap((m, i) => (m as ErpDirectorEmployee[]).map((e) => ({ ...e, site: sites[i].site })));
}

/**
 * Single-site helper: exactly one Active Employee for `email`, with a linked
 * user_id and an exact Director / Managing Director designation; else null.
 */
export async function findErpDirectorEmployee(
  baseUrl: string,
  email: string,
  opts: { apiToken: string; fetchImpl?: typeof fetch },
): Promise<ErpDirectorEmployee | null> {
  const matches = await findErpEmployeesByEmail(baseUrl, email, opts);
  if (!matches || matches.length !== 1) return null;
  const [hit] = matches;
  return hit.userId && isDirectorDesignation(hit.designation) ? hit : null;
}

/**
 * Check `password` for ERP user `userId` (the Employee's linked user_id, NOT
 * the typed email). True only if ERP answers 200 + message "Logged In" AND
 * get_logged_user returns exactly that user id (case-insensitive). Anything
 * else is false; there is no fallback to the typed identifier. The ERP session
 * is always logged out.
 */
export async function verifyErpPassword(
  baseUrl: string,
  userId: string,
  password: string,
  opts: {
    fetchImpl?: typeof fetch;
    /**
     * Called when ERP could not ANSWER (timeout, network error, 5xx) as opposed to answering
     * "wrong password". The result is still false (fail closed); this only lets the caller tell
     * the user "ERP is unreachable, try again" instead of "invalid credentials".
     */
    onUnavailable?: () => void;
  } = {},
): Promise<boolean> {
  const expected = (userId || '').trim().toLowerCase();
  if (!expected || !password) return false;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = baseUrl.replace(/\/+$/, '');
  let sid: string | null = null;
  try {
    const login = await doFetch(
      `${base}/api/method/login`,
      erpInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ usr: expected, pwd: password }).toString(),
      }),
    );
    sid = sessionIdFrom(login);
    if (login.status >= 500) {
      opts.onUnavailable?.();
      return false;
    }
    if (login.status !== 200 || !sid) return false;
    const loginBody = (await login.json().catch(() => ({}))) as { message?: unknown };
    if (loginBody.message !== 'Logged In') return false;

    const who = await doFetch(
      `${base}/api/method/frappe.auth.get_logged_user`,
      erpInit({ headers: { Cookie: `sid=${sid}`, Accept: 'application/json' } }),
    );
    if (!who.ok) {
      if (who.status >= 500) opts.onUnavailable?.();
      return false;
    }
    const whoBody = (await who.json().catch(() => ({}))) as { message?: unknown };
    return typeof whoBody.message === 'string' && whoBody.message.trim().toLowerCase() === expected;
  } catch {
    opts.onUnavailable?.();
    return false;
  } finally {
    if (sid) {
      try {
        await doFetch(`${base}/api/method/logout`, erpInit({ method: 'POST', headers: { Cookie: `sid=${sid}` } }));
      } catch {
        /* best effort */
      }
    }
  }
}

// ---------------------------------------------------------- account plan

/** Minimal user shape this module needs (a subset of the VAS users row). */
export interface DirectorUser {
  id: string;
  role: string;
  isActive: boolean | null;
}

export type DirectorAccountPlan =
  | { action: 'create' }
  | { action: 'keep' }
  | { action: 'deny' }
  | { action: 'refuse_conflict'; existingRole: string };

/**
 * What to do with the VAS rows (matched on email only) of a verified Director.
 * Never promotes: promoting a row would hand SUPER_ADMIN to every credential
 * and session that row already has.
 */
export function planDirectorAccount(existing: DirectorUser[]): DirectorAccountPlan {
  if (existing.length === 0) return { action: 'create' };
  if (existing.some((u) => u.isActive === false)) return { action: 'deny' };
  if (existing.length > 1) {
    return { action: 'refuse_conflict', existingRole: existing.map((u) => u.role).join(',') };
  }
  const [u] = existing;
  if (u.role === 'SUPER_ADMIN' || u.role === 'ADMIN') return { action: 'keep' };
  return { action: 'refuse_conflict', existingRole: u.role };
}

// ---------------------------------------------------------- orchestration

export interface DirectorAuditEntry {
  action:
    | 'director_account_created'
    | 'director_login'
    | 'director_login_refused'
    | 'director_login_identity_mismatch'
    | 'director_login_employee_refused';
  /** The VAS user concerned, or null when there is none (identity mismatch). */
  userId: string | null;
  email: string;
  detail: Record<string, unknown>;
}

export interface DirectorLoginDeps<U extends DirectorUser = DirectorUser> {
  config: DirectorLoginConfig | null;
  /** Active Employees matching the email on EVERY configured site; null if any site failed. */
  findEmployees: (email: string) => Promise<ErpEmployeeMatch[] | null>;
  /** Checks the password AS this ERP user_id, on this site. */
  verifyPassword: (site: ErpSiteName, erpUserId: string, password: string) => Promise<boolean>;
  /** VAS users whose email column equals this (lower-cased) email. Never username/phone. */
  findUsersByEmail: (email: string) => Promise<U[]>;
  createUser: (data: {
    username: string;
    email: string;
    name: string;
    role: typeof DIRECTOR_VAS_ROLE;
    passwordHash: string;
    phone: null;
    emailVerified: true;
  }) => Promise<U>;
  unusablePasswordHash: () => Promise<string>;
  audit: (entry: DirectorAuditEntry) => Promise<void>;
  log: (message: string) => void;
  /**
   * Optional: told when the refusal was NOT about the person — an ERP site could not be read,
   * another check for the same email was already running, or an unexpected error. The result
   * is still null (fail closed); the login route uses this to answer 503 "try again" instead
   * of 401 "invalid credentials", so the mobile app retries instead of greying the app out.
   */
  unavailable?: (reason: 'lookup_failed' | 'busy' | 'error') => void;
}

/**
 * The fallback itself. Returns the VAS user to sign in, or null for "keep
 * today's 401". Never throws.
 */
export async function resolveErpDirectorLogin<U extends DirectorUser>(
  identifier: string,
  password: string,
  deps: DirectorLoginDeps<U>,
): Promise<U | null> {
  try {
    const cfg = deps.config;
    if (!cfg || !password) return null;
    const email = normalizeEmail(identifier);
    const pin = email ? cfg.allowlist.get(email) : undefined;
    if (!email || !pin) return null; // (a) not allowlisted: no ERP call at all
    if (!cfg.sites.some((s) => s.site === pin.site)) {
      deps.log(`[auth] director login refused for ${email}: pinned ERP site "${pin.site}" is not configured`);
      return null;
    }

    // At most one ERP director check per login email at a time: concurrent
    // attempts get today's 401 without touching ERP.
    if (inFlight.has(email)) {
      deps.log(`[auth] director login: concurrent attempt for ${email} refused (one already in progress)`);
      deps.unavailable?.('busy');
      return null;
    }
    inFlight.add(email);
    try {
      return await resolveAllowlisted(email, pin, password, deps);
    } finally {
      inFlight.delete(email);
    }
  } catch (err) {
    deps.log(`[auth] director login failed closed: ${(err as Error)?.message ?? 'unknown error'}`);
    deps.unavailable?.('error');
    return null;
  }
}

const inFlight = new Set<string>();

async function resolveAllowlisted<U extends DirectorUser>(
  email: string,
  pin: DirectorPin,
  password: string,
  deps: DirectorLoginDeps<U>,
): Promise<U | null> {
  const pinnedErpUser = pin.userId;
  {
    // (b) API keys only, no password: exactly one Active Employee across ALL sites.
    const matches = await deps.findEmployees(email);
    const refuseEmployee = async (reason: string, extra: Record<string, unknown> = {}) => {
      deps.log(`[auth] director login refused for ${email}: ${reason}`);
      await safeAudit(deps, { action: 'director_login_employee_refused', userId: null, email, detail: { reason, ...extra } });
      return null;
    };
    if (!matches) {
      deps.unavailable?.('lookup_failed');
      return refuseEmployee('lookup_failed');
    }
    if (matches.length === 0) return refuseEmployee('no_match');
    if (matches.length > 1) {
      return refuseEmployee('multiple_matches', { matches: matches.map((m) => `${m.site}:${m.employeeId}`) });
    }
    const employee = matches[0];
    if (!employee.userId || !isDirectorDesignation(employee.designation)) {
      return refuseEmployee('not_director', {
        erpSite: employee.site,
        erpEmployee: employee.employeeId,
        erpDesignation: employee.designation,
      });
    }
    // Both the site and the user id must be the pinned ones (Frappe user ids
    // are per site: the same id on the other site is a different account).
    if (employee.site !== pin.site || employee.userId !== pinnedErpUser) {
      deps.log(
        `[security][ALERT] director login refused for ${email}: matched ERP (${employee.site}) Employee ` +
          `${employee.employeeId} linked to ERP user ${employee.userId}, but the pin is ` +
          `${pin.site}:${pinnedErpUser}. Check who changed it in ERP.`,
      );
      await safeAudit(deps, {
        action: 'director_login_identity_mismatch',
        userId: null,
        email,
        detail: {
          reason:
            employee.site !== pin.site
              ? 'ERP Employee found on a different site than pinned'
              : 'ERP Employee user_id differs from the pinned ERP user',
          erpSite: employee.site,
          expectedErpSite: pin.site,
          erpEmployee: employee.employeeId,
          erpUserId: employee.userId,
          expectedErpUserId: pinnedErpUser,
        },
      });
      return null;
    }

    // (c) password AS the pinned ERP user, on the pinned site (= where the Employee is)
    if (!(await deps.verifyPassword(pin.site, pinnedErpUser, password))) return null;

    const existing = await deps.findUsersByEmail(email);
    const plan = planDirectorAccount(existing);

    switch (plan.action) {
      case 'deny':
        deps.log(`[auth] director login refused for ${email}: VAS account is deactivated`);
        return null;
      case 'keep':
        await safeAudit(deps, {
          action: 'director_login',
          userId: existing[0].id,
          email,
          detail: {
            role: existing[0].role,
            erpSite: employee.site,
            erpDesignation: employee.designation,
            erpEmployee: employee.employeeId,
          },
        });
        return existing[0];
      case 'refuse_conflict': {
        deps.log(
          `[security] director login refused: existing non-admin account with this email ` +
            `(${email}, role ${plan.existingRole}). Not promoted; an admin must resolve it by hand.`,
        );
        for (const u of existing) {
          await safeAudit(deps, {
            action: 'director_login_refused',
            userId: u.id,
            email,
            detail: {
              reason: 'existing non-admin account with this email',
              existingRole: u.role,
              erpSite: employee.site,
              erpDesignation: employee.designation,
              erpEmployee: employee.employeeId,
            },
          });
        }
        return null;
      }
      case 'create': {
        const created = await deps.createUser({
          username: email,
          email,
          name: employee.name,
          role: DIRECTOR_VAS_ROLE,
          passwordHash: await deps.unusablePasswordHash(),
          phone: null,
          emailVerified: true,
        });
        deps.log(
          `[auth] director login: created VAS ${DIRECTOR_VAS_ROLE} for ${email} (ERP ${employee.site} designation "${employee.designation}")`,
        );
        await safeAudit(deps, {
          action: 'director_account_created',
          userId: created.id,
          email,
          detail: {
            role: DIRECTOR_VAS_ROLE,
            erpSite: employee.site,
            erpDesignation: employee.designation,
            erpEmployee: employee.employeeId,
            erpUserId: employee.userId,
            source: 'erp_director_login',
          },
        });
        return created;
      }
    }
  }
}

async function safeAudit<U extends DirectorUser>(deps: DirectorLoginDeps<U>, entry: DirectorAuditEntry) {
  try {
    await deps.audit(entry);
  } catch (err) {
    deps.log(`[auth] director login audit write failed: ${(err as Error)?.message ?? 'unknown error'}`);
  }
}
