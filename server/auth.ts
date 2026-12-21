import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { storage } from './storage';
import type { User } from '@shared/schema';
import {
  resolveErpDirectorLogin,
  findEmployeesAcrossSites,
  verifyErpPassword,
  directorLoginConfigFromEnv,
  directorConfigErrors,
} from './services/erpDirectorLogin';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

// Say once (not per login) why the Director ERP login is off when it was
// clearly meant to be on (e.g. an http:// ERP_BASE_URL). Never prints values.
let directorConfigWarned = false;
function warnDirectorConfigOnce() {
  if (directorConfigWarned) return;
  const anySet = [
    'ERP_BASE_URL', 'ERPNEXT_API_KEY', 'ERPNEXT_API_SECRET',
    'ERP_P91_BASE_URL', 'ERP_P91_API_KEY', 'ERP_P91_API_SECRET',
    'VAS_DIRECTOR_EMAILS',
  ]
    .filter((k) => (process.env[k] || '').trim() !== '');
  if (anySet.length === 0) return;
  directorConfigWarned = true;
  console.warn(
    '[auth] Director ERP login is OFF: it needs VAS_DIRECTOR_EMAILS and at least one complete https ERP ' +
      'site (ERP_BASE_URL + ERPNEXT_API_KEY + ERPNEXT_API_SECRET, and/or ERP_P91_BASE_URL + ERP_P91_API_KEY + ' +
      `ERP_P91_API_SECRET), with no half-configured site (currently set: ${anySet.join(', ')}).`,
  );
}

// Startup: a broken Director setting (e.g. an entry without its ERP site pin)
// is a config ERROR, reported once here; the feature stays off until fixed.
// Prints entry text (emails only), never keys or secrets.
{
  const errors = directorConfigErrors();
  if (errors.length > 0) {
    directorConfigWarned = true;
    console.error(
      [
        '[startup][config] Director ERP login is OFF because of invalid settings:',
        ...errors.map((e) => `  - ${e}`),
        '  Expected VAS_DIRECTOR_EMAILS=login@x=justsigns:erpUser@y,login2@x=p91:erpUser2@y',
      ].join('\n'),
    );
  }
}

const JWT_SECRET = (() => {
  const secret = process.env.JWT_SECRET;
  
  if (secret) {
    return secret;
  }
  
  if (process.env.NODE_ENV === 'development') {
    console.warn('⚠️  WARNING: Using default JWT secret in development. Set JWT_SECRET env var for production!');
    return 'dev-secret-key-change-in-production';
  } else {
    console.error('FATAL ERROR: JWT_SECRET environment variable is required in production');
    console.error('');
    console.error('To fix this deployment issue:');
    console.error('1. Add JWT_SECRET to your production secrets/environment variables');
    console.error('2. Generate a secure secret using: openssl rand -base64 32');
    console.error('3. In Replit: Go to Secrets tab and add JWT_SECRET with the generated value');
    console.error('');
    console.error('Application cannot start securely without JWT_SECRET. Exiting...');
    process.exit(1);
  }
})();
const JWT_EXPIRES_IN = '7d';

// Fingerprint of the signing key — never the key itself. If this value changes
// between two container starts, every existing user's token was silently
// invalidated and they will all be bounced to the login page; that is the one
// failure mode indistinguishable from ordinary expiry at the client. Grep the
// container logs for "[auth] JWT" after a redeploy to confirm it did NOT move.
// 32 bits of a SHA-256 digest reveals nothing about the secret.
const JWT_SECRET_FINGERPRINT = createHash('sha256').update(JWT_SECRET).digest('hex').slice(0, 8);
console.log(
  `[auth] JWT signing key fingerprint=${JWT_SECRET_FINGERPRINT} ` +
  `source=${process.env.JWT_SECRET ? 'JWT_SECRET env var' : 'built-in development fallback'} ` +
  `expiresIn=${JWT_EXPIRES_IN}`
);

