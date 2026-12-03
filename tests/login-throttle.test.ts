// Brute-force throttle for POST /api/auth/login (security review I1 / N1).
// Every attempt is COUNTED when it is let through (before the password or any
// ERP call); a successful login refunds it. 5 per identifier and 20 per client
// IP per 15 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LoginThrottle, throttleIp, normalizeLoginIdentifier, parseTrustProxy } from '../server/services/loginThrottle';

const MIN = 60_000;

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

test('normalizeLoginIdentifier: trimmed + lower-cased; non-strings -> empty', () => {
  assert.equal(normalizeLoginIdentifier('  MD@P91.in '), 'md@p91.in');
  assert.equal(normalizeLoginIdentifier({ $ne: 1 } as any), '');
});

test('5 attempts for one identifier -> the 6th is blocked until the window passes, even from other IPs', () => {
  const c = clock();
  const t = new LoginThrottle({ now: c.now });
  for (let i = 0; i < 5; i++) assert.equal(t.attempt('md@p91.in', `203.0.113.${i}`).blocked, false);
  const g = t.attempt('md@p91.in', '198.51.100.9');
  assert.equal(g.blocked, true);
  assert.ok(g.blocked && g.retryAfterSec > 0 && g.retryAfterSec <= 15 * 60);
  assert.equal(t.attempt('someone-else@p91.in', '198.51.100.9').blocked, false);
  c.advance(15 * MIN + 1);
  assert.equal(t.attempt('md@p91.in', '198.51.100.9').blocked, false);
});

test('N1: a burst of concurrent attempts is counted up front, so only 5 get through', () => {
  // All attempts are admitted synchronously before any login result exists,
  // exactly like N parallel requests that all reach the throttle before the
  // first (slow, ERP-bound) login finishes.
  const t = new LoginThrottle({ now: clock().now });
  const verdicts = Array.from({ length: 30 }, () => t.attempt('hp@justsigns.co.in', null));
  assert.equal(verdicts.filter((v) => !v.blocked).length, 5);
});

test('a successful login refunds the identifier (and its IP attempt)', () => {
  const t = new LoginThrottle({ now: clock().now });
  for (let i = 0; i < 4; i++) t.attempt('a@p91.in', '203.0.113.1');
  t.recordSuccess('a@p91.in', '203.0.113.1');
  for (let i = 0; i < 4; i++) assert.equal(t.attempt('a@p91.in', '203.0.113.1').blocked, false);
  // 40 successful logins from one office IP never block it.
  const office = new LoginThrottle({ now: clock().now });
  for (let i = 0; i < 40; i++) {
    assert.equal(office.attempt(`staff${i}@p91.in`, '203.0.113.50').blocked, false);
    office.recordSuccess(`staff${i}@p91.in`, '203.0.113.50');
  }
});

test('20 failed attempts from one IP (any identifiers) -> that IP is blocked, others are not', () => {
  const t = new LoginThrottle({ now: clock().now });
  for (let i = 0; i < 20; i++) t.attempt(`user${i}@p91.in`, '203.0.113.7');
  assert.equal(t.attempt('fresh@p91.in', '203.0.113.7').blocked, true);
  assert.equal(t.attempt('fresh@p91.in', '203.0.113.8').blocked, false);
});

test('a null IP (proxy address, unknown client) skips only the per-IP limit', () => {
  const t = new LoginThrottle({ now: clock().now });
  for (let i = 0; i < 50; i++) t.attempt(`user${i}@p91.in`, null);
  assert.equal(t.attempt('fresh@p91.in', null).blocked, false);
  for (let i = 0; i < 5; i++) t.attempt('x@p91.in', null);
  assert.equal(t.attempt('x@p91.in', null).blocked, true);
});

test('N1: a full table never evicts a BLOCKED entry (identifier spraying cannot unblock the Director)', () => {
  const t = new LoginThrottle({ now: clock().now, maxEntries: 100 });
  for (let i = 0; i < 5; i++) t.attempt('hp@justsigns.co.in', null);
  assert.equal(t.attempt('hp@justsigns.co.in', null).blocked, true);
  for (let i = 0; i < 1000; i++) t.attempt(`spray${i}@x.in`, null);
  assert.ok(t.size() <= 100);
  assert.equal(t.attempt('hp@justsigns.co.in', null).blocked, true);
});

