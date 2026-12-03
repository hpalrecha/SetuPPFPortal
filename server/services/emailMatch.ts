// Case-insensitive email lookups for users (security review round 5, M4).
//
// Emails are now stored lower-cased on several write paths, while people type
// "John@x.com" (phones auto-capitalise). Lookups therefore compare
// lower(email) = lower($1). Until migration 0016 (unique index on lower(email))
// is applied, several rows can differ only by case: then the exact match wins,
// and otherwise nothing is returned. Pulse SSO mints a token by email WITHOUT a
// password, so it must never pick one of several case-variant accounts.

import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

export function emailEqualsIgnoreCase(column: AnyPgColumn, email: string): SQL {
  return sql`lower(${column}) = lower(${email.trim()})`;
}

export function pickEmailMatch<T extends { email: string | null }>(rows: T[], email: string): T | undefined {
  if (rows.length <= 1) return rows[0];
  const typed = email.trim();
  const exact = rows.filter((r) => r.email === typed);
  return exact.length === 1 ? exact[0] : undefined;
}
