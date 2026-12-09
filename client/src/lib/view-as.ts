/**
 * "View as user" — client side of SUPER_ADMIN impersonation.
 *
 * The server mints a short-lived token for the viewed user (see
 * `mintImpersonationToken` in server/auth.ts). Here we swap it into `auth_token`
 * / `auth_user`, so every existing fetch in the app (most read `auth_token`
 * straight from localStorage) acts as that user with no other change. The admin's
 * own token and user are parked under separate keys and put back on exit.
 *
 * No imports on purpose: lib/api.ts depends on this module, and lib/auth.ts
 * depends on lib/api.ts.
 */
const TOKEN_KEY = 'auth_token';
const USER_KEY = 'auth_user';
const ADMIN_TOKEN_KEY = 'view_as_admin_token';
const ADMIN_USER_KEY = 'view_as_admin_user';

/** Thrown by apiRequest after a 401 while viewing as someone, once the admin is restored. */
export const VIEW_AS_RESTORED = 'VIEW_AS_RESTORED';

export function isViewingAs(): boolean {
  return !!localStorage.getItem(ADMIN_TOKEN_KEY);
}

/** The real admin behind the current view-as session, if any. */
export function getViewAsAdmin(): { id?: string; name?: string; email?: string } | null {
  if (!isViewingAs()) return null;
  try {
    return JSON.parse(localStorage.getItem(ADMIN_USER_KEY) || 'null') ?? {};
  } catch {
    return {};
  }
}

/** Park the admin's identity and switch to the viewed user's token. */
export function enterViewAs(token: string, user: unknown): void {
  // Never stack: if somehow already viewing, keep the ORIGINAL admin parked.
  if (!isViewingAs()) {
    localStorage.setItem(ADMIN_TOKEN_KEY, localStorage.getItem(TOKEN_KEY) || '');
    localStorage.setItem(ADMIN_USER_KEY, localStorage.getItem(USER_KEY) || '');
  }
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

/** Put the admin back. Returns false when there was no view-as session. */
export function restoreAdmin(): boolean {
  const token = localStorage.getItem(ADMIN_TOKEN_KEY);
  if (!token) return false;
  localStorage.setItem(TOKEN_KEY, token);
  const user = localStorage.getItem(ADMIN_USER_KEY);
  if (user) localStorage.setItem(USER_KEY, user);
  else localStorage.removeItem(USER_KEY);
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem(ADMIN_USER_KEY);
  return true;
}

/** Full sign-out: drop the parked admin too. */
export function clearViewAs(): void {
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem(ADMIN_USER_KEY);
}