test('R1: table full of blocked entries -> a NEW name is let through uncounted (fail open), warning logged', () => {
  const warnings: string[] = [];
  const c = clock();
  const t = new LoginThrottle({ now: c.now, maxEntries: 10, warn: (m) => warnings.push(m) });
  for (let k = 0; k < 10; k++) for (let i = 0; i < 5; i++) t.attempt(`b${k}@x.in`, null);
  for (let i = 0; i < 20; i++) assert.equal(t.attempt('legit@x.in', null).blocked, false);
  assert.ok(t.size() <= 10);
  // Blocked entries are still blocked (never evicted).
  assert.equal(t.attempt('b0@x.in', null).blocked, true);
  // Warning is rate-limited: once per minute.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[security\]/);
  c.advance(61_000);
  t.attempt('legit2@x.in', null);
  assert.equal(warnings.length, 2);
});

test('R1: protected (Director) identifiers live in their own map: still throttled when the table is full', () => {
  const t = new LoginThrottle({ now: clock().now, maxEntries: 10, warn: () => {},
    isProtected: (id) => id === 'hp@justsigns.co.in' });
  for (let k = 0; k < 10; k++) for (let i = 0; i < 5; i++) t.attempt(`b${k}@x.in`, null);
  const verdicts = Array.from({ length: 12 }, () => t.attempt('hp@justsigns.co.in', null));
  assert.equal(verdicts.filter((v) => !v.blocked).length, 5);
  // Spraying more junk never frees the Director's bucket.
  for (let i = 0; i < 500; i++) t.attempt(`spray${i}@x.in`, null);
  assert.equal(t.attempt('hp@justsigns.co.in', null).blocked, true);
  // A success clears it as usual.
  t.recordSuccess('hp@justsigns.co.in', null);
  assert.equal(t.attempt('hp@justsigns.co.in', null).blocked, false);
});

test('R1: IP table full -> new IPs are let through uncounted, not refused', () => {
  const t = new LoginThrottle({ now: clock().now, maxEntries: 5, warn: () => {} });
  for (let k = 0; k < 5; k++) for (let i = 0; i < 20; i++) t.attempt(`u${k}-${i}@x.in`, `203.0.113.${k}`);
  assert.equal(t.attempt('fresh@x.in', '198.51.100.1').blocked, false);
});

test('throttleIp: private / loopback addresses (the reverse proxy) -> null; public kept', () => {
  for (const ip of [undefined, '', '127.0.0.1', '::1', '10.0.0.5', '172.16.3.4', '172.31.255.1', '192.168.1.2',
    '::ffff:127.0.0.1', '::ffff:10.1.2.3', 'fd12:3456::1', 'fe80::1']) {
    assert.equal(throttleIp(ip), null, String(ip));
  }
  for (const ip of ['203.0.113.7', '172.32.0.1', '8.8.8.8', '2001:db8::1']) assert.equal(throttleIp(ip), ip);
  assert.equal(throttleIp('::ffff:203.0.113.7'), '203.0.113.7');
});

test('parseTrustProxy: true/false/hop count/list; blank -> undefined (unset)', () => {
  assert.equal(parseTrustProxy(undefined), undefined);
  assert.equal(parseTrustProxy('  '), undefined);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy('TRUE'), true);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy('2'), 2);
  assert.equal(parseTrustProxy('loopback, uniquelocal'), 'loopback, uniquelocal');
});

test('M-a: Express accepts every parsed TRUST_PROXY value (TRUST_PROXY=true no longer crashes boot)', async () => {
  const { default: express } = await import('express');
  for (const raw of ['true', 'false', '2', 'loopback, uniquelocal']) {
    const app = express();
    assert.doesNotThrow(() => app.set('trust proxy', parseTrustProxy(raw)), raw);
  }
});
