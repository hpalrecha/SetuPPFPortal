// Self-service email changes (security review C1 root cause + N3).
//  - update-profile-data: non-admins may not change their email, EXCEPT to
//    replace a placeholder/blank one (accounts created as <user>@placeholder.local
//    must still finish profile completion), and then only to an address that no
//    other account uses (case-insensitive) and that is not a Director login.
//  - complete-profile: non-admins may not change their email at all (it is
//    already verified by then).
//  - Emails are stored lower-cased; uniqueness is case-insensitive.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  planProfileDataUpdate,
  planEmailChange,
  isPlaceholderUserEmail,
  EMAIL_CHANGE_FORBIDDEN,
  EMAIL_IN_USE,
  planContactEmailSync,
  type EmailRuleDeps,
} from '../server/services/profileDataUpdate';

const user = (role: string, email: string | null = 'me@x.in', phone: string | null = '9000000000') =>
  ({ id: 'me', role, email, phone });

function rules(over: { taken?: string[]; directors?: string[] } = {}) {
  const asked: string[] = [];
  const deps: EmailRuleDeps = {
    emailInUseByOther: async (email) => { asked.push(email); return (over.taken ?? []).includes(email); },
    isDirectorEmail: (email) => (over.directors ?? ['hp@justsigns.co.in']).includes(email),
  };
  return { deps, asked };
}

test('isPlaceholderUserEmail: placeholder.local, noreply placeholder, blank', () => {
  for (const e of ['dealer1@placeholder.local', 'X@PLACEHOLDER.LOCAL', '1111000001@noreply.plus91inc.in', '', null, '  ']) {
    assert.equal(isPlaceholderUserEmail(e), true, String(e));
  }
  for (const e of ['me@x.in', 'placeholder.local@x.in']) assert.equal(isPlaceholderUserEmail(e), false, e);
});

test('update-profile-data, non-admin with a real email: changing it is refused (403), nothing written', async () => {
  for (const role of ['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SALES_PERSON', 'DEALERSHIP_ADMIN',
    'SHOWROOM_MANAGER', 'MANAGER', 'OEM_ADMIN']) {
    const r = await planProfileDataUpdate(user(role), { email: 'md@p91.in', phone: '9111111111' }, rules().deps);
    assert.deepEqual(r, { ok: false, status: 403, error: EMAIL_CHANGE_FORBIDDEN }, role);
  }
});

test('update-profile-data, non-admin: phone still updates; same email in another case is not a change', async () => {
  const r = await planProfileDataUpdate(user('SALES_PERSON'), { email: ' ME@X.in ', phone: '9111111111' }, rules().deps);
  assert.deepEqual(r, { ok: true, updates: { phone: '9111111111', phoneVerified: false } });
  assert.deepEqual(await planProfileDataUpdate(user('SALES_PERSON'), { phone: '9000000000' }, rules().deps),
    { ok: true, updates: {} });
});

test('update-profile-data: placeholder account may set a real, unused email (stored lower-cased, unverified)', async () => {
  for (const current of ['dealer1@placeholder.local', null]) {
    const r = await planProfileDataUpdate(user('DEALERSHIP_ADMIN', current), { email: '  Owner@Dealer.IN ' }, rules().deps);
    assert.deepEqual(r, { ok: true, updates: { email: 'owner@dealer.in', emailVerified: false } }, String(current));
  }
});

test('update-profile-data: placeholder account cannot take an email used by anyone else (any case)', async () => {
  const t = rules({ taken: ['owner@dealer.in'] });
  const r = await planProfileDataUpdate(user('DEALERSHIP_ADMIN', 'd@placeholder.local'), { email: 'OWNER@dealer.in' }, t.deps);
  assert.deepEqual(r, { ok: false, status: 409, error: EMAIL_IN_USE });
  assert.deepEqual(t.asked, ['owner@dealer.in']);
});

