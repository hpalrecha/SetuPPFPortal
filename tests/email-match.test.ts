// M4: storage.getUserByEmail (used by login, Pulse SSO, password reset and the
// duplicate checks) matches emails case-insensitively, so lower-cased stored
// emails still match "John@x.com" typed on a phone. When several rows differ
// only by case (possible until migration 0016 is applied), an exact match wins
// and otherwise NOTHING is returned: Pulse SSO issues a token by email with no
// password, so it must never pick one of several case-variant accounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryBuilder } from 'drizzle-orm/pg-core';

import { pickEmailMatch, emailEqualsIgnoreCase } from '../server/services/emailMatch';
import { users } from '../shared/schema';

const row = (id: string, email: string | null) => ({ id, email });

test('pickEmailMatch: a single case-insensitive match is returned', () => {
  assert.equal(pickEmailMatch([row('a', 'john@x.com')], 'John@X.com')?.id, 'a');
  assert.equal(pickEmailMatch([row('a', 'John@X.com')], ' john@x.com ')?.id, 'a');
});

test('pickEmailMatch: none -> undefined', () => {
  assert.equal(pickEmailMatch([], 'john@x.com'), undefined);
});

test('pickEmailMatch: several case variants -> the exact one, else undefined (never a guess)', () => {
  const rows = [row('a', 'john@x.com'), row('b', 'JOHN@x.com')];
  assert.equal(pickEmailMatch(rows, 'JOHN@x.com')?.id, 'b');
  assert.equal(pickEmailMatch(rows, 'john@x.com')?.id, 'a');
  assert.equal(pickEmailMatch(rows, 'John@x.com'), undefined);
});

test('emailEqualsIgnoreCase: renders lower(email) = lower($1) with the trimmed value as a parameter', () => {
  const q = new QueryBuilder().select().from(users).where(emailEqualsIgnoreCase(users.email, '  John@X.com ')).toSQL();
  assert.match(q.sql, /lower\("users"\."email"\) = lower\(\$1\)/i);
  assert.deepEqual(q.params, ['John@X.com']);
});
