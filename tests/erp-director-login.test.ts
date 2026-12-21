// ERP-backed sign-in for P91's Director / Managing Director only.
//
// VAS has its own users table and bcrypt passwords. These tests pin the one
// narrow exception, in its hardened form (security review fix round 1):
//   allowlist (no ERP call otherwise) -> ERP Employee designation via API key
//   -> ERP password + get_logged_user must equal the same email
//   -> create SUPER_ADMIN / keep existing admin / REFUSE any other existing row.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isDirectorDesignation,
  planDirectorAccount,
  findErpDirectorEmployee,
  verifyErpPassword,
  resolveErpDirectorLogin,
  erpBaseUrlFromEnv,
  erpApiTokenFromEnv,
  directorAllowlistFromEnv,
  parseDirectorAllowlist,
  directorLoginEmailsFromEnv,
  directorLoginConfigFromEnv,
  findEmployeesAcrossSites,
  ERP_TIMEOUT_MS,
  type DirectorLoginDeps,
  type DirectorLoginConfig,
  type ErpEmployeeMatch,
  type DirectorAuditEntry,
  type ErpSite,
} from '../server/services/erpDirectorLogin';

// ---------------------------------------------------------------- designation

test('isDirectorDesignation: exact Director / Managing Director, any case or spacing', () => {
  for (const d of ['Director', 'director', 'DIRECTOR', '  Director  ', 'Managing Director',
    'managing director', 'MANAGING   DIRECTOR', '\tManaging\nDirector ']) {
    assert.equal(isDirectorDesignation(d), true, JSON.stringify(d));
  }
});

test('isDirectorDesignation: anything else is NOT a director', () => {
  for (const d of ['Director of Sales', 'Assistant Director', 'Executive Director', 'Directors',
    'Managing-Director', 'Managing Director - Sales', 'Manager', 'MD', '', '   ', null, undefined, 42, {}]) {
    assert.equal(isDirectorDesignation(d as any), false, JSON.stringify(d));
  }
});

// ------------------------------------------------------------- account plan

const row = (role: string, isActive = true, id = 'u1') => ({ id, role, isActive });

test('planDirectorAccount: no VAS account yet -> create', () => {
  assert.deepEqual(planDirectorAccount([]), { action: 'create' });
});

test('planDirectorAccount: SUPER_ADMIN or ADMIN set by hand is kept unchanged', () => {
  assert.deepEqual(planDirectorAccount([row('SUPER_ADMIN')]), { action: 'keep' });
  assert.deepEqual(planDirectorAccount([row('ADMIN')]), { action: 'keep' });
});

test('planDirectorAccount: any other existing role is REFUSED, never promoted', () => {
  for (const role of ['MANAGER', 'OEM_ADMIN', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SALES_PERSON']) {
    assert.deepEqual(planDirectorAccount([row(role)]), { action: 'refuse_conflict', existingRole: role });
  }
});

test('planDirectorAccount: two rows with the email (case variants) -> refused', () => {
  assert.equal(planDirectorAccount([row('SUPER_ADMIN', true, 'a'), row('PARTNER_STAFF', true, 'b')]).action, 'refuse_conflict');
});

test('planDirectorAccount: a deactivated VAS account stays locked out', () => {
  assert.deepEqual(planDirectorAccount([row('MANAGER', false)]), { action: 'deny' });
  assert.deepEqual(planDirectorAccount([row('SUPER_ADMIN', false)]), { action: 'deny' });
});

// ------------------------------------------------------------------ env

const FULL_ENV = {
  ERP_BASE_URL: 'https://erp.example.in/',
  ERPNEXT_API_KEY: 'k',
  ERPNEXT_API_SECRET: 's',
  VAS_DIRECTOR_EMAILS: ' MD@p91.in = justsigns:MD@p91.in , dir@p91.in = P91:Dir.Login@Gmail.com ,, ',
};

test('erpBaseUrlFromEnv: https only; unset, malformed or http -> null (feature off)', () => {
  assert.equal(erpBaseUrlFromEnv({}), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: '   ' }), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: 'not a url' }), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: 'http://erp.example.in' }), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: 'ftp://erp.example.in' }), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: 'https://u:p@erp.example.in' }), null);
  assert.equal(erpBaseUrlFromEnv({ ERP_BASE_URL: 'https://erp.example.in/' }), 'https://erp.example.in');
});

test('erpApiTokenFromEnv: only when both key and secret are present', () => {
  assert.equal(erpApiTokenFromEnv({}), undefined);
  assert.equal(erpApiTokenFromEnv({ ERPNEXT_API_KEY: 'k' }), undefined);
  assert.equal(erpApiTokenFromEnv({ ERPNEXT_API_KEY: 'k', ERPNEXT_API_SECRET: 's' }), 'k:s');
});