test('update-profile-data: nobody can self-assign a Director login email (not even from a placeholder)', async () => {
  for (const u of [user('DEALERSHIP_ADMIN', 'd@placeholder.local'), user('ADMIN'), user('SUPER_ADMIN')]) {
    const r = await planProfileDataUpdate(u, { email: 'HP@justsigns.co.in' }, rules().deps);
    assert.equal(r.ok, false, u.role);
    assert.equal(!r.ok && r.status, 409);
  }
});

test('update-profile-data: an invalid email is rejected (400)', async () => {
  const r = await planProfileDataUpdate(user('DEALERSHIP_ADMIN', 'd@placeholder.local'), { email: 'not an email' }, rules().deps);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 400);
});

test('ADMIN / SUPER_ADMIN may change email: lower-cased, verification reset, still unique (case-insensitive)', async () => {
  for (const role of ['ADMIN', 'SUPER_ADMIN']) {
    assert.deepEqual(await planProfileDataUpdate(user(role), { email: 'New@X.in' }, rules().deps),
      { ok: true, updates: { email: 'new@x.in', emailVerified: false } });
    const r = await planProfileDataUpdate(user(role), { email: 'Taken@x.in' }, rules({ taken: ['taken@x.in'] }).deps);
    assert.equal(r.ok, false);
  }
});

test('complete-profile (no placeholder exception): non-admin cannot change email, even from a placeholder', async () => {
  for (const current of ['me@x.in', 'd@placeholder.local']) {
    const r = await planEmailChange(user('DEALERSHIP_ADMIN', current), 'other@x.in', rules().deps, { allowPlaceholderReplacement: false });
    assert.deepEqual(r, { ok: false, status: 403, error: EMAIL_CHANGE_FORBIDDEN }, current);
  }
  // Re-sending the current (verified) email in any case is fine and writes nothing.
  assert.deepEqual(await planEmailChange(user('SALES_PERSON'), 'ME@x.in', rules().deps, { allowPlaceholderReplacement: false }),
    { ok: true, email: undefined });
  assert.deepEqual(await planEmailChange(user('SALES_PERSON'), undefined, rules().deps, { allowPlaceholderReplacement: false }),
    { ok: true, email: undefined });
});

// ---- R2: PUT /api/dealerships/:id and /api/showrooms/:id copy contactEmail
// into the org admin's users.email. Same reservation + case-insensitive checks.

test('contact email sync: absent -> no change; blank -> cleared (null)', async () => {
  const d = rules().deps;
  assert.deepEqual(await planContactEmailSync({ email: 'a@x.in' }, undefined, d), { ok: true, email: undefined });
  assert.deepEqual(await planContactEmailSync({ email: 'a@x.in' }, '', d), { ok: true, email: null });
  assert.deepEqual(await planContactEmailSync({ email: 'a@x.in' }, null, d), { ok: true, email: null });
});

test('contact email sync: stored lower-cased; unchanged address (any case) skips the lookups', async () => {
  const t = rules();
  assert.deepEqual(await planContactEmailSync({ email: 'a@x.in' }, ' A@X.in ', t.deps), { ok: true, email: 'a@x.in' });
  assert.deepEqual(t.asked, []);
  assert.deepEqual(await planContactEmailSync({ email: 'a@x.in' }, 'New@Dealer.in', t.deps), { ok: true, email: 'new@dealer.in' });
  assert.deepEqual(t.asked, ['new@dealer.in']);
});

test('contact email sync: Director login emails and case-insensitive duplicates are rejected (409)', async () => {
  for (const target of [{ email: 'a@x.in' }, null]) {
    const r1 = await planContactEmailSync(target, 'HP@JustSigns.co.in', rules().deps);
    assert.deepEqual(r1, { ok: false, status: 409, error: EMAIL_IN_USE });
    const r2 = await planContactEmailSync(target, 'Taken@X.in', rules({ taken: ['taken@x.in'] }).deps);
    assert.deepEqual(r2, { ok: false, status: 409, error: EMAIL_IN_USE });
  }
});

test('contact email sync: an invalid address is rejected (400)', async () => {
  const r = await planContactEmailSync({ email: 'a@x.in' }, 'not an email', rules().deps);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 400);
});