export interface AuthUser {
  id: string;
  username: string;
  email?: string;
  phone?: string;
  role: string;
  oemId?: string;
  dealershipId?: string;
  showroomId?: string;
  partnerId?: string;
  // Working-partner set for staff roles (PARTNER_STAFF / DETAILING_PARTNER).
  // NEVER signed into the JWT — attached fresh per request by `authenticate`
  // from partnerStaffAssignments so admin edits apply without re-login.
  partnerIds?: string[];
  allowedStates?: string[];
  // Company / alias roles (NSM, ASM, ACCOUNTS, INSTALLER_PARTNER): `role` above holds the base
  // role whose permissions they reuse; roleName keeps the real one. Set by `authenticate`.
  roleName?: string;
  // ASM only: dealerships they cover. Read fresh per request, never from the token.
  allowedDealershipIds?: string[];
  name: string;
  emailVerified: boolean;
  phoneVerified: boolean;
  profileCompleted: boolean;
  allowedOemIds?: string[];
  showServicePrices?: boolean;
  // "View as user" — set ONLY on a token minted by mintImpersonationToken. The
  // real SUPER_ADMIN behind the session; `id`/`role` above are the viewed user's.
  impersonatorId?: string;
  impersonatorName?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
  oemId?: string;
}

export interface LoginResponse {
  user: AuthUser;
  token: string;
}

/**
 * Sign-in could not be decided because ERP (the Director password path) did not answer.
 * Not about the person: the login route answers 503 + IDENTITY_PROVIDER_UNAVAILABLE so the
 * mobile app retries instead of recording "no VAS account" (incident 2026-12-17/19).
 */
export class LoginUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`login unavailable: ${reason}`);
    this.name = 'LoginUnavailableError';
  }
}