const INTENDED = 'hp@justsigns.co.in=justsigns:hp@justsigns.co.in,nidhi@justsigns.co.in=justsigns:nidhipalrecha6@gmail.com,' +
  'tushar7436@gmail.com=p91:tushar7436@gmail.com';

test('directorAllowlistFromEnv: "login=site:erpUserId" entries, trimmed and lower-cased', () => {
  assert.deepEqual([...directorAllowlistFromEnv(FULL_ENV)], [
    ['md@p91.in', { site: 'justsigns', userId: 'md@p91.in' }],
    ['dir@p91.in', { site: 'p91', userId: 'dir.login@gmail.com' }],
  ]);
  assert.equal(directorAllowlistFromEnv({}).size, 0);
  // The intended production value.
  assert.deepEqual([...directorAllowlistFromEnv({ VAS_DIRECTOR_EMAILS: INTENDED })], [
    ['hp@justsigns.co.in', { site: 'justsigns', userId: 'hp@justsigns.co.in' }],
    ['nidhi@justsigns.co.in', { site: 'justsigns', userId: 'nidhipalrecha6@gmail.com' }],
    ['tushar7436@gmail.com', { site: 'p91', userId: 'tushar7436@gmail.com' }],
  ]);
  assert.deepEqual(parseDirectorAllowlist(INTENDED).errors, []);
});

test('parseDirectorAllowlist (M1): entries without a site pin are config ERRORS (feature off), not guessed', () => {
  const bad: Array<[string, RegExp]> = [
    ['hp@justsigns.co.in', /site/i],                                   // bare email
    ['hp@justsigns.co.in=hp@justsigns.co.in', /site/i],                // old round-2 format
    ['hp@justsigns.co.in=acme:hp@justsigns.co.in', /unknown ERP site/i],
    ['not-an-email=justsigns:hp@justsigns.co.in', /email/i],
    ['hp@justsigns.co.in=justsigns:not-an-email', /email/i],
    ['hp@x.in=justsigns:hp@x.in,hp@x.in=p91:hp@x.in', /twice/i],
  ];
  for (const [raw, why] of bad) {
    const r = parseDirectorAllowlist(raw);
    assert.equal(r.errors.length > 0, true, raw);
    assert.match(r.errors.join(' '), why, raw);
    assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, VAS_DIRECTOR_EMAILS: raw }), null, raw);
  }
  // One bad entry turns the whole feature off, even if others are fine.
  assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, VAS_DIRECTOR_EMAILS: INTENDED + ',x@y.in' }), null);
});

test('directorLoginEmailsFromEnv: every named login email is reserved/protected, even in a broken setting', () => {
  assert.deepEqual([...directorLoginEmailsFromEnv({ VAS_DIRECTOR_EMAILS: 'HP@justsigns.co.in, x@y.in=acme:x@y.in' })],
    ['hp@justsigns.co.in', 'x@y.in']);
});

test('directorLoginConfigFromEnv: Just Signs site only (compatible ERP_* names); OFF if incomplete or http', () => {
  const on = directorLoginConfigFromEnv(FULL_ENV)!;
  assert.deepEqual(on.sites, [{ site: 'justsigns', baseUrl: 'https://erp.example.in', apiToken: 'k:s' }]);
  assert.ok(on.allowlist.has('md@p91.in'));
  for (const drop of ['ERP_BASE_URL', 'ERPNEXT_API_KEY', 'ERPNEXT_API_SECRET', 'VAS_DIRECTOR_EMAILS']) {
    assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, [drop]: '' }), null, drop);
  }
  assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, ERP_BASE_URL: 'http://erp.example.in' }), null);
});

const P91_ENV = { ERP_P91_BASE_URL: 'https://erp.p91.example/', ERP_P91_API_KEY: 'pk', ERP_P91_API_SECRET: 'ps' };

test('directorLoginConfigFromEnv: optional second P91 site; either site alone or both', () => {
  const both = directorLoginConfigFromEnv({ ...FULL_ENV, ...P91_ENV })!;
  assert.deepEqual(both.sites, [
    { site: 'justsigns', baseUrl: 'https://erp.example.in', apiToken: 'k:s' },
    { site: 'p91', baseUrl: 'https://erp.p91.example', apiToken: 'pk:ps' },
  ]);
  const p91Only = directorLoginConfigFromEnv({ VAS_DIRECTOR_EMAILS: FULL_ENV.VAS_DIRECTOR_EMAILS, ...P91_ENV })!;
  assert.deepEqual(p91Only.sites.map((x) => x.site), ['p91']);
});

test('directorLoginConfigFromEnv: a half-configured or http P91 site turns the whole feature OFF (fail closed)', () => {
  // Ignoring a broken site could hide a duplicate Employee there.
  assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, ...P91_ENV, ERP_P91_BASE_URL: 'http://erp.p91.example' }), null);
  assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, ...P91_ENV, ERP_P91_API_SECRET: '' }), null);
  assert.equal(directorLoginConfigFromEnv({ ...FULL_ENV, ERP_P91_BASE_URL: 'https://erp.p91.example' }), null);
});

