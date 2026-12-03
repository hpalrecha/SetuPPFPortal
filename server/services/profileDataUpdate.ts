// Self-service email rules for POST /api/auth/update-profile-data and
// POST /api/auth/complete-profile.
//
// Before this, any signed-in user could set users.email to any unclaimed
// address (no ownership check), and so take over or block an identity other
// code trusts by email (e.g. the ERP Director login). Now:
//   - ADMIN / SUPER_ADMIN may change their email (as before).
//   - Other roles may NOT, except (update-profile-data only) to replace a
//     placeholder/blank email: accounts created as <user>@placeholder.local
//     must still be able to finish profile completion. The new address is then
//     unverified and goes through the email OTP as before.
//   - For everyone: the new address must be a valid email, must not be used by
//     any other account (case-insensitive), and must not be a Director login
//     email (VAS_DIRECTOR_EMAILS). Emails are stored lower-cased.
// Phone changes are unchanged (and still reset phoneVerified).

import { isPlaceholderEmail } from '../../shared/placeholderContact';

const EMAIL_ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

export const EMAIL_CHANGE_FORBIDDEN = 'Your email address can only be changed by an administrator.';
export const EMAIL_IN_USE = 'This email is already registered with another account';
export const EMAIL_INVALID = 'Please enter a valid email address';

/** Account email that is a stand-in, not a real address (or missing). */
export function isPlaceholderUserEmail(email: string | null | undefined): boolean {
  const v = (email || '').trim().toLowerCase();
  return !v || v.endsWith('@placeholder.local') || isPlaceholderEmail(v);
}

export interface EmailRuleDeps {
  /** Is this (lower-cased) email used by any OTHER account, compared case-insensitively? */
  emailInUseByOther: (email: string) => Promise<boolean>;
  /** Is this (lower-cased) email a Director login (VAS_DIRECTOR_EMAILS)? */
  isDirectorEmail: (email: string) => boolean;
}

type Rejection = { ok: false; status: 400 | 403 | 409; error: string };

export type EmailChangePlan = { ok: true; email: string | undefined } | Rejection;

/**
 * Decide a requested email change. `email: undefined` = nothing to write.
 * complete-profile passes allowPlaceholderReplacement:false (the email has
 * already been verified by then, so it must not change there).
 */
export async function planEmailChange(
  user: { role: string; email: string | null },
  requested: unknown,
  deps: EmailRuleDeps,
  opts: { allowPlaceholderReplacement: boolean },
): Promise<EmailChangePlan> {
  if (requested === undefined || requested === null || requested === '') return { ok: true, email: undefined };
  if (typeof requested !== 'string') return { ok: false, status: 400, error: EMAIL_INVALID };
  const next = requested.trim().toLowerCase();
  if (!next) return { ok: true, email: undefined };
  if (next === (user.email || '').trim().toLowerCase()) return { ok: true, email: undefined };

  const isAdmin = EMAIL_ADMIN_ROLES.has(user.role);
  if (!isAdmin && !(opts.allowPlaceholderReplacement && isPlaceholderUserEmail(user.email))) {
    return { ok: false, status: 403, error: EMAIL_CHANGE_FORBIDDEN };
  }
  if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(next)) return { ok: false, status: 400, error: EMAIL_INVALID };
  // Same answer for "taken" and "reserved for a Director" (does not reveal which).
  if (deps.isDirectorEmail(next) || (await deps.emailInUseByOther(next))) {
    return { ok: false, status: 409, error: EMAIL_IN_USE };
  }
  return { ok: true, email: next };
}

export type ProfileDataPlan = { ok: true; updates: Record<string, unknown> } | Rejection;

export async function planProfileDataUpdate(
  user: { role: string; email: string | null; phone: string | null },
  body: { email?: unknown; phone?: unknown },
  deps: EmailRuleDeps,
): Promise<ProfileDataPlan> {
  const updates: Record<string, unknown> = {};
  const emailPlan = await planEmailChange(user, body.email, deps, { allowPlaceholderReplacement: true });
  if (!emailPlan.ok) return emailPlan;
  if (emailPlan.email !== undefined) {
    updates.email = emailPlan.email;
    updates.emailVerified = false; // Reset verification if email changes
  }
  const { phone } = body;
  if (phone && phone !== user.phone) {
    updates.phone = phone;
    updates.phoneVerified = false; // Reset verification if phone changes
  }
  return { ok: true, updates };
}

export type ContactEmailPlan = { ok: true; email: string | null | undefined } | Rejection;

/**
 * PUT /api/dealerships/:id and /api/showrooms/:id copy `contactEmail` into the
 * org admin's users.email (marked verified). Apply the same guards there, for
 * every caller: valid address, not a Director login email, not used by any
 * other account (case-insensitive), stored lower-cased. Decide BEFORE the
 * org row is written, because the login-time sync copies the org contact
 * email into users.email again later.
 *   undefined          -> field absent, nothing to sync
 *   null               -> cleared
 *   string             -> the lower-cased address to store
 * `target` is the org admin user whose email will be synced (null if none).
 */
export async function planContactEmailSync(
  target: { email: string | null } | null,
  requested: unknown,
  deps: EmailRuleDeps,
): Promise<ContactEmailPlan> {
  if (requested === undefined) return { ok: true, email: undefined };
  if (requested === null || requested === '') return { ok: true, email: null };
  if (typeof requested !== 'string') return { ok: false, status: 400, error: EMAIL_INVALID };
  const next = requested.trim().toLowerCase();
  if (!next) return { ok: true, email: null };
  if (target && next === (target.email || '').trim().toLowerCase()) return { ok: true, email: next };
  if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(next)) return { ok: false, status: 400, error: EMAIL_INVALID };
  if (deps.isDirectorEmail(next) || (await deps.emailInUseByOther(next))) {
    return { ok: false, status: 409, error: EMAIL_IN_USE };
  }
  return { ok: true, email: next };
}