export class AuthService {
  async login(credentials: LoginRequest): Promise<LoginResponse | null> {
    // Try to find user by email first, then by username
    let user = await storage.getUserByEmail(credentials.email);
    if (!user) {
      user = await storage.getUserByUsername(credentials.email);
    }
    
    // A deactivated account is refused outright (and never reaches ERP).
    if (user && !user.isActive) {
      return null;
    }

    if (!user || !(await bcrypt.compare(credentials.password, user.passwordHash))) {
      // Not a VAS password. The ONLY other way in: an allowlisted P91 Director /
      // Managing Director signing in with their ERPNext password (see
      // services/erpDirectorLogin.ts). Everyone else gets null -> 401, as before,
      // without any ERP call.
      let unavailable: string | null = null;
      const director = await this.erpDirectorFallback(credentials.email, credentials.password, (r) => {
        unavailable = unavailable ?? r;
      });
      if (!director) {
        if (unavailable) throw new LoginUnavailableError(unavailable);
        return null;
      }
      user = director;
    }

    // Auto-sync organization contact info to user on login (for DEALERSHIP_ADMIN and SHOWROOM_MANAGER)
    if ((user.role === 'DEALERSHIP_ADMIN' || user.role === 'SHOWROOM_MANAGER') && 
        (user.dealershipId || user.showroomId)) {
      try {
        let shouldUpdateUser = false;
        const userUpdates: any = {};
        
        if (user.role === 'DEALERSHIP_ADMIN' && user.dealershipId) {
          const dealership = await storage.getDealership(user.dealershipId);
          if (dealership) {
            // Sync contact email
            if (dealership.contactEmail && dealership.contactEmail !== user.email) {
              userUpdates.email = dealership.contactEmail;
              userUpdates.emailVerified = true;
              shouldUpdateUser = true;
            }
            // Sync contact phone
            if (dealership.contactPhone && dealership.contactPhone !== user.phone) {
              userUpdates.phone = dealership.contactPhone;
              userUpdates.phoneVerified = true;
              shouldUpdateUser = true;
            }
            
            // Check if all required fields are filled, mark profile as complete
            const hasAllRequiredFields = 
              dealership.contactEmail && 
              dealership.contactPhone && 
              dealership.contactPersonName && 
              dealership.address && 
              dealership.city && 
              dealership.state && 
              dealership.pincode;
            
            if (hasAllRequiredFields && !user.profileCompleted) {
              userUpdates.profileCompleted = true;
              shouldUpdateUser = true;
            }
          }
        } else if (user.role === 'SHOWROOM_MANAGER' && user.showroomId) {
          const showroom = await storage.getShowroom(user.showroomId);
          if (showroom) {
            // Sync contact email
            if (showroom.contactEmail && showroom.contactEmail !== user.email) {
              userUpdates.email = showroom.contactEmail;
              userUpdates.emailVerified = true;
              shouldUpdateUser = true;
            }
            // Sync contact phone
            if (showroom.contactPhone && showroom.contactPhone !== user.phone) {
              userUpdates.phone = showroom.contactPhone;
              userUpdates.phoneVerified = true;
              shouldUpdateUser = true;
            }
            
            // Check if all required fields are filled, mark profile as complete
            const hasAllRequiredFields = 
              showroom.contactEmail && 
              showroom.contactPhone && 
              showroom.contactPersonName && 
              showroom.address && 
              showroom.city && 
              showroom.state && 
              showroom.pincode;
            
            if (hasAllRequiredFields && !user.profileCompleted) {
              userUpdates.profileCompleted = true;
              shouldUpdateUser = true;
            }
          }
        }
        
        if (shouldUpdateUser) {
          const updatedUser = await storage.updateUser(user.id, userUpdates);
          // Update the user object with synced values for the auth response
          if (updatedUser) {
            user = updatedUser;
          }
          console.log(`Auto-synced organization contact info to user on login: ${user.username}`);
        }
      } catch (syncError) {
        console.error("Failed to sync organization contact info on login:", syncError);
        // Don't fail login if sync fails
      }
    }

    // Check OEM access for tenant isolation
    let allowedOemIds: string[] | undefined;

    if (user.role === 'PARTNER_STAFF' || user.role === 'DETAILING_PARTNER' || user.role === 'INSTALLER_PARTNER') {
      // Staff can work for MULTIPLE partners: union OEMs across all active
      // assignments. Zero partners is allowed (empty scope, not locked out
      // mid-reassignment — they just see empty dashboards until assigned).
      const staffPartnerIds = await storage.getActiveStaffPartnerIds(user.id);
      const oemSets = await Promise.all(staffPartnerIds.map(pid => storage.getPartnerOems(pid)));
      allowedOemIds = Array.from(new Set(oemSets.flat()));

      if (credentials.oemId && !allowedOemIds.includes(credentials.oemId)) {
        return null;
      }
    } else if (user.role === 'PARTNER_ADMIN') {
      // Partner admins stay single-partner via users.partnerId
      if (user.partnerId) {
        const partnerOems = await storage.getPartnerOems(user.partnerId);
        allowedOemIds = partnerOems;

        // If oemId is provided, check if partner has access to it
        if (credentials.oemId && !allowedOemIds?.includes(credentials.oemId)) {
          return null;
        }
      } else {
        return null; // Partner admins must have partnerId
      }
    } else {
      // For non-partner users, use existing OEM check
      if (credentials.oemId && user.oemId !== credentials.oemId) {
        return null;
      }
    }

    const authUser: AuthUser = {
      id: user.id,
      username: user.username,
      email: user.email || undefined,
      phone: user.phone || undefined,
      role: user.role,
      oemId: user.oemId || undefined,
      dealershipId: user.dealershipId || undefined,
      showroomId: user.showroomId || undefined,
      partnerId: user.partnerId || undefined,
      allowedStates: user.allowedStates as string[] | undefined,
      name: user.name,
      emailVerified: user.emailVerified || false,
      phoneVerified: user.phoneVerified || false,
      profileCompleted: user.profileCompleted || false,
      allowedOemIds
    };

    const token = jwt.sign(authUser, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

    return {
      user: authUser,
      token
    };
  }

  // ERP-backed fallback for Director / Managing Director only (see
  // services/erpDirectorLogin.ts). Returns the VAS user or null. OFF unless
  // ERP_BASE_URL (https), ERPNEXT_API_KEY, ERPNEXT_API_SECRET and
  // VAS_DIRECTOR_EMAILS are all set; non-allowlisted identifiers never reach ERP.
  // Existing rows are matched on the email column only (case-insensitive) and
  // are never promoted. A created account's username is its lower-cased email.
  private erpDirectorFallback(
    identifier: string,
    password: string,
    onUnavailable: (reason: string) => void = () => {},
  ): Promise<User | null> {
    const config = directorLoginConfigFromEnv();
    if (!config) {
      warnDirectorConfigOnce();
      return Promise.resolve(null);
    }
    return resolveErpDirectorLogin<User>(identifier, password, {
      config,
      findEmployees: (email) => findEmployeesAcrossSites(config.sites, email),
      // The password goes only to the site where the Employee was found.
      verifyPassword: (site, erpUserId, pw) => {
        const s = config.sites.find((x) => x.site === site);
        return s
          ? verifyErpPassword(s.baseUrl, erpUserId, pw, { onUnavailable: () => onUnavailable('erp_password_check_failed') })
          : Promise.resolve(false);
      },
      findUsersByEmail: (email) => storage.getUsersByEmailInsensitive(email),
      createUser: (data) => storage.createUser(data),
      unusablePasswordHash: () => bcrypt.hash(randomBytes(32).toString('hex'), 10),
      audit: (entry) => {
        if (entry.action === 'director_login_refused') {
          // Alert: an admin must resolve the conflicting account by hand.
          console.error(
            `[security][ALERT] VAS director login refused for ${entry.email}: ` +
              `existing non-admin account ${entry.userId} uses this email`,
          );
        }
        // audit_logs.entity_id is a NOT NULL uuid: with no VAS user (identity
        // mismatch) the row is filed under entity 'director_login' + nil uuid.
        const actorIsUser = entry.action === 'director_account_created' || entry.action === 'director_login';
        return storage.createAuditLog({
          actorUserId: actorIsUser && entry.userId ? entry.userId : undefined,
          entity: entry.userId ? 'user' : 'director_login',
          entityId: entry.userId ?? NIL_UUID,
          action: entry.action,
          diffJson: { email: entry.email, ...entry.detail, timestamp: new Date().toISOString() },
        });
      },
      // [security] lines (identity mismatch, conflicts) go to stderr so log
      // alerting picks them up like the conflict alert above.
      log: (message) => (message.startsWith('[security]') ? console.error(message) : console.log(message)),
      unavailable: (reason) => onUnavailable(reason),
    });
  }

  // Single sign-on from Pulse: mint a VAS token for an already-provisioned user
  // identified by email / phone / username, WITHOUT a password. Guarded upstream
  // by the HMAC-signed /api/sso/pulse route (Pulse is the identity source of
  // truth for partner/detailer/installer). Returns null if no matching active
  // user exists.
  async mintTokenForIdentifier(identifier: string): Promise<LoginResponse | null> {
    const id = (identifier || '').trim();
    if (!id) return null;

    let user = await storage.getUserByEmail(id);
    if (!user) user = await storage.getUserByPhone(id);
    if (!user) user = await storage.getUserByUsername(id);
    if (!user || !user.isActive) return null;

    return this.mintForUser(user);
  }

  // Re-issue a token for a still-valid session (see POST /api/auth/refresh).
  // Reads the user fresh from the database, so a deactivated account or a
  // changed role/partner assignment takes effect at the next refresh rather
  // than lingering in a 7-day token. Returns null if the user is gone or
  // inactive, which the caller turns into a 401. Never called for a view-as
  // token: the route refuses those, so impersonation cannot be renewed.
  async refreshTokenForUserId(userId: string): Promise<LoginResponse | null> {
    const user = await storage.getUser(userId);
    if (!user || !user.isActive) return null;
    return this.mintForUser(user);
  }

  // Shared claim-building + signing for every password-less token path
  // (Pulse SSO, refresh, "view as user"). `extra` carries the impersonation
  // claims, never anything else.
  private async mintForUser(
    user: User,
    extra: Pick<AuthUser, 'impersonatorId' | 'impersonatorName'> = {},
    expiresIn: string = JWT_EXPIRES_IN,
  ): Promise<LoginResponse> {
    // Resolve OEM scope the same way login() does (partner roles are multi-OEM).
    let allowedOemIds: string[] | undefined;
    if (user.role === 'PARTNER_STAFF' || user.role === 'DETAILING_PARTNER' || user.role === 'INSTALLER_PARTNER') {
      const staffPartnerIds = await storage.getActiveStaffPartnerIds(user.id);
      const oemSets = await Promise.all(staffPartnerIds.map(pid => storage.getPartnerOems(pid)));
      allowedOemIds = Array.from(new Set(oemSets.flat()));
    } else if (user.role === 'PARTNER_ADMIN' && user.partnerId) {
      allowedOemIds = await storage.getPartnerOems(user.partnerId);
    }

    const authUser: AuthUser = {
      id: user.id,
      username: user.username,
      email: user.email || undefined,
      phone: user.phone || undefined,
      role: user.role,
      oemId: user.oemId || undefined,
      dealershipId: user.dealershipId || undefined,
      showroomId: user.showroomId || undefined,
      partnerId: user.partnerId || undefined,
      allowedStates: user.allowedStates as string[] | undefined,
      name: user.name,
      emailVerified: user.emailVerified || false,
      phoneVerified: user.phoneVerified || false,
      profileCompleted: user.profileCompleted || false,
      allowedOemIds,
      ...extra,
    };
    const token = jwt.sign(authUser, JWT_SECRET, { expiresIn } as jwt.SignOptions);
    return { user: authUser, token };
  }

  // "View as user": a SUPER_ADMIN gets a token that resolves to the target user,
  // stamped with who really holds it. `authenticate` re-checks the impersonator on
  // every request and audits every write. Short-lived on purpose (4h): the admin's
  // own token is kept on the client and restored on exit.
  async mintImpersonationToken(
    targetUserId: string,
    impersonator: { id: string; name: string },
  ): Promise<LoginResponse | null> {
    const user = await storage.getUser(targetUserId);
    if (!user || !user.isActive) return null;
    return this.mintForUser(
      user,
      { impersonatorId: impersonator.id, impersonatorName: impersonator.name },
      '4h',
    );
  }

  async verifyToken(token: string): Promise<AuthUser | null> {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as AuthUser;
      return decoded;
    } catch {
      return null;
    }
  }

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 10);
  }

  async generateResetToken(): Promise<string> {
    const crypto = await import('crypto');
    return crypto.randomBytes(32).toString('hex');
  }

  async requestPasswordReset(email: string): Promise<boolean> {
    const user = await storage.getUserByEmail(email);
    if (!user || !user.isActive) {
      // Return true even if user doesn't exist to prevent email enumeration
      return true;
    }

    const resetToken = await this.generateResetToken();
    const resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await storage.updateUser(user.id, {
      resetToken,
      resetTokenExpiry
    });

    return true;
  }

  async resetPassword(token: string, newPassword: string): Promise<boolean> {
    const user = await storage.getUserByResetToken(token);
    if (!user || !user.resetToken || !user.resetTokenExpiry) {
      return false;
    }

    // Check if token has expired
    if (new Date() > user.resetTokenExpiry) {
      return false;
    }

    const hashedPassword = await this.hashPassword(newPassword);
    
    await storage.updateUser(user.id, {
      passwordHash: hashedPassword,
      resetToken: null,
      resetTokenExpiry: null
    });

    return true;
  }

  async validateResetToken(token: string): Promise<boolean> {
    const user = await storage.getUserByResetToken(token);
    if (!user || !user.resetToken || !user.resetTokenExpiry) {
      return false;
    }

    return new Date() <= user.resetTokenExpiry;
  }

  async register(userData: {
    email: string;
    password: string;
    name: string;
    role: string;
    oemId?: string;
    dealershipId?: string;
    showroomId?: string;
    partnerId?: string;
  }): Promise<User> {
    const hashedPassword = await this.hashPassword(userData.password);
    
    // Auto-generate username from email
    const username = userData.email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    
    return storage.createUser({
      username,
      email: userData.email,
      passwordHash: hashedPassword,
      name: userData.name,
      role: userData.role as any,
      oemId: userData.oemId,
      dealershipId: userData.dealershipId,
      showroomId: userData.showroomId,
      partnerId: userData.partnerId,
      phone: null
    });
  }
}

export const authService = new AuthService();