// ------------------------------------------------------- ERPNext round-trip

type Call = { url: string; method: string; headers: Record<string, string>; body?: string; redirect?: string; signal?: unknown };
type Reply = { status: number; body?: unknown; setCookie?: string[]; location?: string };

/** Fake ERP. Like real fetch, a 30x with redirect:'error' rejects. */
function fakeErp(routes: Record<string, (c: Call) => Reply>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const call: Call = { url, method: init.method ?? 'GET', headers, body: init.body ? String(init.body) : undefined,
      redirect: init.redirect, signal: init.signal };
    calls.push(call);
    const handler = routes[new URL(url).pathname];
    const r = handler ? handler(call) : { status: 404 };
    if (r.status >= 300 && r.status < 400) {
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      throw new Error('test: redirect would have been FOLLOWED');
    }
    const h = new Headers({ 'content-type': 'application/json' });
    for (const c of r.setCookie ?? []) h.append('set-cookie', c);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: h });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const BASE = 'https://erp.example.in';

const goodLoginRoutes = (loggedUser: unknown = 'md@p91.in') => ({
  '/api/method/login': () => ({ status: 200, body: { message: 'Logged In' }, setCookie: ['sid=abc123; Path=/; HttpOnly'] }),
  '/api/method/frappe.auth.get_logged_user': (c: Call) => {
    assert.equal(c.headers.cookie, 'sid=abc123');
    return { status: 200, body: { message: loggedUser } };
  },
  '/api/method/logout': () => ({ status: 200, body: {} }),
});

test('ERP calls: every request sets redirect:"error" and a timeout signal; timeout <= 8 s', async () => {
  assert.ok(ERP_TIMEOUT_MS <= 8000);
  const { fetchImpl, calls } = fakeErp({
    ...goodLoginRoutes(),
    '/api/resource/Employee': () => ({ status: 200, body: { data: [{ name: 'E1', status: 'Active', user_id: 'md@p91.in', designation: 'Director' }] } }),
  });
  await findErpDirectorEmployee(BASE, 'md@p91.in', { apiToken: 'k:s', fetchImpl });
  await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl });
  assert.ok(calls.length >= 4);
  for (const c of calls) {
    assert.equal(c.redirect, 'error', c.url);
    assert.ok(c.signal, c.url);
    assert.ok(c.url.startsWith('https://'), c.url);
  }
});

test('verifyErpPassword: a redirect on login is NOT followed -> false', async () => {
  const { fetchImpl, calls } = fakeErp({
    '/api/method/login': () => ({ status: 307, location: 'http://evil.example/steal' }),
  });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl }), false);
  assert.equal(calls.length, 1);
});

test('verifyErpPassword: wrong ERP password -> false, nothing else asked', async () => {
  const { fetchImpl, calls } = fakeErp({
    '/api/method/login': () => ({ status: 401, body: { message: 'Invalid Login' }, setCookie: ['sid=Guest; Path=/'] }),
  });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'bad', { fetchImpl }), false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body!, /usr=md%40p91\.in/);
});

test('verifyErpPassword: good password and get_logged_user matches -> true; session logged out', async () => {
  const { fetchImpl, calls } = fakeErp(goodLoginRoutes('MD@P91.in'));
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'right', { fetchImpl }), true);
  assert.ok(calls.some((c) => c.url.endsWith('/api/method/logout') && c.headers.cookie === 'sid=abc123'));
  assert.equal(calls.filter((c) => (c.body ?? '').includes('right') || c.url.includes('right')).length, 1);
});

test('verifyErpPassword: get_logged_user mismatch / non-email / failure -> false (no fallback), still logged out', async () => {
  for (const variant of ['other@p91.in', 'Administrator', 42, null]) {
    const { fetchImpl, calls } = fakeErp(goodLoginRoutes(variant));
    assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl }), false, String(variant));
    assert.ok(calls.some((c) => c.url.endsWith('/api/method/logout')), String(variant));
  }
  const { fetchImpl, calls } = fakeErp({
    ...goodLoginRoutes(),
    '/api/method/frappe.auth.get_logged_user': () => ({ status: 500, body: {} }),
  });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl }), false);
  assert.ok(calls.some((c) => c.url.endsWith('/api/method/logout')));
});

test('verifyErpPassword: ERP unreachable -> false', async () => {
  const fetchImpl = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl }), false);
});

const emp = (o: Record<string, unknown>) => ({ status: 'Active', ...o });

test('findErpDirectorEmployee: API token, user_id + company_email lookups, Active only, no password', async () => {
  const { fetchImpl, calls } = fakeErp({
    '/api/resource/Employee': (c) => {
      assert.equal(c.headers.authorization, 'token k:s');
      assert.equal(c.headers.cookie, undefined);
      const filters = JSON.parse(new URL(c.url).searchParams.get('filters')!);
      assert.deepEqual(filters[1], ['status', '=', 'Active']);
      if (filters[0][0] === 'user_id') return { status: 200, body: { data: [] } };
      assert.deepEqual(filters[0], ['company_email', '=', 'nidhi@justsigns.co.in']);
      // Real shape: Director whose login (user_id) differs from company_email.
      return { status: 200, body: { data: [emp({ name: 'HR-EMP-00002', employee_name: 'Nidhi Palrecha',
        user_id: 'NidhiPalrecha6@gmail.com', company_email: 'nidhi@justsigns.co.in', designation: 'Director' })] } };
    },
  });
  assert.deepEqual(await findErpDirectorEmployee(BASE, 'nidhi@justsigns.co.in', { apiToken: 'k:s', fetchImpl }),
    { employeeId: 'HR-EMP-00002', name: 'Nidhi Palrecha', designation: 'Director', userId: 'nidhipalrecha6@gmail.com' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.body === undefined));
});

test('findErpDirectorEmployee: same Employee found via both fields counts once', async () => {
  const row = emp({ name: 'HR-EMP-00001', employee_name: 'Hitesh Palrecha', user_id: 'hp@justsigns.co.in',
    company_email: 'hp@justsigns.co.in', designation: 'Managing Director' });
  const { fetchImpl } = fakeErp({ '/api/resource/Employee': () => ({ status: 200, body: { data: [row] } }) });
  const e = await findErpDirectorEmployee(BASE, 'hp@justsigns.co.in', { apiToken: 'k:s', fetchImpl });
  assert.equal(e?.employeeId, 'HR-EMP-00001');
  assert.equal(e?.userId, 'hp@justsigns.co.in');
});

test('findErpDirectorEmployee: refuses (null) when not exactly one Director Employee with a user_id', async () => {
  const E = 'md@p91.in';
  const cases: Record<string, (c: Call) => Reply> = {
    'not a director': () => ({ status: 200, body: { data: [emp({ name: 'E1', user_id: E, designation: 'Director of Sales' })] } }),
    'rows for another email (filter ignored)': () => ({ status: 200, body: { data: [emp({ name: 'E1', user_id: 'x@p91.in', designation: 'Director' })] } }),
    'not Active': () => ({ status: 200, body: { data: [{ name: 'E1', user_id: E, designation: 'Director', status: 'Left' }] } }),
    'no linked user_id': () => ({ status: 200, body: { data: [emp({ name: 'E1', company_email: E, designation: 'Director' })] } }),
    'two different Employees': (c) => {
      const f = JSON.parse(new URL(c.url).searchParams.get('filters')!)[0][0];
      return { status: 200, body: { data: [f === 'user_id'
        ? emp({ name: 'E1', user_id: E, designation: 'Director' })
        : emp({ name: 'E2', user_id: 'other@p91.in', company_email: E, designation: 'Director' })] } };
    },
    'ERP error': () => ({ status: 403, body: { exc_type: 'PermissionError' } }),
  };
  for (const [label, reply] of Object.entries(cases)) {
    const { fetchImpl } = fakeErp({ '/api/resource/Employee': reply });
    assert.equal(await findErpDirectorEmployee(BASE, E, { apiToken: 'k:s', fetchImpl }), null, label);
  }
});

test('verifyErpPassword: login 200 without "Logged In" -> false', async () => {
  const { fetchImpl } = fakeErp({
    ...goodLoginRoutes(),
    '/api/method/login': () => ({ status: 200, body: { message: 'No App' }, setCookie: ['sid=abc123; Path=/'] }),
  });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl }), false);
});

// ---------------------------------------------------------- orchestration

type FakeUser = { id: string; email: string | null; username: string; role: string; isActive: boolean; name: string };

const CONFIG: DirectorLoginConfig = {
  sites: [{ site: 'justsigns', baseUrl: BASE, apiToken: 'k:s' }],
  allowlist: new Map([['md@p91.in', { site: 'justsigns' as const, userId: 'asha.erp@gmail.com' }]]),
};
const MD_EMP: ErpEmployeeMatch = { site: 'justsigns', employeeId: 'HR-EMP-1', name: 'Asha Rao', designation: 'Managing Director', userId: 'asha.erp@gmail.com' };

function deps(over: {
  config?: DirectorLoginConfig | null;
  users?: FakeUser[];
  /** One matching Employee (null = no match), or the full cross-site match list. */
  employee?: ErpEmployeeMatch | null;
  employees?: ErpEmployeeMatch[] | null;
  passwordOk?: boolean;
  verifyPassword?: DirectorLoginDeps['verifyPassword'];
} = {}) {
  const users: FakeUser[] = over.users ?? [];
  const log: string[] = [];
  const created: any[] = [];
  const audits: DirectorAuditEntry[] = [];
  const erp = { employeeLookups: 0, passwordChecks: 0 };
  const d: DirectorLoginDeps<any> = {
    config: 'config' in over ? over.config! : CONFIG,
    findEmployees: async () => {
      erp.employeeLookups++;
      if ('employees' in over) return over.employees!;
      return over.employee === undefined ? [MD_EMP] : over.employee === null ? [] : [over.employee];
    },
    verifyPassword: over.verifyPassword ?? (async () => { erp.passwordChecks++; return over.passwordOk ?? true; }),
    findUsersByEmail: async (email) => users.filter((u) => (u.email ?? '').toLowerCase() === email),
    createUser: async (data) => { created.push(data); const u = { id: 'new', isActive: true, ...data }; users.push(u as any); return u; },
    unusablePasswordHash: async () => 'HASH-OF-RANDOM',
    audit: async (e) => { audits.push(e); },
    log: (m) => log.push(m),
  };
  return { d, log, created, audits, users, erp };
}

test('resolve: feature off (config null, e.g. http base URL) -> null, ERP never called', async () => {
  const t = deps({ config: directorLoginConfigFromEnv({ ...FULL_ENV, ERP_BASE_URL: 'http://erp.example.in' }) });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.employeeLookups + t.erp.passwordChecks, 0);
});

test('resolve: identifier NOT on the allowlist -> null with NO ERP call at all', async () => {
  const t = deps();
  for (const id of ['someone@p91.in', 'partner@example.com', 'asharao', 'md', '']) {
    assert.equal(await resolveErpDirectorLogin(id, 'pw', t.d), null, id);
  }
  assert.equal(t.erp.employeeLookups + t.erp.passwordChecks, 0);
  assert.equal(t.created.length + t.audits.length, 0);
});

test('resolve: empty password never reaches ERP', async () => {
  const t = deps();
  assert.equal(await resolveErpDirectorLogin('md@p91.in', '', t.d), null);
  assert.equal(t.erp.employeeLookups + t.erp.passwordChecks, 0);
});

test('resolve: allowlisted but no / non-director / failed Employee lookup -> refused + audited; password never sent', async () => {
  const cases: Array<[string, { employee?: ErpEmployeeMatch | null; employees?: ErpEmployeeMatch[] | null }]> = [
    ['no_match', { employee: null }],
    ['not_director', { employee: { ...MD_EMP, designation: 'Director of Sales' } }],
    ['not_director', { employee: { ...MD_EMP, userId: '' } }],
    ['lookup_failed', { employees: null }],
  ];
  for (const [reason, over] of cases) {
    const t = deps(over);
    assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null, reason);
    assert.equal(t.erp.employeeLookups, 1);
    assert.equal(t.erp.passwordChecks, 0, reason);
    assert.equal(t.created.length, 0);
    assert.equal(t.audits.length, 1, reason);
    assert.equal(t.audits[0].action, 'director_login_employee_refused');
    assert.equal(t.audits[0].userId, null);
    assert.equal(t.audits[0].detail.reason, reason);
  }
});

// ---- Round 4: two ERP sites (Just Signs + P91)

test('resolve: Director found on the P91 site only -> password checked on P91, site recorded in audit', async () => {
  const tushar: ErpEmployeeMatch = { site: 'p91', employeeId: 'HR-EMP-00029', name: 'Tushar', designation: 'Managing Director', userId: 'tushar7436@gmail.com' };
  const seen: Array<[string, string]> = [];
  const t = deps({
    config: {
      sites: [...CONFIG.sites, { site: 'p91', baseUrl: 'https://erp.p91.example', apiToken: 'pk:ps' }],
      allowlist: new Map([['tushar7436@gmail.com', { site: 'p91' as const, userId: 'tushar7436@gmail.com' }]]),
    },
    employee: tushar,
    verifyPassword: async (site, userId) => { seen.push([site, userId]); return true; },
  });
  const u = await resolveErpDirectorLogin('Tushar7436@gmail.com', 'pw', t.d);
  assert.equal(u?.role, 'SUPER_ADMIN');
  assert.deepEqual(seen, [['p91', 'tushar7436@gmail.com']]);
  assert.equal(t.audits[0].action, 'director_account_created');
  assert.equal(t.audits[0].detail.erpSite, 'p91');
  assert.equal(t.audits[0].detail.erpEmployee, 'HR-EMP-00029');
});

test('resolve: Director found on the Just Signs site only -> password checked on Just Signs', async () => {
  const seen: string[] = [];
  const t = deps({ verifyPassword: async (site) => { seen.push(site); return true; } });
  const u = await resolveErpDirectorLogin('md@p91.in', 'pw', t.d);
  assert.equal(u?.role, 'SUPER_ADMIN');
  assert.deepEqual(seen, ['justsigns']);
  assert.equal(t.audits[0].detail.erpSite, 'justsigns');
});

test('resolve: the email matches an Employee on BOTH sites -> refused + audited, password never sent', async () => {
  const t = deps({ employees: [MD_EMP, { ...MD_EMP, site: 'p91', employeeId: 'HR-EMP-9' }] });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.passwordChecks, 0);
  assert.equal(t.created.length, 0);
  assert.equal(t.audits[0].action, 'director_login_employee_refused');
  assert.equal(t.audits[0].detail.reason, 'multiple_matches');
  assert.deepEqual(t.audits[0].detail.matches, ['justsigns:HR-EMP-1', 'p91:HR-EMP-9']);
});

test('resolve (M1): the only match is on a DIFFERENT site than pinned -> refused + audited before any password', async () => {
  // md@p91.in is pinned to justsigns; someone created the same user id + a Director Employee on p91.
  const t = deps({ employee: { ...MD_EMP, site: 'p91', employeeId: 'HR-EMP-777' } });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.passwordChecks, 0);
  assert.equal(t.created.length, 0);
  assert.equal(t.audits[0].action, 'director_login_identity_mismatch');
  assert.equal(t.audits[0].detail.erpSite, 'p91');
  assert.equal(t.audits[0].detail.expectedErpSite, 'justsigns');
  assert.ok(t.log.some((l) => l.startsWith('[security]')));
});

test('resolve: pinned user_id mismatch on the pinned site -> refused before the password, site in audit', async () => {
  const t = deps({ employee: { ...MD_EMP, userId: 'someone.else@gmail.com' } });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.passwordChecks, 0);
  assert.equal(t.audits[0].action, 'director_login_identity_mismatch');
  assert.equal(t.audits[0].detail.erpSite, 'justsigns');
});

test('resolve (M1): pinned site not configured -> refused without any ERP call', async () => {
  const t = deps({ config: { ...CONFIG, allowlist: new Map([['md@p91.in', { site: 'p91' as const, userId: 'asha.erp@gmail.com' }]]) } });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.employeeLookups + t.erp.passwordChecks, 0);
});

const SITES: ErpSite[] = [
  { site: 'justsigns', baseUrl: 'https://erp.justsigns.example', apiToken: 'jk:js' },
  { site: 'p91', baseUrl: 'https://erp.p91.example', apiToken: 'pk:ps' },
];

function twoSiteErp(rowsByHost: Record<string, Array<Record<string, unknown>> | 'error'>) {
  return fakeErp({
    '/api/resource/Employee': (c) => {
      const host = new URL(c.url).host;
      const rows = rowsByHost[host] ?? [];
      if (rows === 'error') return { status: 500, body: {} };
      const [field, , value] = JSON.parse(new URL(c.url).searchParams.get('filters')!)[0];
      return { status: 200, body: { data: rows.filter((r) => String(r[field] ?? '').toLowerCase() === value) } };
    },
  });
}

test('findEmployeesAcrossSites: queries every site with its own key; returns all matches tagged by site', async () => {
  const tushar = { name: 'HR-EMP-00029', employee_name: 'Tushar', status: 'Active', designation: 'Managing Director',
    user_id: 'tushar7436@gmail.com', company_email: '' };
  const { fetchImpl, calls } = twoSiteErp({ 'erp.p91.example': [tushar] });
  const m = await findEmployeesAcrossSites(SITES, 'tushar7436@gmail.com', { fetchImpl });
  assert.deepEqual(m, [{ site: 'p91', employeeId: 'HR-EMP-00029', name: 'Tushar', designation: 'Managing Director', userId: 'tushar7436@gmail.com' }]);
  const byHost = (h: string) => calls.filter((c) => new URL(c.url).host === h);
  assert.equal(byHost('erp.justsigns.example').length, 2);
  assert.ok(byHost('erp.justsigns.example').every((c) => c.headers.authorization === 'token jk:js'));
  assert.ok(byHost('erp.p91.example').every((c) => c.headers.authorization === 'token pk:ps'));
  assert.ok(calls.every((c) => c.redirect === 'error' && c.signal && c.url.startsWith('https://')));
});

test('findEmployeesAcrossSites: same email on both sites -> two matches; any site error -> null (fail closed)', async () => {
  const row = { name: 'HR-EMP-1', employee_name: 'X', status: 'Active', designation: 'Director', user_id: 'x@p91.in' };
  const both = twoSiteErp({ 'erp.justsigns.example': [row], 'erp.p91.example': [row] });
  assert.equal((await findEmployeesAcrossSites(SITES, 'x@p91.in', { fetchImpl: both.fetchImpl }))!.length, 2);
  const broken = twoSiteErp({ 'erp.justsigns.example': [row], 'erp.p91.example': 'error' });
  assert.equal(await findEmployeesAcrossSites(SITES, 'x@p91.in', { fetchImpl: broken.fetchImpl }), null);
});

test('resolve: wrong ERP password (or get_logged_user mismatch) -> null, nothing written', async () => {
  const t = deps({ passwordOk: false });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'bad', t.d), null);
  assert.equal(t.erp.passwordChecks, 1);
  assert.equal(t.created.length + t.audits.length, 0);
});

test('resolve: Employee looked up by the normalised allowlisted email; password checked AS its ERP user_id', async () => {
  const seenLookup: string[] = [];
  const seenPw: string[] = [];
  const t = deps({ verifyPassword: async (_site, userId) => { seenPw.push(userId); return true; } });
  t.d.findEmployees = async (email) => { seenLookup.push(email); return [MD_EMP]; };
  const u = await resolveErpDirectorLogin('  MD@P91.in ', 'pw', t.d);
  assert.deepEqual(seenLookup, ['md@p91.in']);
  assert.deepEqual(seenPw, ['asha.erp@gmail.com']);
  // The VAS account is keyed on the allowlisted email, not the ERP user_id.
  assert.equal(u?.email, 'md@p91.in');
});

test('resolve: new Director -> VAS SUPER_ADMIN created with an unusable password + audit row', async () => {
  const t = deps();
  const u = await resolveErpDirectorLogin('MD@p91.in', 'the-erp-password', t.d);
  assert.equal(u?.role, 'SUPER_ADMIN');
  assert.equal(t.created.length, 1);
  const c = t.created[0];
  assert.equal(c.role, 'SUPER_ADMIN');
  assert.equal(c.email, 'md@p91.in');
  assert.equal(c.username, 'md@p91.in');
  assert.equal(c.name, 'Asha Rao');
  assert.equal(c.passwordHash, 'HASH-OF-RANDOM');
  assert.ok(!JSON.stringify(c).includes('the-erp-password'));
  assert.equal(t.audits.length, 1);
  assert.equal(t.audits[0].action, 'director_account_created');
  assert.equal(t.audits[0].userId, 'new');
  assert.ok(!JSON.stringify(t.audits).includes('the-erp-password'));
  assert.ok(!t.log.join('\n').includes('the-erp-password'));
});

test('resolve: existing PARTNER row with that email -> REFUSED + audited, NOT promoted', async () => {
  for (const role of ['PARTNER_ADMIN', 'PARTNER_STAFF', 'MANAGER', 'SALES_PERSON']) {
    const victim: FakeUser = { id: 'p1', email: 'md@p91.in', username: 'partner1', role, isActive: true, name: 'P' };
    const t = deps({ users: [victim] });
    assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null, role);
    assert.equal(victim.role, role);
    assert.equal(t.created.length, 0);
    assert.equal(t.audits.length, 1);
    assert.equal(t.audits[0].action, 'director_login_refused');
    assert.equal(t.audits[0].userId, 'p1');
    assert.equal(t.audits[0].detail.existingRole, role);
    assert.ok(t.log.some((l) => /director login refused: existing non-admin account with this email/.test(l)));
  }
});

test('resolve: a row that merely has the email as USERNAME is not matched', async () => {
  const t = deps({ users: [{ id: 'x', email: 'other@p91.in', username: 'md@p91.in', role: 'PARTNER_STAFF', isActive: true, name: 'X' }] });
  // Not matched on username: goes to create (which in production would then hit
  // the username unique key and fail closed) and the partner row is untouched.
  const u = await resolveErpDirectorLogin('md@p91.in', 'pw', t.d);
  assert.equal(u?.id, 'new');
  assert.equal(t.users[0].role, 'PARTNER_STAFF');
});

test('resolve: existing SUPER_ADMIN / ADMIN signs in unchanged; the sign-in is audited', async () => {
  for (const role of ['SUPER_ADMIN', 'ADMIN']) {
    const t = deps({ users: [{ id: 'a1', email: 'md@p91.in', username: 'md', role, isActive: true, name: 'A' }] });
    const u = await resolveErpDirectorLogin('Md@P91.In', 'pw', t.d);
    assert.equal(u?.id, 'a1');
    assert.equal(u?.role, role);
    assert.equal(t.created.length, 0);
    assert.deepEqual(t.audits.map((a) => [a.action, a.userId]), [['director_login', 'a1']]);
  }
});

test('resolve (N2): Employee user_id differs from the pinned ERP login -> refused + audited, password never sent', async () => {
  // e.g. someone with Employee write access re-linked the Director's Employee to their own ERP user.
  const t = deps({ employee: { ...MD_EMP, userId: 'attacker@p91.in' } });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.erp.passwordChecks, 0);
  assert.equal(t.created.length, 0);
  assert.equal(t.audits.length, 1);
  assert.equal(t.audits[0].action, 'director_login_identity_mismatch');
  assert.equal(t.audits[0].userId, null);
  assert.equal(t.audits[0].detail.erpUserId, 'attacker@p91.in');
  assert.equal(t.audits[0].detail.expectedErpUserId, 'asha.erp@gmail.com');
  assert.ok(t.log.some((l) => l.includes('[security]')));
});

test('resolve (N2): pin comparison is exact after lower-casing (no partial / suffix match)', async () => {
  for (const userId of ['asha.erp@gmail.com.evil.in', 'xasha.erp@gmail.com', 'asha.erp@gmail.co']) {
    const t = deps({ employee: { ...MD_EMP, userId } });
    assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null, userId);
    assert.equal(t.erp.passwordChecks, 0);
  }
});

test('resolve (N1): only ONE in-flight ERP check per identifier; concurrent ones get null with no ERP call', async () => {
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>((r) => { release = r; });
  let pwCalls = 0;
  const t = deps({ verifyPassword: async () => { pwCalls++; return gate; } });
  const first = resolveErpDirectorLogin('md@p91.in', 'pw1', t.d);
  await new Promise((r) => setImmediate(r));
  const lookupsBefore = t.erp.employeeLookups;
  const others = await Promise.all([2, 3, 4, 5, 6].map((i) => resolveErpDirectorLogin('MD@p91.in', `pw${i}`, t.d)));
  assert.deepEqual(others, [null, null, null, null, null]);
  assert.equal(t.erp.employeeLookups, lookupsBefore);
  assert.equal(pwCalls, 1);
  release(false);
  assert.equal(await first, null);
  // Once finished, the next attempt may proceed again.
  await resolveErpDirectorLogin('md@p91.in', 'pw7', t.d);
  assert.equal(pwCalls, 2);
});

test('resolve: deactivated VAS account stays locked out', async () => {
  const t = deps({ users: [{ id: 'u1', email: 'md@p91.in', username: 'md', role: 'SUPER_ADMIN', isActive: false, name: 'A' }] });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  assert.equal(t.created.length, 0);
});

test('resolve: any failure inside fails closed (null)', async () => {
  const t = deps({ verifyPassword: async () => { throw new Error('boom'); } });
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
});

test('resolve: an audit write failure does not break the decision', async () => {
  const t = deps();
  t.d.audit = async () => { throw new Error('db down'); };
  const u = await resolveErpDirectorLogin('md@p91.in', 'pw', t.d);
  assert.equal(u?.role, 'SUPER_ADMIN');
});

// ---- 2026-12-20: tell "ERP did not answer" apart from "not you" (VAS tile greyed incident)

test('unavailable: failed Employee lookup, concurrent attempt and internal error are reported; a real no is not', async () => {
  const seen: string[] = [];
  const lookupFail = deps({ employees: null });
  lookupFail.d.unavailable = (r) => seen.push(r);
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', lookupFail.d), null);
  assert.deepEqual(seen, ['lookup_failed']);

  seen.length = 0;
  const boom = deps({ verifyPassword: async () => { throw new Error('boom'); } });
  boom.d.unavailable = (r) => seen.push(r);
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', boom.d), null);
  assert.deepEqual(seen, ['error']);

  seen.length = 0;
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>((r) => { release = r; });
  const busy = deps({ verifyPassword: async () => gate });
  busy.d.unavailable = (r) => seen.push(r);
  const first = resolveErpDirectorLogin('md@p91.in', 'pw', busy.d);
  await new Promise((r) => setImmediate(r));
  assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', busy.d), null);
  release(false);
  await first;
  assert.deepEqual(seen, ['busy']);

  seen.length = 0;
  for (const over of [{ employee: null }, { passwordOk: false }] as const) {
    const t = deps(over);
    t.d.unavailable = (r) => seen.push(r);
    assert.equal(await resolveErpDirectorLogin('md@p91.in', 'pw', t.d), null);
  }
  assert.deepEqual(seen, [], 'no match / wrong password is about the person, not ERP');
});

test('verifyErpPassword: onUnavailable on 5xx / network error, never on a wrong password', async () => {
  let n = 0;
  const on = { onUnavailable: () => { n++; } };
  const down = fakeErp({ '/api/method/login': () => ({ status: 502 }) });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl: down.fetchImpl, ...on }), false);
  assert.equal(n, 1);
  const offline = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'pw', { fetchImpl: offline, ...on }), false);
  assert.equal(n, 2);
  const wrong = fakeErp({ '/api/method/login': () => ({ status: 401, body: { message: 'Invalid Login' } }) });
  assert.equal(await verifyErpPassword(BASE, 'md@p91.in', 'bad', { fetchImpl: wrong.fetchImpl, ...on }), false);
  assert.equal(n, 2);
});
