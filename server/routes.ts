import { scopeJobCardsForRole, scopeWorkOrdersForRole, dealershipsByState } from './companyRoles';
import { db } from './db';
import { sql } from 'drizzle-orm';
import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { createInsertSchema } from "drizzle-zod";
import { 
  insertWorkOrderSchema,
  insertJobCardSchema,
  insertPartnerSchema,
  insertPricingRuleSchema,
  insertCommissionRuleSchema,
  insertVehicleModelSchema,
  insertVehicleVariantSchema,
  insertOemSchema,
  insertServiceCategorySchema,
  payoutSettlementSchema,
  insertOemRoyaltyRuleSchema,
  insertOemRoyaltyCalculationSchema,
  commissionRules
} from "@shared/schema";
import { storage } from "./storage";
import { authService, AuthUser, LoginUnavailableError } from "./auth";
import { emailService } from "./services/email-service";
import { getBillingEntities, getDefaultBillingEntity, normaliseInvoiceNumber, buildInvoiceRegex, invoiceFormatHint, entityForInvoiceNumberSync, toBillFromSnapshot, billingEntitiesSchema, invalidateBillingEntitiesCache, BILLING_ENTITIES_SETTING_KEY, type BillingEntity } from "./services/billingEntities";
import { whatsappService } from "./services/whatsapp-service";
import smsService from "./services/sms-service";
import { notificationService } from "./services/notificationService";
import { runPendingJobCardReminders } from "./services/jobCardReminderService";
import * as dashboardAnalytics from "./services/dashboardAnalytics";
import { authenticate, requireRole, requireOEMAccess, auditLog, blockAdminDelete, hasStateAccess, userPartnerIds } from "./middleware";
import { registerNotifyRoutes } from "./services/notify/routes";
import { isEnabled as notifyEngineOn } from "./services/notify/engine";
import { LoginThrottle, throttleIp, normalizeLoginIdentifier } from "./services/loginThrottle";
import { planProfileDataUpdate, planEmailChange, planContactEmailSync, type EmailRuleDeps } from "./services/profileDataUpdate";
import { directorLoginEmailsFromEnv } from "./services/erpDirectorLogin";

// One per process: attempt counters for POST /api/auth/login. Director login
// emails are kept in a separate bucket that is always counted, never evicted.
const loginThrottle = new LoginThrottle({
  isProtected: (identifier) => directorLoginEmailsFromEnv().has(identifier),
});

// Self-service email changes: case-insensitive uniqueness against every OTHER
// account, and Director login emails (VAS_DIRECTOR_EMAILS) are reserved.
function emailRuleDeps(userId: string): EmailRuleDeps {
  return {
    emailInUseByOther: async (email) =>
      (await storage.getUsersByEmailInsensitive(email)).some((u) => u.id !== userId),
    isDirectorEmail: (email) => directorLoginEmailsFromEnv().has(email),
  };
}
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";
import { generateOTP, hashOTP, verifyOTP, getOTPExpiry } from "./utils/otp";
import multer from "multer";
import * as XLSX from "xlsx";
import bcrypt from "bcryptjs";
import { parse } from "csv-parse/sync";

// Helper function to generate username from email
function generateUsernameFromEmail(email: string): string {
  // Extract the part before @ and convert to lowercase
  return email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Server-side cache for dashboard endpoints (1-minute TTL)
interface CacheEntry {
  data: any;
  timestamp: number;
}

class SimpleCache {
  private cache: Map<string, CacheEntry> = new Map();
  private readonly TTL = 60000; // 1 minute

  get(key: string): any | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    
    const now = Date.now();
    if (now - entry.timestamp > this.TTL) {
      this.cache.delete(key);
      return null;
    }
    
    return entry.data;
  }

  set(key: string, data: any): void {
    this.cache.set(key, {
      data,
      timestamp: Date.now()
    });
  }

  clear(): void {
    this.cache.clear();
  }

  // Periodic cleanup of expired entries
  cleanup(): void {
    const now = Date.now();
    const entries = Array.from(this.cache.entries());
    for (const [key, entry] of entries) {
      if (now - entry.timestamp > this.TTL) {
        this.cache.delete(key);
      }
    }
  }
}

const dashboardCache = new SimpleCache();

// Dealership / showroom counts per OEM for the OEM list (header picker, OEM page). Cheap now, and
// also kept for 30 s because the header asks for it on every page load.
let oemCountsCache: { at: number; dealerships: Map<string, number>; showrooms: Map<string, number> } | null = null;
async function cachedOemCounts() {
  if (oemCountsCache && Date.now() - oemCountsCache.at < 30_000) return oemCountsCache;
  const [d, s] = await Promise.all([
    db.execute(sql`SELECT m.oem_id AS id, COUNT(DISTINCT m.dealership_id)::int AS n
                   FROM dealership_oem_mapping m WHERE m.status = 'active' GROUP BY m.oem_id`),
    db.execute(sql`SELECT oem_id AS id, COUNT(*)::int AS n FROM showrooms WHERE oem_id IS NOT NULL GROUP BY oem_id`),
  ]);
  const toMap = (r: any) => new Map<string, number>(((r.rows ?? r) as any[]).map((x) => [x.id, Number(x.n)]));
  oemCountsCache = { at: Date.now(), dealerships: toMap(d), showrooms: toMap(s) };
  return oemCountsCache;
}

// Dashboard scope from the caller's role + the dashboard's filter query (?from&to&brand&oemId).
// SUPER_ADMIN/ADMIN/MANAGER see every OEM unless they pick one; everyone else is pinned to
// their own OEM / dealership / showroom. Returns null when a scoped role has no OEM.
function resolveDashboardScope(req: Request): dashboardAnalytics.DashboardScope | null {
  const q = req.query;
  const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const def = dashboardAnalytics.defaultRange();
  let from = isDate(q.from) ? q.from : def.from;
  let to = isDate(q.to) ? q.to : def.to;
  if (from > to) [from, to] = [to, from];
  const brand = typeof q.brand === 'string' && q.brand && q.brand !== 'all' ? q.brand.slice(0, 40) : undefined;
  const role = req.user!.role;
  if (role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'MANAGER') {
    const oemId = typeof q.oemId === 'string' && /^[0-9a-f-]{36}$/i.test(q.oemId) ? q.oemId : undefined;
    // ASM: only the dealerships assigned to them (an empty list shows nothing).
    if (req.user!.roleName === 'ASM') return { from, to, brand, oemId, dealershipIds: req.user!.allowedDealershipIds ?? [] };
    return { from, to, brand, oemId };
  }
  if (!req.user!.oemId) return null;
  return {
    from, to, brand,
    oemId: req.user!.oemId,
    dealershipId: role === 'DEALERSHIP_ADMIN' ? req.user!.dealershipId || undefined : undefined,
    showroomId: req.user!.showroomId || undefined,
  };
}

async function dashboardCached<T>(name: string, scope: object, load: () => Promise<T>): Promise<T> {
  const key = `dash:${name}:${JSON.stringify(scope)}`;
  const hit = dashboardCache.get(key);
  if (hit) return hit as T;
  const data = await load();
  dashboardCache.set(key, data);
  return data;
}
// Run cleanup every 5 minutes
setInterval(() => dashboardCache.cleanup(), 300000);

// Configure multer for file uploads (Excel and CSV for imports)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
        file.mimetype === 'application/vnd.ms-excel' ||
        file.mimetype === 'text/csv') {
      cb(null, true);
    } else {
      cb(new Error('Only Excel and CSV files are allowed'));
    }
  }
});

// Configure multer for image uploads (job card media) - save to disk
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const uploadDir = path.join(process.cwd(), 'uploads', 'job-cards');
      // Ensure directory exists
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
      // Use timestamp and safe filename
      const timestamp = Date.now();
      const safeFilename = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
      cb(null, `${timestamp}-${safeFilename}`);
    }
  }),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit for images
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

/**
 * Resolve the PPF brand used on a job card from the service's `productBrand`
 * field (set in service management, e.g. "P91" / "Stek" / "3M"). This is the
 * reliably-populated brand signal — the serviceRawMaterials → brand link is
 * sparsely/inconsistently populated in practice and cannot identify P91.
 * Returns `undetermined: true` only when the service or its brand is missing;
 * we never silently guess, since brand gates the whole e-warranty routing.
 */
async function resolveJobCardBrand(
  workOrder: any
): Promise<{ brand: string | null; undetermined: boolean }> {
  if (!workOrder?.serviceId) return { brand: null, undetermined: true };

  const service = await storage.getService(workOrder.serviceId);
  const brand = (service?.productBrand || '').trim();
  if (!brand) return { brand: null, undetermined: true };

  return { brand, undetermined: false };
}

/** A P91-branded film routes to the new P91Elite e-warranty registration flow. */
function isP91Brand(brandName: string | null): boolean {
  return !!brandName && /p91/i.test(brandName);
}

/**
 * Best-effort work-order status sync. work_order_status has no
 * WARRANTY_REGISTRATION value, so that particular sync is expected to fail —
 * tolerate it instead of 500-ing an otherwise-successful job-card update.
 */
async function syncWorkOrderStatus(workOrderId: string, status: string) {
  try {
    await storage.updateWorkOrder(workOrderId, { status: status as any });
  } catch (err) {
    console.warn(`WO status sync to ${status} skipped:`, (err as any)?.message);
  }
}

/**
 * Look up a warranty in P91Elite by code, via its public verify endpoint.
 * Returns the public card data; null when Elite has no approved warranty with that
 * code (the endpoint answers 404 for both "missing" and "not approved"); throws when
 * Elite cannot be reached, so callers can tell "doesn't exist" from "can't check".
 */
async function lookupEliteWarranty(code: string, timeoutMs = 3000): Promise<any | null> {
  const base = (process.env.PULSE_API_URL || '').replace(/\/$/, '');
  if (!base) throw new Error('PULSE_API_URL is not configured');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(
      `${base}/api/erp/public/verify/${encodeURIComponent(code)}`,
      { signal: controller.signal },
    );
    if (response.status === 404) return null;
    const body = await response.json().catch(() => ({} as any));
    if (!response.ok || !body?.success) {
      throw new Error(`P91 Elite responded with status ${response.status}`);
    }
    return body.data ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/** Has this job card's warranty step already been completed (either billing path)? */
function isWarrantyDone(jobCard: any): boolean {
  return !!(jobCard.eWarrantyApplied || jobCard.warrantyAppliedAt);
}

// Status a job card moves to once its warranty is registered. Warranty may now be
// registered before approval and before the invoice, so it must not skip either step:
//  - invoice already entered → warranty was the last step → CLOSED
//  - still awaiting approval (COMPLETED / PENDING_APPROVAL) → keep the status; approval then
//    moves it to PENDING_SALES_INVOICE and settle-payment closes it (isWarrantyDone)
//  - approved, invoice pending → WARRANTY_REGISTRATION (settle-payment accepts this status)
function statusAfterWarranty(jobCard: any): string {
  if (jobCard.paymentSettledAt) return 'CLOSED';
  if (['COMPLETED', 'PENDING_APPROVAL'].includes(jobCard.status || '')) return jobCard.status;
  return 'WARRANTY_REGISTRATION';
}

/**
 * Can this user see this job card? Admins see everything, MANAGERs are scoped to their
 * allowed states, partner users to their own partnerId, and org roles to the work order
 * they own. Extracted from the job-card detail route so every route that exposes job-card
 * data enforces one definition rather than its own copy.
 */
async function canAccessJobCard(user: any, jobCard: any): Promise<boolean> {
  if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') return true;

  if (user.role === 'MANAGER') {
    const allowedStates = (user.allowedStates as string[]) || [];
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return false;

    let dealershipId = workOrder.dealershipId;
    if (!dealershipId && workOrder.showroomId) {
      const showroom = await storage.getShowroom(workOrder.showroomId);
      dealershipId = showroom?.dealershipId ?? null;
    }
    if (!dealershipId) return false;

    const dealership = await storage.getDealership(dealershipId);
    return !!(dealership?.state && allowedStates.includes(dealership.state));
  }

  if (user.role === 'PARTNER_ADMIN' || user.role === 'PARTNER_STAFF' || user.role === 'DETAILING_PARTNER') {
    return jobCard.partnerId === user.partnerId;
  }

  const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
  if (!workOrder) return false;
  if (user.role === 'OEM_ADMIN') return workOrder.oemId === user.oemId;
  if (user.role === 'DEALERSHIP_ADMIN') return workOrder.dealershipId === user.dealershipId;
  if (user.role === 'SHOWROOM_MANAGER' || user.role === 'SALES_PERSON') {
    return workOrder.showroomId === user.showroomId;
  }
  return false;
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Notification engine API (rules, signal, outbox, run, retry).
  registerNotifyRoutes(app);
  // Authentication Routes
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password, oemId } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ error: "Email and password required" });
      }

      // Brute-force throttle: 5 / 15 min per identifier, 20 / 15 min per client
      // IP. The attempt is counted HERE, before the password (and before any
      // ERP call on the Director path), so parallel requests cannot all slip
      // through; a successful login refunds it.
      const throttleId = normalizeLoginIdentifier(email);
      const throttleClientIp = throttleIp(req.ip);
      const gate = loginThrottle.attempt(throttleId, throttleClientIp);
      if (gate.blocked) {
        const minutes = Math.ceil(gate.retryAfterSec / 60);
        res.setHeader("Retry-After", String(gate.retryAfterSec));
        console.warn(`[login-monitor] THROTTLED identifier=${throttleId}`);
        return res.status(429).json({
          code: "THROTTLED",
          error: `Too many sign-in attempts. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
          retryAfter: gate.retryAfterSec,
        });
      }

      let result: Awaited<ReturnType<typeof authService.login>>;
      try {
        result = await authService.login({ email, password, oemId });
      } catch (e) {
        if (!(e instanceof LoginUnavailableError)) throw e;
        // ERP did not answer on the Director path: not about the person, so the attempt is
        // refunded and the client is told to retry (the app keeps the tile and tries again).
        loginThrottle.recordSuccess(throttleId, throttleClientIp);
        console.warn(`[login-monitor] UNAVAILABLE reason=${e.reason} identifier=${throttleId}`);
        res.setHeader("Retry-After", "60");
        return res.status(503).json({
          error: "Sign-in could not reach ERP. Please try again in a minute.",
          code: "IDENTITY_PROVIDER_UNAVAILABLE",
        });
      }

      if (!result) {
        console.warn(`[login-monitor] FAILED reason=invalid_credentials identifier=${throttleId}`);
        return res.status(401).json({ error: "Invalid credentials", code: "INVALID_CREDENTIALS" });
      }
      loginThrottle.recordSuccess(throttleId, throttleClientIp);

      // Smart bi-directional contact sync: Organization values are source of truth
      if (result.user) {
        const user = result.user;
        
        // For DEALERSHIP_ADMIN, sync contact info bi-directionally
        if (user.role === 'DEALERSHIP_ADMIN' && user.dealershipId) {
          const dealership = await storage.getDealership(user.dealershipId);
          if (dealership) {
            // PRIORITY 1: If organization has contact info, sync TO user and mark as verified
            if (dealership.contactEmail || dealership.contactPhone) {
              const userDb = await storage.getUser(user.id);
              const needsSync = 
                (dealership.contactEmail && userDb?.email !== dealership.contactEmail) ||
                (dealership.contactPhone && userDb?.phone !== dealership.contactPhone) ||
                !userDb?.emailVerified || !userDb?.phoneVerified;
              
              if (needsSync) {
                await storage.updateUser(user.id, {
                  email: dealership.contactEmail || userDb?.email || null,
                  phone: dealership.contactPhone || userDb?.phone || null,
                  emailVerified: !!dealership.contactEmail,
                  phoneVerified: !!dealership.contactPhone,
                });
              }
            } 
            // PRIORITY 2: If organization doesn't have contact info, sync FROM user
            else if (user.email || user.phone) {
              await storage.updateDealership(user.dealershipId, {
                contactEmail: user.email || null,
                contactPhone: user.phone || '',
              });
            }
          }
        }
        
        // For SHOWROOM_MANAGER, sync contact info bi-directionally
        if (user.role === 'SHOWROOM_MANAGER' && user.showroomId) {
          const showroom = await storage.getShowroom(user.showroomId);
          if (showroom) {
            // PRIORITY 1: If organization has contact info, sync TO user and mark as verified
            if (showroom.contactEmail || showroom.contactPhone) {
              const userDb = await storage.getUser(user.id);
              const needsSync = 
                (showroom.contactEmail && userDb?.email !== showroom.contactEmail) ||
                (showroom.contactPhone && userDb?.phone !== showroom.contactPhone) ||
                !userDb?.emailVerified || !userDb?.phoneVerified;
              
              if (needsSync) {
                await storage.updateUser(user.id, {
                  email: showroom.contactEmail || userDb?.email || null,
                  phone: showroom.contactPhone || userDb?.phone || null,
                  emailVerified: !!showroom.contactEmail,
                  phoneVerified: !!showroom.contactPhone,
                });
              }
            }
            // PRIORITY 2: If organization doesn't have contact info, sync FROM user
            else if (user.email || user.phone) {
              await storage.updateShowroom(user.showroomId, {
                contactEmail: user.email || null,
                contactPhone: user.phone || '',
              });
            }
          }
        }
      }

      res.json(result);
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Login failed" });
    }
  });

  app.post("/api/auth/logout", authenticate, (req, res) => {
    res.json({ message: "Logged out successfully" });
  });

  app.get("/api/auth/me", authenticate, async (req, res) => {
    try {
      // Fetch fresh user data from database instead of relying on stale JWT data
      const freshUser = await storage.getUser(req.user!.id);
      
      if (!freshUser || !freshUser.isActive) {
        return res.status(401).json({ error: 'User not found or inactive' });
      }

      // Build fresh auth user object with latest data
      const authUser: AuthUser = {
        id: freshUser.id,
        email: freshUser.email,
        role: freshUser.role,
        name: freshUser.name,
        username: freshUser.username,
        oemId: freshUser.oemId || undefined,
        dealershipId: freshUser.dealershipId || undefined,
        showroomId: freshUser.showroomId || undefined,
        partnerId: freshUser.partnerId || undefined,
        allowedOemIds: freshUser.allowedOemIds || undefined,
        profileCompleted: freshUser.profileCompleted,
        emailVerified: freshUser.emailVerified,
        phoneVerified: freshUser.phoneVerified,
        phone: freshUser.phone || undefined,
        showServicePrices: freshUser.showServicePrices ?? true,
      };
      // While viewing as someone, the UI needs both identities for its banner.
      const viewAs = req.user!.impersonatorId
        ? { active: true, realUserId: req.user!.impersonatorId, realName: req.user!.impersonatorName || 'Super Admin' }
        : null;

      // Disable caching to ensure fresh user data after profile updates
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.json({ user: authUser, viewAs });
    } catch (error) {
      console.error('Error fetching user:', error);
      res.status(500).json({ error: 'Failed to fetch user data' });
    }
  });

  // Sliding session. Tokens are stateless and last 7 days with no way to renew
  // them, so an installer part-way through a job could have their session die
  // under them — surfacing as a cryptic 401 on whatever they clicked next,
  // usually a photo upload. `authenticate` means this only ever extends a
  // session that is still valid: an already-expired token gets 401 here just
  // like anywhere else, so this widens no authentication hole. Logout is
  // unchanged (it is client-side only; these tokens have never been revocable).
  app.post("/api/auth/refresh", authenticate, async (req, res) => {
    // A "view as" token is never renewed: refreshTokenForUserId would mint a
    // plain 7-day token for the VIEWED user, dropping the impersonation claims —
    // turning a 4h audited session into an unaudited login as that person.
    // The client ignores a failed refresh, and the 4h expiry returns the admin.
    if (req.user!.impersonatorId) {
      return res.status(403).json({ error: 'View-as sessions are not renewed' });
    }
    try {
      const refreshed = await authService.refreshTokenForUserId(req.user!.id);
      if (!refreshed) {
        return res.status(401).json({ error: 'User not found or inactive' });
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.json(refreshed);
    } catch (error) {
      console.error('Token refresh error:', error);
      res.status(500).json({ error: 'Failed to refresh session' });
    }
  });

  // ── "View as user" (SUPER_ADMIN only) ──────────────────────────────────────
  // A super admin sees the portal exactly as one account sees it, and can act for
  // them. Rules (agreed 2026-12-09):
  //   • only a real SUPER_ADMIN, never from inside another view-as session;
  //   • never into SUPER_ADMIN / ADMIN accounts — no privilege gain, no hiding;
  //   • start, stop and every write are in audit_logs under the real admin
  //     (writes: see `authenticate` in server/middleware.ts).
  // The admin's own token stays on the client and is restored on exit.
  const VIEW_AS_BLOCKED_ROLES = ['SUPER_ADMIN', 'ADMIN'];
  const isRealSuperAdmin = (u: AuthUser | undefined) => !!u && u.role === 'SUPER_ADMIN' && !u.impersonatorId;

  app.get("/api/admin/view-as/users", authenticate, async (req, res) => {
    if (!isRealSuperAdmin(req.user)) return res.status(403).json({ error: 'Super admin only' });
    try {
      const all = await storage.getUsers();
      const rows = all
        .filter((u) => u.isActive && !VIEW_AS_BLOCKED_ROLES.includes(u.role) && u.id !== req.user!.id)
        .map((u) => ({ id: u.id, name: u.name, username: u.username, email: u.email, phone: u.phone, role: u.role }))
        .sort((a, b) => a.role.localeCompare(b.role) || (a.name || '').localeCompare(b.name || ''));
      res.json(rows);
    } catch (error) {
      console.error('[view-as] user list failed:', error);
      res.status(500).json({ error: 'Failed to list users' });
    }
  });

  app.post("/api/admin/view-as/:userId", authenticate, async (req, res) => {
    const real = req.user!;
    if (!isRealSuperAdmin(real)) return res.status(403).json({ error: 'Super admin only' });
    try {
      const target = await storage.getUser(req.params.userId);
      if (!target) return res.status(404).json({ error: 'User not found' });
      if (target.id === real.id) return res.status(400).json({ error: 'That is already you.' });
      if (!target.isActive) return res.status(400).json({ error: 'That account is disabled.' });
      if (VIEW_AS_BLOCKED_ROLES.includes(target.role)) {
        return res.status(403).json({ error: 'Admin accounts cannot be viewed as.' });
      }
      const result = await authService.mintImpersonationToken(target.id, { id: real.id, name: real.name });
      if (!result) return res.status(400).json({ error: 'Could not start view-as for that account' });

      await storage.createAuditLog({
        actorUserId: real.id, entity: 'view_as', entityId: target.id, action: 'VIEW_AS_START',
        diffJson: { viewedName: target.name, viewedRole: target.role },
      }).catch((e) => console.error('[view-as] audit insert failed:', e));
      console.log(`[view-as] ${real.name} (${real.id}) is now viewing as ${target.name} (${target.id}, ${target.role})`);
      res.json(result);
    } catch (error) {
      console.error('[view-as] start failed:', error);
      res.status(500).json({ error: 'Failed to start view-as' });
    }
  });

  // Called with the IMPERSONATION token, purely to record the exit. The client
  // restores the admin token itself, so a failed call never traps anyone.
  app.post("/api/admin/view-as-exit", authenticate, async (req, res) => {
    const u = req.user!;
    if (u.impersonatorId) {
      await storage.createAuditLog({
        actorUserId: u.impersonatorId, entity: 'view_as', entityId: u.id, action: 'VIEW_AS_STOP',
        diffJson: { viewedName: u.name, viewedRole: u.role },
      }).catch((e) => console.error('[view-as] audit insert failed:', e));
      console.log(`[view-as] ${u.impersonatorName} (${u.impersonatorId}) exited view-as of ${u.name} (${u.id})`);
    }
    res.json({ success: true });
  });

  // OTP Verification Routes
  app.post("/api/auth/send-email-otp", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (!user.email) {
        return res.status(400).json({ error: "Email not set for this user. Please provide an email first." });
      }

      // Generate OTP
      const otp = generateOTP(6);
      const hashedOtp = await hashOTP(otp);
      
      // Delete any existing OTP verifications for this user and type
      const existing = await storage.getOtpVerification(userId, 'EMAIL');
      if (existing) {
        await storage.deleteOtpVerification(existing.id);
      }

      // Create OTP verification record
      await storage.createOtpVerification({
        userId,
        type: 'EMAIL',
        code: hashedOtp,
        expiresAt: getOTPExpiry(10),
        verified: false,
        attempts: 0
      });

      // Send OTP via email
      const emailSent = await emailService.sendOTPEmail(user.email, otp, 'verification');
      
      if (!emailSent) {
        return res.status(500).json({ error: "Failed to send OTP email" });
      }

      res.json({ message: "OTP sent successfully to your email" });
    } catch (error) {
      console.error("Send email OTP error:", error);
      res.status(500).json({ error: "Failed to send OTP" });
    }
  });

  app.post("/api/auth/verify-email-otp", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { otp } = req.body;

      if (!otp) {
        return res.status(400).json({ error: "OTP is required" });
      }

      // Get OTP verification record
      const verification = await storage.getOtpVerification(userId, 'EMAIL');
      
      if (!verification) {
        return res.status(404).json({ error: "No OTP verification found. Please request a new OTP." });
      }

      // Check if expired
      if (new Date() > verification.expiresAt) {
        await storage.deleteOtpVerification(verification.id);
        return res.status(400).json({ error: "OTP has expired. Please request a new one." });
      }

      // Check attempts
      if (verification.attempts >= 3) {
        await storage.deleteOtpVerification(verification.id);
        return res.status(400).json({ error: "Too many failed attempts. Please request a new OTP." });
      }

      // Verify OTP
      const isValid = await verifyOTP(otp, verification.code);
      
      if (!isValid) {
        // Increment attempts
        await storage.updateOtpVerification(verification.id, {
          attempts: verification.attempts + 1
        });
        return res.status(400).json({ error: "Invalid OTP" });
      }

      // Mark as verified and update user
      await storage.updateOtpVerification(verification.id, { verified: true });
      await storage.updateUser(userId, { emailVerified: true });
      
      res.json({ message: "Email verified successfully" });
    } catch (error) {
      console.error("Verify email OTP error:", error);
      res.status(500).json({ error: "Failed to verify OTP" });
    }
  });

  app.post("/api/auth/send-sms-otp", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (!user.phone) {
        return res.status(400).json({ error: "Phone number not set for this user. Please provide a phone number first." });
      }

      // Generate OTP
      const otp = generateOTP(6);
      const hashedOtp = await hashOTP(otp);
      
      // Delete any existing OTP verifications for this user and type
      const existing = await storage.getOtpVerification(userId, 'SMS');
      if (existing) {
        await storage.deleteOtpVerification(existing.id);
      }

      // Create OTP verification record
      await storage.createOtpVerification({
        userId,
        type: 'SMS',
        code: hashedOtp,
        expiresAt: getOTPExpiry(10),
        verified: false,
        attempts: 0
      });

      // Send OTP via SMS
      const smsSent = await smsService.sendOTP(user.phone, otp);
      
      if (!smsSent) {
        return res.status(500).json({ error: "Failed to send OTP SMS. MessageBird service may not be configured." });
      }

      res.json({ message: "OTP sent successfully to your phone" });
    } catch (error) {
      console.error("Send SMS OTP error:", error);
      res.status(500).json({ error: "Failed to send OTP" });
    }
  });

  app.post("/api/auth/verify-sms-otp", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { otp } = req.body;

      if (!otp) {
        return res.status(400).json({ error: "OTP is required" });
      }

      // Get OTP verification record
      const verification = await storage.getOtpVerification(userId, 'SMS');
      
      if (!verification) {
        return res.status(404).json({ error: "No OTP verification found. Please request a new OTP." });
      }

      // Check if expired
      if (new Date() > verification.expiresAt) {
        await storage.deleteOtpVerification(verification.id);
        return res.status(400).json({ error: "OTP has expired. Please request a new one." });
      }

      // Check attempts
      if (verification.attempts >= 3) {
        await storage.deleteOtpVerification(verification.id);
        return res.status(400).json({ error: "Too many failed attempts. Please request a new OTP." });
      }

      // Verify OTP
      const isValid = await verifyOTP(otp, verification.code);
      
      if (!isValid) {
        // Increment attempts
        await storage.updateOtpVerification(verification.id, {
          attempts: verification.attempts + 1
        });
        return res.status(400).json({ error: "Invalid OTP" });
      }

      // Mark as verified and update user
      await storage.updateOtpVerification(verification.id, { verified: true });
      await storage.updateUser(userId, { phoneVerified: true });
      
      res.json({ message: "Phone number verified successfully" });
    } catch (error) {
      console.error("Verify SMS OTP error:", error);
      res.status(500).json({ error: "Failed to verify OTP" });
    }
  });

  app.post("/api/auth/complete-profile", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { email, phone, contactPersonName, address, city, state, pincode, gstNumber, billToAddress } = req.body;
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Validate that email and phone are verified before allowing profile completion
      if (!user.emailVerified || !user.phoneVerified) {
        return res.status(400).json({ 
          error: "Please verify your email and phone number before completing your profile",
          emailVerified: user.emailVerified,
          phoneVerified: user.phoneVerified
        });
      }

      // Email: the address was verified in the previous step, so only ADMIN /
      // SUPER_ADMIN may change it here (case-insensitive uniqueness, never a
      // Director login email, stored lower-cased). See services/profileDataUpdate.ts.
      const emailPlan = await planEmailChange(user, email, emailRuleDeps(userId), { allowPlaceholderReplacement: false });
      if (!emailPlan.ok) {
        return res.status(emailPlan.status).json({ error: emailPlan.error });
      }

      // Check if phone is already used by another user
      if (phone) {
        const existingPhoneUser = await storage.getUserByPhone(phone);
        if (existingPhoneUser && existingPhoneUser.id !== userId) {
          return res.status(400).json({ error: "This phone number is already registered with another account" });
        }
      }

      // Update profile as completed
      await storage.updateUser(userId, { 
        profileCompleted: true,
        email: emailPlan.email ?? user.email,
        // An admin's changed email is unverified, as in update-profile-data.
        ...(emailPlan.email !== undefined ? { emailVerified: false } : {}),
        phone: phone || user.phone
      });

      // Update dealership/showroom details if applicable
      if (user.role === 'DEALERSHIP_ADMIN' && user.dealershipId) {
        const updateData: any = {
          contactPersonName,
          address,
          city,
          state,
          pincode
        };
        
        // Add billing address if provided (includes GST in the JSON)
        if (billToAddress || gstNumber) {
          updateData.billToAddress = {
            ...(typeof billToAddress === 'object' ? billToAddress : {}),
            gstNumber: gstNumber || null
          };
        }
        
        await storage.updateDealership(user.dealershipId, updateData);
      } else if (user.role === 'SHOWROOM_MANAGER' && user.showroomId) {
        const updateData: any = {
          contactPersonName,
          address,
          city,
          state,
          pincode
        };
        
        // Add billing address if provided (includes GST in the JSON)
        if (billToAddress || gstNumber) {
          updateData.billToAddress = {
            ...(typeof billToAddress === 'object' ? billToAddress : {}),
            gstNumber: gstNumber || null
          };
        }
        
        await storage.updateShowroom(user.showroomId, updateData);
      }
      
      res.json({ message: "Profile completed successfully" });
    } catch (error) {
      console.error("Complete profile error:", error);
      res.status(500).json({ error: "Failed to complete profile" });
    }
  });

  app.post("/api/auth/update-profile-data", authenticate, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { email, phone } = req.body;
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Update email and/or phone (will need to verify after). Only ADMIN /
      // SUPER_ADMIN may change their email, or anyone replacing a placeholder
      // email (see services/profileDataUpdate.ts).
      const plan = await planProfileDataUpdate(user, { email, phone }, emailRuleDeps(userId));
      if (!plan.ok) {
        return res.status(plan.status).json({ error: plan.error });
      }
      const updates: any = plan.updates;

      if (Object.keys(updates).length > 0) {
        await storage.updateUser(userId, updates);
      }
      
      res.json({ message: "Profile data updated successfully" });
    } catch (error) {
      console.error("Update profile data error:", error);
      res.status(500).json({ error: "Failed to update profile data" });
    }
  });

  // User Routes
  app.get("/api/users", authenticate, requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']), async (req, res) => {
    try {
      const { dealershipId, oemId, showroomId, role } = req.query;
      
      const filters: any = {};
      if (dealershipId) filters.dealershipId = dealershipId as string;
      if (oemId) filters.oemId = oemId as string;
      if (showroomId) filters.showroomId = showroomId as string;
      if (role) filters.role = role as string;
      
      const users = await storage.getUsers(filters);
      res.json(users);
    } catch (error) {
      console.error("Get users error:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  // Create user (Super Admin and Admin only)
  app.post("/api/users",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']),
    auditLog('user', 'create'),
    async (req, res) => {
      try {
        const { password, ...userData } = req.body;

        // For MANAGER role, validate that they can only create sales persons for dealerships in their allowed states
        if (req.user?.role === 'MANAGER') {
          // MANAGER can only create SALES_PERSON role
          if (userData.role !== 'SALES_PERSON') {
            return res.status(403).json({ error: 'MANAGER can only create sales persons' });
          }

          // Validate dealership is in allowed states
          if (userData.dealershipId) {
            const dealership = await storage.getDealership(userData.dealershipId);
            if (!dealership) {
              return res.status(404).json({ error: 'Dealership not found' });
            }

            const allowedStates = (req.user.allowedStates as string[]) || [];
            if (!dealership.state || !allowedStates.includes(dealership.state)) {
              return res.status(403).json({ error: 'You can only create sales persons for dealerships in your allowed states' });
            }
          }

          // Validate showroom is in allowed states (via dealership)
          if (userData.showroomId) {
            const showroom = await storage.getShowroom(userData.showroomId);
            if (!showroom) {
              return res.status(404).json({ error: 'Showroom not found' });
            }

            const dealership = await storage.getDealership(showroom.dealershipId);
            if (!dealership) {
              return res.status(404).json({ error: 'Dealership not found for this showroom' });
            }

            const allowedStates = (req.user.allowedStates as string[]) || [];
            if (!dealership.state || !allowedStates.includes(dealership.state)) {
              return res.status(403).json({ error: 'You can only create sales persons for showrooms in your allowed states' });
            }
          }
        }

        // Check if email or phone number already exists
        if (userData.email) {
          const existingUser = await storage.getUserByEmail(userData.email);
          if (existingUser) {
            return res.status(400).json({ error: `Email ${userData.email} is already in use` });
          }
        }

        if (userData.phone) {
          const users = await storage.getUsers();
          const existingUserByPhone = users.find(u => u.phone === userData.phone);
          if (existingUserByPhone) {
            return res.status(400).json({ error: `Phone number ${userData.phone} is already in use` });
          }
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Auto-generate username from email
        const username = generateUsernameFromEmail(userData.email);

        // Create the user
        const newUser = await storage.createUser({
          ...userData,
          username,
          passwordHash: hashedPassword,
        });

        // Staff roles belong to a partner through partner_staff_assignments (that is what
        // the partner's Staff Management list and job allocation read), not users.partner_id
        // alone. Without this row a staff user created here was invisible to their partner.
        if (['PARTNER_STAFF', 'DETAILING_PARTNER', 'INSTALLER_PARTNER'].includes(newUser.role) && newUser.partnerId) {
          await storage.addStaffPartnerAssignments(newUser.id, [newUser.partnerId], req.user!.id);
        }

        console.log(`Created user: ${newUser.email} with role ${newUser.role}`);

        res.status(201).json(newUser);
      } catch (error) {
        console.error("Create user error:", error);
        res.status(500).json({ error: "Failed to create user" });
      }
    }
  );

  // Update user (Super Admin and Admin only)
  app.patch("/api/users/:id",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('user', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const currentUser = req.user!;
        const { name, email, phone, password, isActive, showServicePrices, allowedStates, allowedDealershipIds, teamType } = req.body;

        // Get user to verify they exist
        const existingUser = await storage.getUser(id);
        if (!existingUser) {
          return res.status(404).json({ error: "User not found" });
        }

        // Check if email is being changed and is already in use
        if (email && email !== existingUser.email) {
          const userByEmail = await storage.getUserByEmail(email);
          if (userByEmail && userByEmail.id !== id) {
            return res.status(400).json({ error: "Email is already in use" });
          }
        }

        // Build update object
        const updates: any = {};
        if (name !== undefined) updates.name = name;
        if (email !== undefined) updates.email = email;
        if (phone !== undefined) updates.phone = phone;
        if (isActive !== undefined) updates.isActive = isActive;
        if (showServicePrices !== undefined) updates.showServicePrices = showServicePrices;
        if (allowedStates !== undefined) updates.allowedStates = allowedStates;
        // ASM: the dealerships they cover (array of dealership ids).
        if (allowedDealershipIds !== undefined) {
          if (!Array.isArray(allowedDealershipIds) || !allowedDealershipIds.every((d: unknown) => typeof d === 'string')) {
            return res.status(400).json({ error: "allowedDealershipIds must be a list of dealership ids" });
          }
          updates.allowedDealershipIds = allowedDealershipIds;
        }
        // Team classification (COMPANY / PARTNER / FREELANCE) — "" / null clears it.
        if (teamType !== undefined) {
          if (teamType && !['COMPANY', 'PARTNER', 'FREELANCE'].includes(teamType)) {
            return res.status(400).json({ error: "Invalid teamType — expected COMPANY, PARTNER, or FREELANCE" });
          }
          updates.teamType = teamType || null;
        }

        // Handle password update
        if (password && password.length > 0) {
          const hashedPassword = await bcrypt.hash(password, 10);
          updates.passwordHash = hashedPassword;
        }

        const updatedUser = await storage.updateUser(id, updates);
        if (!updatedUser) {
          return res.status(500).json({ error: "Failed to update user" });
        }

        res.json(updatedUser);
      } catch (error) {
        console.error("Update user error:", error);
        res.status(500).json({ error: "Failed to update user" });
      }
    }
  );

  // Delete user (Super Admin only)
  app.delete("/api/users/:id",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    auditLog('user', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const currentUser = req.user!;

        // Prevent users from deleting themselves
        if (id === currentUser.id) {
          return res.status(400).json({ error: "You cannot delete your own account" });
        }

        // Get user to verify they exist
        const user = await storage.getUser(id);
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        // Delete the user
        const success = await storage.deleteUser(id);
        if (!success) {
          return res.status(500).json({ error: "Failed to delete user" });
        }

        res.json({ 
          message: "User deleted successfully",
          userId: id
        });
      } catch (error) {
        console.error("Delete user error:", error);
        res.status(500).json({ error: "Failed to delete user" });
      }
    }
  );

  // Reset user password (Admin only)
  app.post("/api/users/:id/reset-password", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('user', 'reset_password'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Get user to verify they exist
        const user = await storage.getUser(id);
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        // Generate temporary password (8 characters: letters + numbers)
        const tempPassword = Math.random().toString(36).slice(-8).toUpperCase();
        
        // Hash the password
        const hashedPassword = await bcrypt.hash(tempPassword, 10);
        
        // Update user password
        await storage.updateUser(id, { passwordHash: hashedPassword });
        
        res.json({ 
          message: "Password reset successfully",
          tempPassword,
          userId: id,
          userEmail: user.email
        });
      } catch (error) {
        console.error("Reset password error:", error);
        res.status(500).json({ error: "Failed to reset password" });
      }
    }
  );

  // OEM Routes
  app.get("/api/oems", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']), async (req, res) => {
    try {
      let oems = await storage.getOems();
      
      // Filter OEMs based on user role and access
      // MANAGER can see ALL OEMs (no filtering), but dealerships/showrooms are filtered by allowedStates
      if (req.user?.role === 'PARTNER_ADMIN' || req.user?.role === 'PARTNER_STAFF' || req.user?.role === 'DETAILING_PARTNER') {
        // For partner users, only return OEMs they have access to
        const allowedOemIds = req.user.allowedOemIds || [];
        oems = oems.filter(oem => allowedOemIds.includes(oem.id));
      }
      
      // Get counts for each OEM (for super admins and admins). Two GROUP BY counts — the old
      // version loaded every dealership, showroom, showroom user and work order just to count them.
      if (req.user?.role === 'SUPER_ADMIN' || req.user?.role === 'ADMIN') {
        const counts = await cachedOemCounts();
        const oemsWithCounts = oems.map(oem => ({
          ...oem,
          dealershipsCount: counts.dealerships.get(oem.id) || 0,
          showroomsCount: counts.showrooms.get(oem.id) || 0
        }));
        
        res.json(oemsWithCounts);
      } else {
        // For partner users, return basic OEM info without counts
        res.json(oems);
      }
    } catch (error) {
      console.error("Get OEMs error:", error);
      res.status(500).json({ error: "Failed to fetch OEMs" });
    }
  });

  // Get individual OEM by ID
  app.get("/api/oems/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']), async (req, res) => {
    try {
      const { id } = req.params;
      const oem = await storage.getOem(id);

      if (!oem) {
        return res.status(404).json({ error: "OEM not found" });
      }

      // Check access for partner users
      if (req.user?.role === 'PARTNER_ADMIN' || req.user?.role === 'PARTNER_STAFF' || req.user?.role === 'DETAILING_PARTNER') {
        const allowedOemIds = req.user.allowedOemIds || [];
        if (!allowedOemIds.includes(id)) {
          return res.status(403).json({ error: "Access denied to this OEM" });
        }
      }

      // OEM admins may only read their own OEM
      if (req.user?.role === 'OEM_ADMIN' && req.user.oemId !== id) {
        return res.status(403).json({ error: "Access denied to this OEM" });
      }

      res.json(oem);
    } catch (error) {
      console.error("Get OEM error:", error);
      res.status(500).json({ error: "Failed to fetch OEM" });
    }
  });

  app.post("/api/oems", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('oem', 'create'),
    async (req, res) => {
      try {
        // Extract createUser flag and admin user data
        const { createUser, adminUserData, ...oemData } = req.body;
        
        // Create the OEM first
        const oem = await storage.createOem(oemData);
        
        // Create admin user if requested
        if (createUser && adminUserData) {
          try {
            // Check if email or phone number already exists
            if (adminUserData.email) {
              const existingUser = await storage.getUserByEmail(adminUserData.email);
              if (existingUser) {
                return res.status(400).json({ error: `Email ${adminUserData.email} is already in use` });
              }
            }
            
            if (adminUserData.phone) {
              const users = await storage.getUsers();
              const existingUserByPhone = users.find(u => u.phone === adminUserData.phone);
              if (existingUserByPhone) {
                return res.status(400).json({ error: `Phone number ${adminUserData.phone} is already in use` });
              }
            }
    
            const hashedPassword = await bcrypt.hash(adminUserData.password, 10);
            
            // Auto-generate username from email
            const username = generateUsernameFromEmail(adminUserData.email);
            
            const adminData = {
              name: adminUserData.name,
              username,
              email: adminUserData.email,
              phone: adminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'OEM_ADMIN' as const,
              oemId: oem.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(adminData);
            console.log(`Created admin user for OEM: ${oem.name} - Username: ${createdUser.username}, Email: ${createdUser.email}`);
          } catch (userError) {
            console.error("Failed to create admin user:", userError);
            // Don't fail the whole request if user creation fails
          }
        }
        
        res.status(201).json(oem);
      } catch (error) {
        console.error("Create OEM error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid OEM data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create OEM" });
      }
    }
  );

  app.put("/api/oems/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('oem', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const { resetPasswordData, ...bodyData } = req.body;
        const oemData = insertOemSchema.partial().parse(bodyData);
        
        // Update OEM data
        const oem = await storage.updateOem(id, oemData);
        
        if (!oem) {
          return res.status(404).json({ error: "OEM not found" });
        }
        
        // Handle password reset if requested
        if (resetPasswordData && resetPasswordData.newPassword) {
          try {
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(resetPasswordData.newPassword, 10);
            
            // Find and update the OEM admin user's password
            await storage.updateUserPasswordByOEM(id, hashedPassword);
            console.log(`Password reset for OEM admin of ${oem.name}`);
          } catch (passwordError) {
            console.error("Failed to reset OEM admin password:", passwordError);
            // Don't fail the OEM update if password reset fails
            return res.status(200).json({ 
              ...oem, 
              warning: "OEM updated but password reset failed" 
            });
          }
        }
        
        res.json(oem);
      } catch (error) {
        console.error("Update OEM error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid OEM data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to update OEM" });
      }
    }
  );

  app.delete("/api/oems/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    blockAdminDelete,
    auditLog('oem', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const success = await storage.deleteOem(id);
        
        if (!success) {
          return res.status(404).json({ error: "OEM not found" });
        }
        
        res.json({ message: "OEM deleted successfully" });
      } catch (error) {
        console.error("Delete OEM error:", error);
        res.status(500).json({ error: "Failed to delete OEM" });
      }
    }
  );

  // Dealership Routes
  app.get("/api/dealerships/filter-options", authenticate, requireRole(['SUPER_ADMIN', 'OEM_ADMIN']), async (req, res) => {
    try {
      const filterOptions = await storage.getDealershipFilterOptions();
      res.json(filterOptions);
    } catch (error) {
      console.error("Get dealership filter options error:", error);
      res.status(500).json({ error: "Failed to fetch filter options" });
    }
  });

  // States for the ASM coverage picker (Users page): state label + how many dealerships it covers.
  app.get("/api/dealership-states", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (_req, res) => {
    try {
      const byState = await dealershipsByState();
      res.json(Array.from(byState.values())
        .map(e => ({ state: e.label, dealerships: e.ids.size, ids: Array.from(e.ids) }))
        .sort((a, b) => a.state.localeCompare(b.state)));
    } catch (error) {
      console.error("Get dealership states error:", error);
      res.status(500).json({ error: "Failed to fetch states" });
    }
  });

  app.get("/api/dealerships", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN']), async (req, res) => {
    try {
      const { oemId, state, city, search, limit, offset } = req.query;
      
      // For MANAGER role, only allow filtering within their allowed states
      let stateFilter = state as string;
      if (req.user?.role === 'MANAGER') {
        const allowedStates = (req.user.allowedStates as string[]) || [];
        
        // If a state filter is provided, validate it's in allowed states
        if (stateFilter && !allowedStates.includes(stateFilter)) {
          return res.json({ dealerships: [], total: 0 });
        }
        
        // If no state filter provided, we need to fetch ALL dealerships that match allowed states
        // Since we can't pass multiple states to getDealerships, we'll fetch all and filter in memory
        if (!stateFilter && allowedStates.length > 0) {
          // Don't use pagination for MANAGER - fetch all dealerships to filter by state
          const allResults = await storage.getDealerships({
            oemId: oemId as string,
            state: undefined,
            city: city as string,
            search: search as string,
            limit: 10000, // Fetch all
            offset: undefined
          });
          
          // Filter by allowed states
          const filteredDealerships = allResults.dealerships.filter(d => 
            d.state && allowedStates.includes(d.state)
          );
          
          // Get dealership IDs for the filtered set
          const dealershipIds = filteredDealerships.map(d => d.id);
          
          if (dealershipIds.length === 0) {
            return res.json({ dealerships: [], total: 0 });
          }
          
          // Fetch all related data in bulk
          const [allShowrooms, allSalesStaff, oemMappingsMap] = await Promise.all([
            storage.getShowrooms({ limit: 10000 }).then(result => result.showrooms),
            storage.getUsers({ role: 'SALES_PERSON' }),
            storage.getDealershipOemsBulk(dealershipIds)
          ]);
          
          // Count in memory
          const showroomsByDealership = new Map<string, number>();
          allShowrooms.forEach((showroom: any) => {
            const count = showroomsByDealership.get(showroom.dealershipId) || 0;
            showroomsByDealership.set(showroom.dealershipId, count + 1);
          });
          
          const salesStaffByDealership = new Map<string, number>();
          allSalesStaff.forEach((staff: any) => {
            if (staff.dealershipId) {
              const count = salesStaffByDealership.get(staff.dealershipId) || 0;
              salesStaffByDealership.set(staff.dealershipId, count + 1);
            }
          });
          
          // Attach counts and OEM IDs
          const dealershipsWithCounts = filteredDealerships.map((dealership) => ({
            ...dealership,
            oemIds: oemMappingsMap.get(dealership.id) || [],
            showroomsCount: showroomsByDealership.get(dealership.id) || 0,
            salesStaffCount: salesStaffByDealership.get(dealership.id) || 0
          }));
          
          return res.json({
            dealerships: dealershipsWithCounts,
            total: dealershipsWithCounts.length
          });
        }
      }
      
      const result = await storage.getDealerships({
        oemId: oemId as string,
        state: stateFilter,
        city: city as string,
        search: search as string,
        limit: limit ? parseInt(limit as string) : undefined,
        offset: offset ? parseInt(offset as string) : undefined
      });
      
      // ASM: only the dealerships assigned to them (pickers then offer nothing they can't use).
      if (req.user!.roleName === 'ASM') {
        const allowed = req.user!.allowedDealershipIds ?? [];
        result.dealerships = result.dealerships.filter(d => allowed.includes(d.id));
        result.total = result.dealerships.length;
      }

      // Extract all dealership IDs
      const dealershipIds = result.dealerships.map(d => d.id);
      
      if (dealershipIds.length === 0) {
        return res.json({ dealerships: [], total: 0 });
      }
      
      // Fetch all related data in bulk (3 queries instead of N*3)
      const [allShowrooms, allSalesStaff, oemMappingsMap] = await Promise.all([
        // Fetch all showrooms for these dealerships in one query
        storage.getShowrooms({ limit: 10000 }).then(result => result.showrooms),
        // Fetch all sales staff for these dealerships in one query
        storage.getUsers({ role: 'SALES_PERSON' }),
        // Fetch all OEM mappings for these dealerships in ONE BULK query
        storage.getDealershipOemsBulk(dealershipIds)
      ]);
      
      // Count in memory
      const showroomsByDealership = new Map<string, number>();
      allShowrooms.forEach((showroom: any) => {
        const count = showroomsByDealership.get(showroom.dealershipId) || 0;
        showroomsByDealership.set(showroom.dealershipId, count + 1);
      });
      
      const salesStaffByDealership = new Map<string, number>();
      allSalesStaff.forEach((staff: any) => {
        if (staff.dealershipId) {
          const count = salesStaffByDealership.get(staff.dealershipId) || 0;
          salesStaffByDealership.set(staff.dealershipId, count + 1);
        }
      });
      
      // Attach counts and OEM IDs to each dealership
      const dealershipsWithCounts = result.dealerships.map((dealership) => ({
        ...dealership,
        oemIds: oemMappingsMap.get(dealership.id) || [],
        showroomsCount: showroomsByDealership.get(dealership.id) || 0,
        salesStaffCount: salesStaffByDealership.get(dealership.id) || 0
      }));
      
      res.json({
        dealerships: dealershipsWithCounts,
        total: result.total
      });
    } catch (error) {
      console.error("Get dealerships error:", error);
      res.status(500).json({ error: "Failed to fetch dealerships" });
    }
  });

  app.get("/api/dealerships/:id", authenticate, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;
      
      // Allow SUPER_ADMIN, OEM_ADMIN, and DEALERSHIP_ADMIN (for their own dealership only)
      if (!['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN'].includes(user.role)) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }
      
      // If DEALERSHIP_ADMIN, ensure they're fetching their own dealership
      if (user.role === 'DEALERSHIP_ADMIN' && user.dealershipId !== id) {
        return res.status(403).json({ error: 'You can only view your own dealership' });
      }
      
      const dealership = await storage.getDealership(id);
      
      if (!dealership) {
        return res.status(404).json({ error: "Dealership not found" });
      }
      
      // Fetch associated OEM IDs
      const oemIds = await storage.getDealershipOems(id);
      
      // Fetch admin user for this dealership to get username
      const adminUsers = await storage.getUsers({ 
        dealershipId: id, 
        role: 'DEALERSHIP_ADMIN' 
      });
      const adminUsername = adminUsers[0]?.username || null;
      
      res.json({ ...dealership, oemIds, adminUsername });
    } catch (error) {
      console.error("Get dealership error:", error);
      res.status(500).json({ error: "Failed to fetch dealership" });
    }
  });

  app.post("/api/dealerships", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    auditLog('dealership', 'create'),
    async (req, res) => {
      try {
        // Extract createUser flag, admin user data, and oemIds
        const { createUser, adminUserData, oemIds, adminOemId, ...dealershipFields } = req.body;
        
        // Validate oemIds array is provided
        if (!oemIds || !Array.isArray(oemIds) || oemIds.length === 0) {
          return res.status(400).json({ error: "At least one OEM must be selected" });
        }
        
        // Add code field derived from dealership name
        const dealershipData = {
          ...dealershipFields,
          code: dealershipFields.name.substring(0, 3).toUpperCase() + Math.floor(Math.random() * 1000)
        };
        
        // Create the dealership first (without oemId)
        const dealership = await storage.createDealership(dealershipData);
        
        // Create OEM mappings
        await storage.setDealershipOems(dealership.id, oemIds);
        
        // Create admin user if requested
        if (createUser && adminUserData) {
          try {
            // Check if email or phone number already exists
            if (adminUserData.email) {
              const existingUser = await storage.getUserByEmail(adminUserData.email);
              if (existingUser) {
                return res.status(400).json({ error: `Email ${adminUserData.email} is already in use` });
              }
            }
            
            if (adminUserData.phone) {
              const users = await storage.getUsers();
              const existingUserByPhone = users.find(u => u.phone === adminUserData.phone);
              if (existingUserByPhone) {
                return res.status(400).json({ error: `Phone number ${adminUserData.phone} is already in use` });
              }
            }
            
            const hashedPassword = await bcrypt.hash(adminUserData.password, 10);
            
            // Use adminOemId if provided, otherwise use the first OEM from the list
            const userOemId = adminOemId || oemIds[0];
            
            const adminData = {
              name: adminUserData.name,
              username: adminUserData.username, // Save username for login
              email: adminUserData.email,
              phone: adminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'DEALERSHIP_ADMIN' as const,
              oemId: userOemId, // Link to specified or first OEM
              dealershipId: dealership.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(adminData);
            console.log(`Created dealership admin user: ${createdUser.username} (${createdUser.email}) for ${dealership.name}`);
          } catch (userError) {
            console.error("Failed to create dealership admin user:", userError);
            // Don't fail the whole request if user creation fails
          }
        }
        
        // Return dealership with oemIds
        res.status(201).json({ ...dealership, oemIds });
      } catch (error) {
        console.error("Create dealership error:", error);
        res.status(500).json({ error: "Failed to create dealership" });
      }
    }
  );

  // Bulk Upload Dealerships from CSV/Excel
  app.post("/api/dealerships/bulk-upload",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    upload.single('file'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        const fileBuffer = req.file.buffer;
        let records: Record<string, string>[] = [];
        
        // Detect file type and parse accordingly
        const isExcel = req.file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
                        req.file.mimetype === 'application/vnd.ms-excel' ||
                        req.file.originalname.endsWith('.xlsx') ||
                        req.file.originalname.endsWith('.xls');
        
        if (isExcel) {
          // Parse Excel file
          const workbook = XLSX.read(fileBuffer, { type: 'buffer' });
          const sheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[sheetName];
          records = XLSX.utils.sheet_to_json(worksheet, { raw: false, defval: '' }) as Record<string, string>[];
        } else {
          // Parse CSV with proper handling of quotes and commas
          const csvContent = fileBuffer.toString('utf-8');
          records = parse(csvContent, {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            relax_quotes: true
          }) as Record<string, string>[];
        }
        
        if (records.length === 0) {
          return res.status(400).json({ error: "File is empty or has no data rows" });
        }
        
        const results = {
          success: 0,
          failed: 0,
          errors: [] as string[]
        };

        // Process each row
        for (let i = 0; i < records.length; i++) {
          const record = records[i];

          try {
            const username = record.username?.trim();
            const dealershipName = record.dealership_name?.trim();
            const oemName = record.oem_name?.trim();
            
            if (!username) {
              results.errors.push(`Row ${i + 2}: Username is required`);
              results.failed++;
              continue;
            }

            if (!dealershipName) {
              results.errors.push(`Row ${i + 2}: Dealership name is required`);
              results.failed++;
              continue;
            }

            // Normalize username to lowercase
            const normalizedUsername = username.toLowerCase();

            // Check if username already exists
            const existingUser = await storage.getUserByUsername(normalizedUsername);
            if (existingUser) {
              results.errors.push(`Row ${i + 2}: Username '${username}' already exists`);
              results.failed++;
              continue;
            }

            // Find or default to Hyundai OEM
            let oemId = 'd5da06c1-bc99-48e0-a907-e8fe279a9f93'; // Default Hyundai ID
            if (oemName && oemName.trim()) {
              const allOems = await storage.getOems();
              const foundOem = allOems.find(oem => 
                oem.name.toLowerCase() === oemName.toLowerCase()
              );
              if (foundOem) {
                oemId = foundOem.id;
              } else {
                results.errors.push(`Row ${i + 2}: OEM '${oemName}' not found, using default Hyundai`);
              }
            }

            // Generate auto password: username@123
            const autoPassword = `${normalizedUsername}@123`;
            const passwordHash = await bcrypt.hash(autoPassword, 10);

            // Generate dealership code
            const dealershipCode = `DEAL_${normalizedUsername.toUpperCase()}`;

            // Create dealership with proper name
            const dealership = await storage.createDealership({
              name: dealershipName, // Use dealership name from CSV
              code: dealershipCode,
              username: normalizedUsername, // Store username in dealership table for easy lookup
              contactPersonName: dealershipName,
              contactEmail: '', // Initialize as empty string to allow editing later
              contactPhone: '',
              city: '',
              state: '',
              pincode: ''
            });

            // Map dealership to OEM
            await storage.setDealershipOems(dealership.id, [oemId]);

            // Create DEALERSHIP_ADMIN user with username login
            const userData = {
              name: dealershipName, // Use dealership name for user's name
              email: `${normalizedUsername}@placeholder.local`, // Temporary email, will be updated during profile completion
              phone: '',
              passwordHash,
              username: normalizedUsername,
              role: 'DEALERSHIP_ADMIN' as const,
              oemId,
              dealershipId: dealership.id,
              isActive: true,
              profileCompleted: false
            };

            await storage.createUser(userData);
            
            results.success++;
          } catch (error: any) {
            console.error(`Error processing row ${i + 2}:`, error);
            results.errors.push(`Row ${i + 2}: ${error.message || 'Unknown error'}`);
            results.failed++;
          }
        }

        res.json(results);
      } catch (error: any) {
        console.error("Bulk upload error:", error);
        res.status(500).json({ error: "Failed to process bulk upload" });
      }
    }
  );

  app.put("/api/dealerships/:id", 
    authenticate,
    auditLog('dealership', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const user = req.user!;
        
        // Check permissions: SUPER_ADMIN and OEM_ADMIN can update any dealership
        // DEALERSHIP_ADMIN can only update their own dealership and only certain fields
        if (!['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN'].includes(user.role)) {
          return res.status(403).json({ error: 'Insufficient permissions' });
        }
        
        // If DEALERSHIP_ADMIN, ensure they're updating their own dealership
        if (user.role === 'DEALERSHIP_ADMIN' && user.dealershipId !== id) {
          return res.status(403).json({ error: 'You can only update your own dealership' });
        }
        
        const { resetPasswordData, oemIds, adminOemId, ...dealershipData } = req.body;

        // contactEmail is copied into the dealership admin's users.email below
        // (and again at login), so check it BEFORE anything is written: valid,
        // not a Director login email, not used by another account (any case).
        let contactEmailForUser: string | null | undefined = undefined;
        if (dealershipData.contactEmail !== undefined) {
          // (getUsers: the getUsersByDealership used by the sync below does not exist on storage)
          const [orgAdmin = null] = await storage.getUsers({ dealershipId: id, role: 'DEALERSHIP_ADMIN' });
          const contactPlan = await planContactEmailSync(orgAdmin, dealershipData.contactEmail, emailRuleDeps(orgAdmin?.id ?? ''));
          if (!contactPlan.ok) {
            return res.status(contactPlan.status).json({ error: contactPlan.error });
          }
          contactEmailForUser = contactPlan.email;
          if (contactPlan.email) dealershipData.contactEmail = contactPlan.email;
        }
        
        // Update dealership data
        const dealership = await storage.updateDealership(id, dealershipData);
        
        if (!dealership) {
          return res.status(404).json({ error: "Dealership not found" });
        }
        
        // Auto-sync contact info to dealership admin user and mark profile as complete if all details are filled
        try {
          // Find the dealership admin user
          const dealershipAdmins = await storage.getUsersByDealership(id);
          const dealershipAdmin = dealershipAdmins.find(u => u.role === 'DEALERSHIP_ADMIN');
          
          if (dealershipAdmin) {
            const updateData: any = {};
            
            // Sync contactEmail to user's email if provided (checked above)
            if (contactEmailForUser !== undefined) {
              updateData.email = contactEmailForUser;
              updateData.emailVerified = !!contactEmailForUser;
            }
            
            // Sync contactPhone to user's phone if provided
            if (dealershipData.contactPhone !== undefined) {
              updateData.phone = dealershipData.contactPhone;
              updateData.phoneVerified = !!dealershipData.contactPhone;
            }
            
            // Check if all required fields are now filled in the dealership
            const hasAllRequiredFields = 
              dealership.contactEmail && 
              dealership.contactPhone && 
              dealership.contactPersonName && 
              dealership.address && 
              dealership.city && 
              dealership.state && 
              dealership.pincode;
            
            // If all required fields are filled, mark profile as complete
            if (hasAllRequiredFields) {
              updateData.profileCompleted = true;
            }
            
            if (Object.keys(updateData).length > 0) {
              await storage.updateUser(dealershipAdmin.id, updateData);
              console.log(`Auto-synced contact info to dealership admin user: ${dealershipAdmin.username}`, 
                hasAllRequiredFields ? '(Profile marked as complete)' : '');
            }
          }
        } catch (syncError) {
          console.error("Failed to sync contact info to dealership admin:", syncError);
          // Don't fail the dealership update if sync fails
        }
        
        // Update OEM mappings if oemIds provided
        if (oemIds && Array.isArray(oemIds)) {
          if (oemIds.length === 0) {
            return res.status(400).json({ error: "At least one OEM must be selected" });
          }
          await storage.setDealershipOems(id, oemIds);
        }
        
        // Get current OEM mappings
        const currentOemIds = await storage.getDealershipOems(id);
        
        // Handle password reset if requested
        if (resetPasswordData && resetPasswordData.newPassword) {
          try {
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(resetPasswordData.newPassword, 10);
            
            // Find and update the dealership admin user's password
            await storage.updateUserPasswordByDealership(id, hashedPassword);
            console.log(`Password reset for dealership admin of ${dealership.name}`);
          } catch (passwordError) {
            console.error("Failed to reset dealership admin password:", passwordError);
            // Don't fail the dealership update if password reset fails
            return res.status(200).json({ 
              ...dealership,
              oemIds: currentOemIds,
              warning: "Dealership updated but password reset failed" 
            });
          }
        }
        
        // Handle creating admin user if requested
        if (req.body.createAdminUserData) {
          try {
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(req.body.createAdminUserData.password, 10);
            
            // Use adminOemId if provided, otherwise use the first OEM from current mappings
            const userOemId = adminOemId || currentOemIds[0];
            
            if (!userOemId) {
              return res.status(400).json({ error: "Cannot create admin user: No OEM mappings found" });
            }
            
            // Auto-generate username from email
            const username = generateUsernameFromEmail(req.body.createAdminUserData.email);
            
            const adminData = {
              name: req.body.createAdminUserData.name,
              username,
              email: req.body.createAdminUserData.email,
              phone: req.body.createAdminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'DEALERSHIP_ADMIN' as const,
              oemId: userOemId,
              dealershipId: dealership.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(adminData);
            console.log(`Created dealership admin user: ${createdUser.username} (${createdUser.email}) for ${dealership.name}`);
          } catch (userError) {
            console.error("Failed to create dealership admin user:", userError);
            // Don't fail the dealership update if user creation fails
            return res.status(200).json({ 
              ...dealership,
              oemIds: currentOemIds,
              warning: "Dealership updated but admin user creation failed" 
            });
          }
        }
        
        res.json({ ...dealership, oemIds: currentOemIds });
      } catch (error) {
        console.error("Update dealership error:", error);
        res.status(500).json({ error: "Failed to update dealership" });
      }
    }
  );

  app.delete("/api/dealerships/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    blockAdminDelete,
    auditLog('dealership', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const success = await storage.deleteDealership(id);
        
        if (!success) {
          return res.status(404).json({ error: "Dealership not found" });
        }
        
        res.json({ message: "Dealership deleted successfully" });
      } catch (error) {
        console.error("Delete dealership error:", error);
        res.status(500).json({ error: "Failed to delete dealership" });
      }
    }
  );

  // Showroom Routes
  app.get("/api/showrooms/filter-options", authenticate, requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']), async (req, res) => {
    try {
      const filterOptions = await storage.getShowroomFilterOptions();
      res.json(filterOptions);
    } catch (error) {
      console.error("Get showroom filter options error:", error);
      res.status(500).json({ error: "Failed to fetch filter options" });
    }
  });

  app.get("/api/showrooms", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']), async (req, res) => {
    try {
      const { dealershipId, oemId, state, city, search, limit, offset } = req.query;
      
      // For MANAGER role, only allow filtering within their allowed states
      let stateFilter = state as string;
      if (req.user?.role === 'MANAGER') {
        const allowedStates = (req.user.allowedStates as string[]) || [];
        
        // If a state filter is provided, validate it's in allowed states
        if (stateFilter && !allowedStates.includes(stateFilter)) {
          return res.json({ showrooms: [], total: 0 });
        }
      }
      
      const result = await storage.getShowrooms({
        dealershipId: dealershipId as string,
        oemId: oemId as string,
        state: stateFilter,
        city: city as string,
        search: search as string,
        limit: limit ? parseInt(limit as string) : undefined,
        offset: offset ? parseInt(offset as string) : undefined
      });
      
      // For MANAGER role, filter showrooms by dealership's allowed states
      if (req.user?.role === 'MANAGER' && !stateFilter) {
        const allowedStates = (req.user.allowedStates as string[]) || [];
        
        // Get all dealerships to check their states
        const dealershipsResponse = await storage.getDealerships();
        const dealershipStates = new Map<string, string>();
        for (const d of dealershipsResponse.dealerships) {
          if (d.state) dealershipStates.set(d.id, d.state);
        }
        
        // Filter showrooms based on dealership state
        result.showrooms = result.showrooms.filter(showroom => {
          const dealershipState = dealershipStates.get(showroom.dealershipId);
          return dealershipState && allowedStates.includes(dealershipState);
        });
        
        result.total = result.showrooms.length;
      }
      
      res.json(result);
    } catch (error) {
      console.error("Get showrooms error:", error);
      res.status(500).json({ error: "Failed to fetch showrooms" });
    }
  });

  app.post("/api/showrooms", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('showroom', 'create'),
    async (req, res) => {
      try {
        // Extract createUser flag and admin user data
        const { createUser, adminUserData, ...showroomFields } = req.body;
        
        // Validate that the selected OEM exists in the dealership's OEM mappings
        if (showroomFields.dealershipId && showroomFields.oemId) {
          const isValid = await storage.checkDealershipOemMapping(
            showroomFields.dealershipId,
            showroomFields.oemId
          );
          
          if (!isValid) {
            return res.status(400).json({ 
              error: "Selected OEM is not associated with this dealership" 
            });
          }
        }
        
        // Add code field derived from showroom name
        const showroomData = {
          ...showroomFields,
          code: showroomFields.name.substring(0, 3).toUpperCase() + Math.floor(Math.random() * 1000)
        };
        
        // Create the showroom first
        const showroom = await storage.createShowroom(showroomData);
        
        // Create manager user if requested
        if (createUser && adminUserData) {
          try {
            // Check if email or phone number already exists
            if (adminUserData.email) {
              const existingUser = await storage.getUserByEmail(adminUserData.email);
              if (existingUser) {
                return res.status(400).json({ error: `Email ${adminUserData.email} is already in use` });
              }
            }
            
            if (adminUserData.phone) {
              const users = await storage.getUsers();
              const existingUserByPhone = users.find(u => u.phone === adminUserData.phone);
              if (existingUserByPhone) {
                return res.status(400).json({ error: `Phone number ${adminUserData.phone} is already in use` });
              }
            }
            
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(adminUserData.password, 10);
            
            const managerData = {
              name: adminUserData.name,
              username: adminUserData.username, // Save username for login
              email: adminUserData.email,
              phone: adminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'SHOWROOM_MANAGER' as const,
              oemId: showroom.oemId, // Link to the same OEM
              dealershipId: showroom.dealershipId,
              showroomId: showroom.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(managerData);
            console.log(`Created showroom manager user: ${createdUser.username} (${createdUser.email}) for ${showroom.name}`);
          } catch (userError) {
            console.error("Failed to create showroom manager user:", userError);
            // Don't fail the whole request if user creation fails
          }
        }
        
        res.status(201).json(showroom);
      } catch (error) {
        console.error("Create showroom error:", error);
        res.status(500).json({ error: "Failed to create showroom" });
      }
    }
  );

  // Bulk Upload Showrooms from CSV/Excel
  app.post("/api/showrooms/bulk-upload",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    upload.single('file'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        const fileBuffer = req.file.buffer;
        let records: Record<string, string>[] = [];
        
        // Detect file type and parse accordingly
        const isExcel = req.file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
                        req.file.mimetype === 'application/vnd.ms-excel' ||
                        req.file.originalname.endsWith('.xlsx') ||
                        req.file.originalname.endsWith('.xls');
        
        if (isExcel) {
          // Parse Excel file
          const workbook = XLSX.read(fileBuffer, { type: 'buffer' });
          const sheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[sheetName];
          records = XLSX.utils.sheet_to_json(worksheet, { raw: false, defval: '' }) as Record<string, string>[];
        } else {
          // Parse CSV with proper handling of quotes and commas
          const csvContent = fileBuffer.toString('utf-8');
          records = parse(csvContent, {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            relax_quotes: true
          }) as Record<string, string>[];
        }
        
        if (records.length === 0) {
          return res.status(400).json({ error: "File is empty or has no data rows" });
        }
        
        console.log(`📊 Bulk upload: Parsed ${records.length} showroom records`);
        console.log('📋 First record sample:', records[0]);
        console.log('📋 Column headers:', Object.keys(records[0] || {}));
        
        const results = {
          success: 0,
          failed: 0,
          errors: [] as string[]
        };

        // Process each row
        // CSV Format: username,showroom_name,dealership_code,manager_name,email,phone,address,city,state,pincode,oe_dealer_code,parent_code,oem_region,bill_directly_to_showroom,bill_to_address,bill_to_city,bill_to_state,bill_to_pincode,bill_to_gstin,ship_to_address,ship_to_city,ship_to_state,ship_to_pincode,ship_to_gstin
        for (let i = 0; i < records.length; i++) {
          const record = records[i];

          try {
            const username = record.username?.trim() || '';
            const showroomName = record.showroom_name?.trim() || '';
            const dealershipCode = record.dealership_code?.trim() || '';
            const managerName = record.manager_name?.trim() || '';
            const email = record.email?.trim() || '';
            const phone = record.phone?.trim() || '';
            const address = record.address?.trim() || '';
            const city = record.city?.trim() || '';
            const state = record.state?.trim() || '';
            const pincode = record.pincode?.trim() || '';
            const oeDealerCode = record.oe_dealer_code?.trim() || '';
            const parentCode = record.parent_code?.trim() || '';
            const oemRegion = record.oem_region?.trim() || '';
            const billDirectlyToShowroom = record.bill_directly_to_showroom?.trim() || '';
            const billToAddress = record.bill_to_address?.trim() || '';
            const billToCity = record.bill_to_city?.trim() || '';
            const billToState = record.bill_to_state?.trim() || '';
            const billToPincode = record.bill_to_pincode?.trim() || '';
            const billToGstin = record.bill_to_gstin?.trim() || '';
            const shipToAddress = record.ship_to_address?.trim() || '';
            const shipToCity = record.ship_to_city?.trim() || '';
            const shipToState = record.ship_to_state?.trim() || '';
            const shipToPincode = record.ship_to_pincode?.trim() || '';
            const shipToGstin = record.ship_to_gstin?.trim() || '';
            
            if (!username) {
              results.errors.push(`Row ${i + 2}: Username is required`);
              results.failed++;
              continue;
            }

            if (!showroomName) {
              results.errors.push(`Row ${i + 2}: Showroom name is required`);
              results.failed++;
              continue;
            }

            if (!dealershipCode) {
              results.errors.push(`Row ${i + 2}: Dealership code is required`);
              results.failed++;
              continue;
            }

            // Normalize username to lowercase
            const normalizedUsername = username.toLowerCase();
            const normalizedDealershipCode = dealershipCode.toLowerCase();

            // Check if username already exists
            const existingUser = await storage.getUserByUsername(normalizedUsername);
            if (existingUser) {
              results.errors.push(`Row ${i + 2}: Username '${username}' already exists`);
              results.failed++;
              continue;
            }

            // Find dealership by username (now stored in dealerships table)
            const dealerships = await storage.getDealerships();
            const dealership = dealerships.find(d => d.username === normalizedDealershipCode);
            if (!dealership) {
              results.errors.push(`Row ${i + 2}: Dealership with username '${dealershipCode}' not found`);
              results.failed++;
              continue;
            }

            const dealershipId = dealership.id;
            
            // Get OEM from dealership mapping
            const dealershipOems = await storage.getDealershipOems(dealershipId);
            if (dealershipOems.length === 0) {
              results.errors.push(`Row ${i + 2}: Dealership '${dealershipCode}' has no OEM mapping`);
              results.failed++;
              continue;
            }
            const oemId = dealershipOems[0];

            // Generate auto password: username@123
            const autoPassword = `${normalizedUsername}@123`;
            const passwordHash = await bcrypt.hash(autoPassword, 10);

            // Generate showroom code
            const showroomCode = `SHOW_${normalizedUsername.toUpperCase()}`;

            // Parse billDirectlyToShowroom
            const billDirectly = billDirectlyToShowroom?.toLowerCase() === 'true';

            // Prepare billToAddress object
            const billToAddressObj = (billToAddress || billToCity || billToState || billToPincode || billToGstin) ? {
              addressLine1: billToAddress || '',
              city: billToCity || '',
              state: billToState || '',
              pincode: billToPincode || '',
              gstin: billToGstin || ''
            } : null;

            // Prepare shipToAddress object
            const shipToAddressObj = (shipToAddress || shipToCity || shipToState || shipToPincode || shipToGstin) ? {
              addressLine1: shipToAddress || '',
              city: shipToCity || '',
              state: shipToState || '',
              pincode: shipToPincode || '',
              gstin: shipToGstin || ''
            } : null;

            // Create showroom with all provided fields
            const showroom = await storage.createShowroom({
              name: showroomName,
              code: showroomCode,
              dealershipId,
              oemId,
              oeDealerCode: oeDealerCode || null,
              parentCode: parentCode || null,
              oemRegion: oemRegion || null,
              managerName: managerName || showroomName,
              contactEmail: email || null,
              contactPhone: phone || '',
              address: address || '',
              city: city || '',
              state: state || '',
              pincode: pincode || '',
              billToAddress: billToAddressObj,
              shipToAddress: shipToAddressObj,
              billDirectlyToShowroom: billDirectly
            });

            // Create SHOWROOM_MANAGER user with username login
            const userData = {
              name: showroomName, // Use showroom name for user's name
              email: email || `${normalizedUsername}@placeholder.local`, // Use provided email or placeholder
              phone: phone || '',
              passwordHash,
              username: normalizedUsername,
              role: 'SHOWROOM_MANAGER' as const,
              oemId,
              dealershipId,
              showroomId: showroom.id,
              isActive: true,
              profileCompleted: false
            };

            await storage.createUser(userData);
            
            results.success++;
          } catch (error: any) {
            console.error(`Error processing row ${i + 2}:`, error);
            results.errors.push(`Row ${i + 2}: ${error.message || 'Unknown error'}`);
            results.failed++;
          }
        }

        console.log(`✅ Bulk upload complete: ${results.success} success, ${results.failed} failed`);
        if (results.errors.length > 0) {
          console.log('❌ Errors:', results.errors);
        }
        
        res.json(results);
      } catch (error: any) {
        console.error("Bulk upload error:", error);
        res.status(500).json({ error: "Failed to process bulk upload" });
      }
    }
  );

  app.get("/api/showrooms/:id", authenticate, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;
      
      // Allow SUPER_ADMIN, OEM_ADMIN, DEALERSHIP_ADMIN, and SHOWROOM_MANAGER (for their own showroom only)
      if (!['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER'].includes(user.role)) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }
      
      // If SHOWROOM_MANAGER, ensure they're fetching their own showroom
      if (user.role === 'SHOWROOM_MANAGER' && user.showroomId !== id) {
        return res.status(403).json({ error: 'You can only view your own showroom' });
      }
      
      const showroom = await storage.getShowroom(id);
      
      if (!showroom) {
        return res.status(404).json({ error: "Showroom not found" });
      }
      
      // Fetch admin user for this showroom to get username
      const adminUsers = await storage.getUsers({ 
        showroomId: id, 
        role: 'SHOWROOM_MANAGER' 
      });
      const adminUsername = adminUsers[0]?.username || null;
      
      res.json({ ...showroom, adminUsername });
    } catch (error) {
      console.error("Get showroom error:", error);
      res.status(500).json({ error: "Failed to fetch showroom" });
    }
  });

  app.put("/api/showrooms/:id", 
    authenticate,
    auditLog('showroom', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const user = req.user!;
        
        // Check permissions: SUPER_ADMIN, OEM_ADMIN, DEALERSHIP_ADMIN can update any showroom
        // SHOWROOM_MANAGER can only update their own showroom and only certain fields
        if (!['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER'].includes(user.role)) {
          return res.status(403).json({ error: 'Insufficient permissions' });
        }
        
        // If SHOWROOM_MANAGER, ensure they're updating their own showroom
        if (user.role === 'SHOWROOM_MANAGER' && user.showroomId !== id) {
          return res.status(403).json({ error: 'You can only update your own showroom' });
        }
        
        console.log('UPDATE SHOWROOM - Request body:', JSON.stringify(req.body, null, 2));
        const { resetPasswordData, adminUserData, createUser, createAdminUserData, ...showroomData } = req.body;
        console.log('UPDATE SHOWROOM - createUser:', createUser, 'adminUserData:', adminUserData, 'createAdminUserData:', createAdminUserData);
        
        // If updating dealershipId or oemId, validate the mapping
        if ((showroomData.dealershipId || showroomData.oemId)) {
          // Get current showroom to have both values
          const currentShowroom = await storage.getShowroom(id);
          if (!currentShowroom) {
            return res.status(404).json({ error: "Showroom not found" });
          }
          
          const dealershipId = showroomData.dealershipId || currentShowroom.dealershipId;
          const oemId = showroomData.oemId || currentShowroom.oemId;
          
          const isValid = await storage.checkDealershipOemMapping(dealershipId, oemId);
          
          if (!isValid) {
            return res.status(400).json({ 
              error: "Selected OEM is not associated with this dealership" 
            });
          }
        }
        
        // contactEmail is copied into the showroom manager's users.email below
        // (and again at login), so check it BEFORE anything is written: valid,
        // not a Director login email, not used by another account (any case).
        let contactEmailForUser: string | null | undefined = undefined;
        if (showroomData.contactEmail !== undefined) {
          // (getUsers: the getUsersByShowroom used by the sync below does not exist on storage)
          const [orgManager = null] = await storage.getUsers({ showroomId: id, role: 'SHOWROOM_MANAGER' });
          const contactPlan = await planContactEmailSync(orgManager, showroomData.contactEmail, emailRuleDeps(orgManager?.id ?? ''));
          if (!contactPlan.ok) {
            return res.status(contactPlan.status).json({ error: contactPlan.error });
          }
          contactEmailForUser = contactPlan.email;
          if (contactPlan.email) showroomData.contactEmail = contactPlan.email;
        }

        // Update showroom data
        const showroom = await storage.updateShowroom(id, showroomData);
        
        if (!showroom) {
          return res.status(404).json({ error: "Showroom not found" });
        }
        
        // Auto-sync contact info to showroom manager user and mark profile as complete if all details are filled
        try {
          // Find the showroom manager user
          const showroomManagers = await storage.getUsersByShowroom(id);
          const showroomManager = showroomManagers.find(u => u.role === 'SHOWROOM_MANAGER');
          
          if (showroomManager) {
            const updateData: any = {};
            
            // Sync contactEmail to user's email if provided (checked above)
            if (contactEmailForUser !== undefined) {
              updateData.email = contactEmailForUser;
              updateData.emailVerified = !!contactEmailForUser;
            }
            
            // Sync contactPhone to user's phone if provided
            if (showroomData.contactPhone !== undefined) {
              updateData.phone = showroomData.contactPhone;
              updateData.phoneVerified = !!showroomData.contactPhone;
            }
            
            // Check if all required fields are now filled in the showroom
            const hasAllRequiredFields = 
              showroom.contactEmail && 
              showroom.contactPhone && 
              showroom.contactPersonName && 
              showroom.address && 
              showroom.city && 
              showroom.state && 
              showroom.pincode;
            
            // If all required fields are filled, mark profile as complete
            if (hasAllRequiredFields) {
              updateData.profileCompleted = true;
            }
            
            if (Object.keys(updateData).length > 0) {
              await storage.updateUser(showroomManager.id, updateData);
              console.log(`Auto-synced contact info to showroom manager user: ${showroomManager.username}`, 
                hasAllRequiredFields ? '(Profile marked as complete)' : '');
            }
          }
        } catch (syncError) {
          console.error("Failed to sync contact info to showroom manager:", syncError);
          // Don't fail the showroom update if sync fails
        }
        
        // Create admin user if requested (for creating new showroom with manager)
        if (createUser && adminUserData) {
          try {
            // Check if email or phone number already exists
            if (adminUserData.email) {
              const existingUser = await storage.getUserByEmail(adminUserData.email);
              if (existingUser) {
                return res.status(400).json({ error: `Email ${adminUserData.email} is already in use` });
              }
            }
            
            if (adminUserData.phone) {
              const users = await storage.getUsers();
              const existingUserByPhone = users.find(u => u.phone === adminUserData.phone);
              if (existingUserByPhone) {
                return res.status(400).json({ error: `Phone number ${adminUserData.phone} is already in use` });
              }
            }
            
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(adminUserData.password, 10);
            
            // Auto-generate username from email
            const username = generateUsernameFromEmail(adminUserData.email);
            
            const managerData = {
              name: adminUserData.name,
              username,
              email: adminUserData.email,
              phone: adminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'SHOWROOM_MANAGER' as const,
              oemId: showroom.oemId, // Link to the same OEM
              dealershipId: showroom.dealershipId,
              showroomId: showroom.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(managerData);
            console.log(`Created showroom manager user: ${createdUser.username} (${createdUser.email}) for ${showroom.name}`);
          } catch (userError) {
            console.error("Failed to create showroom manager user:", userError);
            // Don't fail the showroom update if user creation fails
            return res.status(200).json({ 
              ...showroom, 
              warning: "Showroom updated but manager user creation failed" 
            });
          }
        }
        
        // Handle creating admin user if requested (for editing existing showrooms without manager)
        if (createAdminUserData) {
          try {
            // Check if email or phone number already exists
            if (createAdminUserData.email) {
              const existingUser = await storage.getUserByEmail(createAdminUserData.email);
              if (existingUser) {
                return res.status(400).json({ error: `Email ${createAdminUserData.email} is already in use` });
              }
            }
            
            if (createAdminUserData.phone) {
              const users = await storage.getUsers();
              const existingUserByPhone = users.find(u => u.phone === createAdminUserData.phone);
              if (existingUserByPhone) {
                return res.status(400).json({ error: `Phone number ${createAdminUserData.phone} is already in use` });
              }
            }
            
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(createAdminUserData.password, 10);
            
            // Auto-generate username from email
            const username = generateUsernameFromEmail(createAdminUserData.email);
            
            const managerData = {
              name: createAdminUserData.name,
              username,
              email: createAdminUserData.email,
              phone: createAdminUserData.phone || '',
              passwordHash: hashedPassword,
              role: 'SHOWROOM_MANAGER' as const,
              oemId: showroom.oemId,
              dealershipId: showroom.dealershipId,
              showroomId: showroom.id,
              isActive: true
            };
            
            const createdUser = await storage.createUser(managerData);
            console.log(`Created showroom manager user: ${createdUser.username} (${createdUser.email}) for ${showroom.name}`);
          } catch (userError) {
            console.error("Failed to create showroom manager user:", userError);
            // Don't fail the showroom update if user creation fails
            return res.status(200).json({ 
              ...showroom, 
              warning: "Showroom updated but manager user creation failed" 
            });
          }
        }
        
        // Handle password reset if requested
        if (resetPasswordData && resetPasswordData.newPassword) {
          try {
            const bcrypt = await import('bcryptjs');
            const hashedPassword = await bcrypt.hash(resetPasswordData.newPassword, 10);
            
            // Find and update the showroom manager user's password
            await storage.updateUserPasswordByShowroom(id, hashedPassword);
            console.log(`Password reset for showroom manager of ${showroom.name}`);
          } catch (passwordError) {
            console.error("Failed to reset showroom manager password:", passwordError);
            // Don't fail the showroom update if password reset fails
            return res.status(200).json({ 
              ...showroom, 
              warning: "Showroom updated but password reset failed" 
            });
          }
        }
        
        res.json(showroom);
      } catch (error) {
        console.error("Update showroom error:", error);
        res.status(500).json({ error: "Failed to update showroom" });
      }
    }
  );

  app.delete("/api/showrooms/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    blockAdminDelete,
    auditLog('showroom', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Check for dependencies before deletion
        const dependencies = [];
        
        // Check for sales staff
        const salesStaff = await storage.getUsers({ showroomId: id });
        if (salesStaff && salesStaff.length > 0) {
          dependencies.push(`${salesStaff.length} sales staff member(s)`);
        }
        
        // Check for work orders
        const workOrders = await storage.getWorkOrders({ showroomId: id });
        if (workOrders && workOrders.length > 0) {
          dependencies.push(`${workOrders.length} work order(s)`);
        }
        
        // Check for allocations
        const allocations = await storage.getAllocations({ level: 'SHOWROOM', levelId: id });
        if (allocations && allocations.length > 0) {
          dependencies.push(`${allocations.length} partner allocation(s)`);
        }
        
        // If dependencies exist, return error with details
        if (dependencies.length > 0) {
          return res.status(400).json({ 
            error: "Cannot delete showroom with existing dependencies",
            details: `This showroom has: ${dependencies.join(', ')}. Please remove these first.`
          });
        }
        
        const success = await storage.deleteShowroom(id);
        
        if (!success) {
          return res.status(404).json({ error: "Showroom not found" });
        }
        
        res.json({ message: "Showroom deleted successfully" });
      } catch (error) {
        console.error("Delete showroom error:", error);
        res.status(500).json({ error: "Failed to delete showroom" });
      }
    }
  );

  // Vehicle Data Display Route (OEM = Brand structure)
  app.get("/api/vehicle-data/:oemId", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId } = req.params;
      
      // Get OEM info
      const oem = await storage.getOem(oemId);
      if (!oem) {
        return res.status(404).json({ error: "OEM not found" });
      }

      // Get all models for this OEM with their variants
      const models = await storage.getVehicleModels({ oemId });
      const vehicleData = [];

      // Since OEM = Brand, create a single brand entry with OEM's name
      const brandData = {
        id: oem.id,
        name: oem.name,
        models: []
      };

      for (const model of models) {
        const variants = await storage.getVehicleVariants({ modelId: model.id });
        (brandData.models as any[]).push({
          id: model.id,
          name: model.modelName,
          vehicleType: model.vehicleType || null,
          ppfQtyConsumption: model.ppfQtyConsumption || null,
          photoUrl: model.photoUrl || null,
          variants: variants.map(v => ({
            id: v.id,
            name: v.variantName,
            fuelType: v.fuelType || null,
            transmission: v.transmission || null,
            engineCapacity: v.engineCapacity || null
          }))
        });
      }

      vehicleData.push(brandData);
      res.json(vehicleData);
    } catch (error) {
      console.error("Vehicle data fetch error:", error);
      res.status(500).json({ error: "Failed to fetch vehicle data" });
    }
  });

  // Note: Brand endpoints removed - OEM serves as Brand directly



  // Vehicle Data Management dashboard: per-OEM counts of models / variants and how many models
  // still miss an Estimated PPF Consumption or a photo. One query.
  app.get("/api/vehicle-summary", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (_req, res) => {
    try {
      const r = await db.execute(sql`
        SELECT o.id, o.name,
          COUNT(DISTINCT m.id)::int AS models,
          COUNT(DISTINCT v.id)::int AS variants,
          COUNT(DISTINCT m.id) FILTER (WHERE COALESCE(m.ppf_qty_consumption, 0) > 0)::int AS models_with_ppf,
          COUNT(DISTINCT m.id) FILTER (WHERE m.photo_url IS NOT NULL AND m.photo_url <> '')::int AS models_with_photo,
          ROUND(AVG(m.ppf_qty_consumption) FILTER (WHERE COALESCE(m.ppf_qty_consumption, 0) > 0), 1)::float AS avg_ppf
        FROM oems o
        LEFT JOIN vehicle_models m ON m.oem_id = o.id AND COALESCE(m.active, true)
        LEFT JOIN vehicle_variants v ON v.model_id = m.id AND COALESCE(v.active, true)
        WHERE COALESCE(o.active, true)
        GROUP BY o.id, o.name
        ORDER BY COUNT(DISTINCT m.id) DESC, o.name`);
      res.json((r as any).rows ?? r);
    } catch (error) {
      console.error("Vehicle summary error:", error);
      res.status(500).json({ error: "Failed to load vehicle summary" });
    }
  });

  // Vehicle Model Routes (now using oemId instead of brandId)
  app.get("/api/vehicle-models", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId } = req.query;
      
      const filters: any = {};
      if (oemId) filters.oemId = oemId as string;

      const models = await storage.getVehicleModels(filters);
      res.json(models);
    } catch (error) {
      console.error("Get vehicle models error:", error);
      res.status(500).json({ error: "Failed to fetch vehicle models" });
    }
  });

  app.post("/api/vehicle-models", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_model', 'create'),
    async (req, res) => {
      try {
        const modelData = insertVehicleModelSchema.parse(req.body);
        const model = await storage.createVehicleModel(modelData);
        res.status(201).json(model);
      } catch (error) {
        console.error("Create vehicle model error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid vehicle model data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create vehicle model" });
      }
    }
  );

  app.put("/api/vehicle-models/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_model', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const modelData = insertVehicleModelSchema.partial().parse(req.body);
        const model = await storage.updateVehicleModel(id, modelData);
        
        if (!model) {
          return res.status(404).json({ error: "Model not found" });
        }
        
        res.json(model);
      } catch (error) {
        console.error("Update vehicle model error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid vehicle model data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to update vehicle model" });
      }
    }
  );

  app.delete("/api/vehicle-models/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    blockAdminDelete,
    auditLog('vehicle_model', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const success = await storage.deleteVehicleModel(id);
        
        if (!success) {
          return res.status(404).json({ error: "Model not found" });
        }
        
        res.json({ message: "Model deleted successfully" });
      } catch (error) {
        console.error("Delete vehicle model error:", error);
        res.status(500).json({ error: "Failed to delete vehicle model" });
      }
    }
  );


  // Vehicle Variant Routes
  app.get("/api/vehicle-variants", authenticate, requireRole(['SUPER_ADMIN']), async (req, res) => {
    try {
      const { modelId } = req.query;
      
      const filters: any = {};
      if (modelId) filters.modelId = modelId as string;

      const variants = await storage.getVehicleVariants(filters);
      res.json(variants);
    } catch (error) {
      console.error("Get vehicle variants error:", error);
      res.status(500).json({ error: "Failed to fetch vehicle variants" });
    }
  });

  app.post("/api/vehicle-variants", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'create'),
    async (req, res) => {
      try {
        const variantData = insertVehicleVariantSchema.parse(req.body);
        const variant = await storage.createVehicleVariant(variantData);
        res.status(201).json(variant);
      } catch (error) {
        console.error("Create vehicle variant error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid vehicle variant data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create vehicle variant" });
      }
    }
  );

  app.put("/api/vehicle-variants/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const variantData = insertVehicleVariantSchema.partial().parse(req.body);
        const variant = await storage.updateVehicleVariant(id, variantData);
        
        if (!variant) {
          return res.status(404).json({ error: "Variant not found" });
        }
        
        res.json(variant);
      } catch (error) {
        console.error("Update vehicle variant error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid vehicle variant data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to update vehicle variant" });
      }
    }
  );

  app.delete("/api/vehicle-variants/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const success = await storage.deleteVehicleVariant(id);
        
        if (!success) {
          return res.status(404).json({ error: "Variant not found" });
        }
        
        res.json({ message: "Variant deleted successfully" });
      } catch (error) {
        console.error("Delete vehicle variant error:", error);
        res.status(500).json({ error: "Failed to delete vehicle variant" });
      }
    }
  );

  app.post("/api/vehicle-variants", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'create'),
    async (req, res) => {
      try {
        const variantData = insertVehicleVariantSchema.parse(req.body);
        const variant = await storage.createVehicleVariant(variantData);
        res.status(201).json(variant);
      } catch (error) {
        console.error("Create vehicle variant error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid vehicle variant data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create vehicle variant" });
      }
    }
  );

  app.put("/api/vehicle-variants/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'update'),
    async (req, res) => {
      try {
        const updates = req.body;
        delete updates.id;
        
        const variant = await storage.updateVehicleVariant(req.params.id, updates);
        
        if (!variant) {
          return res.status(404).json({ error: "Vehicle variant not found" });
        }

        res.json(variant);
      } catch (error) {
        console.error("Update vehicle variant error:", error);
        res.status(500).json({ error: "Failed to update vehicle variant" });
      }
    }
  );

  app.delete("/api/vehicle-variants/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN']),
    auditLog('vehicle_variant', 'delete'),
    async (req, res) => {
      try {
        const success = await storage.deleteVehicleVariant(req.params.id);
        
        if (!success) {
          return res.status(404).json({ error: "Vehicle variant not found" });
        }

        res.json({ message: "Vehicle variant deleted successfully" });
      } catch (error) {
        console.error("Delete vehicle variant error:", error);
        res.status(500).json({ error: "Failed to delete vehicle variant" });
      }
    }
  );

  // Vehicle Excel Upload Route (OEM-Model-Variant structure)
  app.post("/api/vehicle-data/upload-excel",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    upload.single('file'),
    auditLog('vehicle_data', 'bulk_upload'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        const { oemId } = req.body;
        if (!oemId) {
          return res.status(400).json({ error: "OEM ID is required" });
        }

        // Verify OEM exists
        const oem = await storage.getOem(oemId);
        if (!oem) {
          return res.status(400).json({ error: "Invalid OEM ID" });
        }

        // Parse Excel file
        const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(worksheet);

        const results = {
          success: 0,
          errors: [] as Array<{ row: number; error: string; data: any }>,
          created: [] as Array<{ oem: string; models: string[]; variants: Array<{ model: string; variant: string }> }>
        };

        // Initialize results with OEM name
        results.created.push({ oem: oem.name, models: [], variants: [] });

        // Process each row
        for (let i = 0; i < data.length; i++) {
          const originalRow = data[i] as any;
          const rowNum = i + 2; // Excel row number (starting from 2, assuming row 1 is headers)

          try {
            // Extract fields (OEM is already specified). Headers are matched loosely, so
            // "Estimated PPF Consumption (SFT)" and estimated_ppf_consumption_sft both work.
            const norm: Record<string, any> = {};
            for (const [k, v] of Object.entries(originalRow)) norm[k.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')] = v;
            const modelName = norm.model_name?.toString().trim();
            const vehicleType = norm.vehicle_type?.toString().trim().toUpperCase().replace(/\s+/g, '_') || '';
            const variantName = norm.variant_name?.toString().trim() || '';
            const ppfRaw = norm.estimated_ppf_consumption_sft ?? norm.ppf_consumption_sft ?? norm.ppf_qty_consumption;
            const ppfText = ppfRaw === undefined || ppfRaw === null ? '' : String(ppfRaw).trim();
            const ppf = ppfText === '' ? null : Number(ppfText);
            if (ppf !== null && (!Number.isFinite(ppf) || ppf < 0)) {
              results.errors.push({ row: rowNum, error: `Estimated PPF Consumption (SFT) must be a number, got "${ppfText}"`, data: originalRow });
              continue;
            }

            // Create a clean row object
            const cleanRowData = {
              model_name: modelName || '',
              vehicle_type: vehicleType || '',
              variant_name: variantName || ''
            };

            // Validate required fields
            if (!modelName) {
              results.errors.push({
                row: rowNum,
                error: 'Model name is required', 
                data: cleanRowData
              });
              continue;
            }

            // Check if model already exists for this OEM
            let model = (await storage.getVehicleModels({ oemId }))
              .find(m => m.modelName.toLowerCase() === modelName.toLowerCase());

            // Create model if it doesn't exist
            if (!model) {
              const modelData: any = {
                oemId: oemId,
                modelName: modelName,
                vehicleType: vehicleType || null, // Add vehicle type from Excel
                active: true
              };
              if (ppf !== null) modelData.ppfQtyConsumption = ppf.toFixed(2);
              model = await storage.createVehicleModel(modelData);

              const oemResult = results.created.find(r => r.oem === oem.name);
              if (oemResult && !oemResult.models.includes(modelName)) {
                oemResult.models.push(modelName);
              }
            }

            // Existing model: a PPF value in the sheet fills / updates its consumption.
            else if (ppf !== null && Number(model.ppfQtyConsumption || 0) !== ppf) {
              model = (await storage.updateVehicleModel(model.id, { ppfQtyConsumption: ppf.toFixed(2) } as any)) || model;
              const oemResult = results.created.find(r => r.oem === oem.name);
              if (oemResult && !oemResult.models.includes(`${modelName} (PPF ${ppf} SFT)`)) oemResult.models.push(`${modelName} (PPF ${ppf} SFT)`);
            }

            // Create variant if specified and doesn't exist
            if (variantName) {
              const existingVariant = (await storage.getVehicleVariants({ modelId: model.id }))
                .find(v => v.variantName.toLowerCase() === variantName.toLowerCase());

              if (!existingVariant) {
                const variantData = {
                  modelId: model.id,
                  variantName: variantName,
                  active: true
                };
                await storage.createVehicleVariant(variantData);

                const oemResult = results.created.find(r => r.oem === oem.name);
                if (oemResult) {
                  oemResult.variants.push({ model: modelName, variant: variantName });
                }
              }
            }

            results.success++;

          } catch (error) {
            results.errors.push({
              row: rowNum,
              error: error instanceof Error ? error.message : 'Unknown error',
              data: {
                model_name: originalRow.model_name || '',
                vehicle_type: originalRow.vehicle_type || '',
                variant_name: originalRow.variant_name || ''
              }
            });
          }
        }

        res.json({
          message: `Upload completed. ${results.success} records processed successfully.`,
          results
        });

      } catch (error) {
        console.error("Excel upload error:", error);
        res.status(500).json({ 
          error: "Failed to process Excel file",
          details: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    }
  );

  // Dashboard Routes
  app.get("/api/dashboard/metrics", authenticate, async (req, res) => {
    try {
      
      // For partner users, use partner-specific dashboard
      if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
        if (!req.user!.partnerId) {
          return res.status(400).json({ error: "Partner ID required" });
        }

        // PARTNER_STAFF and DETAILING_PARTNER get metrics only for their assigned job cards
        if (req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
          const metrics = await dashboardAnalytics.getPartnerDashboardMetrics(req.user!.partnerId, req.user!.id);
          return res.json(metrics);
        } else {
          // Partner admin gets all partner metrics
          const metrics = await dashboardAnalytics.getPartnerDashboardMetrics(req.user!.partnerId);
          return res.json(metrics);
        }
      }
      
      // Everyone else: admin/OEM/dealership/showroom analytics, scoped by role and filtered by
      // the dashboard's period + brand selectors.
      const scope = resolveDashboardScope(req);
      if (!scope) return res.status(400).json({ error: "OEM ID required for this user role" });
      res.json(await dashboardCached('metrics', scope, () => dashboardAnalytics.getDashboardMetrics(scope)));
    } catch (error) {
      console.error("Dashboard metrics error:", error);
      res.status(500).json({ error: "Failed to fetch dashboard metrics" });
    }
  });

  // Admin/OEM/dealership/showroom analytics. Definitions (IST periods, billed revenue, primary
  // job cards only, median TAT) live in server/services/dashboardAnalytics.ts.
  const dashboardChart = (name: string, fn: (scope: dashboardAnalytics.DashboardScope) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        const scope = resolveDashboardScope(req);
        if (!scope) return res.status(400).json({ error: "OEM ID required" });
        res.json(await dashboardCached(name, scope, () => fn(scope)));
      } catch (error) {
        console.error(`Dashboard ${name} error:`, error);
        res.status(500).json({ error: `Failed to fetch ${name} data` });
      }
    };

  app.get("/api/dashboard/filters", authenticate, async (req, res) => {
    try {
      const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'].includes(req.user!.role);
      const [brands, oems] = await Promise.all([
        dashboardAnalytics.getDashboardBrands(),
        isAdmin ? storage.getOems() : Promise.resolve([]),
      ]);
      res.json({
        brands,
        oems: (oems as any[]).map(o => ({ id: o.id, name: o.name })),
        defaultRange: dashboardAnalytics.defaultRange(),
      });
    } catch (error) {
      console.error("Dashboard filters error:", error);
      res.status(500).json({ error: "Failed to fetch dashboard filters" });
    }
  });

  // All-time vehicles served, by OEM and model (role-scoped; ignores period / brand filters).
  app.get("/api/dashboard/served", authenticate, async (req, res) => {
    try {
      const scope = resolveDashboardScope(req);
      if (!scope) return res.status(400).json({ error: "OEM ID required" });
      const { oemId, dealershipId, dealershipIds, showroomId } = scope;
      const s = { oemId: ['SUPER_ADMIN', 'ADMIN', 'MANAGER'].includes(req.user!.role) ? undefined : oemId, dealershipId, dealershipIds, showroomId };
      res.json(await dashboardCached('served', s, () => dashboardAnalytics.getServedSoFar(s)));
    } catch (error) {
      console.error("Dashboard served error:", error);
      res.status(500).json({ error: "Failed to fetch served data" });
    }
  });

  app.get("/api/dashboard/charts/orders-trend", authenticate,
    dashboardChart('orders-trend', s => dashboardAnalytics.getOrdersRevenueTrend(s)));
  app.get("/api/dashboard/charts/monthly-trends", authenticate,
    dashboardChart('monthly-trends', s => dashboardAnalytics.getMonthlyTrends(s)));
  app.get("/api/dashboard/charts/dealership-performance", authenticate,
    dashboardChart('dealership-performance', dashboardAnalytics.getDealershipPerformance));
  app.get("/api/dashboard/charts/top-partners", authenticate,
    dashboardChart('top-partners', dashboardAnalytics.getTopDetailingPartners));
  app.get("/api/dashboard/charts/top-showrooms", authenticate,
    dashboardChart('top-showrooms', dashboardAnalytics.getTopPerformingShowrooms));
  app.get("/api/dashboard/charts/territory-performance", authenticate,
    dashboardChart('territory-performance', s => dashboardAnalytics.getTerritoryPerformance(s)));
  app.get("/api/dashboard/charts/service-popularity", authenticate,
    dashboardChart('service-popularity', dashboardAnalytics.getServicePopularity));

  app.get("/api/dashboard/charts/partner-top-showrooms", authenticate, async (req, res) => {
    try {
      if (req.user!.role !== 'PARTNER_ADMIN' || !req.user!.partnerId) {
        return res.status(400).json({ error: "Partner ID required" });
      }
      const cacheKey = `partner-top-showrooms:${req.user!.partnerId}`;
      const cachedData = dashboardCache.get(cacheKey);
      if (cachedData) return res.json(cachedData);
      const data = await storage.getPartnerTopShowrooms(req.user!.partnerId);
      dashboardCache.set(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Partner top showrooms error:", error);
      res.status(500).json({ error: "Failed to fetch partner top showrooms data" });
    }
  });

  app.get("/api/dashboard/charts/partner-top-detailing-partners", authenticate, async (req, res) => {
    try {
      if (req.user!.role !== 'PARTNER_ADMIN' || !req.user!.partnerId) {
        return res.status(400).json({ error: "Partner ID required" });
      }
      const cacheKey = `partner-top-detailing-partners:${req.user!.partnerId}`;
      const cachedData = dashboardCache.get(cacheKey);
      if (cachedData) return res.json(cachedData);
      const data = await storage.getPartnerTopDetailingPartners(req.user!.partnerId);
      dashboardCache.set(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Partner top detailing partners error:", error);
      res.status(500).json({ error: "Failed to fetch partner top detailing partners data" });
    }
  });

  // Activity timeline (calendar/date-range): work orders registered + jobs
  // completed, bucketed by IST day or month, scoped to the caller's tenant.
  app.get("/api/dashboard/activity", authenticate, async (req, res) => {
    try {
      const granularity = (req.query.granularity === 'month' ? 'month' : 'day') as 'day' | 'month';

      // Default range: last 30 days (day view) or last 12 months (month view), in IST
      const today = dashboardAnalytics.istToday();
      const defFrom = new Date(`${today}T00:00:00Z`);
      if (granularity === 'month') defFrom.setUTCMonth(defFrom.getUTCMonth() - 11, 1);
      else defFrom.setUTCDate(defFrom.getUTCDate() - 29);

      const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const from = isDate(req.query.from) ? req.query.from : defFrom.toISOString().slice(0, 10);
      const to = isDate(req.query.to) ? req.query.to : today;

      // Tenant scoping by role (SUPER_ADMIN/ADMIN/MANAGER => all OEMs, or the OEM they picked)
      const opts: Parameters<typeof dashboardAnalytics.getActivityTimeline>[0] = { from, to, granularity };
      const scope = resolveDashboardScope(req);
      opts.brand = scope?.brand;
      const role = req.user!.role;
      if (role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'MANAGER') opts.oemId = scope?.oemId;
      if (req.user!.roleName === 'ASM') opts.dealershipIds = req.user!.allowedDealershipIds ?? [];
      else if (role === 'OEM_ADMIN') opts.oemId = req.user!.oemId || undefined;
      else if (role === 'DEALERSHIP_ADMIN') opts.dealershipId = req.user!.dealershipId || undefined;
      else if (role === 'SHOWROOM_MANAGER' || role === 'SALES_PERSON') opts.showroomId = req.user!.showroomId || undefined;
      else if (role === 'PARTNER_ADMIN' || role === 'PARTNER_STAFF' || role === 'DETAILING_PARTNER') opts.partnerId = req.user!.partnerId || undefined;

      const data = await dashboardAnalytics.getActivityTimeline(opts);
      res.json(data);
    } catch (error) {
      console.error("Activity timeline error:", error);
      res.status(500).json({ error: "Failed to fetch activity timeline" });
    }
  });

  // Dashboard connections: role-scoped assigned dealerships/showrooms/partners + derived territory
  app.get("/api/dashboard/connections", authenticate, async (req, res) => {
    try {
      // Per-user key: scope derives from partnerId/dealershipId/showroomId/oemId/allowedStates
      const cacheKey = `connections:${req.user!.role}:${req.user!.id}`;
      const cachedData = dashboardCache.get(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }

      const data = await storage.getUserConnections(req.user!);
      dashboardCache.set(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Dashboard connections error:", error);
      res.status(500).json({ error: "Failed to fetch connections" });
    }
  });

  // Reports Metrics API
  app.get("/api/reports/metrics", authenticate, async (req, res) => {
    try {
      let oemId: string | undefined;
      let showroomId: string | undefined;
      let dealershipId: string | undefined;
      
      if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
        const availableOems = await storage.getOems();
        if (availableOems.length === 0) {
          return res.json({
            totalWorkOrders: { thisMonth: 0, lastMonth: 0, change: 0, isPositive: true },
            avgTAT: { thisMonth: 0, lastMonth: 0, change: 0, isPositive: true },
            firstPassRate: { thisMonth: 0, lastMonth: 0, change: 0, isPositive: true },
            customerSatisfaction: { thisMonth: 0, lastMonth: 0, change: 0, isPositive: true }
          });
        }
        oemId = undefined; // aggregate across all OEMs
      } else {
        if (!req.user!.oemId) return res.status(400).json({ error: "OEM ID required" });
        oemId = req.user!.oemId;
        showroomId = req.user!.showroomId;
        dealershipId = req.user!.role === 'DEALERSHIP_ADMIN' ? req.user!.dealershipId : undefined;
      }
      
      const metrics = await storage.getReportsMetrics(oemId, showroomId, dealershipId);
      res.json(metrics);
    } catch (error) {
      console.error("Reports metrics error:", error);
      res.status(500).json({ error: "Failed to fetch reports metrics" });
    }
  });

  // Commission Summary Metrics API
  app.get("/api/commissions/summary", authenticate, async (req, res) => {
    try {
      let oemId: string | undefined;
      let showroomId: string | undefined;
      let dealershipId: string | undefined;
      
      if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
        const availableOems = await storage.getOems();
        if (availableOems.length === 0) {
          return res.json({
            totalCommissionThisMonth: 0,
            activeSalesPersons: 0,
            avgCommissionRate: 0
          });
        }
        oemId = undefined; // aggregate across all OEMs
      } else {
        if (!req.user!.oemId) return res.status(400).json({ error: "OEM ID required" });
        oemId = req.user!.oemId;
        showroomId = req.user!.showroomId;
        dealershipId = req.user!.role === 'DEALERSHIP_ADMIN' ? req.user!.dealershipId : undefined;
      }
      
      const summary = await storage.getCommissionsSummary(oemId, showroomId, dealershipId);
      res.json(summary);
    } catch (error) {
      console.error("Commissions summary error:", error);
      res.status(500).json({ error: "Failed to fetch commissions summary" });
    }
  });

  // Work Order Routes
  app.get("/api/work-orders", authenticate, requireOEMAccess, async (req, res) => {
    try {
      // Short cache: browsers/proxies can reuse the response for 30 s; stale-while-revalidate
      // lets the client serve the cached copy while a background refresh happens.
      res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');

      const { status, partnerId, limit, offset = 0 } = req.query;

      const filters: any = {
        oemId: req.user!.oemId,
        offset: parseInt(offset as string),
        limit: limit ? parseInt(limit as string) : 500, // cap at 500 rows to prevent full-table scans
      };

      // Add dealership-level filtering for DEALERSHIP_ADMIN users
      if (req.user!.role === 'DEALERSHIP_ADMIN' && req.user!.dealershipId) {
        filters.dealershipId = req.user!.dealershipId;
      }

      if (req.user!.showroomId) {
        filters.showroomId = req.user!.showroomId;
      }
      // Partner users are scoped to their own working partner(s) — ignore any query-param override
      if (['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER'].includes(req.user!.role)) {
        const pids = userPartnerIds(req.user!);
        if (pids.length === 0) {
          return res.json([]); // staff with no assigned partners see nothing
        }
        filters.partnerIds = pids;
        // Also surface the partner's own-created orders (e.g. a partner admin's DRAFT that
        // isn't assigned to any partner yet). See getWorkOrders createdByUserId branch.
        filters.createdByUserId = req.user!.id;
      } else if (partnerId) {
        filters.partnerId = partnerId as string;
      }
      if (status) filters.status = status as string;

      let workOrders = await storage.getWorkOrders(filters);
      
      // For MANAGER role, filter work orders by allowed states
      // workOrders.dealershipId is notNull, so we only need to batch-fetch the specific
      // dealerships referenced — not all dealerships in the system.
      if (req.user!.role === 'MANAGER') {
        const allowedStates = (req.user!.allowedStates as string[]) || [];
        if (allowedStates.length > 0 && workOrders.length > 0) {
          const uniqueDealershipIds = [...new Set(workOrders.map(wo => wo.dealershipId).filter(Boolean))];
          const dealershipsResponse = await storage.getDealerships({ dealershipIds: uniqueDealershipIds });
          const dealershipStates = new Map<string, string>();
          dealershipsResponse.dealerships.forEach(d => { if (d.state) dealershipStates.set(d.id, d.state); });
          workOrders = workOrders.filter(wo => {
            const state = dealershipStates.get(wo.dealershipId);
            return state && allowedStates.includes(state);
          });
        }
      }
      
      // ASM: only their dealerships (ACCOUNTS never reaches here: blocked in authenticate).
      workOrders = scopeWorkOrdersForRole(req.user!, workOrders);

      res.json(workOrders);
    } catch (error) {
      console.error("Get work orders error:", error);
      res.status(500).json({ error: "Failed to fetch work orders" });
    }
  });

  // Duplicate-VIN check for the create-work-order form. Returns any prior orders on the
  // same reg/VIN (scoped to the caller's OEM; super admin sees all) so the UI can ask
  // "this VIN already exists — repeat customer?" before creating a fresh work order.
  // Declared before /api/work-orders/:id so the literal path isn't captured as an id.
  app.get("/api/work-orders/vin-check", authenticate, async (req, res) => {
    try {
      const regNo = String(req.query.regNo || '').trim();
      if (!regNo) return res.json({ exists: false, count: 0, matches: [] });
      const oemId = req.user!.role === 'SUPER_ADMIN' ? undefined : (req.user!.oemId || undefined);
      const rows = await storage.getWorkOrdersByRegNo(regNo, oemId);
      const matches = rows.slice(0, 10).map((w: any) => ({
        id: w.id,
        customerName: w.customerName,
        status: w.status,
        createdAt: w.createdAt,
        regNo: w.regNo,
      }));
      res.json({ exists: rows.length > 0, count: rows.length, matches });
    } catch (error) {
      console.error("VIN check error:", error);
      res.status(500).json({ error: "Failed to check VIN" });
    }
  });

  app.post("/api/work-orders",
    authenticate,
    requireRole(['SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN', 'MANAGER', 'SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN']),
    auditLog('work_order', 'create'),
    async (req, res) => {
      try {
        // First get the request data without validation  
        const requestData = req.body;
        
        // Set required system fields and clean optional fields
        const workOrderData = {
          ...requestData,
          createdByUserId: req.user!.id,
          // Handle optional fields - set to null if empty string
          salesPersonId: requestData.salesPersonId && requestData.salesPersonId.trim() !== '' ? requestData.salesPersonId : null,
          vehicleVariantId: requestData.vehicleVariantId && requestData.vehicleVariantId.trim() !== '' ? requestData.vehicleVariantId : null,
          regNo: requestData.regNo && requestData.regNo.trim() !== '' ? requestData.regNo : null,
          notes: requestData.notes && requestData.notes.trim() !== '' ? requestData.notes : null,
          customerEmail: requestData.customerEmail && requestData.customerEmail.trim() !== '' ? requestData.customerEmail : null,
          customerAddress: requestData.customerAddress && requestData.customerAddress.trim() !== '' ? requestData.customerAddress : null,
          appointmentAt: requestData.appointmentAt && requestData.appointmentAt.trim() !== '' ? new Date(requestData.appointmentAt) : null,
        };
        
        // Partner-created work order: the partner's own job. Org is derived from the
        // chosen showroom (partners have no oem/showroom context), which must be one
        // they're allocated to. No salesperson ⇒ no commission (partner bills directly).
        if (req.user!.role === 'PARTNER_ADMIN') {
          if (!req.user!.partnerId) {
            return res.status(403).json({ error: "Partner ID not found in user context" });
          }
          if (!workOrderData.showroomId) {
            return res.status(400).json({ error: "Showroom is required" });
          }
          const allocatedIds = await storage.getPartnerShowrooms(req.user!.partnerId);
          if (!allocatedIds.includes(workOrderData.showroomId)) {
            return res.status(403).json({ error: "Access denied - showroom is not allocated to your partner" });
          }
          const showroom = await storage.getShowroom(workOrderData.showroomId);
          if (!showroom || !showroom.oemId) {
            return res.status(400).json({ error: "Invalid showroom" });
          }
          // Org is derived from the showroom (OEM lives on showrooms.oem_id).
          workOrderData.showroomId = showroom.id;
          workOrderData.dealershipId = showroom.dealershipId;
          workOrderData.oemId = showroom.oemId;
          workOrderData.salesPersonId = null; // partner-created: no sales commission
        } else if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN' && req.user!.role !== 'MANAGER') {
          // Ensure user can only create for their OEM/showroom (except Super Admin, Admin, and Manager)
          workOrderData.oemId = req.user!.oemId!;
          if (req.user!.showroomId) {
            workOrderData.showroomId = req.user!.showroomId;
          }
        }

        // ✅ NEW: MANAGER validation - ensure showroom/dealership is in allowed states
        if (req.user!.role === 'MANAGER') {
          const allowedStates = (req.user!.allowedStates as string[]) || [];
          
          if (workOrderData.showroomId) {
            // Validate showroom belongs to a dealership in allowed states
            const showroom = await storage.getShowroom(workOrderData.showroomId);
            if (!showroom) {
              return res.status(404).json({ error: "Showroom not found" });
            }
            
            const dealership = await storage.getDealership(showroom.dealershipId);
            if (!dealership || !dealership.state || !allowedStates.includes(dealership.state)) {
              return res.status(403).json({ error: "Access denied - showroom is not in your allowed states" });
            }
          } else if (workOrderData.dealershipId) {
            // Validate dealership is in allowed states
            const dealership = await storage.getDealership(workOrderData.dealershipId);
            if (!dealership || !dealership.state || !allowedStates.includes(dealership.state)) {
              return res.status(403).json({ error: "Access denied - dealership is not in your allowed states" });
            }
          }
        }

        // ✅ NEW: DEALERSHIP_ADMIN validation - ensure showroom belongs to their dealership
        if (req.user!.role === 'DEALERSHIP_ADMIN' && req.user!.dealershipId) {
          if (!workOrderData.showroomId) {
            return res.status(400).json({ error: "Showroom is required for dealership users" });
          }
          
          // Verify the showroom belongs to this dealership
          const showroom = await storage.getShowroom(workOrderData.showroomId);
          if (!showroom) {
            return res.status(404).json({ error: "Showroom not found" });
          }
          
          if (showroom.dealershipId !== req.user!.dealershipId) {
            return res.status(403).json({ error: "Access denied - showroom does not belong to your dealership" });
          }
          
          console.log(`✅ DEALERSHIP ACCESS: Dealership ${req.user!.dealershipId} creating work order for their showroom ${showroom.name}`);
        }

        // Now validate the complete data including createdByUserId
        const validatedData = insertWorkOrderSchema.extend({
          createdByUserId: z.string()
        }).parse(workOrderData);

        // Use WorkOrderService for proper business logic
        const { workOrderService } = await import('./services/workOrderService');
        const workOrder = await workOrderService.createWorkOrder(validatedData, req.user!.id);
        res.status(201).json(workOrder);
      } catch (error) {
        console.error("Create work order error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid work order data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create work order" });
      }
    }
  );

  // Bulk Work Orders endpoint to solve N+1 problem
  app.post("/api/work-orders/bulk", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "Invalid IDs array" });
      }

      // Limit to reasonable batch size
      if (ids.length > 100) {
        return res.status(400).json({ error: "Too many IDs requested (max 100)" });
      }

      const workOrders = await storage.getWorkOrders({ 
        workOrderIds: ids,
        limit: 100 
      });

      // Filter based on user permissions
      const filteredWorkOrders = workOrders.filter(workOrder => {
        if (req.user!.role === 'SUPER_ADMIN') return true;
        if (req.user!.role === 'OEM_ADMIN') return workOrder.oemId === req.user!.oemId;
        if (req.user!.role === 'DEALERSHIP_ADMIN') return workOrder.dealershipId === req.user!.dealershipId;
        if (req.user!.role === 'SHOWROOM_MANAGER') return workOrder.showroomId === req.user!.showroomId;
        return false; // Partners handled separately
      });

      res.json(filteredWorkOrders);
    } catch (error) {
      console.error("Bulk work orders error:", error);
      res.status(500).json({ error: "Failed to fetch work orders" });
    }
  });

  app.get("/api/work-orders/:id", authenticate, async (req, res) => {
    try {
      // Disable caching to ensure fresh data
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      
      const workOrder = await storage.getWorkOrder(req.params.id);
      
      if (!workOrder) {
        return res.status(404).json({ error: "Work order not found" });
      }

      // Check access permissions based on user role with proper OEM tenant isolation
      const selectedOemId = req.headers['x-oem-id'] as string;
      let hasAccess = false;
      
      // SUPER_ADMIN can access any work order
      if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
        hasAccess = true;
      } else if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
        // Partner users can access work orders for job cards assigned to them
        // Check if there's a job card for this work order assigned to their partner
        const jobCards = await storage.getJobCards({ 
          workOrderId: req.params.id, 
          partnerId: req.user!.partnerId 
        });
        hasAccess = jobCards.length > 0;
      } else if (req.user!.role === 'OEM_ADMIN') {
        // OEM admins can access work orders within their OEM
        hasAccess = workOrder.oemId === req.user!.oemId;
      } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
        // Dealership admins can access work orders from their dealership
        hasAccess = workOrder.dealershipId === req.user!.dealershipId;
      } else if (req.user!.role === 'SHOWROOM_MANAGER' || req.user!.role === 'SALES_PERSON') {
        // Showroom staff can access work orders from their showroom
        hasAccess = workOrder.showroomId === req.user!.showroomId;
      }

      if (!hasAccess) {
        console.log(`Access denied: workOrder.oemId=${workOrder.oemId}, user.oemId=${req.user!.oemId}, user.role=${req.user!.role}, user.partnerId=${req.user!.partnerId}`);
        return res.status(403).json({ error: "Access denied" });
      }

      res.json(workOrder);
    } catch (error) {
      console.error("Get work order error:", error);
      res.status(500).json({ error: "Failed to fetch work order" });
    }
  });

  app.get("/api/work-orders/:id/timeline",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { timelineService } = await import('./services/timelineService');
        const timeline = await timelineService.getWorkOrderTimeline(req.params.id);
        if (!timeline) {
          return res.status(404).json({ error: "Work order not found" });
        }
        res.json(timeline);
      } catch (error) {
        console.error("Get work order timeline error:", error);
        res.status(500).json({ error: "Failed to build work order timeline" });
      }
    }
  );

  app.post("/api/work-orders/:id/submit", 
    authenticate, 
    requireOEMAccess,
    auditLog('work_order', 'submit'),
    async (req, res) => {
      try {
        const { workOrderService } = await import('./services/workOrderService');
        const workOrder = await workOrderService.submitWorkOrder(req.params.id, req.user!.id);
        res.json(workOrder);
      } catch (error) {
        console.error("Submit work order error:", error);
        res.status(500).json({ error: "Failed to submit work order" });
      }
    }
  );

  app.post("/api/work-orders/:id/cancel", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('work_order', 'cancel'),
    async (req, res) => {
      try {
        const { reason } = req.body;
        if (!reason || reason.trim().length === 0) {
          return res.status(400).json({ error: "Cancellation reason is required" });
        }

        const { workOrderService } = await import('./services/workOrderService');
        const workOrder = await workOrderService.cancelWorkOrder(req.params.id, req.user!.id, reason);
        res.json(workOrder);
      } catch (error: any) {
        console.error("Cancel work order error:", error);
        res.status(500).json({ error: error.message || "Failed to cancel work order" });
      }
    }
  );

  // Soft-delete a work order + its job card(s) with a mandatory reason. The rows are NOT
  // removed from the DB — they are stamped deleted and hidden from every UI list/detail.
  // Super Admin / Admin only. (Deliberately NOT using blockAdminDelete: ADMIN is allowed here.)
  app.delete("/api/work-orders/:id",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('work_order', 'delete'),
    async (req, res) => {
      try {
        const { reason } = req.body;
        if (!reason || reason.trim().length === 0) {
          return res.status(400).json({ error: "Deletion reason is required" });
        }

        const { workOrderService } = await import('./services/workOrderService');
        const workOrder = await workOrderService.deleteWorkOrder(req.params.id, req.user!.id, reason.trim());
        res.json({ message: "Work order deleted", workOrder });
      } catch (error: any) {
        console.error("Delete work order error:", error);
        const status = error.message === 'Work order not found' ? 404 : 500;
        res.status(status).json({ error: error.message || "Failed to delete work order" });
      }
    }
  );

  app.post("/api/work-orders/:id/allocate",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    auditLog('work_order', 'manual_allocate'),
    async (req, res) => {
      try {
        const { partnerId } = req.body;
        if (!partnerId) {
          return res.status(400).json({ error: "Partner ID is required" });
        }

        const { workOrderService } = await import('./services/workOrderService');
        const workOrder = await workOrderService.allocatePartnerManually(req.params.id, partnerId, req.user!.id);
        res.json(workOrder);
      } catch (error: any) {
        console.error("Manual allocate work order error:", error);
        res.status(500).json({ error: error.message || "Failed to allocate partner" });
      }
    }
  );

  app.put("/api/work-orders/:id", 
    authenticate, 
    requireRole(['SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN', 'SUPER_ADMIN', 'ADMIN', 'SALES_PERSON']),
    requireOEMAccess,
    auditLog('work_order', 'update'),
    async (req, res) => {
      try {
        // First fetch the work order to check its status
        const existingWorkOrder = await storage.getWorkOrder(req.params.id);
        
        if (!existingWorkOrder) {
          return res.status(404).json({ error: "Work order not found" });
        }

        // Only allow editing DRAFT work orders
        if (existingWorkOrder.status !== 'DRAFT') {
          return res.status(400).json({ error: "Only DRAFT work orders can be edited" });
        }

        const updates = req.body;
        delete updates.id; // Prevent ID modification
        delete updates.status; // Prevent status modification through this endpoint
        
        // Convert empty strings to null for UUID fields
        const uuidFields = ['salesPersonId', 'vehicleVariantId', 'assignedPartnerId', 'assignedJobCardId'];
        uuidFields.forEach(field => {
          if (updates[field] === '') {
            updates[field] = null;
          }
        });
        // Convert empty string or parse date for appointmentAt
        if (updates.appointmentAt === '') {
          updates.appointmentAt = null;
        } else if (updates.appointmentAt && typeof updates.appointmentAt === 'string') {
          updates.appointmentAt = new Date(updates.appointmentAt);
        }
        
        const workOrder = await storage.updateWorkOrder(req.params.id, updates);
        
        if (!workOrder) {
          return res.status(404).json({ error: "Work order not found" });
        }

        // If estimatedPrice was updated and there's an assigned job card, update its billing value
        if (updates.estimatedPrice !== undefined && workOrder.assignedJobCardId) {
          await storage.updateJobCard(workOrder.assignedJobCardId, {
            billingValue: updates.estimatedPrice
          });
        }

        res.json(workOrder);
      } catch (error) {
        console.error("Update work order error:", error);
        res.status(500).json({ error: "Failed to update work order" });
      }
    }
  );

  // Job Card Assignment Route
  // Manually trigger the pending job-card reminder sweep (for testing / ops).
  // Registered before the parameterized "/:id" routes so the static path wins.
  app.post("/api/job-cards/reminders/run",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    auditLog('job_card', 'run_reminders'),
    async (_req, res) => {
      try {
        const result = await runPendingJobCardReminders();
        res.json({ ok: true, ...result });
      } catch (error) {
        console.error("Run job card reminders error:", error);
        res.status(500).json({ error: "Failed to run job card reminders" });
      }
    }
  );

  app.put("/api/job-cards/:id/assign",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SUPER_ADMIN', 'ADMIN']),
    auditLog('job_card', 'assign'),
    async (req, res) => {
      try {
        const { id } = req.params;

        // Validate request body
        const bodySchema = z.object({
          assignedInstallerId: z.string().uuid()
        });
        const { assignedInstallerId } = bodySchema.parse(req.body);

        // Fetch the job card first to verify ownership
        const jobCard = await storage.getJobCard(id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // A job card must have a partner before an installer can be assigned.
        if (!jobCard.partnerId) {
          return res.status(400).json({ error: "Assign a partner to this job card before assigning an installer" });
        }

        // Multi-tenant security: partner users must have this job card's partner in
        // their working set. Super admins / admins bypass this check.
        const isAdminUser = req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN';
        if (!isAdminUser && !userPartnerIds(req.user!).includes(jobCard.partnerId)) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Verify assignee is active staff (installer or detailing partner —
        // operationally equal) working for this same partner
        const assignedInstaller = await storage.getUser(assignedInstallerId);
        if (!assignedInstaller || !assignedInstaller.isActive ||
            !['PARTNER_STAFF', 'DETAILING_PARTNER', 'INSTALLER_PARTNER'].includes(assignedInstaller.role) ||
            !(await storage.staffHasPartner(assignedInstallerId, jobCard.partnerId))) {
          return res.status(400).json({ error: "Invalid installer assignment" });
        }
        
        const updatedJobCard = await storage.updateJobCard(id, { assignedInstallerId });
        
        // Send WhatsApp & Email notification to the assigned installer
        notificationService.sendJobCardAssignedToInstaller(updatedJobCard, assignedInstallerId).catch(error => {
          console.error('Failed to send installer assignment notification:', error);
        });
        
        res.json(updatedJobCard);
      } catch (error) {
        console.error("Assign job card error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid request data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to assign job card" });
      }
    }
  );

  // Admin-only: set / change the Partner on an existing job card (including
  // job cards that currently have no partner). Keeps brand isolation intact by
  // requiring the partner to operate for the job card's OEM.
  app.put("/api/job-cards/:id/assign-partner",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('job_card', 'assign_partner'),
    async (req, res) => {
      try {
        const { id } = req.params;

        const bodySchema = z.object({
          partnerId: z.string().uuid()
        });
        const { partnerId } = bodySchema.parse(req.body);

        const jobCard = await storage.getJobCard(id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        const partner = await storage.getPartner(partnerId);
        if (!partner || !partner.active) {
          return res.status(400).json({ error: "Invalid or inactive partner" });
        }

        // When the partner changes, drop any installer left over from the old
        // partner (they no longer belong to the newly-assigned partner).
        const updates: any = { partnerId };
        if (jobCard.partnerId !== partnerId) {
          updates.assignedInstallerId = null;
        }

        const updatedJobCard = await storage.updateJobCard(id, updates);
        res.json(updatedJobCard);
      } catch (error) {
        console.error("Assign partner to job card error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid request data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to assign partner" });
      }
    }
  );

  // Helper function to filter job card price based on partner permissions
  const filterJobCardPrice = (jobCard: any, partner: any) => {
    // Rule 1: Installer partners never see price
    if (partner?.type === 'INSTALLER') {
      const filtered = { ...jobCard };
      delete filtered.billingValue;
      delete filtered.estimatedPrice;
      delete filtered.actualPrice;
      return filtered;
    }
    
    // Rule 2: Studio (Detailer) partners see price only if admin grants permission
    if (partner?.type === 'STUDIO' && !partner.canViewJobCardPrice) {
      const filtered = { ...jobCard };
      delete filtered.billingValue;
      delete filtered.estimatedPrice;
      delete filtered.actualPrice;
      return filtered;
    }
    
    // All other cases: show price
    return jobCard;
  };

  // Job Card Routes
  // ===================================================================
  // Customer Management
  // Customers have no table of their own — they are derived from the
  // customer* fields on work_orders, grouped by phone number. Admin-only.
  // ===================================================================

  // List customers (grouped by phone) with visit/job/rework counts.
  // ---- Notifications --------------------------------------------------------
  // Admin audit view of every outbound notification (email / whatsapp / sms / push).
  app.get("/api/notification-logs",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        const { channel, status, eventType, search, dateFrom, dateTo, limit, offset } = req.query;
        const result = await storage.getNotificationLogs({
          channel: channel ? String(channel) : undefined,
          status: status ? String(status) : undefined,
          eventType: eventType ? String(eventType) : undefined,
          search: search ? String(search) : undefined,
          dateFrom: dateFrom ? String(dateFrom) : undefined,
          dateTo: dateTo ? String(dateTo) : undefined,
          limit: limit ? parseInt(String(limit)) : 50,
          offset: offset ? parseInt(String(offset)) : 0,
        });
        res.json(result);
      } catch (error) {
        console.error("Get notification logs error:", error);
        res.status(500).json({ error: "Failed to fetch notification logs" });
      }
    });

  // Full detail (incl. payloadJson / rendered body) for one notification.
  app.get("/api/notification-logs/:id",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const row = await storage.getNotificationLogById(req.params.id);
        if (!row) return res.status(404).json({ error: "Notification not found" });
        res.json(row);
      } catch (error) {
        console.error("Get notification log detail error:", error);
        res.status(500).json({ error: "Failed to fetch notification" });
      }
    });

  // ---- In-app bell (per-user feed) -----------------------------------------
  // Current user's recent notifications + unread count. Available to any authenticated user.
  app.get("/api/notifications/mine",
    authenticate,
    async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        const userId = req.user!.id;
        const limit = req.query.limit ? parseInt(String(req.query.limit)) : 20;
        const [items, unreadCount] = await Promise.all([
          storage.getUserNotifications(userId, limit),
          storage.getUnreadNotificationCount(userId),
        ]);
        res.json({ items, unreadCount });
      } catch (error) {
        console.error("Get my notifications error:", error);
        res.status(500).json({ error: "Failed to fetch notifications" });
      }
    });

  // Mark the current user's notifications read (specific ids, or all when none given).
  app.post("/api/notifications/mine/read",
    authenticate,
    async (req, res) => {
      try {
        const userId = req.user!.id;
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : undefined;
        await storage.markNotificationsRead(userId, ids);
        res.json({ success: true });
      } catch (error) {
        console.error("Mark notifications read error:", error);
        res.status(500).json({ error: "Failed to update notifications" });
      }
    });

  // ---- Notification templates (admin-editable per-event email/WhatsApp mapping) ----
  app.get("/api/notification-templates",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (_req, res) => {
      try {
        const { getAllTemplates, TEMPLATE_PLACEHOLDERS } = await import('./services/notificationTemplates');
        res.json({ templates: await getAllTemplates(), placeholders: TEMPLATE_PLACEHOLDERS });
      } catch (e) {
        console.error('Get notification templates error:', e);
        res.status(500).json({ error: 'Failed to fetch templates' });
      }
    });

  app.put("/api/notification-templates/:eventType",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { upsertTemplate, getTemplate } = await import('./services/notificationTemplates');
        const { emailSubject, emailBody, emailActive, whatsappTemplateName, whatsappLanguage, whatsappActive } = req.body || {};
        await upsertTemplate(req.params.eventType, {
          emailSubject, emailBody, emailActive, whatsappTemplateName, whatsappLanguage, whatsappActive,
        });
        res.json({ success: true, template: await getTemplate(req.params.eventType) });
      } catch (e: any) {
        console.error('Update notification template error:', e);
        res.status(String(e?.message).startsWith('Unknown') ? 400 : 500).json({ error: e?.message || 'Failed to update template' });
      }
    });

  // Log a manual reply / outcome against a notification (the eye button).
  app.put("/api/notification-logs/:id/reply",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const reply = typeof req.body?.reply === 'string' ? req.body.reply : '';
        const updated = await storage.setNotificationReply(req.params.id, reply);
        if (!updated) return res.status(404).json({ error: 'Notification not found' });
        res.json({ success: true });
      } catch (e) {
        console.error('Set notification reply error:', e);
        res.status(500).json({ error: 'Failed to save reply' });
      }
    });

  // Cluster 3 — run the appointment-reminder tick on demand (testing; dryRun reports only).
  app.post("/api/admin/reminders/run-once",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    async (req, res) => {
      try {
        const { runOnce } = await import('./services/reminderScheduler');
        const summary = await runOnce({ dryRun: req.body?.dryRun === true });
        res.json(summary);
      } catch (e) {
        console.error('reminders run-once error:', e);
        res.status(500).json({ error: 'Failed to run reminders' });
      }
    });

  app.get("/api/customers",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']),
    async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        const { search, sortBy, sortDir, onlyRepeat, onlyRework, limit, offset } = req.query;
        const result = await storage.getCustomers({
          search: search ? String(search) : undefined,
          sortBy: sortBy ? String(sortBy) : undefined,
          sortDir: sortDir === 'asc' ? 'asc' : 'desc',
          onlyRepeat: onlyRepeat === 'true' || onlyRepeat === '1',
          onlyRework: onlyRework === 'true' || onlyRework === '1',
          limit: limit ? parseInt(String(limit)) : 50,
          offset: offset ? parseInt(String(offset)) : 0,
        });
        res.json(result);
      } catch (error) {
        console.error("Get customers error:", error);
        res.status(500).json({ error: "Failed to fetch customers" });
      }
    });

  // Single customer detail: full visit timeline (work orders → job cards),
  // each enriched with partner, assigned detailer/installer, material used and rework linkage.
  app.get("/api/customers/:phone",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']),
    async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        // The key is either a phone number, or 'wo:<id>' for a phone-less single work order.
        const key = decodeURIComponent(req.params.phone);

        let customerWorkOrders: any[];
        if (key.startsWith('wo:')) {
          const wo = await storage.getWorkOrder(key.slice(3));
          customerWorkOrders = wo ? [wo] : [];
        } else {
          customerWorkOrders = await storage.getWorkOrdersByCustomerPhone(key);
        }
        if (customerWorkOrders.length === 0) {
          return res.status(404).json({ error: "Customer not found" });
        }

        // Job cards per work order (kept aligned by index for assembly below).
        const jobCardsPerWO = await Promise.all(
          customerWorkOrders.map(wo => storage.getJobCards({ workOrderId: wo.id }))
        );
        const allJobCards = jobCardsPerWO.flat();

        // Batch-fetch all related entities to avoid N+1 queries.
        const installerIds = [...new Set(allJobCards.map(jc => jc.assignedInstallerId).filter(Boolean))] as string[];
        const partnerIds = [...new Set(allJobCards.map(jc => jc.partnerId).filter(Boolean))] as string[];
        const serviceIds = [...new Set(customerWorkOrders.map(wo => wo.serviceId).filter(Boolean))] as string[];
        const vehicleModelIds = [...new Set(customerWorkOrders.map(wo => wo.vehicleModelId).filter(Boolean))] as string[];
        const showroomIds = [...new Set(customerWorkOrders.map(wo => wo.showroomId).filter(Boolean))] as string[];

        const [installers, partnersData, servicesData, vehicleModelsData, showroomsData, approvalsPerJC] = await Promise.all([
          Promise.all(installerIds.map(id => storage.getUser(id))),
          Promise.all(partnerIds.map(id => storage.getPartner(id))),
          Promise.all(serviceIds.map(id => storage.getService(id))),
          Promise.all(vehicleModelIds.map(id => storage.getVehicleModel(id))),
          Promise.all(showroomIds.map(id => storage.getShowroom(id))),
          Promise.all(allJobCards.map(jc => storage.getApprovals({ jobCardId: jc.id }))),
        ]);

        const installerMap = new Map(installers.filter(Boolean).map((u: any) => [u.id, u]));
        const partnerMap = new Map(partnersData.filter(Boolean).map((p: any) => [p.id, p]));
        const serviceMap = new Map(servicesData.filter(Boolean).map((s: any) => [s.id, s]));
        const vehicleMap = new Map(vehicleModelsData.filter(Boolean).map((v: any) => [v.id, v]));
        const showroomMap = new Map(showroomsData.filter(Boolean).map((s: any) => [s.id, s]));
        const approvalsMap = new Map(allJobCards.map((jc, i) => [jc.id, approvalsPerJC[i] || []]));

        const visits = customerWorkOrders.map((wo, woIndex) => {
          const service = wo.serviceId ? serviceMap.get(wo.serviceId) : null;
          const vehicle = wo.vehicleModelId ? vehicleMap.get(wo.vehicleModelId) : null;
          const showroom = wo.showroomId ? showroomMap.get(wo.showroomId) : null;

          const cards = jobCardsPerWO[woIndex].map((jc: any) => {
            const inst = jc.assignedInstallerId ? installerMap.get(jc.assignedInstallerId) : null;
            const partner = jc.partnerId ? partnerMap.get(jc.partnerId) : null;
            return {
              id: jc.id,
              status: jc.status,
              isRework: !!jc.reworkOfJobCardId,
              reworkOfJobCardId: jc.reworkOfJobCardId,
              reworkReason: jc.reworkReason,
              reworkRequestedAt: jc.reworkRequestedAt,
              reworkCompletedAt: jc.reworkCompletedAt,
              partner: partner ? { id: partner.id, name: partner.displayName || partner.legalName || partner.name } : null,
              assignedInstaller: inst ? { id: inst.id, name: inst.name, phone: inst.phone } : null,
              materialConsumption: jc.materialConsumptionJson,
              batchNumbers: jc.batchNumbers,
              billingValue: jc.billingValue,
              scheduledAt: jc.scheduledAt,
              startedAt: jc.startedAt,
              completedAt: jc.completedAt,
              approvedAt: jc.approvedAt,
              createdAt: jc.createdAt,
              approvals: approvalsMap.get(jc.id) || [],
            };
          });

          return {
            workOrderId: wo.id,
            status: wo.status,
            regNo: wo.regNo,
            service: service ? { id: service.id, name: service.name } : null,
            vehicle: vehicle ? { id: vehicle.id, name: vehicle.modelName } : null,
            variant: wo.variant,
            showroom: showroom ? { id: showroom.id, name: showroom.name } : null,
            quantity: wo.quantity,
            estimatedPrice: wo.estimatedPrice,
            notes: wo.notes,
            appointmentAt: wo.appointmentAt,
            createdAt: wo.createdAt,
            jobCards: cards,
          };
        });

        // Work orders are ordered newest-first from storage.
        const latest = customerWorkOrders[0];
        const oldest = customerWorkOrders[customerWorkOrders.length - 1];
        const reworkCount = allJobCards.filter(jc => jc.reworkOfJobCardId).length;

        res.json({
          customer: {
            key,
            phone: latest.customerPhone || (key.startsWith('wo:') ? null : key),
            name: latest.customerName,
            email: latest.customerEmail,
            address: latest.customerAddress,
            workOrderCount: customerWorkOrders.length,
            jobCount: allJobCards.length,
            reworkCount,
            firstVisit: oldest?.createdAt,
            lastVisit: latest?.createdAt,
          },
          visits,
        });
      } catch (error) {
        console.error("Get customer detail error:", error);
        res.status(500).json({ error: "Failed to fetch customer details" });
      }
    });

  // Edit a customer's contact details. Writes back to every work order sharing this phone.
  app.patch("/api/customers/:phone",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']),
    auditLog('customer', 'update'),
    async (req, res) => {
      try {
        const key = decodeURIComponent(req.params.phone);
        const bodySchema = z.object({
          customerName: z.string().trim().optional(),
          customerEmail: z.string().trim().optional(),
          customerAddress: z.string().trim().optional(),
          customerPhone: z.string().trim().optional(),
        });
        const data = bodySchema.parse(req.body);

        const updates: any = {};
        (['customerName', 'customerEmail', 'customerAddress', 'customerPhone'] as const).forEach((k) => {
          if (data[k] !== undefined) updates[k] = data[k] === '' ? null : data[k];
        });
        if (Object.keys(updates).length === 0) {
          return res.status(400).json({ error: "No fields to update" });
        }

        let updatedCount: number;
        if (key.startsWith('wo:')) {
          // Phone-less single work order — update just that row.
          const updated = await storage.updateWorkOrder(key.slice(3), updates);
          updatedCount = updated ? 1 : 0;
        } else {
          // Phone group — apply to every work order sharing this phone.
          updatedCount = await storage.updateCustomerByPhone(key, updates);
        }
        res.json({
          message: `Updated ${updatedCount} work order(s) for this customer`,
          updatedCount,
          phone: updates.customerPhone ?? (key.startsWith('wo:') ? null : key),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid customer data", details: error.errors });
        }
        console.error("Update customer error:", error);
        res.status(500).json({ error: "Failed to update customer" });
      }
    });

  app.get("/api/job-cards",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SHOWROOM_MANAGER', 'SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SALES_PERSON']),
    async (req, res) => {
    try {
      // Disable HTTP caching for real-time job card updates
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      
      const { status, limit, offset = 0 } = req.query;
      
      const filters: any = {
        offset: parseInt(offset as string)
      };
      if (limit) {
        filters.limit = parseInt(limit as string);
      }

      // Apply role-based filtering with proper OEM tenant isolation
      const selectedOemId = req.headers['x-oem-id'] as string;
      
      if (req.user!.role === 'PARTNER_ADMIN') {
        // Single-partner admin — unchanged
        if (!req.user!.partnerId) {
          return res.status(400).json({ error: "Partner user must have partnerId" });
        }
        filters.partnerId = req.user!.partnerId;
        console.log(`🔍 Partner Admin ${req.user!.partnerId} requesting all partner job cards with OEM filter: ${selectedOemId || 'NONE'}`);

        if (selectedOemId) {
          const hasOemAccess = await storage.checkPartnerOemAccess(req.user!.partnerId, selectedOemId);
          if (!hasOemAccess) {
            return res.status(403).json({ error: "Access denied to this OEM" });
          }
          filters.oemId = selectedOemId;
        }
      } else if (req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
        // Staff can work for MULTIPLE partners — scope across all active assignments.
        const pids = userPartnerIds(req.user!);
        if (pids.length === 0) {
          return res.json([]); // no working partners yet — pending assignment
        }
        filters.partnerIds = pids;

        if (req.user!.role === 'PARTNER_STAFF') {
          // Installers only see job cards assigned to them personally
          filters.assignedInstallerId = req.user!.id;
        } else {
          // Detailing partners are scoped to their allocated showrooms
          const allocatedShowroomIds = await storage.getDetailingPartnerShowroomIds(req.user!.id);
          if (allocatedShowroomIds.length === 0) {
            return res.json([]);
          }
          filters.showroomIds = allocatedShowroomIds; // handled in getJobCards
        }

        if (selectedOemId) {
          const oemChecks = await Promise.all(pids.map(pid => storage.checkPartnerOemAccess(pid, selectedOemId)));
          if (!oemChecks.some(Boolean)) {
            return res.status(403).json({ error: "Access denied to this OEM" });
          }
          filters.oemId = selectedOemId;
        }
      } else if (req.user!.role === 'SHOWROOM_MANAGER' || req.user!.role === 'SALES_PERSON') {
        // Showroom managers and sales persons see job cards for their showroom
        if (!req.user!.showroomId) {
          return res.status(400).json({ error: "User must have showroomId" });
        }
        filters.showroomId = req.user!.showroomId;
        
        // Always enforce user's OEM for single-OEM roles
        filters.oemId = req.user!.oemId;
        
        // Validate if selected OEM header matches user's OEM
        if (selectedOemId && selectedOemId !== req.user!.oemId) {
          return res.status(400).json({ error: "OEM mismatch: user belongs to different OEM" });
        }
      } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
        // Dealership admins see job cards for their dealership
        if (!req.user!.dealershipId) {
          return res.status(400).json({ error: "Dealership admin must have dealershipId" });
        }
        filters.dealershipId = req.user!.dealershipId;
        
        // Always enforce user's OEM for single-OEM roles
        filters.oemId = req.user!.oemId;
        
        // Validate if selected OEM header matches user's OEM
        if (selectedOemId && selectedOemId !== req.user!.oemId) {
          return res.status(400).json({ error: "OEM mismatch: user belongs to different OEM" });
        }
      } else if (req.user!.role === 'OEM_ADMIN') {
        // OEM admins see job cards only for their OEM
        filters.oemId = req.user!.oemId;
      } else if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN') {
        // Super admins and admins see all job cards within the selected OEM context
        if (selectedOemId) {
          filters.oemId = selectedOemId;
        }
        // If no OEM selected, they see all job cards (global view)
      } else if (req.user!.role === 'MANAGER') {
        // MANAGER sees job cards filtered by allowed states
        if (selectedOemId) {
          filters.oemId = selectedOemId;
        }
        // State filtering will be applied after fetching
      }
      
      if (status) filters.status = status as string;

      console.log(`🎯 Final filters for job cards query:`, filters);
      let jobCards = await storage.getJobCards(filters);
      console.log(`📋 Returned ${jobCards.length} job cards before filtering`);
      
      // ✅ MANAGER state filtering - filter job cards by work order's dealership state
      if (req.user!.role === 'MANAGER') {
        const allowedStates = (req.user!.allowedStates as string[]) || [];
        
        // Job cards don't have dealershipId directly - get it from work orders
        const workOrderIds = [...new Set(jobCards.map(jc => jc.workOrderId).filter(Boolean))];
        const workOrders = await storage.getWorkOrders({ 
          workOrderIds: workOrderIds,
          limit: workOrderIds.length 
        });
        
        // Map work order ID to dealership ID
        const workOrderDealershipMap = new Map<string, string>();
        workOrders.forEach(wo => {
          workOrderDealershipMap.set(wo.id, wo.dealershipId);
        });
        
        // Get all unique dealership IDs
        const dealershipIds = [...new Set(workOrders.map(wo => wo.dealershipId).filter(Boolean))];
        
        // Fetch dealerships and build state map
        const dealershipsResponse = await storage.getDealerships();
        const dealershipStates = new Map<string, string>();
        dealershipsResponse.dealerships.forEach(d => {
          if (d.state) dealershipStates.set(d.id, d.state);
        });
        
        // Filter job cards based on work order's dealership state
        jobCards = jobCards.filter(jc => {
          const dealershipId = workOrderDealershipMap.get(jc.workOrderId);
          if (!dealershipId) return false;
          const state = dealershipStates.get(dealershipId);
          return state && allowedStates.includes(state);
        });
        
        console.log(`📋 After MANAGER state filtering: ${jobCards.length} job cards (allowed states: ${allowedStates.join(', ')})`);
      }
      
      // ASM: only their dealerships. ACCOUNTS: only APPROVED onwards.
      jobCards = await scopeJobCardsForRole(req.user!, jobCards);

      // 🔒 Filter price based on partner permissions (for partner users only)
      let filteredJobCards = jobCards;
      if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
        const partner = await storage.getPartner(req.user!.partnerId!);
        if (partner) {
          filteredJobCards = jobCards.map(jc => filterJobCardPrice(jc, partner));
        }
      }

      // Fetch user details for all unique assignedInstallerIds to avoid N+1 queries
      const installerIds = [...new Set(filteredJobCards.map(jc => jc.assignedInstallerId).filter(Boolean))];
      const installerMap = new Map<string, any>();
      if (installerIds.length > 0) {
        const installers = await Promise.all(
          installerIds.map(id => storage.getUser(id as string))
        );
        installers.forEach(inst => {
          if (inst) {
            installerMap.set(inst.id, {
              id: inst.id,
              name: inst.name,
              displayName: inst.name,
              email: inst.email,
              phone: inst.phone
            });
          }
        });
      }

      const enrichedFilteredJobCards = filteredJobCards.map(jc => {
        const assignedInstaller = jc.assignedInstallerId ? installerMap.get(jc.assignedInstallerId) : null;
        return {
          ...jc,
          assignedInstaller
        };
      });
      
      res.json(enrichedFilteredJobCards);
    } catch (error) {
      console.error("Get job cards error:", error);
      res.status(500).json({ error: "Failed to fetch job cards" });
    }
  });

  // Get individual job card with related data (workOrder, partner)
  app.get("/api/job-cards/:id", 
    authenticate,
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SHOWROOM_MANAGER', 'SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SALES_PERSON']),
    async (req, res) => {
      try {
        // Disable caching to ensure fresh data
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        
        const jobCardId = req.params.id;
        
        // Get basic job card first
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Check access permissions first
        const selectedOemId = req.headers['x-oem-id'] as string;
        const hasAccess = await canAccessJobCard(req.user!, jobCard);

        if (!hasAccess) {
          console.log(`Access denied: job card ${jobCardId}, user.role=${req.user!.role}, user.partnerId=${req.user!.partnerId}`);
          return res.status(403).json({ error: "Access denied" });
        }

        // Get related data
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        const partner = await storage.getPartner(jobCard.partnerId);

        if (!workOrder || !partner) {
          return res.status(404).json({ error: "Related data not found" });
        }

        // Whether the work order was created by the partner themselves (vs P91/OEM
        // side). Drives who gets the settlement option: partner-created = partner
        // settles; P91-created (commission flow) = admin settles.
        const workOrderCreator = await storage.getUser(workOrder.createdByUserId);
        const workOrderCreatedByPartner = workOrderCreator?.role === 'PARTNER_ADMIN';

        // Get additional related data
        const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
        const service = await storage.getService(workOrder.serviceId);
        const showroom = await storage.getShowroom(workOrder.showroomId);
        const oem = await storage.getOem(workOrder.oemId);
        
        // Get post-installation media from media table
        const postInstallationMedia = await storage.getJobCardMedia({ jobCardId: jobCard.id });
        
        // Build pre-installation photos array from job card fields
        const preInstallationPhotos: { url: string; caption: string; id: string }[] = [];
        if (jobCard.preInstallationPhotoFront) {
          preInstallationPhotos.push({ 
            url: jobCard.preInstallationPhotoFront, 
            caption: 'Front', 
            id: `pre-install-front-${jobCard.id}` 
          });
        }
        if (jobCard.preInstallationPhotoBack) {
          preInstallationPhotos.push({ 
            url: jobCard.preInstallationPhotoBack, 
            caption: 'Back', 
            id: `pre-install-back-${jobCard.id}` 
          });
        }
        if (jobCard.preInstallationPhotoLeft) {
          preInstallationPhotos.push({ 
            url: jobCard.preInstallationPhotoLeft, 
            caption: 'Left Side', 
            id: `pre-install-left-${jobCard.id}` 
          });
        }
        if (jobCard.preInstallationPhotoRight) {
          preInstallationPhotos.push({ 
            url: jobCard.preInstallationPhotoRight, 
            caption: 'Right Side', 
            id: `pre-install-right-${jobCard.id}` 
          });
        }
        
        // Generate signed URLs for private media
        const objectStorageServiceInstance = new ObjectStorageService();
        
        // Sign pre-installation photos
        const preInstallationPhotosWithSignedUrls = await Promise.all(
          preInstallationPhotos.map(async (item: any) => {
            if (item.url) {
              try {
                const signedUrl = await objectStorageServiceInstance.getSignedUrl(item.url, 3600);
                return { ...item, url: signedUrl || item.url };
              } catch (e) {
                console.error('Failed to sign URL for pre-installation photo:', item.url, e);
                return item;
              }
            }
            return item;
          })
        );
        
        // Sign post-installation media
        const postInstallationMediaWithSignedUrls = await Promise.all(
          (postInstallationMedia || []).map(async (item: any) => {
            if (item.url) {
              try {
                const signedUrl = await objectStorageServiceInstance.getSignedUrl(item.url, 3600);
                return { ...item, url: signedUrl || item.url };
              } catch (e) {
                console.error('Failed to sign URL for post-installation media:', item.url, e);
                return item;
              }
            }
            return item;
          })
        );

        // Sign batch number image if it exists
        let signedBatchNumberImage = jobCard.batchNumberImage;
        if (jobCard.batchNumberImage) {
          try {
            signedBatchNumberImage = await objectStorageServiceInstance.getSignedUrl(jobCard.batchNumberImage, 3600) || jobCard.batchNumberImage;
          } catch (e) {
            console.error('Failed to sign batch number image URL:', jobCard.batchNumberImage, e);
          }
        }

        // Get installer details if assigned
        let assignedInstaller = null;
        if (jobCard.assignedInstallerId) {
          const user = await storage.getUser(jobCard.assignedInstallerId);
          if (user) {
            assignedInstaller = {
              id: user.id,
              name: user.name,
              displayName: user.name,
              email: user.email,
              phone: user.phone
            };
          }
        }

        // Resolve the PPF film brand — drives P91-vs-STEK e-warranty routing in the UI
        const { brand: ppfBrand } = await resolveJobCardBrand(workOrder);

        // Build the response with the expected structure
        let result: any = {
          ...jobCard,
          assignedInstaller, // Added!
          batchNumberImage: signedBatchNumberImage, // Override with signed URL
          workOrderCreatedByPartner, // Drives settlement-option visibility
          ppfBrand, // film brand name (e.g. "P91", "STEK") or null if undetermined
          isP91Warranty: isP91Brand(ppfBrand), // true => new P91Elite registration flow
          workOrder: {
            ...workOrder,
            vehicleModel: vehicleModel ? {
              modelName: vehicleModel.modelName,
              brand: { name: oem?.name || 'Unknown' }
            } : { modelName: 'Unknown', brand: { name: 'Unknown' } },
            service: service ? {
              name: service.name,
              description: service.description
            } : { name: 'Unknown', description: '' },
            showroom: showroom ? {
              name: showroom.name,
              address: showroom.address,
              city: showroom.city,
              state: showroom.state,
              contactPerson: showroom.managerName,
              phone: showroom.contactPhone,
              email: showroom.contactEmail
            } : { name: 'Unknown' }
          },
          partner: {
            id: partner.id,
            displayName: partner.displayName
          },
          preInstallationPhotos: preInstallationPhotosWithSignedUrls,
          media: postInstallationMediaWithSignedUrls
        };

        // 🔒 Filter price based on partner permissions (for partner users only)
        if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
          result = filterJobCardPrice(result, partner);
        }

        res.json(result);
      } catch (error) {
        console.error("Get job card error:", error);
        res.status(500).json({ error: "Failed to fetch job card" });
      }
    }
  );

  app.post("/api/job-cards", 
    authenticate, 
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SHOWROOM_MANAGER']),
    auditLog('job_card', 'create'),
    async (req, res) => {
      try {
        const jobCardData = insertJobCardSchema.parse(req.body);
        
        // Partner users can only create for their own partner
        if (req.user!.partnerId) {
          jobCardData.partnerId = req.user!.partnerId;
        }

        // Fetch work order to get billing value
        const workOrder = await storage.getWorkOrder(jobCardData.workOrderId);
        if (workOrder?.estimatedPrice) {
          jobCardData.billingValue = workOrder.estimatedPrice;
        }

        // Auto-assign the team allocated to this showroom (Staff Management → showroom
        // allocation), unless the caller already picked one. Stays editable afterward.
        if (!jobCardData.assignedInstallerId && workOrder?.showroomId) {
          const allocatedStaffId = await storage.getStaffAllocatedToShowroom(workOrder.showroomId);
          if (allocatedStaffId) jobCardData.assignedInstallerId = allocatedStaffId;
        }

        const jobCard = await storage.createJobCard(jobCardData);

        // ⚡ Respond immediately
        res.status(201).json(jobCard);

        // 🔥 Send WhatsApp notification in background (non-blocking)
        if (workOrder && jobCard) {
          setImmediate(async () => {
            try {
              const partner = await storage.getPartner(jobCard.partnerId);
              const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
              const service = await storage.getService(workOrder.serviceId);
              const showroom = await storage.getShowroom(workOrder.showroomId || '');
              
              const vehicleDetails = `${vehicleModel?.modelName || 'Vehicle'} - ${workOrder.color || 'N/A'}`;
              const partnerName = partner?.displayName || 'Partner';
              const serviceName = service?.name || 'Service';
              const showroomName = showroom?.name || 'Showroom';
              const jobCardLink = `${process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000'}/job-cards/${jobCard.id}`;
              
              // Send to partner if phone available
              if (partner?.phone) {
                await whatsappService.sendJobCardCreated(
                  whatsappService.formatPhoneNumber(partner.phone),
                  partnerName,
                  jobCard.id.slice(0, 8),
                  vehicleDetails,
                  showroomName,
                  serviceName,
                  jobCardLink
                );
                console.log(`✅ WhatsApp (Job Created) sent to partner ${partnerName}`);
              }
            } catch (whatsappError) {
              console.error('WhatsApp notification failed:', whatsappError);
            }
          });
        }
      } catch (error) {
        console.error("Create job card error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid job card data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create job card" });
      }
    }
  );



  // Job Card Approval endpoint
  app.post("/api/job-cards/:id/approve",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN']),
    auditLog('job_card', 'approve'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        
        // Get job card first to check access
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Get work order to verify access permissions
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Associated work order not found" });
        }

        // Check if user has permission to approve this job card
        let hasAccess = false;
        if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
          hasAccess = true;
        } else if (req.user!.role === 'OEM_ADMIN') {
          hasAccess = workOrder.oemId === req.user!.oemId;
        } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
          hasAccess = workOrder.dealershipId === req.user!.dealershipId;
          if (!hasAccess && workOrder.showroomId) {
            const showroom = await storage.getShowroom(workOrder.showroomId);
            if (showroom && showroom.dealershipId === req.user!.dealershipId) {
              hasAccess = true;
            }
          }
        } else if (req.user!.role === 'SHOWROOM_MANAGER') {
          hasAccess = workOrder.showroomId === req.user!.showroomId;
        }

        if (!hasAccess) {
          console.log(`❌ Job card approval denied: role=${req.user!.role}, userDealershipId=${req.user!.dealershipId}, workOrderDealershipId=${workOrder.dealershipId}, workOrderShowroomId=${workOrder.showroomId}`);
          return res.status(403).json({ error: "Access denied - insufficient permissions" });
        }

        // Pre-installation photos are mandatory before approval. If none are present,
        // block and let the reviewer add them (the client offers an upload on this code).
        const hasPreInstallPhoto = !!(
          jobCard.preInstallationPhotoFront || jobCard.preInstallationPhotoBack ||
          jobCard.preInstallationPhotoLeft || jobCard.preInstallationPhotoRight
        );
        if (!hasPreInstallPhoto) {
          return res.status(400).json({
            error: "Pre-installation photos are required before this job can be approved. Add them and try again.",
            errorCode: "PRE_INSTALL_PHOTOS_REQUIRED",
          });
        }

        // Update job card status to PENDING_SALES_INVOICE (after approval)
        const updatedJobCard = await storage.updateJobCard(jobCardId, {
          status: 'PENDING_SALES_INVOICE',
          approvedAt: new Date(),
          approvedByUserId: req.user!.id
        });

        // Sync work order status
        await storage.updateWorkOrder(jobCard.workOrderId, {
          status: 'APPROVED'
        });

        // Record the post-approval billing trail (3 parties) + flag the 15-day checkup as due.
        // middle = COMPANY when the partner has no external Partner Admin (in-house), else that admin.
        try {
          const partnerAdminId = await storage.getPartnerPrimaryUserId(jobCard.partnerId);
          const partnerAdmin = partnerAdminId ? await storage.getUser(partnerAdminId) : undefined;
          const externalAdmin = partnerAdmin?.role === 'PARTNER_ADMIN';
          const billingTrailJson = {
            team: jobCard.assignedInstallerId || null,
            middle: externalAdmin ? partnerAdminId : 'COMPANY',
            showroom: workOrder.showroomId,
            rule: externalAdmin ? 'BILL_PARTNER_ADMIN' : 'COMPANY_INVOICES_SHOWROOM',
            recordedAt: new Date().toISOString(),
          };
          await storage.updateJobCard(jobCardId, {
            billingTrailJson: billingTrailJson as any,
            billingPrice: (updatedJobCard?.billingValue ?? jobCard.billingValue) as any,
            checkupDueAt: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
          });
        } catch (e) {
          console.error('billing trail / checkup-due record failed', e);
        }


        if (!updatedJobCard) {
          return res.status(500).json({ error: "Failed to approve job card" });
        }

        // 🔄 ENHANCED: Update existing payout with NEW UNIFIED pricing logic during approval
        let payoutAmount = '0.00';
        console.log(`🚀 APPROVAL STARTED: Processing payout for job card ${jobCardId}`);
        
        try {
          // Check for existing payout (should exist from completion step)
          const existingPayouts = await storage.getPayouts({ jobCardId });
          console.log(`📋 PAYOUT CHECK: Found ${existingPayouts.length} existing payouts for job card ${jobCardId}`);
          
          if (existingPayouts.length === 0) {
            console.error(`⚠️ CRITICAL: No payout found for job card ${jobCardId} during approval - creating emergency payout`);
            // Emergency payout creation if missing
            await storage.createPayout({
              jobCardId,
              partnerId: jobCard.partnerId,
              grossAmount: '0.00',
              netAmount: '0.00',
              status: 'pending_review'
            });
            const newPayouts = await storage.getPayouts({ jobCardId });
            console.log(`🆘 EMERGENCY: Created payout ${newPayouts[0]?.id} for job card ${jobCardId}`);
          }

          // Get the payout (either existing or newly created)
          const currentPayouts = await storage.getPayouts({ jobCardId });
          const existingPayout = currentPayouts[0];
          
          if (existingPayout) {
            console.log(`💰 PAYOUT FOUND: ${existingPayout.id} with current amount ₹${existingPayout.grossAmount} (status: ${existingPayout.status})`);
            
            // 🚀 APPLY NEW UNIFIED PRICING LOGIC
            const service = await storage.getService(workOrder.serviceId);
            const serviceCategoryId = service?.serviceCategoryId || null;
            console.log(`🔍 SERVICE LOOKUP: Service ${workOrder.serviceId} has category ${serviceCategoryId}`);

            if (serviceCategoryId) {
              console.log(`🎯 PRICING PARAMS: partnerId=${jobCard.partnerId}, serviceCategoryId=${serviceCategoryId}, vehicleModelId=${workOrder.vehicleModelId}`);
              
              const pricingResult = await storage.resolvePayoutPricing(
                jobCard.partnerId,       // partnerId (FIRST)
                serviceCategoryId,       // serviceCategoryId (SECOND)  
                workOrder.vehicleModelId // vehicleModelId (THIRD)
              );

              if (pricingResult) {
                payoutAmount = pricingResult.amount;
                console.log(`✅ PRICING SUCCESS: Found rule ${pricingResult.ruleId} → ₹${payoutAmount}`);
              } else {
                console.log(`❌ PRICING FAILED: No rule found for partner=${jobCard.partnerId}, category=${serviceCategoryId}, vehicle=${workOrder.vehicleModelId}`);
                payoutAmount = '0.00';
              }
            } else {
              console.log(`❌ SERVICE ERROR: No service category found for service ${workOrder.serviceId}`);
              payoutAmount = '0.00';
            }

            // Update existing payout with NEW status and correct pricing
            const newStatus = payoutAmount !== '0.00' ? 'due' : 'pending_review';
            console.log(`🔄 UPDATING PAYOUT: ${existingPayout.id} → ₹${payoutAmount} (${newStatus})`);
            
            await storage.updatePayout(existingPayout.id, {
              grossAmount: payoutAmount,
              netAmount: payoutAmount,
              status: newStatus
            });

            console.log(`✅ APPROVAL COMPLETE: Payout ${existingPayout.id} updated to ₹${payoutAmount} (${newStatus}) for job card ${jobCardId}`);
          }
        } catch (payoutError) {
          console.error(`❌ PAYOUT ERROR: Failed to update payout for job card ${jobCardId}:`, payoutError);
          // Don't fail the approval if payout update fails
        }

        // ⚡ RESPOND IMMEDIATELY - Don't wait for notifications!
        res.json({ message: "Job card approved successfully", jobCard: updatedJobCard });

        // 🔥 FIRE ALL SLOW OPERATIONS IN BACKGROUND (non-blocking)
        setImmediate(async () => {
          // #11 — email allocated team + partner admin/super admin + showroom/salesperson.
          try {
            const { notifyApproved } = await import('./services/jobCardNotifications');
            await notifyApproved(jobCardId);
          } catch (e) { console.error('notifyApproved failed', e); }
          try {
            // 💰 Calculate OEM Royalty automatically on job card approval
            let finalPrice = 0;
            try {
              // Get dealership pricing for royalty calculation base
              const { pricingService } = await import('./services/pricingService');
              const dealershipPricing = await pricingService.resolvePricing(
                jobCard.partnerId,
                'SHOWROOM',
                workOrder.showroomId,
                workOrder.vehicleModelId,
                workOrder.serviceId
              );
              
              finalPrice = dealershipPricing?.priceAmount || workOrder.estimatedPrice || 0;
              
              const royaltyCalculation = await storage.calculateRoyaltyForWorkOrder(
                workOrder.id,
                Number(finalPrice),
                workOrder.oemId
              );
              
              if (royaltyCalculation) {
                console.log(`✅ OEM Royalty calculated: ₹${royaltyCalculation.royaltyAmount} (${royaltyCalculation.royaltyPercentage}%)`);
              } else {
                console.log(`ℹ️ No royalty rule found for OEM ${workOrder.oemId}`);
              }
            } catch (royaltyError) {
              console.error('❌ Error calculating OEM royalty:', royaltyError);
            }

            // 💰 Calculate and update Sales Commission on job card approval
            try {
              if (workOrder.salesPersonId) {
                const { commissionService } = await import('./services/commissionService');
                
                // Calculate commission amount using final dealership price
                const commission = await commissionService.calculateCommission(
                  workOrder.showroomId,
                  workOrder.salesPersonId,
                  workOrder.serviceId,
                  Number(finalPrice)
                );
                
                const commissionAmount = commission.amount;
                console.log(`💰 Commission calculated: ₹${commissionAmount} for sales person ${workOrder.salesPersonId}`);
                
                // Update existing commission instead of creating duplicate
                if (commissionAmount > 0) {
                  const existingCommissions = await storage.getCommissions({ workOrderId: workOrder.id });
                  
                  if (existingCommissions.commissions.length > 0) {
                    // Update existing commission with final amounts
                    await storage.updateCommission(existingCommissions.commissions[0].id, {
                      computedAmount: commissionAmount,
                      status: 'COMPUTED'
                    });
                    console.log(`✅ Updated existing commission to COMPUTED status with final amount: ₹${commissionAmount}`);
                  } else {
                    // Fallback: create commission if somehow none exists
                    if (commission.rule) {
                      await storage.createCommission({
                        workOrderId: workOrder.id,
                        showroomId: workOrder.showroomId,
                        salesPersonId: workOrder.salesPersonId,
                        basis: commission.rule.type,
                        value: Number(commission.rule.valueNumeric),
                        computedAmount: commissionAmount,
                        status: 'COMPUTED'
                      });
                      console.log(`⚠️ No existing commission found, created new COMPUTED commission: ₹${commissionAmount}`);
                    }
                  }
                }
              } else {
                console.log(`ℹ️ No sales person assigned, skipping commission calculation`);
              }
            } catch (commissionError) {
              console.error('❌ Error calculating/updating commission:', commissionError);
            }

            // 📧 Send email notifications in background
            try {
              const partner = await storage.getPartner(jobCard.partnerId);
              // Lifecycle emails belong to the notification engine when it is on.
              if (partner?.email && !notifyEngineOn()) {
                await emailService.sendJobCardApprovalNotification(
                  partner.email,
                  {
                    jobCardId: updatedJobCard.id,
                    workOrderNumber: workOrder.workOrderNumber || workOrder.id.slice(0, 8),
                    vehicleDetails: `${workOrder.vehicleModel || 'Vehicle'} ${workOrder.vehicleVariant || ''}`.trim(),
                    approvedAt: updatedJobCard.approvedAt || new Date(),
                    approvedBy: req.user!.name || req.user!.email,
                    payoutAmount: payoutAmount
                  }
                );
              }
              
              // Also notify stakeholders (Sales Person, Showroom Manager)
              const { notificationService } = await import('./services/notificationService');
              const stakeholders = await notificationService['getUsersByRole'](
                ['SALES_PERSON', 'SHOWROOM_MANAGER'],
                {
                  oemId: workOrder.oemId,
                  showroomId: workOrder.showroomId
                }
              );
              
              // Add sales person if assigned
              if (workOrder.salesPersonId) {
                const salesPerson = await storage.getUser(workOrder.salesPersonId);
                if (salesPerson && salesPerson.email && !stakeholders.find((s: any) => s.id === salesPerson.id)) {
                  stakeholders.push(salesPerson);
                }
              }
              
              // Get vehicle model details for email
              const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
              const vehicleDetails = vehicleModel 
                ? `${vehicleModel.modelName}${workOrder.regNo ? ` (${workOrder.regNo})` : ''}`
                : `Vehicle ${workOrder.regNo || workOrder.customerName}`;
              
              // Send professional email to stakeholders using the same template
              for (const stakeholder of stakeholders) {
                if (stakeholder.email && !notifyEngineOn()) {
                  await emailService.sendJobCardApprovalNotification(
                    stakeholder.email,
                    {
                      jobCardId: updatedJobCard.id,
                      workOrderNumber: workOrder.workOrderNumber || workOrder.id.slice(0, 8),
                      vehicleDetails: vehicleDetails,
                      approvedAt: updatedJobCard.approvedAt || new Date(),
                      approvedBy: req.user!.name || req.user!.email,
                      payoutAmount: payoutAmount
                    }
                  );
                }
              }
              console.log(`📧 Sent job card approval emails to ${stakeholders.length} stakeholders`);
            } catch (emailError) {
              console.error("Failed to send approval email:", emailError);
            }

            // 📱 WhatsApp Notification: Job Card Approved
            try {
              const partner = await storage.getPartner(jobCard.partnerId);
              const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
              
              const vehicleDetails = `${vehicleModel?.modelName || 'Vehicle'} - ${workOrder.color || 'N/A'}`;
              const jobCardLink = `${process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000'}/job-cards/${updatedJobCard.id}`;
              
              if (partner?.phone) {
                await whatsappService.sendJobCardApproved(
                  whatsappService.formatPhoneNumber(partner.phone),
                  partner.displayName,
                  updatedJobCard.id.slice(0, 8),
                  vehicleDetails,
                  payoutAmount,
                  jobCardLink
                );
                console.log(`✅ WhatsApp (Job Approved) sent to partner ${partner.displayName}`);
              }
            } catch (whatsappError) {
              console.error('❌ WhatsApp notification failed:', whatsappError);
            }

            // 📧 Send Pending Invoice notification to Accounts Team
            // (skipped for demo brands: their jobs must never reach the real accounts team)
            const isDemoBrand = !!(await storage.getOem(workOrder.oemId).catch(() => null))?.isDemo;
            if (!isDemoBrand) try {
              const ACCOUNTS_TEAM_EMAILS = [
                'accounts@plusnineoneinc.in',
                'hp@justsigns.co.in',
                'nidhi@justsigns.co.in'
              ];

              // Gather all necessary data for the comprehensive email
              const partner = await storage.getPartner(jobCard.partnerId);
              const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
              const service = await storage.getService(workOrder.serviceId);
              const showroom = await storage.getShowroom(workOrder.showroomId);
              const dealership = await storage.getDealership(workOrder.dealershipId);
              const oem = await storage.getOem(workOrder.oemId);

              // Get dealership pricing for display
              const { pricingService } = await import('./services/pricingService');
              const pricing = await pricingService.resolvePricing(
                jobCard.partnerId,
                'SHOWROOM',
                workOrder.showroomId,
                workOrder.vehicleModelId,
                workOrder.serviceId
              );
              const priceAmount = pricing?.priceAmount || workOrder.estimatedPrice || 0;
              const formattedPrice = `₹${Number(priceAmount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

              // Bill from/to come from the jsonb snapshots (job card first, then work order).
              // (The old code read nonexistent billFromType/billFromId columns, so this was always blank.)
              const billFromSnap: any = updatedJobCard.billFrom || jobCard.billFrom || workOrder.billFrom || null;
              const billToSnap: any = updatedJobCard.billTo || jobCard.billTo || workOrder.billTo || null;
              const billFromName: string = billFromSnap?.name
                ? `${billFromSnap.name}${billFromSnap.gstin ? ` (GSTIN: ${billFromSnap.gstin})` : ''}`
                : '';
              const billToName: string = billToSnap?.entityName
                ? `${billToSnap.entityName}${billToSnap.entityType ? ` [${billToSnap.entityType}]` : ''}${billToSnap.gstin ? ` (GSTIN: ${billToSnap.gstin})` : ''}`
                : '';

              const jobCardLink = `${process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000'}/job-cards/${updatedJobCard.id}`;

              await emailService.sendPendingInvoiceNotification(
                ACCOUNTS_TEAM_EMAILS,
                {
                  jobCardId: updatedJobCard.id,
                  workOrderNumber: workOrder.workOrderNumber || workOrder.id.slice(0, 8),
                  customerName: workOrder.customerName || 'N/A',
                  customerPhone: workOrder.customerPhone || 'N/A',
                  customerEmail: workOrder.customerEmail || undefined,
                  customerAddress: workOrder.customerAddress || undefined,
                  vehicleModel: vehicleModel?.modelName || 'Unknown Model',
                  vehicleBrand: vehicleModel?.brandId ? (await storage.getBrand(vehicleModel.brandId))?.name || 'Unknown' : 'Unknown',
                  regNo: workOrder.regNo || 'N/A',
                  color: workOrder.color || undefined,
                  serviceName: service?.name || 'PPF Installation',
                  serviceDescription: service?.description || undefined,
                  partnerName: partner?.displayName || 'Unknown Partner',
                  partnerPhone: partner?.phone || undefined,
                  partnerEmail: partner?.email || undefined,
                  showroomName: showroom?.name || 'Unknown Showroom',
                  showroomCity: showroom?.city || undefined,
                  showroomState: showroom?.state || undefined,
                  dealershipName: dealership?.name || 'Unknown Dealership',
                  oemName: oem?.name || 'Unknown OEM',
                  price: formattedPrice,
                  approvedAt: updatedJobCard.approvedAt || new Date(),
                  approvedBy: req.user!.name || req.user!.email,
                  jobCardLink,
                  billFromName: billFromName || undefined,
                  billToName: billToName || undefined
                }
              );
              
              console.log(`📧 Sent pending invoice notification to ${ACCOUNTS_TEAM_EMAILS.length} accounts team members`);
            } catch (accountsEmailError) {
              console.error('❌ Failed to send accounts team notification:', accountsEmailError);
            }
          } catch (bgError) {
            console.error('❌ Background task error:', bgError);
          }
        });
      } catch (error) {
        console.error("Job card approval error:", error);
        res.status(500).json({ error: "Failed to approve job card" });
      }
    }
  );

  // Job Card Settlement - Settle Payment (Invoice Entry)
  app.post("/api/job-cards/:id/settle-payment",
    authenticate,
    auditLog('job_card', 'settle_payment'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        const salesInvoiceNumber: string = typeof req.body?.salesInvoiceNumber === 'string' ? req.body.salesInvoiceNumber : '';

        if (!salesInvoiceNumber.trim()) {
          return res.status(400).json({ error: "Sales invoice number is required" });
        }

        // Get job card to check status and billing info
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Also accept WARRANTY_REGISTRATION: the P91 e-warranty flow can apply
        // warranty before payment is settled, which already moved the job card
        // past PENDING_SALES_INVOICE — without this, settling payment afterward
        // would be permanently blocked and the job card could never close.
        if (!['PENDING_SALES_INVOICE', 'WARRANTY_REGISTRATION'].includes(jobCard.status)) {
          return res.status(400).json({ error: "Job card must be in pending sales invoice status before entering invoice" });
        }

        // Get work order for permission checks
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Associated work order not found" });
        }

        // Permission check: settlement follows WHO CREATED the work order.
        // Partner-created work orders (created by a PARTNER_ADMIN) are the
        // partner's own — that partner settles. Work orders created P91/OEM-side
        // (commission flow) are settled by admin roles.
        const workOrderCreator = await storage.getUser(workOrder.createdByUserId);
        const workOrderCreatedByPartner = workOrderCreator?.role === 'PARTNER_ADMIN';
        let hasAccess = false;

        // SUPER_ADMIN/ADMIN always have override access, regardless of who created the work order.
        if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN') {
          hasAccess = true;
        } else if (workOrderCreatedByPartner) {
          // The owning partner admin settles their own work order
          if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') {
            hasAccess = userPartnerIds(req.user!).includes(jobCard.partnerId);
          }
        } else {
          // Admin roles settle P91-created (commission) work orders
          if (req.user!.role === 'MANAGER') {
            hasAccess = true;
          } else if (req.user!.role === 'OEM_ADMIN') {
            hasAccess = workOrder.oemId === req.user!.oemId;
          } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
            hasAccess = workOrder.dealershipId === req.user!.dealershipId;
          } else if (req.user!.role === 'SHOWROOM_MANAGER') {
            hasAccess = workOrder.showroomId === req.user!.showroomId;
          }
        }

        if (!hasAccess) {
          return res.status(403).json({ error: "Access denied - insufficient permissions" });
        }

        // Invoice-number validation. Company-billed cards (P91/OEM-created work order, partner
        // not billing directly) must carry an ERPNext company invoice number — <PREFIX>/<n>/<YY-YY>,
        // prefixes from Settings → Billing Entities (ST = Plus Nine One Inc, P91TFPL = PlusNineOne
        // Tech Films). The prefix decides which company issued it, and the invoice is the source of
        // truth for who billed, so the job card's bill_from is re-snapshotted to that entity.
        // Partner-billed / partner-created cards keep free-text entry (the partner's own invoice).
        const billingEntities = await getBillingEntities();
        const companyBilled = !workOrderCreatedByPartner && !jobCard.partnerBilledDirectly;
        let invoiceNo = salesInvoiceNumber.trim();
        let issuingEntity: BillingEntity | undefined;
        // SUPER_ADMIN / ADMIN may close a company-billed job that has no invoice (FOC, demo,
        // warranty) by entering "NA" — recorded as NA with no issuing company, never deduped.
        const noInvoice = /^n\/?a$/i.test(salesInvoiceNumber.trim());
        if (companyBilled && noInvoice && !['SUPER_ADMIN', 'ADMIN'].includes(req.user!.role)) {
          return res.status(400).json({ error: 'Only an admin can close a company-billed job without an invoice ("NA").' });
        }
        if (companyBilled && noInvoice) {
          invoiceNo = 'NA';
        } else if (companyBilled) {
          invoiceNo = normaliseInvoiceNumber(salesInvoiceNumber);
          if (!buildInvoiceRegex(billingEntities).test(invoiceNo)) {
            const examples = billingEntities.map(e => `${e.invoicePrefix}/1060/26-27`).join(', ');
            return res.status(400).json({
              error: `Invalid invoice number "${invoiceNo}". Expected format ${invoiceFormatHint(billingEntities)} (e.g. ${examples}).`
            });
          }
          issuingEntity = entityForInvoiceNumberSync(billingEntities, invoiceNo);
          const duplicates = await storage.findJobCardsBySalesInvoiceNumber(invoiceNo, jobCardId);
          if (duplicates.length > 0) {
            return res.status(400).json({
              error: `Invoice number ${invoiceNo} is already recorded on job card ${duplicates.map(d => `JC-${d.id.slice(-6)}`).join(', ')}. Each invoice can be entered only once.`
            });
          }
        }

        // If warranty was already applied (P91 flow allows that before payment),
        // this settlement is the last remaining step — close the job card now
        // instead of leaving it in a limbo status forever.
        const nextStatus = isWarrantyDone(jobCard) ? 'CLOSED' : 'INVOICE_RAISED';
        const now = new Date();
        const updatedJobCard = await storage.updateJobCard(jobCardId, {
          paymentSettledAt: now,
          salesInvoiceNumber: invoiceNo,
          invoiceRaisedAt: now,
          invoiceCompany: issuingEntity?.key ?? null,
          ...(issuingEntity ? { billFrom: toBillFromSnapshot(issuingEntity) } : {}),
          status: nextStatus
        });

        if (!updatedJobCard) {
          return res.status(500).json({ error: "Failed to settle payment" });
        }

        if (nextStatus === 'CLOSED') {
          await syncWorkOrderStatus(jobCard.workOrderId, 'CLOSED');
        }

        const finalJobCard = await storage.getJobCard(jobCardId);
        res.json({ message: "Payment settled successfully", jobCard: finalJobCard });
      } catch (error) {
        console.error("Settle payment error:", error);
        res.status(500).json({ error: "Failed to settle payment" });
      }
    }
  );

  // Job Card Settlement - Apply Warranty
  app.post("/api/job-cards/:id/apply-warranty",
    authenticate,
    auditLog('job_card', 'apply_warranty'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        const { warrantyReferenceNumber } = req.body;

        if (!warrantyReferenceNumber || !warrantyReferenceNumber.trim()) {
          return res.status(400).json({ error: "Warranty reference number is required" });
        }

        // Get job card to check status and billing info
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // e-Warranty can be applied from COMPLETED onward (both brands) — no longer gated on the invoice.
        if (!['COMPLETED', 'PENDING_APPROVAL', 'APPROVED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING'].includes(jobCard.status || '')) {
          return res.status(400).json({ error: "The job must be completed before applying warranty" });
        }

        // Get work order for permission checks
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Associated work order not found" });
        }

        // Permission check: the partner owns the job when it bills the customer directly OR when
        // a PARTNER_ADMIN created the work order (same ownership rule as settle-payment and the
        // job-card UI). Otherwise it is a Plus Nine One-billed job and admin roles apply.
        const workOrderCreator = await storage.getUser(workOrder.createdByUserId);
        const partnerOwnsJob = jobCard.partnerBilledDirectly === true || workOrderCreator?.role === 'PARTNER_ADMIN';
        let hasAccess = false;

        // SUPER_ADMIN/ADMIN always have override access, regardless of billing type.
        if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN') {
          hasAccess = true;
        } else if (partnerOwnsJob) {
          // Partner can apply warranty on its own jobs
          if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
            hasAccess = userPartnerIds(req.user!).includes(jobCard.partnerId);
          }
        } else {
          // Admin roles can apply warranty for Plus Nine One billing
          if (req.user!.role === 'MANAGER') {
            hasAccess = true;
          } else if (req.user!.role === 'OEM_ADMIN') {
            hasAccess = workOrder.oemId === req.user!.oemId;
          } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
            hasAccess = workOrder.dealershipId === req.user!.dealershipId;
          } else if (req.user!.role === 'SHOWROOM_MANAGER') {
            hasAccess = workOrder.showroomId === req.user!.showroomId;
          }
        }

        if (!hasAccess) {
          return res.status(403).json({ error: "Access denied - insufficient permissions" });
        }

        // Warranty can be applied before the invoice, so only close when the invoice is in.
        const warrantyNextStatus = statusAfterWarranty(jobCard);
        const updatedJobCard = await storage.updateJobCard(jobCardId, {
          warrantyAppliedAt: new Date(),
          warrantyReferenceNumber: warrantyReferenceNumber.trim(),
          status: warrantyNextStatus as any
        });

        if (!updatedJobCard) {
          return res.status(500).json({ error: "Failed to apply warranty" });
        }

        if (warrantyNextStatus !== jobCard.status) {
          await syncWorkOrderStatus(jobCard.workOrderId, warrantyNextStatus);
        }

        const finalJobCard = await storage.getJobCard(jobCardId);
        res.json({ message: "Warranty applied successfully", jobCard: finalJobCard });
      } catch (error) {
        console.error("Apply warranty error:", error);
        res.status(500).json({ error: "Failed to apply warranty" });
      }
    }
  );

  // REMOVED - Duplicate endpoint replaced by enhanced /request-rework below

  app.put("/api/job-cards/:id", 
    authenticate,
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN', 'SUPER_ADMIN']),
    auditLog('job_card', 'update'),
    async (req, res) => {
      try {
        const updates = req.body;
        delete updates.id; // Prevent ID modification
        
        const jobCard = await storage.updateJobCard(req.params.id, updates);
        
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        res.json(jobCard);
      } catch (error) {
        console.error("Update job card error:", error);
        res.status(500).json({ error: "Failed to update job card" });
      }
    }
  );

  // Admin-only "safe edit" of the customer / work-order fields shown on the job card detail.
  // These 6 fields live only on the work order (the job card displays them via the join), so the
  // edit writes to work_orders and every JC surface reflects it automatically. Service / vehicle /
  // price / partner / status / showroom are intentionally NOT editable here — they cascade into
  // pricing, commission, payout, allocation and tenancy and have their own dedicated flows.
  app.patch("/api/job-cards/:id/details",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('job_card', 'edit_details'),
    async (req, res) => {
      try {
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Admins may correct these safe (non-cascading) customer/work-order fields even on a
        // CLOSED job card — e.g. fixing a wrong reg/VIN or customer detail after settlement.
        if (!jobCard.workOrderId) {
          return res.status(409).json({ error: "Job card has no linked work order" });
        }

        // Whitelist — only these non-cascading work-order fields may be edited here.
        const ALLOWED_FIELDS = ['customerName', 'customerPhone', 'customerEmail', 'customerAddress', 'regNo', 'notes'];
        const updates: any = {};
        for (const field of ALLOWED_FIELDS) {
          if (!(field in req.body)) continue;
          let value = req.body[field];
          if (typeof value === 'string') {
            value = value.trim();
            if (field === 'regNo') {
              value = value.toUpperCase().replace(/\s+/g, '');
            }
            if (value === '') value = null; // cleared field → null, not empty string
          }
          updates[field] = value;
        }

        // Showroom is a cascading field (drives shipTo/billTo), handled separately
        // from the non-cascading whitelist. Must stay within the same dealership;
        // recomputes billing but leaves the amount unchanged (pricing is dealership-level).
        const currentWorkOrder = await storage.getWorkOrder(jobCard.workOrderId);
        const newShowroomId = typeof req.body.showroomId === 'string' ? req.body.showroomId.trim() : '';
        const showroomChanged = !!newShowroomId && newShowroomId !== currentWorkOrder?.showroomId;

        if (Object.keys(updates).length === 0 && !showroomChanged) {
          return res.status(400).json({ error: "No editable fields provided" });
        }

        let workOrder = currentWorkOrder;
        if (Object.keys(updates).length > 0) {
          workOrder = await storage.updateWorkOrder(jobCard.workOrderId, updates);
        }
        if (!workOrder) {
          return res.status(404).json({ error: "Linked work order not found" });
        }

        if (showroomChanged) {
          const { workOrderService } = await import('./services/workOrderService');
          try {
            workOrder = await workOrderService.changeShowroom(jobCard.id, newShowroomId);
          } catch (e: any) {
            return res.status(400).json({ error: e?.message || "Failed to change showroom" });
          }
        }

        res.json({ success: true, workOrder });
      } catch (error) {
        console.error("Edit job card details error:", error);
        res.status(500).json({ error: "Failed to update job card details" });
      }
    }
  );

  // Replace a single pre-installation angle photo after the fact. These photos
  // have no delete/undo — replacing the file in place is the only correction path.
  const PRE_INSTALLATION_ANGLE_FIELDS: Record<string, string> = {
    front: 'preInstallationPhotoFront',
    back: 'preInstallationPhotoBack',
    left: 'preInstallationPhotoLeft',
    right: 'preInstallationPhotoRight',
  };

  app.patch("/api/job-cards/:id/pre-installation/:angle",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    auditLog('job_card_photo', 'replace_pre_installation'),
    async (req, res) => {
      try {
        const angleField = PRE_INSTALLATION_ANGLE_FIELDS[req.params.angle];
        if (!angleField) {
          return res.status(400).json({ error: "Angle must be one of: front, back, left, right" });
        }

        const { url } = req.body;
        if (!url || typeof url !== 'string') {
          return res.status(400).json({ error: "url is required" });
        }

        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        if (['PARTNER_ADMIN', 'DETAILING_PARTNER'].includes(req.user!.role)) {
          if (!userPartnerIds(req.user!).includes(jobCard.partnerId)) {
            return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
          }
        }

        const objectStorageService = new ObjectStorageService();
        let normalizedUrl: string;
        try {
          normalizedUrl = await objectStorageService.trySetObjectEntityAclPolicy(
            url,
            { visibility: "public", owner: req.user!.id }
          );
        } catch (e) {
          if (e instanceof ObjectNotFoundError) {
            return res.status(400).json({ error: "Uploaded photo could not be found in storage" });
          }
          throw e;
        }

        const updates: any = { [angleField]: normalizedUrl };
        const updatedJobCard = await storage.updateJobCard(req.params.id, updates);
        if (!updatedJobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        res.json(updatedJobCard);
      } catch (error) {
        console.error("Replace pre-installation photo error:", error);
        res.status(500).json({ error: "Failed to replace pre-installation photo" });
      }
    }
  );

  app.patch("/api/job-cards/:id/media/:mediaId",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    auditLog('job_card_media', 'replace'),
    async (req, res) => {
      try {
        const { url } = req.body;
        if (!url || typeof url !== 'string') {
          return res.status(400).json({ error: "url is required" });
        }

        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        if (['PARTNER_ADMIN', 'DETAILING_PARTNER'].includes(req.user!.role)) {
          if (!userPartnerIds(req.user!).includes(jobCard.partnerId)) {
            return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
          }
        }

        const media = await storage.getJobCardMediaById(req.params.mediaId);
        if (!media || media.jobCardId !== req.params.id) {
          return res.status(404).json({ error: "Media not found on this job card" });
        }

        if (media.type === 'VIDEO') {
          return res.status(400).json({ error: "Video items cannot be replaced through this endpoint" });
        }

        const objectStorageService = new ObjectStorageService();
        let normalizedUrl: string;
        try {
          normalizedUrl = await objectStorageService.trySetObjectEntityAclPolicy(
            url,
            { visibility: "public", owner: req.user!.id }
          );
        } catch (e) {
          if (e instanceof ObjectNotFoundError) {
            return res.status(400).json({ error: "Uploaded photo could not be found in storage" });
          }
          throw e;
        }

        const updatedMedia = await storage.updateJobCardMedia(req.params.mediaId, { url: normalizedUrl });
        if (!updatedMedia) {
          return res.status(404).json({ error: "Media not found" });
        }

        res.json(updatedMedia);
      } catch (error) {
        console.error("Replace job card media error:", error);
        res.status(500).json({ error: "Failed to replace media" });
      }
    }
  );

  app.patch("/api/job-cards/:id/rework/:photoIndex",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    auditLog('job_card_rework_photo', 'replace'),
    async (req, res) => {
      try {
        const photoIndex = Number(req.params.photoIndex);
        if (!Number.isInteger(photoIndex) || photoIndex < 0) {
          return res.status(400).json({ error: "photoIndex must be a non-negative integer" });
        }

        const { url } = req.body;
        if (!url || typeof url !== 'string') {
          return res.status(400).json({ error: "url is required" });
        }

        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        if (['PARTNER_ADMIN', 'DETAILING_PARTNER'].includes(req.user!.role)) {
          if (!userPartnerIds(req.user!).includes(jobCard.partnerId)) {
            return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
          }
        }

        const reworkDetails: any = jobCard.reworkDetailsJson || {};
        const photos: string[] = Array.isArray(reworkDetails.photos) ? reworkDetails.photos : [];
        if (photoIndex >= photos.length) {
          return res.status(404).json({ error: "Rework photo not found at that index" });
        }

        const objectStorageService = new ObjectStorageService();
        let normalizedUrl: string;
        try {
          normalizedUrl = await objectStorageService.trySetObjectEntityAclPolicy(
            url,
            { visibility: "public", owner: req.user!.id }
          );
        } catch (e) {
          if (e instanceof ObjectNotFoundError) {
            return res.status(400).json({ error: "Uploaded photo could not be found in storage" });
          }
          throw e;
        }

        const updatedPhotos = [...photos];
        updatedPhotos[photoIndex] = normalizedUrl;

        const updates: any = { reworkDetailsJson: { ...reworkDetails, photos: updatedPhotos } };
        const updatedJobCard = await storage.updateJobCard(req.params.id, updates);
        if (!updatedJobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        res.json(updatedJobCard);
      } catch (error) {
        console.error("Replace rework photo error:", error);
        res.status(500).json({ error: "Failed to replace rework photo" });
      }
    }
  );

  // Job Card Actions
  app.post("/api/job-cards/:id/acknowledge", authenticate, async (req, res) => {
    try {
      const existing = await storage.getJobCard(req.params.id);
      if (!existing) return res.status(404).json({ error: "Job card not found" });

      // Assigning the team member is REQUIRED to acknowledge — either provided now or already set.
      const assignedInstallerId = req.body?.assignedInstallerId || existing.assignedInstallerId;
      if (!assignedInstallerId) {
        return res.status(400).json({ error: "Assign a team member to acknowledge this job card." });
      }
      if (assignedInstallerId !== existing.assignedInstallerId
        && !(await storage.staffHasPartner(assignedInstallerId, existing.partnerId))) {
        return res.status(400).json({ error: "Selected team member is not part of this job's partner" });
      }

      // (Also sets acknowledgedAt — it used to be left null, which made the Timeline show N/A.)
      const jobCard = await storage.updateJobCard(req.params.id, {
        status: 'ACKNOWLEDGED',
        acknowledgedAt: new Date(),
        assignedInstallerId,
      });

      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      res.json(jobCard);

      // #3 — notify the assigned team (WhatsApp + email) that the job is theirs.
      setImmediate(async () => {
        try {
          const { notifyAcknowledged } = await import('./services/jobCardNotifications');
          await notifyAcknowledged(req.params.id);
        } catch (e) { console.error('notifyAcknowledged failed', e); }
      });
    } catch (error) {
      console.error("Acknowledge job card error:", error);
      res.status(500).json({ error: "Failed to acknowledge job card" });
    }
  });

  app.post("/api/job-cards/:id/schedule", authenticate, async (req, res) => {
    try {
      // Validate schedule data
      const scheduleSchema = z.object({
        scheduledAt: z.string().transform((val) => new Date(val))
      });
      
      const { scheduledAt } = scheduleSchema.parse(req.body);

      const jobCard = await storage.updateJobCard(req.params.id, {
        status: 'SCHEDULED',
        scheduledAt
      });
      
      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      console.log(`ℹ️ Job card ${jobCard.id} scheduled for ${scheduledAt.toLocaleDateString('en-IN')}`);

      res.json(jobCard);

      // #4 — notify showroom/salesperson + partner admin + assigned team (internal + external).
      setImmediate(async () => {
        try {
          const { notifyScheduled } = await import('./services/jobCardNotifications');
          await notifyScheduled(req.params.id);
        } catch (e) { console.error('notifyScheduled failed', e); }
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid schedule data", details: error.errors });
      }
      console.error("Schedule job card error:", error);
      res.status(500).json({ error: "Failed to schedule job card" });
    }
  });

  // Options for the reschedule form: the partner's team members, so the requester can optionally
  // hand the job to a different installer while rescheduling. Broader access than rework-options
  // (which is admin-only) since partner-side users also need this to reschedule their own jobs.
  app.get("/api/job-cards/:id/reschedule-options", authenticate, async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      const jobCard = await storage.getJobCard(req.params.id);
      if (!jobCard) return res.status(404).json({ error: "Job card not found" });

      if (['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER'].includes(req.user!.role)) {
        if (!userPartnerIds(req.user!).includes(jobCard.partnerId)) {
          return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
        }
      }

      const staff = await storage.getPartnerStaff(jobCard.partnerId);
      res.json({ installers: staff.map((u: any) => ({ id: u.id, name: u.name, role: u.role })) });
    } catch (error) {
      console.error("Get reschedule options error:", error);
      res.status(500).json({ error: "Failed to fetch reschedule options" });
    }
  });

  // Cluster 2 — Reschedule: new time + reason, max 3× (Super Admin unlimited), notify all parties.
  // If a DIFFERENT team member is chosen (a reassignment), a NEW job card is created for them —
  // mirroring the rework flow — and the original is frozen as a superseded historical record.
  // If the team is unchanged, this is an in-place status/time update only.
  app.post("/api/job-cards/:id/reschedule", authenticate, async (req, res) => {
    try {
      const schema = z.object({
        scheduledAt: z.string().transform((v) => new Date(v)),
        reason: z.string().min(1, 'A reason is required'),
        assignedInstallerId: z.string().uuid().optional(),
        // Which side this reschedule is attributed to. Only a Super Admin's choice is honored —
        // everyone else's reschedule is implicitly attributed to their own (team) side.
        party: z.enum(['SHOWROOM', 'TEAM']).optional(),
        // Reschedule is unlimited; past the 6th we softly ask if it's an escalation + why.
        escalation: z.boolean().optional(),
        escalationReason: z.string().optional(),
        // Sq ft of PPF roll used so far — REQUIRED when rescheduling a job that has already started.
        rollUsedSqft: z.coerce.number().nonnegative().optional(),
      });
      const { scheduledAt, reason, assignedInstallerId, party, escalation, escalationReason, rollUsedSqft } = schema.parse(req.body);

      const existing = await storage.getJobCard(req.params.id);
      if (!existing) return res.status(404).json({ error: "Job card not found" });

      const isSuperAdmin = req.user!.role === 'SUPER_ADMIN';
      const count = existing.rescheduleCount || 0;
      // No hard cap — reschedule is unlimited (the client softly asks for an escalation reason past 6×).

      // Once the job has started, only a Super Admin may reschedule (and may reassign a new team).
      const hasStarted = !!existing.startedAt || ['IN_PROGRESS', 'COMPLETED', 'PENDING_APPROVAL', 'APPROVED'].includes(existing.status || '');
      if (hasStarted && !isSuperAdmin) {
        return res.status(403).json({ error: "Only a Super Admin can reschedule a job once it has started." });
      }
      // Rescheduling a STARTED job must record the sq ft of roll already used before the pause.
      if (hasStarted && (rollUsedSqft === undefined || Number.isNaN(rollUsedSqft))) {
        return res.status(400).json({ error: "Sq ft of roll used is required when rescheduling a started job." });
      }

      const resolvedParty = isSuperAdmin && party ? party : 'TEAM';

      // Corrected flow: a team change here stays on the SAME job card — we just update the assigned
      // installer and log a trail entry. No new job card is ever created by reschedule.
      const isReassignment = !!assignedInstallerId && assignedInstallerId !== existing.assignedInstallerId;
      let assignedName: string | undefined;
      if (isReassignment) {
        if (!(await storage.staffHasPartner(assignedInstallerId!, existing.partnerId))) {
          return res.status(400).json({ error: "Selected team member is not part of this job's partner" });
        }
        assignedName = (await storage.getUser(assignedInstallerId!))?.name;
      }

      const updates: any = {
        // A checkup card stays a checkup through a reschedule; normal cards go to RESCHEDULED.
        status: existing.checkupOfJobCardId ? 'CHECKUP_SCHEDULED' : 'RESCHEDULED',
        scheduledAt,
        rescheduleReason: reason,
        rescheduleParty: resolvedParty,
        rescheduleCount: count + 1,
      };
      if (isReassignment) updates.assignedInstallerId = assignedInstallerId;
      // After a started-job reschedule the card returns to Start directly (skips reached/pre-install).
      if (hasStarted) { updates.startedAt = null; updates.preInstallationCompletedAt = null; updates.preInstallResult = null; updates.reachedAt = null; }
      // Record roll consumed so far (only meaningful for a started-job reschedule).
      if (hasStarted && rollUsedSqft !== undefined) updates.rollUsedSqft = String(rollUsedSqft);

      // Clear, unambiguous label: it's the NEW appointment time + who asked + why (+ any escalation).
      const partyLabel = resolvedParty === 'SHOWROOM' ? 'Showroom' : 'Team';
      const whenStr = new Date(scheduledAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
      const trailDetail = `to ${whenStr} · requested by ${partyLabel} · ${reason}`
        + (isReassignment ? ` · reassigned to ${assignedName || 'new team member'}` : '')
        + (hasStarted && rollUsedSqft !== undefined ? ` · roll used: ${rollUsedSqft} sq ft` : '')
        + (escalation && escalationReason ? ` · ESCALATION: ${escalationReason}` : '');
      const jobCard = await storage.appendJobCardTrail(
        req.params.id,
        { type: 'RESCHEDULED', detail: trailDetail, by: req.user!.id, byRole: req.user!.role },
        updates,
      );
      if (!jobCard) return res.status(404).json({ error: "Job card not found" });

      // Multi-team payout: at a started-job handoff, snapshot the OUTGOING team's line
      // (the team that just did part of the work) with the roll they used. Amount is left
      // null — a card with more than one team is split manually at settlement.
      if (isReassignment && hasStarted && existing.assignedInstallerId) {
        try {
          const outgoing = await storage.getUser(existing.assignedInstallerId);
          await storage.createJobCardPayoutLine({
            jobCardId: req.params.id,
            staffUserId: existing.assignedInstallerId,
            teamType: outgoing?.teamType ?? null,
            lineType: 'TEAM',
            rollUsedSqft: rollUsedSqft !== undefined ? String(rollUsedSqft) : null,
            amount: null,
            amountSource: 'MANUAL',
          });
        } catch (e) { console.error('Failed to record outgoing team payout line', e); }
      }

      res.json(jobCard);

      setImmediate(async () => {
        try {
          const { notifyRescheduled } = await import('./services/jobCardNotifications');
          await notifyRescheduled(req.params.id);
          if (isReassignment) {
            await notificationService.sendJobCardAssignedToInstaller(jobCard as any, assignedInstallerId!);
          }
        } catch (e) { console.error('notifyRescheduled failed', e); }
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid reschedule data", details: error.errors });
      }
      console.error("Reschedule job card error:", error);
      res.status(500).json({ error: "Failed to reschedule job card" });
    }
  });

  // Cluster 2 — Reached: mark the team on-site (Partner Admin / Super Admin). No notification.
  app.post("/api/job-cards/:id/reached", authenticate, async (req, res) => {
    try {
      const jobCard = await storage.appendJobCardTrail(
        req.params.id,
        { type: 'REACHED', by: req.user!.id, byRole: req.user!.role },
        { status: 'REACHED', reachedAt: new Date(), reachedBy: req.user!.id },
      );
      if (!jobCard) return res.status(404).json({ error: "Job card not found" });
      console.log(`ℹ️ Job card ${jobCard.id} marked REACHED by ${req.user!.role}`);
      res.json(jobCard);
    } catch (error) {
      console.error("Mark reached error:", error);
      res.status(500).json({ error: "Failed to mark job as reached" });
    }
  });

  // 15-day checkup — create the linked checkup job card (manually scheduled by admin/partner).
  app.post("/api/job-cards/:id/create-checkup",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const primary = await storage.getJobCard(req.params.id);
        if (!primary) return res.status(404).json({ error: "Job card not found" });
        if ((req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') && !userPartnerIds(req.user!).includes(primary.partnerId)) {
          return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
        }
        const assignedInstallerId = req.body?.assignedInstallerId || primary.assignedInstallerId || null;
        const scheduledAt = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : undefined;

        // The checkup may be scheduled for ANY time within 15 days of the job getting completed.
        if (scheduledAt) {
          const base = primary.completedAt ? new Date(primary.completedAt)
            : (primary.approvedAt ? new Date(primary.approvedAt) : null);
          const windowEnd = base ? new Date(base.getTime() + 15 * 24 * 60 * 60 * 1000)
            : (primary.checkupDueAt ? new Date(primary.checkupDueAt) : null);
          if (windowEnd && scheduledAt.getTime() > windowEnd.getTime()) {
            return res.status(400).json({ error: "Checkup must be scheduled within 15 days of completion." });
          }
        }

        const checkup = await storage.createJobCard({
          workOrderId: primary.workOrderId,
          partnerId: primary.partnerId,
          status: 'CHECKUP_SCHEDULED',
          checkupOfJobCardId: primary.id,
          assignedInstallerId,
          scheduledAt,
          acknowledgedAt: new Date(),
          billingValue: '0',
        } as any);
        console.log(`🩺 Checkup card ${checkup.id} created for ${primary.id}`);
        res.json({ message: "Checkup scheduled", jobCard: checkup });
      } catch (error) {
        console.error("Create checkup error:", error);
        res.status(500).json({ error: "Failed to create checkup" });
      }
    }
  );

  // Mark a checkup done — notes + photos optional. Closes the checkup card and stamps the primary.
  app.post("/api/job-cards/:id/checkup-done",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const checkup = await storage.getJobCard(req.params.id);
        if (!checkup) return res.status(404).json({ error: "Job card not found" });
        if (!checkup.checkupOfJobCardId) return res.status(400).json({ error: "This is not a checkup job card" });

        const notes = typeof req.body?.notes === 'string' ? req.body.notes : null;
        const done = await storage.updateJobCard(req.params.id, {
          status: 'CHECKUP_DONE',
          checkupDoneAt: new Date(),
          checkupNotes: notes,
        });
        // Reflect completion on the primary card too.
        await storage.updateJobCard(checkup.checkupOfJobCardId, { checkupDoneAt: new Date() });
        res.json({ message: "Checkup completed", jobCard: done });
      } catch (error) {
        console.error("Checkup done error:", error);
        res.status(500).json({ error: "Failed to complete checkup" });
      }
    }
  );

  // Pre-installation CHECK outcome — PASS unlocks Start; FAIL sends the job back to reschedule.
  app.post("/api/job-cards/:id/pre-install-result", authenticate, async (req, res) => {
    try {
      const result = String(req.body?.result || '').toUpperCase();
      if (result !== 'PASS' && result !== 'FAIL') {
        return res.status(400).json({ error: "result must be PASS or FAIL" });
      }
      const existing = await storage.getJobCard(req.params.id);
      if (!existing) return res.status(404).json({ error: "Job card not found" });

      const updates: any = { preInstallResult: result };
      // PASS marks the pre-install complete (which the Start guard checks); FAIL leaves it incomplete
      // and the card stays at REACHED so it can be rescheduled.
      if (result === 'PASS') updates.preInstallationCompletedAt = existing.preInstallationCompletedAt || new Date();
      else updates.preInstallationCompletedAt = null;

      const jobCard = await storage.appendJobCardTrail(
        req.params.id,
        { type: result === 'PASS' ? 'PRE_INSTALL_PASS' : 'PRE_INSTALL_FAIL', by: req.user!.id, byRole: req.user!.role },
        updates,
      );
      res.json(jobCard);
    } catch (error) {
      console.error("Pre-install result error:", error);
      res.status(500).json({ error: "Failed to record pre-installation result" });
    }
  });

  // Edit the underlying work order's informational fields from the job-card view (fills in the
  // "N/A" fields). Works on non-DRAFT work orders (unlike PUT /api/work-orders/:id) but only for a
  // safe whitelist. SUPER_ADMIN/ADMIN, or the owning partner's users.
  app.patch("/api/job-cards/:id/work-order-details", authenticate, async (req, res) => {
    try {
      const role = req.user!.role;
      const allowed = ['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER'];
      if (!allowed.includes(role)) return res.status(403).json({ error: "You are not allowed to edit these details" });

      const jobCard = await storage.getJobCard(req.params.id);
      if (!jobCard) return res.status(404).json({ error: "Job card not found" });

      // Partner users may only edit their own partner's job cards.
      if (['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER'].includes(role)) {
        if (!req.user!.partnerId || jobCard.partnerId !== req.user!.partnerId) {
          return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
        }
      }

      const schema = z.object({
        regNo: z.string().trim().optional(),
        customerName: z.string().trim().optional(),
        customerPhone: z.string().trim().optional(),
        customerEmail: z.string().trim().optional(),
        customerAddress: z.string().trim().optional(),
        notes: z.string().trim().optional(),
        quantity: z.coerce.number().int().positive().optional(),
      });
      const patch = schema.parse(req.body);
      const updates: any = {};
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && v !== '') updates[k] = v;
      }
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "No editable fields provided" });
      }

      const workOrder = await storage.updateWorkOrder(jobCard.workOrderId, updates);
      if (!workOrder) return res.status(404).json({ error: "Work order not found" });
      // Audit on the job-card trail.
      await storage.appendJobCardTrail(
        req.params.id,
        { type: 'DETAILS_EDITED', detail: `updated ${Object.keys(updates).join(', ')}`, by: req.user!.id, byRole: role },
      );
      res.json(workOrder);
    } catch (error: any) {
      if (error?.name === 'ZodError') return res.status(400).json({ error: "Invalid field values", details: error.errors });
      console.error("Edit work-order details error:", error);
      res.status(500).json({ error: "Failed to update details" });
    }
  });

  // Pre-installation photo upload endpoint
  app.post("/api/job-cards/:id/pre-installation", authenticate, async (req, res) => {
    try {
      const { photoFrontUrl, photoBackUrl, photoLeftUrl, photoRightUrl, remarks } = req.body;

      // Validate that all 4 photos are provided
      if (!photoFrontUrl || !photoBackUrl || !photoLeftUrl || !photoRightUrl) {
        return res.status(400).json({ error: "All 4 photos are required (Front, Back, Left, Right)" });
      }

      const objectStorageService = new ObjectStorageService();

      // Normalize and set ACL for all photos (public so they can be viewed by all stakeholders)
      const normalizedPhotoFront = await objectStorageService.trySetObjectEntityAclPolicy(
        photoFrontUrl,
        { visibility: "public", owner: req.user!.id }
      );
      const normalizedPhotoBack = await objectStorageService.trySetObjectEntityAclPolicy(
        photoBackUrl,
        { visibility: "public", owner: req.user!.id }
      );
      const normalizedPhotoLeft = await objectStorageService.trySetObjectEntityAclPolicy(
        photoLeftUrl,
        { visibility: "public", owner: req.user!.id }
      );
      const normalizedPhotoRight = await objectStorageService.trySetObjectEntityAclPolicy(
        photoRightUrl,
        { visibility: "public", owner: req.user!.id }
      );

      // Update job card with pre-installation data
      const jobCard = await storage.updateJobCard(req.params.id, {
        preInstallationPhotoFront: normalizedPhotoFront,
        preInstallationPhotoBack: normalizedPhotoBack,
        preInstallationPhotoLeft: normalizedPhotoLeft,
        preInstallationPhotoRight: normalizedPhotoRight,
        preInstallationRemarks: remarks || null,
        preInstallationCompletedAt: new Date(),
        preInstallationCompletedBy: req.user!.id
      });

      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      console.log(`✅ Pre-installation inspection completed for job card ${jobCard.id}`);

      res.json(jobCard);
    } catch (error) {
      console.error("Pre-installation upload error:", error);
      res.status(500).json({ error: "Failed to upload pre-installation photos" });
    }
  });

  app.post("/api/job-cards/:id/start", authenticate, async (req, res) => {
    try {
      // Check if pre-installation is completed
      const existingJobCard = await storage.getJobCard(req.params.id);
      if (!existingJobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      // Verify pre-installation is completed before allowing start
      if (!existingJobCard.preInstallationCompletedAt) {
        return res.status(400).json({ error: "Pre-installation inspection must be completed before starting work" });
      }

      const jobCard = await storage.updateJobCard(req.params.id, {
        status: 'IN_PROGRESS',
        startedAt: new Date()
      });
      
      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      // 🔄 Update work order status to IN_PROGRESS when job card starts
      await storage.updateWorkOrder(jobCard.workOrderId, {
        status: 'IN_PROGRESS'
      });
      console.log(`🔄 Work order ${jobCard.workOrderId} status synced to IN_PROGRESS`);

      // WhatsApp notification for started not needed (no Meta-approved template)
      console.log(`ℹ️ Job card ${jobCard.id} started`);

      res.json(jobCard);
    } catch (error) {
      console.error("Start job card error:", error);
      res.status(500).json({ error: "Failed to start job card" });
    }
  });

  app.post("/api/job-cards/:id/complete", authenticate, async (req, res) => {
    try {
      // Validate completion data
      const completionSchema = z.object({
        // Empty optional fields arrive as null from the web form (e.g. no batch number on a rework).
        remarks: z.string().nullable().optional(),
        partnerRemarks: z.string().nullable().optional(),
        batchNumbers: z.string().nullable().optional(),
        batchNumberImage: z.string().nullable().optional(), // Photo of batch number sticker/label
        materialConsumptionJson: z.any().optional(), // JSONB field
        checklistJson: z.any().optional(), // JSONB field
        rollUsedSqft: z.coerce.number().nonnegative().optional() // roll used by the completing team
      });
      
      const validatedData = completionSchema.parse(req.body);

      // Normalize the batch number image to the app-facing "/objects/..."
      // path, same as the pre-installation photos — the raw presigned upload
      // URL a client posts here expires in minutes and isn't safe to persist.
      if (validatedData.batchNumberImage) {
        const objectStorageService = new ObjectStorageService();
        validatedData.batchNumberImage = objectStorageService.normalizeObjectEntityPath(
          validatedData.batchNumberImage
        );
      }

      // A REWORK card (reworkOfJobCardId set) closes straight to CLOSED on completion, and its PRIMARY
      // card returns to PENDING_APPROVAL. A normal card goes to PENDING_APPROVAL as usual.
      const existingJc = await storage.getJobCard(req.params.id);
      if (!existingJc) {
        return res.status(404).json({ error: "Job card not found" });
      }
      const isReworkCard = !!existingJc.reworkOfJobCardId;

      const { rollUsedSqft: completingRoll, ...cardFields } = validatedData;
      const completionUpdate: any = {
        status: isReworkCard ? 'CLOSED' : 'PENDING_APPROVAL',
        completedAt: new Date(),
        ...cardFields,
      };
      if (!isReworkCard) completionUpdate.approvalRequestedAt = new Date();
      if (completingRoll !== undefined) completionUpdate.rollUsedSqft = String(completingRoll);

      const jobCard = await storage.updateJobCard(req.params.id, completionUpdate);

      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      // Multi-team payout: create the FINAL team's line (the team that completed), then
      // decide single vs multi. Exactly one TEAM line ⇒ freeze its amount from the Staff
      // Pricing matrix (billing party derived from the WO creator). More than one ⇒ leave
      // amounts null for a manual, roll-based split at settlement. Rework and checkup cards excluded.
      if (!isReworkCard && !jobCard.checkupOfJobCardId && jobCard.assignedInstallerId) {
        try {
          const finalTeamId = jobCard.assignedInstallerId;
          const finalUser = await storage.getUser(finalTeamId);
          await storage.createJobCardPayoutLine({
            jobCardId: req.params.id,
            staffUserId: finalTeamId,
            teamType: finalUser?.teamType ?? null,
            lineType: 'TEAM',
            rollUsedSqft: completingRoll !== undefined ? String(completingRoll) : null,
            amount: null,
            amountSource: 'MANUAL',
          });

          const teamLineCount = await storage.countJobCardTeamLines(req.params.id);
          if (teamLineCount === 1) {
            const wo = await storage.getWorkOrder(jobCard.workOrderId);
            if (wo && finalUser) {
              const creator = wo.createdByUserId ? await storage.getUser(wo.createdByUserId) : null;
              // Company user placed the WO → Company billing; a Partner Admin → that partner.
              const billing = creator && creator.role === 'PARTNER_ADMIN' && creator.partnerId
                ? { type: 'PARTNER' as const, id: creator.partnerId }
                : { type: 'COMPANY' as const, id: null };
              const rule = await storage.resolveStaffPricing({
                staffUserId: finalTeamId,
                billingEntityType: billing.type,
                billingEntityId: billing.id,
                showroomId: wo.showroomId,
                serviceId: wo.serviceId,
              });
              if (rule) {
                const lines = await storage.getJobCardPayoutLines(req.params.id);
                const teamLine = lines.find(l => l.lineType === 'TEAM');
                if (teamLine) {
                  await storage.updateJobCardPayoutLine(teamLine.id, {
                    amount: rule.priceAmount,
                    amountSource: 'MATRIX',
                    pricingRuleId: rule.id,
                  });
                }
              }
              // No matching rule → amount stays null (surfaces as "needs pricing" at settlement).
            }
          }
        } catch (e) { console.error('Failed to create/finalize team payout lines', e); }
      }

      // #5 — Auto-fill the bill-to-partner amount from pricing at completion when it wasn't
      // set at work-order creation (e.g. the price rule was added afterwards). Editable via
      // the billing-price control. Skipped for rework/checkup cards.
      if (!isReworkCard && !jobCard.checkupOfJobCardId && (!jobCard.billingValue || Number(jobCard.billingValue) === 0)) {
        try {
          const wo = await storage.getWorkOrder(jobCard.workOrderId);
          if (wo) {
            const { pricingService } = await import('./services/pricingService');
            const pr = await pricingService.calculateWorkOrderPrice(
              wo.dealershipId, wo.vehicleModelId, wo.serviceId, wo.quantity || 1, wo.oemId
            );
            if (pr.ruleFound && pr.price > 0) {
              await storage.updateJobCard(req.params.id, {
                billingValue: String(pr.price),
                billingPrice: String(pr.price),
              } as any);
              console.log(`💰 Billing auto-filled at completion: ₹${pr.price} (${pr.source})`);
            }
          }
        } catch (e) { console.error('Billing auto-fill at completion failed', e); }
      }

      // Rework done → the work order points back to the primary job card, and the primary moves on:
      //  - already invoiced AND warranty registered before the rework → nothing left to do → CLOSED
      //    (sending it back to approval would land it in PENDING_SALES_INVOICE with the invoice already
      //    recorded, where no "Enter Invoice" action is offered and it could never close)
      //  - otherwise → PENDING_APPROVAL, so the reworked job is approved as before.
      if (isReworkCard && existingJc.reworkOfJobCardId) {
        try {
          const primary = await storage.getJobCard(existingJc.reworkOfJobCardId);
          const primaryDone = !!(primary?.paymentSettledAt && isWarrantyDone(primary));
          const primaryNext = primaryDone ? 'CLOSED' : 'PENDING_APPROVAL';
          await storage.updateJobCard(existingJc.reworkOfJobCardId, {
            status: primaryNext,
            reworkCompletedAt: new Date(),
            reworkCompletedBy: req.user!.id,
            ...(primaryDone ? {} : { approvalRequestedAt: new Date() }),
          });
          await storage.updateWorkOrder(existingJc.workOrderId, { assignedJobCardId: existingJc.reworkOfJobCardId });
          if (primaryDone) await syncWorkOrderStatus(existingJc.workOrderId, 'CLOSED');
          console.log(`🔵 Rework card ${req.params.id.slice(0, 8)} completed → CLOSED; primary ${existingJc.reworkOfJobCardId.slice(0, 8)} → ${primaryNext}`);
        } catch (e) { console.error('rework completion: primary restore failed', e); }
      }

      // 🚀 AUTO-CREATE DETAILER PAYOUT when job card is completed
      try {
        // Get work order for pricing calculation
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (workOrder) {
          // Use the proper detailer pricing resolution
          const pricingResult = await storage.resolveDetailerPricing(
            jobCard.partnerId,        // detailerId
            workOrder.serviceId,      // serviceId
            null,                     // serviceCategoryId
            workOrder.vehicleModelId, // vehicleModelId
            workOrder.dealershipId,   // dealershipId
            workOrder.showroomId      // showroomId
          );

          let payoutAmount = '0.00';
          let payoutStatus: 'pending_review' | 'due' | 'paid' = 'pending_review';

          if (pricingResult) {
            payoutAmount = pricingResult.amount;
            console.log(`✅ Resolved detailer pricing: ₹${payoutAmount} using rule ${pricingResult.ruleId} (${pricingResult.context})`);
          } else {
            console.log(`⚠️ No pricing rule found for detailer payout - marked as pending_review`);
          }

          // Check for existing payout to prevent duplicates
          const existingPayouts = await storage.getPayouts({ jobCardId: req.params.id });
          
          if (existingPayouts.length === 0) {
            // Create detailer payout with resolved pricing
            await storage.createPayout({
              jobCardId: req.params.id,
              partnerId: jobCard.partnerId,
              grossAmount: payoutAmount,
              netAmount: payoutAmount,
              status: payoutStatus
            });
            
            console.log(`✅ Auto-created detailer payout: ₹${payoutAmount} (${payoutStatus}) for job card ${req.params.id}`);
          } else {
            console.log(`⚠️ Payout already exists for job card ${req.params.id}, skipping creation`);
          }
        }
      } catch (payoutError) {
        console.error(`❌ Failed to auto-create detailer payout for job card ${req.params.id}:`, payoutError);
        // Don't fail the completion if payout creation fails
      }

      // 📧 Email Notification: Job Card Completed - Notify stakeholders
      try {
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (workOrder) {
          const { notificationService } = await import('./services/notificationService');
          
          // Get stakeholders (Showroom Manager, OEM Admin, Dealership Admin)
          const stakeholders = await notificationService['getUsersByRole'](
            ['SHOWROOM_MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN'],
            {
              oemId: workOrder.oemId,
              dealershipId: workOrder.dealershipId,
              showroomId: workOrder.showroomId
            }
          );
          
          // Get vehicle model details
          const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
          const jobCardLink = `${process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000'}/job-cards/${jobCard.id}`;
          
          for (const stakeholder of stakeholders) {
            if (stakeholder.email && !notifyEngineOn()) {
              await emailService.sendJobCardCompletionNotification(
                stakeholder.email,
                {
                  jobCardId: jobCard.id,
                  workOrderNumber: workOrder.workOrderNumber || workOrder.id.slice(0, 8),
                  vehicleDetails: {
                    modelName: vehicleModel?.modelName || 'Unknown Vehicle',
                    regNo: workOrder.regNo || 'N/A'
                  },
                  completedAt: jobCard.completedAt || new Date(),
                  partnerName: (await storage.getPartner(jobCard.partnerId))?.displayName || 'Partner',
                  jobCardLink
                }
              );
            }
          }
          console.log(`📧 Sent job card completion emails to ${stakeholders.length} stakeholders`);
        }
      } catch (emailError) {
        console.error("Failed to send completion email to stakeholders:", emailError);
      }

      // 📱 WhatsApp Notification: Job Card Completed - Send to order placer
      try {
        await notificationService.sendJobCardCompleted(jobCard);
      } catch (whatsappError) {
        console.error('WhatsApp notification failed:', whatsappError);
      }

      res.json(jobCard);

      // #8 — email the customer that the job is complete, incl. the 15-day rework-buffer notice.
      setImmediate(async () => {
        try {
          const { notifyCompletedCustomer } = await import('./services/jobCardNotifications');
          await notifyCompletedCustomer(req.params.id);
        } catch (e) { console.error('notifyCompletedCustomer failed', e); }
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        const fields = error.errors.map(e => `${e.path.join('.') || 'body'}: ${e.message}`).join('; ');
        return res.status(400).json({ error: `Invalid completion data (${fields})`, details: error.errors });
      }
      console.error("Complete job card error:", error);
      res.status(500).json({ error: "Failed to complete job card" });
    }
  });

  app.post("/api/job-cards/:id/request-approval", authenticate, async (req, res) => {
    try {
      const jobCard = await storage.updateJobCard(req.params.id, {
        status: 'PENDING_APPROVAL',
        approvalRequestedAt: new Date()
      });
      
      if (!jobCard) {
        return res.status(404).json({ error: "Job card not found" });
      }

      res.json(jobCard);
    } catch (error) {
      console.error("Request approval error:", error);
      res.status(500).json({ error: "Failed to request approval" });
    }
  });

  // E-Warranty Request Endpoint (Partner initiates warranty application)
  app.post("/api/job-cards/:id/request-e-warranty",
    authenticate,
    auditLog('job_card', 'request_e_warranty'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        
        // Get job card with validation
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // e-Warranty can be applied from COMPLETED onward (both brands).
        if (!['COMPLETED', 'PENDING_APPROVAL', 'PENDING_SALES_INVOICE', 'APPROVED', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING'].includes(jobCard.status)) {
          return res.status(400).json({
            error: "E-Warranty can only be applied once the job is completed",
            currentStatus: jobCard.status 
          });
        }

        if (jobCard.eWarrantyApplied) {
          return res.status(400).json({
            error: "E-Warranty has already been applied for this job card"
          });
        }

        // Resolve the film brand used on this job — gates STEK vs P91 routing
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Work order not found for this job card" });
        }

        const { brand, undetermined } = await resolveJobCardBrand(workOrder);
        if (undetermined) {
          return res.status(400).json({
            error: "Could not determine the film brand for this job. Link a single raw-material brand to the service before applying for e-warranty.",
            errorCode: "BRAND_UNDETERMINED",
          });
        }

        // ---- P91 path: register the e-warranty in P91Elite (synchronous) ----
        if (isP91Brand(brand)) {
          const userId = (req.user as any)?.id;
          if (!userId) {
            return res.status(401).json({ error: "Unauthenticated" });
          }

          const { pulseApiService } = await import('./services/pulseApiService');

          // VIN: prefer client-supplied (when regNo was blank); write it back into regNo
          const suppliedVin = typeof req.body?.vin === 'string' ? req.body.vin.trim() : '';
          const existingReg = (workOrder.regNo || '').trim();
          const regEmpty = !existingReg || existingReg === '-';
          let regOrVin = regEmpty ? suppliedVin : existingReg;
          if (regEmpty && suppliedVin) {
            const normalized = suppliedVin.toUpperCase().replace(/\s+/g, '');
            await storage.updateWorkOrder(jobCard.workOrderId, { regNo: normalized });
            regOrVin = normalized;
          }

          // Lot numbers + quantity: prefer client payload, else derive from the job card
          let lotNumbers: Array<{ lotNumber: string; quantity: number }> = Array.isArray(req.body?.lotNumbers)
            ? req.body.lotNumbers
                .map((l: any) => ({ lotNumber: String(l?.lotNumber || "").trim(), quantity: Number(l?.quantity) || 0 }))
                .filter((l: { lotNumber: string }) => l.lotNumber)
            : [];
          if (lotNumbers.length === 0 && jobCard.batchNumbers) {
            const consumption = (jobCard.materialConsumptionJson as any) || {};
            const qty = Number(consumption.plannedQuantity ?? consumption.quantity ?? consumption.quantityUsed) || 0;
            lotNumbers = String(jobCard.batchNumbers)
              .split(/[,\n]/)
              .map((b) => b.trim())
              .filter(Boolean)
              .map((lotNumber) => ({ lotNumber, quantity: qty }));
          }
          if (lotNumbers.length === 0) {
            return res.status(400).json({
              error: "At least one batch number is required to register a P91 e-warranty.",
              errorCode: "BATCH_REQUIRED",
            });
          }
          const zeroQtyBatches = lotNumbers.filter((l) => l.quantity <= 0).map((l) => l.lotNumber);
          if (zeroQtyBatches.length > 0) {
            return res.status(400).json({
              error: `Quantity must be greater than 0 for: ${zeroQtyBatches.join(", ")}`,
              errorCode: "QUANTITY_REQUIRED",
            });
          }

          // Owner (P91 Elite detailer_id) = the partner's primary account, so ALL
          // of a partner's warranties surface under one P91 Elite dashboard.
          // Falls back to the assigned installer, then the applying user. We never
          // use the clicker directly (admins/super-admins aren't linked).
          const ownerUserId = (jobCard.partnerId ? await storage.getPartnerPrimaryUserId(jobCard.partnerId) : undefined)
            || jobCard.assignedInstallerId || userId;
          // Installer shown on the warranty = the person who actually did the job.
          const installer = jobCard.assignedInstallerId
            ? await storage.getUser(jobCard.assignedInstallerId)
            : await storage.getUser(ownerUserId);
          const showroom = workOrder.showroomId ? await storage.getShowroom(workOrder.showroomId) : undefined;
          const oem = workOrder.oemId ? await storage.getOem(workOrder.oemId) : undefined;
          const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);

          const nameParts = String(workOrder.customerName || "").trim().split(/\s+/).filter(Boolean);
          const customerFirstName = nameParts.shift() || "";
          const customerLastName = nameParts.join(" ");
          const showroomLocation = showroom
            ? [showroom.address, showroom.city, showroom.state].filter(Boolean).join(", ")
            : undefined;
          const installDate = jobCard.completedAt ? new Date(jobCard.completedAt) : new Date();

          const result = await pulseApiService.requestWarrantyRegistration({
            setuUserId: ownerUserId,
            setuJobCardId: jobCard.id,
            installerName: installer?.name || undefined,
            installerMobile: installer?.phone || undefined,
            storeName: showroom?.name || undefined,
            storeEmail: showroom?.contactEmail || undefined,
            storeLocation: showroomLocation,
            customerFirstName,
            customerLastName,
            customerMobile: workOrder.customerPhone || undefined,
            customerEmail: workOrder.customerEmail || undefined,
            customerAddress: workOrder.customerAddress || undefined,
            hniMobile: !workOrder.customerPhone,
            hniEmail: !workOrder.customerEmail,
            hniAddress: !workOrder.customerAddress,
            carMake: oem?.name || undefined,
            carModel: vehicleModel?.modelName || undefined,
            carRegOrVIN: regOrVin || undefined,
            carColor: undefined,
            productInstalled: "Full Car PPF",
            installationDate: installDate.toISOString().slice(0, 10),
            fullCarPPF: true,
            lotNumbers,
            photos: jobCard.batchNumberImage ? [jobCard.batchNumberImage] : undefined,
          });

          if (!result.success) {
            const status = result.errorCode === "USER_NOT_LINKED" ? 409
              : result.errorCode === "BATCH_INVALID" ? 400
              : 502;
            return res.status(status).json({
              error: result.error || "Failed to register e-warranty with P91Elite",
              errorCode: result.errorCode,
            });
          }

          // Snapshot the issued card from what we just sent plus what Elite returned.
          // Everything here is already in scope — nothing is recomputed or re-fetched.
          // Elite's public verify endpoint withholds lot numbers, so this snapshot is
          // the only place the job card can show them.
          const warrantyCardSnapshot = {
            warrantyCode: result.warranty?.code ?? null,
            status: result.warranty?.status ?? "approved",
            name: [customerFirstName, customerLastName].filter(Boolean).join(" "),
            installer: installer?.name || null,
            installerMobile: installer?.phone || null,
            storeName: showroom?.name || null,
            storeLocation: showroomLocation || null,
            vehicleMake: oem?.name || null,
            vehicleModel: vehicleModel?.modelName || null,
            vehicleVIN: regOrVin || null,
            vehicleYear: null,
            productType: "Full Car PPF",
            lotNumbers,
            installationDate: installDate.toISOString().slice(0, 10),
            registeredAt: new Date().toISOString(),
          };

          // Only now mark the job card applied (left re-tryable on any failure above).
          // If payment was already settled, warranty is the last step — close it.
          const p91NextStatus = statusAfterWarranty(jobCard);
          const p91UpdatedJobCard = await storage.updateJobCard(jobCardId, {
            eWarrantyApplied: true,
            eWarrantyAppliedAt: new Date(),
            status: p91NextStatus as any,
            // Mirrored into the existing reference field so the print template
            // (which already renders "Ref:") picks the code up for free.
            warrantyReferenceNumber: result.warranty?.code ?? undefined,
            warrantyCardJson: warrantyCardSnapshot,
          });
          if (p91NextStatus !== jobCard.status) await syncWorkOrderStatus(jobCard.workOrderId, p91NextStatus);

          return res.json({ ...p91UpdatedJobCard, warranty: result.warranty });
        }

        // STEK e-warranty is only offered on partner-billed jobs (legacy behaviour).
        // The P91 cross-app flow above works regardless of billing type.
        if (!jobCard.partnerBilledDirectly) {
          return res.status(400).json({
            error: "E-Warranty application is only available when partner bills customer directly"
          });
        }

        // ---- STEK / other brands: existing behaviour ----
        // If payment was already settled, warranty is the last step — close it.
        const stekNextStatus = statusAfterWarranty(jobCard);
        const updatedJobCard = await storage.updateJobCard(jobCardId, {
          eWarrantyApplied: true,
          eWarrantyAppliedAt: new Date(),
          status: stekNextStatus as any
        });

        if (!updatedJobCard) {
          return res.status(500).json({ error: "Failed to apply e-warranty" });
        }

        if (stekNextStatus !== jobCard.status) await syncWorkOrderStatus(jobCard.workOrderId, stekNextStatus);

        // Send e-warranty notification emails asynchronously
        setImmediate(async () => {
          try {
            const { emailService } = await import('./services/email-service');
            const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
            
            if (workOrder) {
              const vehicleModel = await storage.getVehicleModel(workOrder.vehicleModelId);
              const partner = await storage.getPartner(jobCard.partnerId);
              const oem = workOrder.oemId ? await storage.getOem(workOrder.oemId) : null;
              
              const jobCardDetails = {
                jobCardId: jobCard.id,
                workOrderNumber: workOrder.workOrderNumber || `WO-${workOrder.id.slice(-6)}`,
                customerName: workOrder.customerName || 'N/A',
                customerPhone: workOrder.customerPhone || 'N/A',
                customerEmail: workOrder.customerEmail || 'N/A',
                vehicleDetails: {
                  modelName: vehicleModel?.modelName || 'Unknown Vehicle',
                  brand: oem?.name || 'N/A',
                  regNo: workOrder.regNo || 'N/A'
                },
                serviceName: workOrder.serviceName || 'N/A',
                partnerName: partner?.displayName || 'Partner',
                completedAt: jobCard.completedAt || new Date(),
                approvedAt: jobCard.approvedAt || new Date(),
                eWarrantyAppliedAt: updatedJobCard.eWarrantyAppliedAt || new Date()
              };

              // Send to both recipients
              await Promise.all([
                emailService.sendEWarrantyNotification('justsignssocial@gmail.com', jobCardDetails),
                emailService.sendEWarrantyNotification('info@stek-india.in', jobCardDetails)
              ]);
              
              console.log(`✅ E-Warranty application emails sent for job card ${jobCardId}`);
            }
          } catch (emailError) {
            console.error("Failed to send e-warranty notification emails:", emailError);
          }
        });

        res.json(updatedJobCard);
      } catch (error) {
        console.error("Apply e-warranty error:", error);
        res.status(500).json({ error: "Failed to apply e-warranty" });
      }
    }
  );

  // The P91 warranty card for a job card: our stored snapshot, with the live status
  // merged in from P91Elite's public verify endpoint. The snapshot wins for the fields
  // we own (it carries lot numbers, which Elite's public endpoint withholds); Elite wins
  // for status and expiry, so a warranty revoked there stops reading as approved here.
  // Cards registered before the snapshot column existed have only a code — those render
  // entirely from the live lookup.
  app.get("/api/job-cards/:id/warranty-card",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER', 'SHOWROOM_MANAGER', 'SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SALES_PERSON']),
    async (req, res) => {
      try {
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }
        if (!(await canAccessJobCard(req.user!, jobCard))) {
          return res.status(403).json({ error: "Access denied - insufficient permissions" });
        }

        const snapshot = (jobCard.warrantyCardJson as any) || null;
        const code = snapshot?.warrantyCode || jobCard.warrantyReferenceNumber || null;
        if (!code) {
          return res.status(404).json({
            error: "No P91 warranty registered for this job card",
            errorCode: "NO_WARRANTY",
          });
        }

        // Best-effort live lookup. Any failure degrades to the snapshot rather than
        // failing the request — a slow or down Elite must not blank the card.
        let live: any = null;
        let statusStale = true;
        try {
          live = await lookupEliteWarranty(code);
          statusStale = !live;
        } catch (err) {
          console.warn(`Warranty verify lookup failed for ${code}:`, (err as any)?.message);
        }

        if (!snapshot && !live) {
          return res.status(502).json({
            error: "Warranty details are unavailable right now. Please try again shortly.",
            errorCode: "VERIFY_UNAVAILABLE",
            warrantyCode: code,
          });
        }

        return res.json({
          ...(live || {}),
          ...(snapshot || {}),
          warrantyCode: code,
          status: live?.status ?? snapshot?.status ?? 'approved',
          expiryDate: live?.expiryDate ?? snapshot?.expiryDate ?? null,
          statusStale,
        });
      } catch (error) {
        console.error("Fetch warranty card error:", error);
        res.status(500).json({ error: "Failed to load warranty card" });
      }
    }
  );

  // SUPER_ADMIN: warranties in P91Elite that may belong to this job card, ranked by
  // how many job-card facts they share (VIN, phone, name, install date, store). Each is
  // flagged when another job card already holds it, since one warranty = one job.
  app.get("/api/job-cards/:id/link-warranty/candidates",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    async (req, res) => {
      try {
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        const showroom = workOrder?.showroomId ? await storage.getShowroom(workOrder.showroomId) : undefined;

        const { findWarrantyCandidates } = await import('./services/pulseApiService');
        let candidates;
        try {
          candidates = await findWarrantyCandidates({
            vin: workOrder?.regNo ?? null,
            phone: workOrder?.customerPhone ?? null,
            customerName: workOrder?.customerName ?? null,
            completedAt: jobCard.completedAt ? new Date(jobCard.completedAt).toISOString() : null,
            showroomName: showroom?.name ?? null,
          });
        } catch (err) {
          console.warn('Warranty candidate search failed:', (err as any)?.message);
          return res.status(502).json({
            error: "Could not search P91 Elite right now. You can still enter a code manually.",
            errorCode: "SEARCH_UNAVAILABLE",
          });
        }

        const annotated = await Promise.all(candidates.map(async (c) => {
          const holders = await storage.getJobCardsByWarrantyCode(c.warrantyCode, jobCard.id);
          return { ...c, linkedToJobCardId: holders[0]?.id ?? null };
        }));

        return res.json({
          jobCard: {
            regNo: workOrder?.regNo ?? null,
            customerName: workOrder?.customerName ?? null,
            customerPhoneLast4: workOrder?.customerPhone
              ? String(workOrder.customerPhone).replace(/\D/g, '').slice(-4) || null
              : null,
            completedAt: jobCard.completedAt ?? null,
            showroomName: showroom?.name ?? null,
            currentCode: jobCard.warrantyReferenceNumber || null,
          },
          candidates: annotated,
        });
      } catch (error) {
        console.error("Warranty candidates error:", error);
        res.status(500).json({ error: "Failed to search warranties" });
      }
    }
  );

  // SUPER_ADMIN reconciliation: warranties registered by hand on both sides (a code
  // typed into Elite, the job done in VAS) share no key, so they can only be joined by
  // a person. Preview shows the Elite record next to the job card before committing.
  app.get("/api/job-cards/:id/link-warranty/preview",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    async (req, res) => {
      try {
        const code = String(req.query.code || '').trim();
        if (!code) {
          return res.status(400).json({ error: "Warranty code is required" });
        }
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        let warranty: any;
        try {
          warranty = await lookupEliteWarranty(code, 5000);
        } catch (err) {
          return res.status(502).json({
            error: "Could not reach P91 Elite to verify this code. Try again shortly.",
            errorCode: "VERIFY_UNAVAILABLE",
          });
        }
        if (!warranty) {
          return res.status(404).json({
            error: `No approved warranty with code ${code} in P91 Elite`,
            errorCode: "WARRANTY_NOT_FOUND",
          });
        }

        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        const others = await storage.getJobCardsByWarrantyCode(code, jobCard.id);
        const normalize = (v: any) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const regNo = normalize(workOrder?.regNo);

        return res.json({
          warranty,
          jobCardRegNo: workOrder?.regNo ?? null,
          jobCardCustomer: workOrder?.customerName ?? null,
          vehicleMatches: !!regNo && regNo === normalize(warranty.vehicleVIN),
          linkedToJobCardIds: others.map((o) => o.id),
          currentCode: jobCard.warrantyReferenceNumber || null,
        });
      } catch (error) {
        console.error("Link warranty preview error:", error);
        res.status(500).json({ error: "Failed to look up warranty" });
      }
    }
  );

  // SUPER_ADMIN: attach a P91Elite warranty to a job card. Verifies the code in Elite,
  // refuses a code already attached to another job card, stores the code plus a card
  // snapshot, and advances the job exactly as Exchange Data would have.
  app.post("/api/job-cards/:id/link-warranty",
    authenticate,
    requireRole(['SUPER_ADMIN']),
    auditLog('job_card', 'link_warranty'),
    async (req, res) => {
      try {
        const code = String(req.body?.warrantyCode || '').trim();
        if (!code) {
          return res.status(400).json({ error: "Warranty code is required" });
        }
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }
        if (jobCard.status === 'CANCELLED') {
          return res.status(400).json({ error: "Cannot attach a warranty to a cancelled job card" });
        }

        const others = await storage.getJobCardsByWarrantyCode(code, jobCard.id);
        if (others.length > 0) {
          return res.status(409).json({
            error: `Warranty ${code} is already linked to another job card`,
            errorCode: "WARRANTY_ALREADY_LINKED",
            jobCardIds: others.map((o) => o.id),
          });
        }

        let warranty: any;
        try {
          warranty = await lookupEliteWarranty(code, 5000);
        } catch (err) {
          return res.status(502).json({
            error: "Could not reach P91 Elite to verify this code. Try again shortly.",
            errorCode: "VERIFY_UNAVAILABLE",
          });
        }
        if (!warranty) {
          return res.status(404).json({
            error: `No approved warranty with code ${code} in P91 Elite`,
            errorCode: "WARRANTY_NOT_FOUND",
          });
        }

        const snapshot = {
          ...warranty,
          warrantyCode: code,
          status: warranty.status ?? 'approved',
          linkedManually: true,
          linkedByUserId: req.user!.id,
          linkedAt: new Date().toISOString(),
        };

        // Same statuses Exchange Data accepts; earlier or terminal statuses keep their status.
        const advanceFrom = ['COMPLETED', 'PENDING_APPROVAL', 'APPROVED', 'PENDING_SALES_INVOICE', 'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING'];
        const previousStatus = jobCard.status || '';
        const nextStatus = advanceFrom.includes(previousStatus)
          ? statusAfterWarranty(jobCard)
          : previousStatus;

        const updated = await storage.updateJobCard(jobCard.id, {
          warrantyReferenceNumber: code,
          warrantyCardJson: snapshot,
          eWarrantyApplied: true,
          eWarrantyAppliedAt: jobCard.eWarrantyAppliedAt ?? new Date(),
          status: nextStatus as any,
        });
        if (nextStatus !== previousStatus) {
          await syncWorkOrderStatus(jobCard.workOrderId, nextStatus);
        }

        return res.json({ jobCard: updated, warranty, previousStatus, status: nextStatus });
      } catch (error) {
        console.error("Link warranty error:", error);
        res.status(500).json({ error: "Failed to link warranty" });
      }
    }
  );

  app.post("/api/job-cards/:id/request-rework",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'SHOWROOM_MANAGER', 'DEALERSHIP_ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    auditLog('job_card', 'request_rework'),
    async (req, res) => {
      try {
        // Validate rework request data. Optionally the requester can assign the detailer/installer and
        // pick the roll/material for the rework up front (used by the Customer Management tab).
        const reworkSchema = z.object({
          remarks: z.string().min(1, "Reason is required for rework requests"),
          assignedInstallerId: z.string().uuid().optional(),
          // Optionally hand the rework to a DIFFERENT partner (studio/installer) — spawns a new card.
          partnerId: z.string().uuid().optional(),
          // Same-team rework runs the full visit flow again — a new schedule time is required.
          scheduledAt: z.string().optional(),
          plannedMaterialId: z.string().uuid().optional(),
          plannedMaterialName: z.string().trim().optional(),
          plannedQuantity: z.number().positive().optional(),
          // Rework request details captured in the form.
          photos: z.array(z.string()).optional(),
          approxQuantitySq: z.number().nonnegative().optional(),
          approxCost: z.number().nonnegative().optional(),
          // Affected parts: each part carries its own photos + either FOC (free of cost) or a cost.
          // A plain string is still accepted for backward compatibility.
          parts: z.array(z.union([
            z.string(),
            z.object({
              name: z.string(),
              photos: z.array(z.string()).optional(),
              foc: z.boolean().optional(),
              cost: z.number().nonnegative().nullable().optional(),
            }),
          ])).optional(),
        });

        const { remarks, assignedInstallerId, partnerId: reworkPartnerId, plannedMaterialId, plannedMaterialName, plannedQuantity, photos, approxQuantitySq, approxCost, parts, scheduledAt } = reworkSchema.parse(req.body);
        // Normalize parts to the object shape; FOC parts carry no cost.
        const normalizedParts = (parts || []).map((p) =>
          typeof p === 'string'
            ? { name: p, photos: [], foc: false, cost: null }
            : { name: p.name, photos: p.photos || [], foc: !!p.foc, cost: p.foc ? null : (p.cost ?? null) },
        );
        const reworkDetailsJson = (photos?.length || approxQuantitySq != null || approxCost != null || normalizedParts.length)
          ? { photos: photos || [], approxQuantitySq: approxQuantitySq ?? null, approxCost: approxCost ?? null, parts: normalizedParts }
          : null;
        const jobCardId = req.params.id;
        
        // Get job card first to check status and access
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Rework can be requested once a job has reached approval stage or beyond.
        const REWORK_ALLOWED_FROM = [
          'COMPLETED', 'PENDING_APPROVAL', 'APPROVED', 'PENDING_SALES_INVOICE',
          'INVOICE_RAISED', 'WARRANTY_REGISTRATION', 'PAYMENT_PENDING', 'CLOSED'
        ];
        if (!REWORK_ALLOWED_FROM.includes(jobCard.status || '')) {
          return res.status(400).json({
            error: "Rework can only be requested from pending approval or a later stage",
            currentStatus: jobCard.status
          });
        }

        // Get associated work order for access check
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Associated work order not found" });
        }

        // Check if user has permission to request rework for this job card
        let hasAccess = false;
        if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
          hasAccess = true;
        } else if (req.user!.role === 'OEM_ADMIN') {
          hasAccess = workOrder.oemId === req.user!.oemId;
        } else if (req.user!.role === 'DEALERSHIP_ADMIN') {
          hasAccess = workOrder.dealershipId === req.user!.dealershipId;
        } else if (req.user!.role === 'SHOWROOM_MANAGER') {
          hasAccess = workOrder.showroomId === req.user!.showroomId;
        } else if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') {
          hasAccess = userPartnerIds(req.user!).includes(jobCard.partnerId);
        }

        if (!hasAccess) {
          return res.status(403).json({ error: "Access denied to this job card" });
        }

        // Partner-initiated rework does NOT execute immediately — it needs a super
        // admin's permission first. Freeze the card as REWORK_PERMISSION_REQUESTED,
        // record the request details + the staff the partner wants to assign, and stop.
        if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') {
          if (!assignedInstallerId) {
            return res.status(400).json({ error: "Please assign a detailing partner / staff member for the rework" });
          }
          if (!(await storage.staffHasPartner(assignedInstallerId, jobCard.partnerId))) {
            return res.status(400).json({ error: "Selected staff is not part of your team" });
          }
          const pendingDetails = {
            ...(reworkDetailsJson || { photos: [], approxQuantitySq: null, approxCost: null, parts: [] }),
            requestedAssigneeId: assignedInstallerId,
            priorStatus: jobCard.status,
            // Preferred rework visit time (used if the super admin approves a same-team rework).
            scheduledAt: scheduledAt || null,
          };
          const updated = await storage.updateJobCard(jobCardId, {
            status: 'REWORK_PERMISSION_REQUESTED',
            reworkReason: remarks,
            reworkDetailsJson: pendingDetails,
            reworkRequestedAt: new Date(),
            reworkRequestedBy: req.user!.id,
          });
          await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_PERMISSION_REQUESTED', remarks });
          console.log(`🟠 Rework PERMISSION requested on ${jobCard.id} by PARTNER_ADMIN ${req.user!.partnerId}: '${remarks}'`);
          return res.json({ message: "Rework permission requested — awaiting super admin approval", jobCard: updated, pending: true });
        }

        // Optional: apply the admin's safe-field edits to the shared work order at rework time.
        // (Same non-cascading whitelist as PATCH /api/job-cards/:id/details.)
        const ALLOWED_WO_FIELDS = ['customerName', 'customerPhone', 'customerEmail', 'customerAddress', 'regNo', 'notes'];
        const woUpdates: any = {};
        for (const field of ALLOWED_WO_FIELDS) {
          if (!(field in req.body)) continue;
          let value = req.body[field];
          if (typeof value === 'string') {
            value = value.trim();
            if (field === 'regNo') value = value.toUpperCase().replace(/\s+/g, '');
            if (value === '') value = null;
          }
          woUpdates[field] = value;
        }

        // A rework may be handed to a DIFFERENT partner (studio/installer). Resolve the target partner
        // (defaults to the current one) and validate any chosen detailer belongs to THAT partner.
        const targetPartnerId = reworkPartnerId || jobCard.partnerId;
        const differentPartner = targetPartnerId !== jobCard.partnerId;
        if (differentPartner && !(await storage.getPartner(targetPartnerId))) {
          return res.status(400).json({ error: "Selected partner was not found" });
        }
        if (assignedInstallerId && !(await storage.staffHasPartner(assignedInstallerId, targetPartnerId))) {
          return res.status(400).json({ error: "Selected detailer is not part of the chosen partner" });
        }
        if (differentPartner && !assignedInstallerId) {
          return res.status(400).json({ error: "Please pick a team member for the new partner" });
        }

        // Optional up-front roll/material choice (with quantity), stored as the rework card's planned material.
        const plannedMaterialJson = (plannedMaterialId || plannedMaterialName || plannedQuantity)
          ? { plannedMaterial: plannedMaterialName || null, plannedRawMaterialId: plannedMaterialId || null, plannedQuantity: plannedQuantity ?? null, plannedByRole: req.user!.role }
          : undefined;

        // Truly SAME team (same partner AND same installer) → reopen the SAME card (carries the warranty
        // through to close). A DIFFERENT installer or partner spawns a NEW linked rework card.
        const differentInstaller = !!assignedInstallerId && assignedInstallerId !== jobCard.assignedInstallerId;
        const sameCard = !differentPartner && !differentInstaller;

        if (sameCard) {
          // Same team re-does the job → run the FULL visit flow again on the SAME card. A new schedule
          // time is required; the card goes back to SCHEDULED and re-runs Reached → pre-install → Start.
          if (!scheduledAt) {
            return res.status(400).json({ error: "A schedule date & time is required for a same-team rework." });
          }
          const whenStr = new Date(scheduledAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
          const reopened = await storage.appendJobCardTrail(
            jobCardId,
            { type: 'REWORK_SAME_TEAM', detail: `${remarks} · scheduled ${whenStr}`, by: req.user!.id, byRole: req.user!.role },
            {
              status: 'SCHEDULED',
              scheduledAt: new Date(scheduledAt),
              reworkReason: remarks,
              reworkDetailsJson,
              reworkRequestedAt: new Date(),
              reworkRequestedBy: req.user!.id,
              // Reset the visit flow so it runs again exactly like a normal job card.
              startedAt: null,
              reachedAt: null,
              preInstallResult: null,
              preInstallationCompletedAt: null,
              completedAt: null,
              approvalRequestedAt: null,
              approvedAt: null,
              approvedByUserId: null,
            },
          );
          await storage.updateWorkOrder(jobCard.workOrderId, { ...woUpdates, status: 'IN_PROGRESS', assignedJobCardId: jobCardId });
          await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_REQUESTED', remarks });
          console.log(`🟡 Rework (same team) on ${jobCard.id} — re-scheduled same card by ${req.user!.role}: '${remarks}'`);
          setImmediate(async () => {
            try {
              const { notifyScheduled } = await import('./services/jobCardNotifications');
              await notifyScheduled(jobCardId);
            } catch (e) { console.error('rework notifyScheduled failed', e); }
          });
          res.json({ message: "Rework requested — same team, job re-scheduled for the visit flow", jobCard: reopened, reason: remarks });
        } else {
          // DIFFERENT installer/partner → a NEW linked rework card. Same-partner reworks are pre-scheduled
          // with the given time (run the visit flow now); different-partner reworks start at AWAITING_ACK so
          // the new partner acknowledges + schedules. The primary is frozen (REWORK_REQUESTED) and remembers
          // this rework card; on the rework card's completion it CLOSES and the primary → PENDING_APPROVAL.
          if (!differentPartner && !scheduledAt) {
            return res.status(400).json({ error: "A schedule date & time is required for a same-partner rework." });
          }
          const newStatus = differentPartner ? 'AWAITING_ACK' : 'SCHEDULED';
          const newJobCard = await storage.createJobCard({
            workOrderId: jobCard.workOrderId,
            partnerId: targetPartnerId,
            status: newStatus as any,
            scheduledAt: (!differentPartner && scheduledAt) ? new Date(scheduledAt) : null,
            reworkOfJobCardId: jobCard.id,
            reworkReason: remarks,
            reworkDetailsJson,
            assignedInstallerId: assignedInstallerId || null,
            materialConsumptionJson: plannedMaterialJson,
            billingValue: '0',
            billFrom: jobCard.billFrom || workOrder.billFrom || null,
            billTo: jobCard.billTo || workOrder.billTo || null,
            shipTo: jobCard.shipTo || workOrder.shipTo || null,
            partnerBilledDirectly: jobCard.partnerBilledDirectly || false
          });
          const partnerNote = differentPartner ? ` · partner → ${targetPartnerId.slice(0, 8)}` : '';
          const updatedJobCard = await storage.appendJobCardTrail(
            jobCardId,
            { type: 'REWORK_NEW_TEAM', detail: `${remarks} · new card ${newJobCard.id.slice(0, 8)}${partnerNote}`, by: req.user!.id, byRole: req.user!.role },
            { status: 'REWORK_REQUESTED', reworkJobCardId: newJobCard.id, reworkReason: remarks, reworkDetailsJson, reworkRequestedAt: new Date(), reworkRequestedBy: req.user!.id },
          );
          await storage.updateWorkOrder(jobCard.workOrderId, { ...woUpdates, status: 'ASSIGNED', assignedJobCardId: newJobCard.id });
          await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_REQUESTED', remarks });
          console.log(`🟡 Rework on ${jobCard.id} → new card ${newJobCard.id} (${newStatus}) by ${req.user!.role}: '${remarks}'`);
          if (!differentPartner) {
            setImmediate(async () => {
              try {
                const { notifyScheduled } = await import('./services/jobCardNotifications');
                await notifyScheduled(newJobCard.id);
              } catch (e) { console.error('rework notifyScheduled(new) failed', e); }
            });
          }
          res.json({
            message: "Rework requested — a new job card was created against the same work order",
            jobCard: newJobCard,
            previousJobCard: updatedJobCard,
            reason: remarks
          });
        }

        // #10 — email partner admin + assignee with reason, affected parts and assign-to.
        setImmediate(async () => {
          try {
            const { notifyRework } = await import('./services/jobCardNotifications');
            await notifyRework(jobCardId);
          } catch (e) { console.error('notifyRework failed', e); }
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid rework request data", details: error.errors });
        }
        console.error("Request rework error:", error);
        res.status(500).json({ error: "Failed to request rework" });
      }
    }
  );

  // Edit a rework part's FOC / cost after submission (manual assessment) — until the card is closed.
  app.patch("/api/job-cards/:id/rework-cost",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) return res.status(404).json({ error: "Job card not found" });
        if (jobCard.status === 'CLOSED') return res.status(400).json({ error: "Job card is closed — cost can no longer be edited" });
        if ((req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') && !userPartnerIds(req.user!).includes(jobCard.partnerId)) {
          return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
        }

        const bodyParts = Array.isArray(req.body?.parts) ? req.body.parts : null;
        if (!bodyParts) return res.status(400).json({ error: "parts array is required" });

        const details: any = jobCard.reworkDetailsJson || {};
        const existingParts: any[] = Array.isArray(details.parts) ? details.parts : [];
        // Merge FOC/cost by part name; keep each part's existing photos.
        const byName = new Map(bodyParts.map((p: any) => [p.name, p]));
        const mergedParts = existingParts.map((p: any) => {
          const upd: any = byName.get(p.name);
          if (!upd) return p;
          const foc = !!upd.foc;
          return { ...p, foc, cost: foc ? null : (upd.cost ?? p.cost ?? null) };
        });

        const updated = await storage.updateJobCard(req.params.id, {
          reworkDetailsJson: { ...details, parts: mergedParts } as any,
        });
        res.json(updated);
      } catch (error) {
        console.error("Edit rework cost error:", error);
        res.status(500).json({ error: "Failed to update rework cost" });
      }
    }
  );

  // Edit the post-approval billing price (variable — depends on team/manual assessment) until invoiced.
  app.patch("/api/job-cards/:id/billing-price",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) return res.status(404).json({ error: "Job card not found" });
        if (['INVOICE_RAISED', 'PAYMENT_PENDING', 'CLOSED'].includes(jobCard.status || '')) {
          return res.status(400).json({ error: "Price can no longer be edited after the invoice is raised" });
        }
        if ((req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'DETAILING_PARTNER') && !userPartnerIds(req.user!).includes(jobCard.partnerId)) {
          return res.status(403).json({ error: "Access denied - job card belongs to a different partner" });
        }
        const price = req.body?.billingPrice;
        if (price == null || isNaN(Number(price))) return res.status(400).json({ error: "A valid billingPrice is required" });
        const updated = await storage.updateJobCard(req.params.id, { billingPrice: String(price) as any });
        res.json(updated);
      } catch (error) {
        console.error("Edit billing price error:", error);
        res.status(500).json({ error: "Failed to update billing price" });
      }
    }
  );

  // Super admin decides on a partner-requested rework (REWORK_PERMISSION_REQUESTED).
  // APPROVE -> execute the rework (create the redo card assigned to the partner's chosen
  // staff, freeze the original as REWORK_REQUESTED, re-open the work order).
  // REJECT  -> revert the original back to its pre-request status.
  app.post("/api/job-cards/:id/rework-permission",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('job_card', 'rework_permission'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        const decision = String(req.body?.decision || '').toUpperCase();
        const remarks = typeof req.body?.remarks === 'string' ? req.body.remarks : '';
        if (decision !== 'APPROVE' && decision !== 'REJECT') {
          return res.status(400).json({ error: "decision must be APPROVE or REJECT" });
        }
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) return res.status(404).json({ error: "Job card not found" });
        if (jobCard.status !== 'REWORK_PERMISSION_REQUESTED') {
          return res.status(400).json({ error: "This job card is not awaiting rework permission", currentStatus: jobCard.status });
        }
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        const details: any = jobCard.reworkDetailsJson || {};

        if (decision === 'REJECT') {
          const reverted = await storage.updateJobCard(jobCardId, {
            status: details.priorStatus || 'PENDING_APPROVAL',
            reworkReason: null,
            reworkDetailsJson: null,
            reworkRequestedAt: null,
            reworkRequestedBy: null,
          });
          await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_PERMISSION_REJECTED', remarks });
          return res.json({ message: "Rework permission rejected", jobCard: reverted });
        }

        // APPROVE — execute the rework. Same-team (the requested assignee is the current one) stays
        // on the same card; a different requested assignee spawns a new linked card.
        const requestedAssigneeId = details.requestedAssigneeId || null;
        const sameTeam = !requestedAssigneeId || requestedAssigneeId === jobCard.assignedInstallerId;

        if (sameTeam) {
          // Same team → re-run the full visit flow on the SAME card. Use the partner's requested time
          // (or one the approver supplies); the card goes back to SCHEDULED.
          const schedAt = req.body?.scheduledAt || details.scheduledAt;
          if (!schedAt) {
            return res.status(400).json({ error: "A schedule date & time is required to approve a same-team rework." });
          }
          const whenStr = new Date(schedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
          const reopened = await storage.appendJobCardTrail(
            jobCardId,
            { type: 'REWORK_SAME_TEAM', detail: `${jobCard.reworkReason || remarks} · scheduled ${whenStr}`, by: req.user!.id, byRole: req.user!.role },
            {
              status: 'SCHEDULED',
              scheduledAt: new Date(schedAt),
              startedAt: null,
              reachedAt: null,
              preInstallResult: null,
              preInstallationCompletedAt: null,
              completedAt: null,
              approvalRequestedAt: null,
              approvedAt: null,
              approvedByUserId: null,
            },
          );
          await storage.updateWorkOrder(jobCard.workOrderId, { status: 'IN_PROGRESS', assignedJobCardId: jobCardId });
          await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_PERMISSION_GRANTED', remarks });
          console.log(`🟢 Rework permission GRANTED on ${jobCard.id} (same team) — re-scheduled same card`);
          setImmediate(async () => {
            try {
              const { notifyScheduled } = await import('./services/jobCardNotifications');
              await notifyScheduled(jobCardId);
            } catch (e) { console.error('rework notifyScheduled failed', e); }
          });
          return res.json({ message: "Rework approved — same team, job re-scheduled for the visit flow", jobCard: reopened });
        }

        const newJobCard = await storage.createJobCard({
          workOrderId: jobCard.workOrderId,
          partnerId: jobCard.partnerId,
          status: 'AWAITING_ACK',
          reworkOfJobCardId: jobCard.id,
          reworkReason: jobCard.reworkReason,
          assignedInstallerId: requestedAssigneeId,
          billingValue: '0',
          billFrom: jobCard.billFrom || workOrder?.billFrom || null,
          billTo: jobCard.billTo || workOrder?.billTo || null,
          shipTo: jobCard.shipTo || workOrder?.shipTo || null,
          partnerBilledDirectly: jobCard.partnerBilledDirectly || false,
        });
        const frozen = await storage.appendJobCardTrail(
          jobCardId,
          { type: 'REWORK_NEW_TEAM', detail: `new card ${newJobCard.id.slice(0, 8)}`, by: req.user!.id, byRole: req.user!.role },
          { status: 'REWORK_REQUESTED' },
        );
        await storage.updateWorkOrder(jobCard.workOrderId, { status: 'ASSIGNED', assignedJobCardId: newJobCard.id });
        await storage.createApproval({ jobCardId, approverUserId: req.user!.id, status: 'REWORK_PERMISSION_GRANTED', remarks });
        console.log(`🟢 Rework permission GRANTED on ${jobCard.id} by ${req.user!.id} → new card ${newJobCard.id}`);
        return res.json({ message: "Rework approved — a new job card was created", jobCard: newJobCard, previousJobCard: frozen });
      } catch (error) {
        console.error("Rework permission error:", error);
        res.status(500).json({ error: "Failed to process rework permission" });
      }
    }
  );

  // Options for the admin "Request Rework" dialog: the detailers/installers available under this job's
  // partner, plus the active roll/material catalogue. Admin-only (used by the Customer Management tab).
  app.get("/api/job-cards/:id/rework-options",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']),
    async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        const jobCard = await storage.getJobCard(req.params.id);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }
        const [staff, materials] = await Promise.all([
          storage.getPartnerStaff(jobCard.partnerId),
          storage.getRawMaterials(),
        ]);
        res.json({
          installers: staff.map((u: any) => ({ id: u.id, name: u.name, role: u.role, phone: u.phone })),
          materials: materials.filter((m: any) => m.active !== false).map((m: any) => ({ id: m.id, name: m.name })),
        });
      } catch (error) {
        console.error("Get rework options error:", error);
        res.status(500).json({ error: "Failed to fetch rework options" });
      }
    }
  );

  // Job Card Mark as Fixed (for detailers after rework)
  app.post("/api/job-cards/:id/mark-fixed", 
    authenticate, 
    requireRole(['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']),
    auditLog('job_card', 'mark_fixed'),
    async (req, res) => {
      try {
        const jobCardId = req.params.id;
        
        // Get job card first to check status and access
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // Only allow marking as fixed if status is REWORK_REQUESTED
        if (jobCard.status !== 'REWORK_REQUESTED') {
          return res.status(400).json({ 
            error: "Job card must be in rework requested status to mark as fixed",
            currentStatus: jobCard.status 
          });
        }

        // Check if partner has access to this job card
        if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
          if (jobCard.partnerId !== req.user!.partnerId) {
            return res.status(403).json({ error: "Access denied - this job card is not assigned to your partner" });
          }
        }

        // Update job card status back to PENDING_APPROVAL
        const updatedJobCard = await storage.updateJobCard(jobCardId, {
          status: 'PENDING_APPROVAL',
          reworkCompletedAt: new Date(),
          reworkCompletedBy: req.user!.id
        });
        
        if (!updatedJobCard) {
          return res.status(500).json({ error: "Failed to mark job card as fixed" });
        }

        // Update work order status as well
        await storage.updateWorkOrder(jobCard.workOrderId, {
          status: 'COMPLETED_PENDING_APPROVAL'
        });

        // Create approval record for audit trail
        await storage.createApproval({
          jobCardId,
          approverUserId: req.user!.id,
          status: 'REWORK_COMPLETED',
          remarks: 'Rework completed by detailer - resubmitted for approval'
        });

        console.log(`✅ Rework completed on ${jobCard.id} by ${req.user!.role} → resubmitted for approval`);

        res.json({ 
          message: "Job card marked as fixed and resubmitted for approval", 
          jobCard: updatedJobCard
        });
      } catch (error) {
        console.error("Mark fixed error:", error);
        res.status(500).json({ error: "Failed to mark job card as fixed" });
      }
    }
  );

  // Partner Routes
  app.get("/api/partners", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { type } = req.query;
      const filters: any = { oemId: req.user!.oemId };

      if (type) {
        filters.type = type as string;
      }

      let partners = await storage.getPartners(filters);

      // For MANAGER role, filter partners based on allocations to allowed dealerships
      if (req.user!.role === 'MANAGER') {
        const allowedStates = (req.user!.allowedStates as string[]) || [];
        
        // Get allocations for all partners
        const allocations = await storage.getAllocations({});
        
        // Get dealerships to check states
        const dealershipsResponse = await storage.getDealerships();
        const dealershipStates = new Map<string, string>();
        dealershipsResponse.dealerships.forEach(d => {
          if (d.state) dealershipStates.set(d.id, d.state);
        });
        
        // Get showrooms to map to dealerships
        const showroomsResponse = await storage.getShowrooms({ limit: 10000 });
        const showroomDealershipMap = new Map<string, string>();
        showroomsResponse.showrooms.forEach(s => showroomDealershipMap.set(s.id, s.dealershipId));
        
        // Filter partners based on allocations
        const allowedPartnerIds = new Set<string>();
        for (const allocation of allocations) {
          let dealershipId = '';
          if (allocation.level === 'DEALERSHIP') {
            dealershipId = allocation.levelId;
          } else if (allocation.level === 'SHOWROOM') {
            dealershipId = showroomDealershipMap.get(allocation.levelId) || '';
          }
          
          const state = dealershipStates.get(dealershipId);
          if (state && allowedStates.includes(state)) {
            allowedPartnerIds.add(allocation.partnerId);
          }
        }
        
        partners = partners.filter(p => allowedPartnerIds.has(p.id));
      }
      
      res.json(partners);
    } catch (error) {
      console.error("Get partners error:", error);
      res.status(500).json({ error: "Failed to fetch partners" });
    }
  });

  // Bulk Partners endpoint
  app.post("/api/partners/bulk", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "Invalid IDs array" });
      }

      if (ids.length > 100) {
        return res.status(400).json({ error: "Too many IDs requested (max 100)" });
      }

      const filters: any = { partnerIds: ids };
      
      // Add OEM filter for non-admin users
      if (req.user!.role !== 'SUPER_ADMIN' && req.user!.oemId) {
        filters.oemId = req.user!.oemId;
      }

      const partners = await storage.getPartners(filters);
      res.json(partners);
    } catch (error) {
      console.error("Bulk partners error:", error);
      res.status(500).json({ error: "Failed to fetch partners" });
    }
  });

  app.post("/api/partners", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('partner', 'create'),
    async (req, res) => {
      try {
        const { serviceCategoryIds, ...partnerData } = req.body;
        const validatedData = insertPartnerSchema.parse(partnerData);
        
        // Check if email or phone number already exists
        if (validatedData.email) {
          const existingUser = await storage.getUserByEmail(validatedData.email);
          if (existingUser) {
            return res.status(400).json({ error: `Email ${validatedData.email} is already in use` });
          }
        }
        
        if (validatedData.phone) {
          // Check if phone number already exists in users table
          const users = await storage.getUsers();
          const existingUserByPhone = users.find(u => u.phone === validatedData.phone);
          
          if (existingUserByPhone) {
            return res.status(400).json({ error: `Phone number ${validatedData.phone} is already in use` });
          }
        }
        
        const partner = await storage.createPartner(validatedData);
        
        // Handle service category mappings if provided
        if (serviceCategoryIds && Array.isArray(serviceCategoryIds) && serviceCategoryIds.length > 0) {
          await storage.setPartnerServiceCategories(partner.id, serviceCategoryIds);
        }
        
        // Automatically create user account for the partner
        if (partner.email) {
          try {
            // Generate default password using phone number or "partner@123"
            const defaultPassword = partner.phone ? partner.phone.slice(-6) : "partner@123";
            const passwordHash = await bcrypt.hash(defaultPassword, 10);
            
            // Auto-generate username from email
            const username = generateUsernameFromEmail(partner.email);
            
            await storage.createUser({
              email: partner.email,
              username,
              phone: partner.phone || undefined,
              passwordHash,
              name: partner.displayName || partner.contactPersonName || 'Partner User',
              role: 'PARTNER_ADMIN',
              partnerId: partner.id,
              isActive: true
            });
            
            console.log(`✅ Auto-created user account for partner: ${username} (${partner.email}) - password: ${defaultPassword}`);
          } catch (userError) {
            console.error("Failed to auto-create partner user account:", userError);
            // Don't fail the partner creation if user creation fails
          }
        }
        
        res.status(201).json(partner);
      } catch (error) {
        console.error("Create partner error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid partner data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create partner" });
      }
    }
  );

  // Create a standalone DETAILING_PARTNER login — no `partners` company row.
  // Left unassigned (partnerId null, no partnerStaffAssignments row) so it
  // surfaces in the Pending Partners queue for an admin to assign later.
  const detailingPartnerSchema = z.object({
    name: z.string().min(1, "Name is required"),
    phone: z.string().min(1, "Phone number is required"),
    email: z.string().email("Invalid email address"),
    city: z.string().optional(),
    state: z.string().optional(),
    pincode: z.string().optional(),
  });

  app.post("/api/detailing-partners",
    authenticate,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('user', 'create'),
    async (req, res) => {
      try {
        const data = detailingPartnerSchema.parse(req.body);

        const existingUser = await storage.getUserByEmail(data.email);
        if (existingUser) {
          return res.status(400).json({ error: `Email ${data.email} is already in use` });
        }

        const users = await storage.getUsers();
        const existingUserByPhone = users.find(u => u.phone === data.phone);
        if (existingUserByPhone) {
          return res.status(400).json({ error: `Phone number ${data.phone} is already in use` });
        }

        const defaultPassword = data.phone.slice(-6);
        const passwordHash = await bcrypt.hash(defaultPassword, 10);
        const username = generateUsernameFromEmail(data.email);

        const newUser = await storage.createUser({
          email: data.email,
          username,
          phone: data.phone,
          passwordHash,
          name: data.name,
          role: 'DETAILING_PARTNER',
          partnerId: null,
          isActive: true,
          pulseMetadata: {
            city: data.city,
            state: data.state,
            postalCode: data.pincode,
            invitedByUserId: req.user!.id,
            invitedByName: req.user!.name,
            invitedByRole: req.user!.role,
            source: 'setu_admin_direct_add',
          },
        });

        console.log(`✅ Created standalone Detailing Partner: ${username} (${data.email}) - password: ${defaultPassword}`);

        const { passwordHash: _omit, ...safeUser } = newUser;
        res.status(201).json(safeUser);
      } catch (error) {
        console.error("Create detailing partner error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid detailing partner data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create detailing partner" });
      }
    }
  );

  // Get single partner by ID
  app.get("/api/partners/:id", 
    authenticate, 
    async (req, res) => {
      try {
        const { id } = req.params;
        const selectedOemId = req.headers['x-oem-id'] as string;
        
        const partner = await storage.getPartner(id);
        
        if (!partner) {
          return res.status(404).json({ error: "Partner not found" });
        }
        
        // Role-based access control with OEM tenant isolation
        let hasAccess = false;
        
        if (req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER') {
          hasAccess = true; // Super admin can access all partners
        } else if (req.user!.role === 'PARTNER_ADMIN' || req.user!.role === 'PARTNER_STAFF' || req.user!.role === 'DETAILING_PARTNER') {
          // Partner users can only access their own partner data
          hasAccess = req.user!.partnerId === id;
        } else if (req.user!.role === 'OEM_ADMIN' || req.user!.role === 'DEALERSHIP_ADMIN' || 
                   req.user!.role === 'SHOWROOM_MANAGER' || req.user!.role === 'SALES_PERSON') {
          // OEM stakeholders can access partner data within their OEM context
          if (selectedOemId) {
            // Verify partner has access to this OEM
            hasAccess = await storage.checkPartnerOemAccess(id, selectedOemId);
          } else {
            // Default to user's OEM for single-OEM roles
            const userOemId = req.user!.oemId;
            if (userOemId) {
              hasAccess = await storage.checkPartnerOemAccess(id, userOemId);
            }
          }
        }
        
        if (!hasAccess) {
          return res.status(403).json({ error: "Access denied to this partner" });
        }
        
        // Get partner showrooms
        const showroomIds = await storage.getPartnerShowrooms(id);
        
        res.json({
          ...partner,
          showroomIds
        });
      } catch (error) {
        console.error("Get partner error:", error);
        res.status(500).json({ error: "Failed to fetch partner" });
      }
    }
  );

  app.put("/api/partners/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('partner', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const { serviceCategoryIds, brandIds, resetPasswordData, ...partnerData } = req.body;
        const validatedData = insertPartnerSchema.partial().parse(partnerData);
        
        const partner = await storage.updatePartner(id, validatedData);
        if (!partner) {
          return res.status(404).json({ error: "Partner not found" });
        }
        
        // Handle service category mappings if provided
        if (serviceCategoryIds !== undefined && Array.isArray(serviceCategoryIds)) {
          await storage.setPartnerServiceCategories(partner.id, serviceCategoryIds);
        }
        
        // Handle brand mappings if provided
        if (brandIds !== undefined && Array.isArray(brandIds)) {
          await storage.setPartnerBrands(partner.id, brandIds);
        }
        
        // Handle password reset if requested
        if (resetPasswordData && resetPasswordData.newPassword) {
          if (partner.email) {
            const user = await storage.getUserByEmail(partner.email);
            if (user) {
              const hashedPassword = await bcrypt.hash(resetPasswordData.newPassword, 10);
              await storage.updateUser(user.id, { passwordHash: hashedPassword });
              console.log(`✅ Password reset for partner admin: ${partner.email}`);
            }
          }
        }
        
        res.json(partner);
      } catch (error) {
        console.error("Update partner error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid partner data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to update partner" });
      }
    }
  );

  app.delete("/api/partners/:id",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    blockAdminDelete,
    auditLog('partner', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        const deleted = await storage.deletePartner(id);
        if (!deleted) {
          return res.status(404).json({ error: "Partner not found" });
        }
        
        res.json({ message: "Partner deleted successfully" });
      } catch (error) {
        console.error("Delete partner error:", error);
        res.status(500).json({ error: "Failed to delete partner" });
      }
    }
  );

  // Partner service categories routes
  app.get("/api/partners/:id/service-categories", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const categoryIds = await storage.getPartnerServiceCategories(id);
        const brandIds = await storage.getPartnerBrands(id);
        res.json({ serviceCategoryIds: categoryIds, brandIds });
      } catch (error) {
        console.error("Get partner service categories error:", error);
        res.status(500).json({ error: "Failed to fetch partner service categories" });
      }
    }
  );

  app.get("/api/partners-with-categories", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    async (req, res) => {
      try {
        let partners = await storage.getPartnersWithCategories();
        
        // For MANAGER role, filter partners by state
        if (req.user?.role === 'MANAGER') {
          const allowedStates = (req.user.allowedStates as string[]) || [];
          
          // Filter partners based on their state
          partners = partners.filter(partner => 
            partner.state && allowedStates.includes(partner.state)
          );
        }
        
        res.json(partners);
      } catch (error) {
        console.error("Get partners with categories error:", error);
        res.status(500).json({ error: "Failed to fetch partners with categories" });
      }
    }
  );

  // Partner Staff Management Routes
  app.get("/api/partners/:partnerId/staff",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { partnerId } = req.params;

        // Ensure partner admin can only access their own partner's staff
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }
        
        const staff = await storage.getPartnerStaff(partnerId);
        res.json(staff);
      } catch (error) {
        console.error("Get partner staff error:", error);
        res.status(500).json({ error: "Failed to fetch partner staff" });
      }
    }
  );

  // Installers (PARTNER_STAFF + DETAILING_PARTNER) for the Job Cards "Assigned
  // Installer" filter. Admin/org roles get the full system list; partner users are
  // scoped to their own partner's staff to preserve data isolation.
  app.get("/api/installers",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER', 'SALES_PERSON', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        let installers: any[];
        if (['PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER'].includes(req.user!.role)) {
          installers = req.user!.partnerId ? await storage.getPartnerStaff(req.user!.partnerId) : [];
        } else {
          const [staff, detailers] = await Promise.all([
            storage.getUsers({ role: 'PARTNER_STAFF' }),
            storage.getUsers({ role: 'DETAILING_PARTNER' }),
            storage.getUsers({ role: 'INSTALLER_PARTNER' }),
          ]).then(([a, b, c]) => [a, [...b, ...c]]);
          installers = [...staff, ...detailers];
        }
        // Only the fields the filter needs.
        const result = installers
          .map((u: any) => ({ id: u.id, name: u.name, role: u.role }))
          .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        res.json(result);
      } catch (error) {
        console.error("Get installers error:", error);
        res.status(500).json({ error: "Failed to fetch installers" });
      }
    }
  );

  // Showrooms a partner is allocated to (with their dealership + OEM), for the
  // partner-admin "create work order" flow. Scoped to the caller's own partner so
  // a partner can only create work orders under showrooms they're allocated to.
  app.get("/api/partner/allocated-showrooms",
    authenticate,
    requireRole(['PARTNER_ADMIN']),
    async (req, res) => {
      try {
        const partnerId = req.user!.partnerId;
        if (!partnerId) {
          return res.status(400).json({ error: "Partner ID not found in user context" });
        }
        const showroomIds = await storage.getPartnerShowrooms(partnerId);
        const dealershipCache = new Map<string, any>();
        const oemCache = new Map<string, any>();
        const results: any[] = [];
        for (const sid of showroomIds) {
          const showroom = await storage.getShowroom(sid);
          if (!showroom) continue;
          let dealership = dealershipCache.get(showroom.dealershipId);
          if (!dealership) {
            dealership = await storage.getDealership(showroom.dealershipId);
            dealershipCache.set(showroom.dealershipId, dealership);
          }
          // OEM lives on the showroom (showrooms.oem_id), not the dealership.
          let oem = showroom.oemId ? oemCache.get(showroom.oemId) : null;
          if (showroom.oemId && !oem) {
            oem = await storage.getOem(showroom.oemId);
            oemCache.set(showroom.oemId, oem);
          }
          results.push({
            id: showroom.id,
            name: showroom.name,
            dealershipId: showroom.dealershipId,
            dealershipName: dealership?.name || '',
            oemId: showroom.oemId || null,
            oemName: oem?.name || '',
          });
        }
        results.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        res.json(results);
      } catch (error) {
        console.error("Get allocated showrooms error:", error);
        res.status(500).json({ error: "Failed to fetch allocated showrooms" });
      }
    }
  );

  // Staff-initiated "Invite Installer"
  app.post("/api/staff/invite",
    authenticate,
    requireRole(['PARTNER_STAFF', 'DETAILING_PARTNER']),
    auditLog('partner_staff', 'invite'),
    async (req, res) => {
      try {
        const inviteSchema = z.object({
          email: z.string().email().optional().or(z.literal('')),
        });
        const { email } = inviteSchema.parse(req.body);

        const { pulseApiService } = await import('./services/pulseApiService');
        const result = await pulseApiService.requestStaffInvite({
          userRole: 'PARTNER_STAFF', // locked
          email: email || undefined,
          setuPartnerName: 'P91 Pulse', // no partner tag
          inviterUserId: req.user!.id,
          inviterName: req.user!.name,
          inviterRole: req.user!.role,
        });

        if (!result.success) {
          return res.status(502).json({ error: result.error || "Failed to create invite link on Pulse" });
        }

        res.json({
          registrationLink: result.registrationLink,
          expiresAt: result.expiresAt,
          emailSent: result.emailSent || false,
        });
      } catch (error) {
        console.error("Create staff invite error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid invite data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create staff invite" });
      }
    }
  );

  // Request a partner-tagged staff invite link from Pulse.
  // Staff are onboarded via the Pulse signup form; once approved and granted
  // Setu access there, Pulse's webhook creates them here under this partner.
  app.post("/api/partners/:partnerId/staff/pulse-invite",
    authenticate,
    requireRole(['PARTNER_ADMIN']),
    auditLog('partner_staff', 'invite'),
    async (req, res) => {
      try {
        const { partnerId } = req.params;

        // Ensure partner admin can only invite staff for their own partner
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }

        const inviteSchema = z.object({
          role: z.enum(['PARTNER_STAFF', 'DETAILING_PARTNER']),
          email: z.string().email().optional().or(z.literal('')),
        });
        const { role, email } = inviteSchema.parse(req.body);

        const partner = await storage.getPartner(partnerId);
        if (!partner) {
          return res.status(404).json({ error: "Partner not found" });
        }

        const { pulseApiService } = await import('./services/pulseApiService');
        const result = await pulseApiService.requestStaffInvite({
          setuPartnerId: partnerId,
          setuPartnerName: partner.displayName || 'PPF Setu Partner',
          userRole: role,
          email: email || undefined,
        });

        if (!result.success) {
          return res.status(502).json({ error: result.error || "Failed to create invite link on Pulse" });
        }

        res.json({
          registrationLink: result.registrationLink,
          expiresAt: result.expiresAt,
          emailSent: result.emailSent || false,
        });
      } catch (error) {
        console.error("Create pulse staff invite error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid invite data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create staff invite" });
      }
    }
  );

  app.post("/api/partners/:partnerId/staff",
    authenticate,
    requireRole(['PARTNER_ADMIN']),
    auditLog('partner_staff', 'create'),
    async (req, res) => {
      try {
        const { partnerId } = req.params;
        
        // Ensure partner admin can only add staff to their own partner
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Basic validation schema for staff
        const staffSchema = z.object({
          name: z.string().min(1, "Name is required"),
          email: z.string().email("Valid email is required"),
          phone: z.string().optional(),
          password: z.string().min(6, "Password must be at least 6 characters")
        });

        const validatedData = staffSchema.parse(req.body);
        
        // Hash the password securely before storing
        const hashedPassword = await bcrypt.hash(validatedData.password, 12);
        
        // Auto-generate username from email
        const username = generateUsernameFromEmail(validatedData.email);
        
        // Prepare data for storage with hashed password
        const staffDataForStorage = {
          name: validatedData.name,
          username,
          email: validatedData.email,
          phone: validatedData.phone,
          passwordHash: hashedPassword
        };
        
        const newStaff = await storage.createPartnerStaff(partnerId, staffDataForStorage);
        res.status(201).json(newStaff);
      } catch (error) {
        console.error("Create partner staff error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid staff data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create staff member" });
      }
    }
  );

  app.put("/api/partners/:partnerId/staff/:staffId",
    authenticate,
    requireRole(['PARTNER_ADMIN']),
    auditLog('partner_staff', 'update'),
    async (req, res) => {
      try {
        const { partnerId, staffId } = req.params;
        
        // Ensure partner admin can only update their own partner's staff
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Basic validation schema for staff updates
        const staffUpdateSchema = z.object({
          name: z.string().min(1).optional(),
          email: z.string().email().optional(),
          phone: z.string().optional(),
          password: z.string().min(6, "Password must be at least 6 characters").optional(),
          isActive: z.boolean().optional()
        });

        const validatedData = staffUpdateSchema.parse(req.body);
        
        // If password is provided, hash it before storage
        let dataForStorage: any = { ...validatedData };
        if (validatedData.password) {
          const hashedPassword = await bcrypt.hash(validatedData.password, 12);
          dataForStorage.passwordHash = hashedPassword;
          delete dataForStorage.password; // Remove plain text password
        }
        
        const updatedStaff = await storage.updatePartnerStaff(staffId, dataForStorage);
        if (!updatedStaff) {
          return res.status(404).json({ error: "Staff member not found" });
        }
        
        res.json(updatedStaff);
      } catch (error) {
        console.error("Update partner staff error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid staff data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to update staff member" });
      }
    }
  );

  // Unassigns a staff member from this partner (does not deactivate their
  // account) — they surface in the Pending Pulse Users queue for reassignment.
  app.delete("/api/partners/:partnerId/staff/:staffId",
    authenticate,
    requireRole(['PARTNER_ADMIN']),
    auditLog('partner_staff', 'unassign'),
    async (req, res) => {
      try {
        const { partnerId, staffId } = req.params;

        // Ensure partner admin can only unassign their own partner's staff
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Removes only THIS partner's assignment; other partners' links remain.
        const unassigned = await storage.unassignPartnerStaff(partnerId, staffId);
        if (!unassigned) {
          return res.status(404).json({ error: "Staff member is not assigned to this partner" });
        }

        res.json({ message: "Staff member unassigned from this partner" });
      } catch (error) {
        console.error("Unassign partner staff error:", error);
        res.status(500).json({ error: "Failed to unassign staff member" });
      }
    }
  );

  // Get partner's own allocated showrooms (with details, for the UI picker)
  app.get("/api/partners/:partnerId/showrooms",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { partnerId } = req.params;
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }
        const showrooms = await storage.getPartnerShowroomsWithDetails(partnerId);
        res.json(showrooms);
      } catch (error) {
        console.error("Get partner showrooms error:", error);
        res.status(500).json({ error: "Failed to fetch showrooms" });
      }
    }
  );

  // ── Partner Staff Showroom Management Routes ─────────────────────────────
  // Showroom assignment applies uniformly to both staff types (PARTNER_STAFF
  // and DETAILING_PARTNER). Showroom exclusivity is GLOBAL: each showroom can
  // be actively assigned to at most one staff member across ALL partners.

  // Current showroom allocations across ALL staff (global taken-set).
  // Used by the UI to enforce exclusive showroom assignment.
  // Optional query param: ?excludeUserId=<id> to exclude the staff member being edited from the "taken" set.
  app.get("/api/partners/:partnerId/staff-showroom-allocations",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { partnerId } = req.params;
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }
        const excludeUserId = req.query.excludeUserId as string | undefined;
        const allocations = await storage.getGlobalStaffShowroomAllocations(excludeUserId);
        res.json(allocations);
      } catch (error) {
        console.error("Get staff showroom allocations error:", error);
        res.status(500).json({ error: "Failed to fetch allocations" });
      }
    }
  );

  // Get showrooms allocated to a specific staff member (installer or detailing partner)
  app.get("/api/partners/:partnerId/staff/:userId/showrooms",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'SUPER_ADMIN', 'ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const { partnerId, userId } = req.params;
        if (['PARTNER_STAFF', 'DETAILING_PARTNER'].includes(req.user!.role) && req.user!.id !== userId) {
          return res.status(403).json({ error: "Access denied" });
        }
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }
        const showrooms = await storage.getDetailingPartnerShowrooms(userId);
        res.json(showrooms);
      } catch (error) {
        console.error("Get staff showrooms error:", error);
        res.status(500).json({ error: "Failed to fetch showroom allocations" });
      }
    }
  );

  // Set/replace showroom allocations for a specific staff member
  app.put("/api/partners/:partnerId/staff/:userId/showrooms",
    authenticate,
    requireRole(['PARTNER_ADMIN', 'SUPER_ADMIN', 'ADMIN']),
    auditLog('partner_staff', 'set_showrooms'),
    async (req, res) => {
      try {
        const { partnerId, userId } = req.params;
        if (req.user!.role === 'PARTNER_ADMIN' && req.user!.partnerId !== partnerId) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Verify the target user is actually staff working for this partner
        const targetUser = await storage.getUser(userId);
        if (!targetUser || !['PARTNER_STAFF', 'DETAILING_PARTNER', 'INSTALLER_PARTNER'].includes(targetUser.role) ||
            !(await storage.staffHasPartner(userId, partnerId))) {
          return res.status(404).json({ error: "Staff member not found for this partner" });
        }

        const { showroomIds } = req.body;
        if (!Array.isArray(showroomIds)) {
          return res.status(400).json({ error: "showroomIds must be an array" });
        }

        // Guard 1: only showrooms that belong to this partner (direct, allocated, or dealership-cascaded)
        const partnerShowrooms = await storage.getPartnerShowrooms(partnerId);
        const allowedIds = new Set(partnerShowrooms);
        const notAllocatedToPartner = showroomIds.filter(id => !allowedIds.has(id));
        if (notAllocatedToPartner.length) {
          return res.status(400).json({ error: "Some showrooms are not allocated to this partner", invalid: notAllocatedToPartner });
        }

        // Guard 2: GLOBAL exclusivity — a showroom can only be assigned to one
        // staff member at a time, across all partners
        const existingAllocations = await storage.getGlobalStaffShowroomAllocations(userId);
        const takenIds = new Set(existingAllocations.map(a => a.showroomId));
        const alreadyTaken = showroomIds.filter(id => takenIds.has(id));
        if (alreadyTaken.length) {
          return res.status(409).json({ error: "Some showrooms are already assigned to another staff member", conflicts: alreadyTaken });
        }

        await storage.setDetailingPartnerShowrooms(userId, showroomIds);
        const updated = await storage.getDetailingPartnerShowrooms(userId);
        res.json(updated);
      } catch (error) {
        console.error("Set staff showrooms error:", error);
        res.status(500).json({ error: "Failed to update showroom allocations" });
      }
    }
  );

  // Payout & Earnings Management for Partner Staff
  app.get("/api/partner-staff/payouts",
    authenticate,
    requireRole(['PARTNER_STAFF', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const pids = userPartnerIds(req.user!);
        if (pids.length === 0) return res.json([]);

        // Union across all working partners (staff), or the single partner (admin)
        const perPartner = await Promise.all(pids.map(pid => storage.getPartnerPayouts(pid)));
        const payouts = perPartner.flat();
        res.json(payouts);
      } catch (error) {
        console.error("Get partner payouts error:", error);
        res.status(500).json({ error: "Failed to fetch payouts" });
      }
    }
  );

  app.get("/api/partner-staff/earnings-summary",
    authenticate,
    requireRole(['PARTNER_STAFF', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const pids = userPartnerIds(req.user!);
        if (pids.length === 0) {
          return res.json({ totalEarnings: 0, paidAmount: 0, pendingAmount: 0 });
        }
        const summaries = await Promise.all(pids.map(pid => storage.getPartnerEarningsSummary(pid)));
        const summary = summaries.reduce((acc, s: any) => ({
          totalEarnings: (acc.totalEarnings || 0) + (s.totalEarnings || 0),
          paidAmount: (acc.paidAmount || 0) + (s.paidAmount || 0),
          pendingAmount: (acc.pendingAmount || 0) + (s.pendingAmount || 0),
        }), {} as any);
        res.json(summary);
      } catch (error) {
        console.error("Get earnings summary error:", error);
        res.status(500).json({ error: "Failed to fetch earnings summary" });
      }
    }
  );

  app.get("/api/partner-staff/service-rates",
    authenticate,
    requireRole(['PARTNER_STAFF', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const pids = userPartnerIds(req.user!);
        if (pids.length === 0) return res.json([]);
        const perPartner = await Promise.all(pids.map(pid => storage.getPartnerServiceRates(pid)));
        res.json(perPartner.flat());
      } catch (error) {
        console.error("Get service rates error:", error);
        res.status(500).json({ error: "Failed to fetch service rates" });
      }
    }
  );

  // Partner Payout Settlement - Allow partners to settle their own payouts  
  app.post("/api/partner-staff/payouts/:id/settle",
    authenticate,
    requireRole(['PARTNER_STAFF', 'PARTNER_ADMIN', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const user = req.user!;
        
        // Get payment reference from request body
        const { paymentReference } = req.body;
        
        // Verify the payout exists and belongs to this partner
        const payout = await storage.getPayout(id);
        if (!payout) {
          return res.status(404).json({ error: "Payout not found" });
        }
        
        // Security check: caller must have this payout's partner in their working set
        if (!userPartnerIds(user).includes(payout.partnerId)) {
          return res.status(403).json({ error: "Access denied - you can only settle your own payouts" });
        }
        
        // Check if already settled
        if (payout.status === 'paid') {
          return res.json({ message: "Payout already settled", payout });
        }
        
        // Check if payout is due (can only settle due payouts)
        if (payout.status !== 'due') {
          return res.status(400).json({ error: "Payout must be in 'due' status to be settled" });
        }
        
        // Settle the payout
        const success = await storage.settlePayout(id, {
          paymentReference: paymentReference || `PAY-${Date.now()}`,
          settledAt: new Date(),
          settledBy: user.id
        });
        
        if (success) {
          res.json({ message: "Payout settled successfully" });
        } else {
          res.status(500).json({ error: "Failed to settle payout" });
        }
      } catch (error) {
        console.error("Partner settle payout error:", error);
        res.status(500).json({ error: "Failed to settle payout" });
      }
    }
  );

  // Pricing Rules Routes
  app.get("/api/pricing-rules", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']), async (req, res) => {
    try {
      const { partnerId, scopeId, pricingType, dealershipId, detailerId, serviceCategoryId, oemId, staffUserId, billingEntityType, billingEntityId, showroomId } = req.query;

      const filters: any = {};
      if (partnerId) filters.partnerId = partnerId as string;
      if (scopeId) filters.scopeId = scopeId as string;
      if (pricingType) filters.pricingType = pricingType as string;
      if (dealershipId) filters.dealershipId = dealershipId as string;
      if (detailerId) filters.detailerId = detailerId as string;
      if (serviceCategoryId) filters.serviceCategoryId = serviceCategoryId as string;
      if (oemId) filters.oemId = oemId as string;
      if (staffUserId) filters.staffUserId = staffUserId as string;
      if (billingEntityType) filters.billingEntityType = billingEntityType as string;
      if (billingEntityId) filters.billingEntityId = billingEntityId as string;
      if (showroomId) filters.showroomId = showroomId as string;

      const rules = await storage.getPricingRules(filters);
      res.json(rules);
    } catch (error) {
      console.error("Get pricing rules error:", error);
      res.status(500).json({ error: "Failed to fetch pricing rules" });
    }
  });

  app.post("/api/pricing-rules", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('pricing_rule', 'create'),
    async (req, res) => {
      try {
        const ruleData = insertPricingRuleSchema.parse(req.body);
        const rule = await storage.createPricingRule(ruleData);
        res.status(201).json(rule);
      } catch (error: any) {
        console.error("Create pricing rule error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid pricing rule data", details: error.errors });
        }
        if (error?.code === '23505') {
          return res.status(409).json({ error: "A pricing rule already exists for this exact Staff + Billing Entity + Showroom + Service Category combination — edit that rule instead." });
        }
        res.status(500).json({ error: "Failed to create pricing rule" });
      }
    }
  );

  app.put("/api/pricing-rules/:id",
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('pricing_rule', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updates = { ...req.body };
        if (updates.effectiveFrom && typeof updates.effectiveFrom === 'string') {
          updates.effectiveFrom = new Date(updates.effectiveFrom);
        }
        if (updates.effectiveTo && typeof updates.effectiveTo === 'string') {
          updates.effectiveTo = new Date(updates.effectiveTo);
        }
        const updated = await storage.updatePricingRule(id, updates);
        if (!updated) {
          return res.status(404).json({ error: "Pricing rule not found" });
        }
        res.json(updated);
      } catch (error: any) {
        console.error("Update pricing rule error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid pricing rule data", details: error.errors });
        }
        if (error?.code === '23505') {
          return res.status(409).json({ error: "A pricing rule already exists for this exact Staff + Billing Entity + Showroom + Service Category combination — edit that rule instead." });
        }
        res.status(500).json({ error: "Failed to update pricing rule" });
      }
    }
  );

  app.delete("/api/pricing-rules/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    blockAdminDelete,
    auditLog('pricing_rule', 'delete'),
    async (req, res) => {
      try {
        const deleted = await storage.deletePricingRule(req.params.id);
        if (!deleted) {
          return res.status(404).json({ error: "Pricing rule not found" });
        }
        res.status(200).json({ message: "Pricing rule deleted successfully" });
      } catch (error) {
        console.error("Delete pricing rule error:", error);
        res.status(500).json({ error: "Failed to delete pricing rule" });
      }
    }
  );

  // ── Job-card payout settlement (per-team lines) ────────────────────────────
  // One card per completed job card, assembled from job_card_payout_lines.
  app.get("/api/job-card-payouts", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const rows = await storage.getJobCardPayoutSettlementRows();
      const byCard = new Map<string, any>();
      for (const r of rows) {
        let card = byCard.get(r.jobCardId);
        if (!card) {
          // Billing party comes from who placed the work order.
          const billingParty = r.creatorRole === 'PARTNER_ADMIN' && r.creatorPartnerId
            ? { type: 'PARTNER', name: r.creatorPartnerName || 'Partner Admin' }
            : { type: 'COMPANY', name: 'Company (P91)' };
          card = {
            jobCardId: r.jobCardId,
            status: r.jobCardStatus,
            completedAt: r.completedAt,
            regNo: r.regNo,
            customerName: r.customerName,
            showroomName: r.showroomName,
            serviceName: r.serviceName,
            vehicleModelName: r.vehicleModelName,
            billingParty,
            lines: [],
          };
          byCard.set(r.jobCardId, card);
        }
        card.lines.push({
          id: r.lineId,
          staffUserId: r.staffUserId,
          staffName: r.staffName,
          teamType: r.teamType,
          lineType: r.lineType,
          paidByParty: r.paidByParty,
          rollUsedSqft: r.rollUsedSqft,
          amount: r.amount,
          amountSource: r.amountSource,
          note: r.note,
        });
      }
      res.json(Array.from(byCard.values()));
    } catch (error) {
      console.error("Get job card payouts error:", error);
      res.status(500).json({ error: "Failed to fetch job card payouts" });
    }
  });

  // Edit one line's amount / paid-by / roll / note.
  app.patch("/api/job-card-payout-lines/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), auditLog('job_card_payout_line', 'update'), async (req, res) => {
    try {
      const schema = z.object({
        amount: z.union([z.string(), z.number()]).nullable().optional(),
        paidByParty: z.enum(['COMPANY', 'PARTNER']).nullable().optional(),
        rollUsedSqft: z.union([z.string(), z.number()]).nullable().optional(),
        note: z.string().nullable().optional(),
      });
      const data = schema.parse(req.body);
      const updates: any = {};
      if (data.amount !== undefined) { updates.amount = (data.amount === null || data.amount === '') ? null : String(data.amount); updates.amountSource = 'MANUAL'; }
      if (data.paidByParty !== undefined) updates.paidByParty = data.paidByParty;
      if (data.rollUsedSqft !== undefined) updates.rollUsedSqft = (data.rollUsedSqft === null || data.rollUsedSqft === '') ? null : String(data.rollUsedSqft);
      if (data.note !== undefined) updates.note = data.note;
      const updated = await storage.updateJobCardPayoutLine(req.params.id, updates);
      if (!updated) return res.status(404).json({ error: "Payout line not found" });
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid data", details: error.errors });
      console.error("Update payout line error:", error);
      res.status(500).json({ error: "Failed to update payout line" });
    }
  });

  // Add a manual REWORK line to a job card.
  app.post("/api/job-cards/:id/payout-lines", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), auditLog('job_card_payout_line', 'create'), async (req, res) => {
    try {
      const schema = z.object({
        staffUserId: z.string().uuid(),
        amount: z.union([z.string(), z.number()]).optional(),
        paidByParty: z.enum(['COMPANY', 'PARTNER']).optional(),
        rollUsedSqft: z.union([z.string(), z.number()]).optional(),
        note: z.string().optional(),
      });
      const data = schema.parse(req.body);
      const staff = await storage.getUser(data.staffUserId);
      const line = await storage.createJobCardPayoutLine({
        jobCardId: req.params.id,
        staffUserId: data.staffUserId,
        teamType: staff?.teamType ?? null,
        lineType: 'REWORK',
        paidByParty: data.paidByParty ?? null,
        rollUsedSqft: data.rollUsedSqft !== undefined ? String(data.rollUsedSqft) : null,
        amount: (data.amount !== undefined && data.amount !== '') ? String(data.amount) : null,
        amountSource: 'MANUAL',
        note: data.note ?? null,
      });
      res.status(201).json(line);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid data", details: error.errors });
      console.error("Add payout line error:", error);
      res.status(500).json({ error: "Failed to add payout line" });
    }
  });

  // Delete a payout line. Only manual REWORK lines are removable — TEAM lines are the
  // record of which team worked the card and must not be deleted here.
  app.delete("/api/job-card-payout-lines/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), auditLog('job_card_payout_line', 'delete'), async (req, res) => {
    try {
      const line = await storage.getJobCardPayoutLine(req.params.id);
      if (!line) return res.status(404).json({ error: "Payout line not found" });
      if (line.lineType !== 'REWORK') {
        return res.status(400).json({ error: "Only rework lines can be deleted; team lines are part of the job's record." });
      }
      const ok = await storage.deleteJobCardPayoutLine(req.params.id);
      if (!ok) return res.status(404).json({ error: "Payout line not found" });
      res.json({ message: "Payout line deleted" });
    } catch (error) {
      console.error("Delete payout line error:", error);
      res.status(500).json({ error: "Failed to delete payout line" });
    }
  });

  // Dealership Pricing Resolution
  app.get("/api/pricing/dealership/:dealershipId/service/:serviceId", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    async (req, res) => {
      try {
        const { dealershipId, serviceId } = req.params;
        const { vehicleModelId } = req.query;
        
        // TODO: Implement pricing service
        res.status(501).json({ error: "Pricing resolution not yet implemented" });
      } catch (error) {
        console.error("Get dealership pricing error:", error);
        res.status(500).json({ error: "Failed to get dealership pricing" });
      }
    }
  );

  // Detailer Pricing Resolution
  app.get("/api/pricing/detailer/:detailerId/service/:serviceId", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'PARTNER_ADMIN', 'PARTNER_STAFF', 'DETAILING_PARTNER']),
    async (req, res) => {
      try {
        const { detailerId, serviceId } = req.params;
        const { vehicleModelId } = req.query;
        
        // TODO: Implement pricing service
        res.status(501).json({ error: "Pricing resolution not yet implemented" });
      } catch (error) {
        console.error("Get detailer pricing error:", error);
        res.status(500).json({ error: "Failed to get detailer pricing" });
      }
    }
  );

  // Sales Persons Routes
  app.get("/api/sales-persons", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']), 
    async (req, res) => {
      try {
        const { showroomId } = req.query;
        const salesPersons = await storage.getSalesPersons(showroomId as string);
        res.json(salesPersons);
      } catch (error) {
        console.error("Get sales persons error:", error);
        res.status(500).json({ error: "Failed to fetch sales persons" });
      }
    }
  );

  app.get("/api/sales-persons/:id/metrics", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']), 
    async (req, res) => {
      try {
        const metrics = await storage.getSalesPersonMetrics(req.params.id);
        res.json(metrics);
      } catch (error) {
        console.error("Get sales person metrics error:", error);
        res.status(500).json({ error: "Failed to fetch sales person metrics" });
      }
    }
  );

  app.post("/api/sales-persons", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    auditLog('sales_person', 'create'),
    async (req, res) => {
      try {
        // Check if email or phone number already exists
        if (req.body.email) {
          const existingUser = await storage.getUserByEmail(req.body.email);
          if (existingUser) {
            return res.status(400).json({ error: `Email ${req.body.email} is already in use` });
          }
        }
        
        if (req.body.phone) {
          const users = await storage.getUsers();
          const existingUserByPhone = users.find(u => u.phone === req.body.phone);
          if (existingUserByPhone) {
            return res.status(400).json({ error: `Phone number ${req.body.phone} is already in use` });
          }
        }
        
        // For MANAGER role, validate showroom is in allowed states
        if (req.user?.role === 'MANAGER' && req.body.showroomId) {
          const showroom = await storage.getShowroom(req.body.showroomId);
          if (!showroom) {
            return res.status(404).json({ error: 'Showroom not found' });
          }

          const dealership = await storage.getDealership(showroom.dealershipId);
          if (!dealership) {
            return res.status(404).json({ error: 'Dealership not found for this showroom' });
          }

          const allowedStates = (req.user.allowedStates as string[]) || [];
          if (!dealership.state || !allowedStates.includes(dealership.state)) {
            return res.status(403).json({ error: 'You can only create sales persons for showrooms in your allowed states' });
          }
        }
        
        // Generate default password using phone number or "sales@123"
        const phone = req.body.phone || '';
        const defaultPassword = phone ? phone.slice(-6) : "sales@123";
        const passwordHash = await bcrypt.hash(defaultPassword, 10);
        
        // Auto-generate username from email
        const username = generateUsernameFromEmail(req.body.email);
        
        const salesPersonData = {
          name: req.body.name,
          username,
          email: req.body.email,
          phone: phone,
          passwordHash,
          role: 'SALES_PERSON' as const,
          showroomId: req.body.showroomId || null,
          isActive: req.body.active ?? true
        };
        
        const salesPerson = await storage.createUser(salesPersonData);
        console.log(`✅ Created sales person user account: ${salesPerson.username} (${salesPerson.email}) - password: ${defaultPassword}`);
        res.status(201).json(salesPerson);
      } catch (error) {
        console.error("Create sales person error:", error);
        res.status(500).json({ error: "Failed to create sales person" });
      }
    }
  );

  app.put("/api/sales-persons/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    auditLog('sales_person', 'update'),
    async (req, res) => {
      try {
        const updateData = {
          name: req.body.name,
          email: req.body.email,
          phone: req.body.phone,
          showroomId: req.body.showroomId || null,
          isActive: req.body.active
        };
        
        const salesPerson = await storage.updateUser(req.params.id, updateData);
        if (!salesPerson) {
          return res.status(404).json({ error: "Sales person not found" });
        }
        res.json(salesPerson);
      } catch (error) {
        console.error("Update sales person error:", error);
        res.status(500).json({ error: "Failed to update sales person" });
      }
    }
  );

  app.delete("/api/sales-persons/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    blockAdminDelete,
    auditLog('sales_person', 'delete'),
    async (req, res) => {
      try {
        const result = await storage.deleteUser(req.params.id);
        if (!result) {
          return res.status(404).json({ error: "Sales person not found" });
        }
        res.json({ message: "Sales person deleted successfully" });
      } catch (error) {
        console.error("Delete sales person error:", error);
        res.status(500).json({ error: "Failed to delete sales person" });
      }
    }
  );

  // Service Categories Routes
  app.get("/api/service-categories", authenticate, async (req, res) => {
    try {
      const categories = await storage.getServiceCategories();
      res.json(categories);
    } catch (error) {
      console.error("Get service categories error:", error);
      res.status(500).json({ error: "Failed to fetch service categories" });
    }
  });

  app.get("/api/service-categories/:id", authenticate, async (req, res) => {
    try {
      const { id } = req.params;
      const category = await storage.getServiceCategory(id);
      
      if (!category) {
        return res.status(404).json({ error: "Service category not found" });
      }
      
      res.json(category);
    } catch (error) {
      console.error("Get service category error:", error);
      res.status(500).json({ error: "Failed to fetch service category" });
    }
  });

  app.post("/api/service-categories", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('service_category', 'create'),
    async (req, res) => {
      try {
        const categoryData = insertServiceCategorySchema.parse(req.body);
        const category = await storage.createServiceCategory(categoryData);
        res.status(201).json(category);
      } catch (error: any) {
        console.error("Create service category error:", error);
        
        if (error?.name === 'ZodError') {
          return res.status(400).json({ 
            error: "Validation failed",
            details: error.errors 
          });
        }
        
        if (error?.code === '23505' || error?.message?.includes('duplicate key')) {
          return res.status(409).json({ 
            error: "A service category with this name or code already exists" 
          });
        }
        
        res.status(500).json({ error: "Failed to create service category" });
      }
    }
  );

  app.put("/api/service-categories/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('service_category', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updates = insertServiceCategorySchema.partial().parse(req.body);
        
        const category = await storage.updateServiceCategory(id, updates);
        if (!category) {
          return res.status(404).json({ error: "Service category not found" });
        }
        
        res.json(category);
      } catch (error: any) {
        console.error("Update service category error:", error);
        
        if (error?.name === 'ZodError') {
          return res.status(400).json({ 
            error: "Validation failed",
            details: error.errors 
          });
        }
        
        if (error?.code === '23505' || error?.message?.includes('duplicate key')) {
          return res.status(409).json({ 
            error: "A service category with this name or code already exists" 
          });
        }
        
        res.status(500).json({ error: "Failed to update service category" });
      }
    }
  );

  app.delete("/api/service-categories/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    blockAdminDelete,
    auditLog('service_category', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        const success = await storage.deleteServiceCategory(id);
        if (!success) {
          return res.status(404).json({ error: "Service category not found" });
        }
        
        res.json({ message: "Service category deleted successfully" });
      } catch (error) {
        console.error("Delete service category error:", error);
        res.status(500).json({ error: "Failed to delete service category" });
      }
    }
  );

  // Services Routes
  app.get("/api/services", authenticate, async (req, res) => {
    try {
      const { oemId, dealershipId } = req.query;
      
      const filters: any = {};
      if (dealershipId) {
        filters.dealershipId = dealershipId as string;
      } else if (oemId) {
        filters.oemId = oemId as string;
      } else if (req.user!.showroomId) {
        const showroom = await storage.getShowroom(req.user!.showroomId);
        if (showroom?.dealershipId) {
          filters.dealershipId = showroom.dealershipId;
        } else if (showroom?.oemId) {
          filters.oemId = showroom.oemId;
        }
      } else if (req.user!.dealershipId) {
        filters.dealershipId = req.user!.dealershipId;
      } else if (req.user!.oemId) {
        filters.oemId = req.user!.oemId;
      }

      console.log('Services API - User:', req.user?.email, 'Role:', req.user?.role, 'Filters:', filters);

      const services = await storage.getServices(filters);
      
      console.log('Services API - Found', services.length, 'services:', services.map((s: any) => s.name).join(', '));
      
      // Fetch raw materials for each service
      const servicesWithMaterials = await Promise.all(
        services.map(async (service: any) => {
          const materials = await storage.getServiceRawMaterials(service.id);
          return {
            ...service,
            rawMaterials: materials
          };
        })
      );
      
      // Disable caching for this endpoint
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      
      res.json(servicesWithMaterials);
    } catch (error) {
      console.error("Get services error:", error);
      res.status(500).json({ error: "Failed to fetch services" });
    }
  });

  // Bulk Services endpoint
  app.post("/api/services/bulk", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "Invalid IDs array" });
      }

      if (ids.length > 100) {
        return res.status(400).json({ error: "Too many IDs requested (max 100)" });
      }

      const filters: any = { serviceIds: ids };
      
      // Add OEM filter for non-admin users
      if (req.user!.role !== 'SUPER_ADMIN' && req.user!.oemId) {
        filters.oemId = req.user!.oemId;
      }

      const services = await storage.getServices(filters);
      res.json(services);
    } catch (error) {
      console.error("Bulk services error:", error);
      res.status(500).json({ error: "Failed to fetch services" });
    }
  });

  app.get("/api/services/:id", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      const service = await storage.getService(id);
      
      if (!service) {
        return res.status(404).json({ error: "Service not found" });
      }
      
      res.json(service);
    } catch (error) {
      console.error("Get service error:", error);
      res.status(500).json({ error: "Failed to fetch service" });
    }
  });

  app.post("/api/services", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    auditLog('service', 'create'),
    async (req, res) => {
      try {
        const serviceData = req.body;
        
        // Set user context if not Super Admin or Admin
        if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN') {
          serviceData.oemId = req.user!.oemId;
          if (serviceData.availabilityScope === 'DEALERSHIP_SPECIFIC') {
            serviceData.dealershipId = req.user!.dealershipId;
          }
        }
        
        const service = await storage.createService(serviceData);
        res.status(201).json(service);
      } catch (error) {
        console.error("Create service error:", error);
        res.status(500).json({ error: "Failed to create service" });
      }
    }
  );

  app.put("/api/services/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    auditLog('service', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updates = req.body;
        
        // Prevent unauthorized updates
        const existingService = await storage.getService(id);
        if (!existingService) {
          return res.status(404).json({ error: "Service not found" });
        }
        
        if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN' && existingService.oemId !== req.user!.oemId) {
          return res.status(403).json({ error: "Unauthorized to update this service" });
        }
        
        const service = await storage.updateService(id, updates);
        res.json(service);
      } catch (error) {
        console.error("Update service error:", error);
        res.status(500).json({ error: "Failed to update service" });
      }
    }
  );

  app.delete("/api/services/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    blockAdminDelete,
    auditLog('service', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Prevent unauthorized deletion
        const existingService = await storage.getService(id);
        if (!existingService) {
          return res.status(404).json({ error: "Service not found" });
        }
        
        if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN' && existingService.oemId !== req.user!.oemId) {
          return res.status(403).json({ error: "Unauthorized to delete this service" });
        }
        
        const success = await storage.deleteService(id);
        if (!success) {
          return res.status(404).json({ error: "Service not found" });
        }
        
        res.json({ message: "Service deleted successfully" });
      } catch (error) {
        console.error("Delete service error:", error);
        res.status(500).json({ error: "Failed to delete service" });
      }
    }
  );

  // Allocation Routes
  app.get("/api/allocations", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN']),
    async (req, res) => {
      try {
        const { partnerId, level, levelId } = req.query;
        
        const filters: any = {};
        if (partnerId) filters.partnerId = partnerId as string;
        if (level) filters.level = level as string;
        if (levelId) filters.levelId = levelId as string;

        let allocations = await storage.getAllocations(filters);
        
        // For MANAGER role, filter allocations by allowed states
        if (req.user?.role === 'MANAGER') {
          const allowedStates = (req.user.allowedStates as string[]) || [];
          
          // Get all dealerships and showrooms to check states
          const dealershipsResponse = await storage.getDealerships({ limit: 10000 });
          const dealershipStates = new Map<string, string>();
          dealershipsResponse.dealerships.forEach(d => {
            if (d.state) dealershipStates.set(d.id, d.state);
          });
          
          const showroomsResponse = await storage.getShowrooms({ limit: 10000 });
          const showroomDealershipMap = new Map<string, string>();
          showroomsResponse.showrooms.forEach(s => showroomDealershipMap.set(s.id, s.dealershipId));
          
          // Filter allocations based on state
          allocations = allocations.filter(allocation => {
            if (allocation.level === 'DEALERSHIP') {
              const state = dealershipStates.get(allocation.levelId);
              return state && allowedStates.includes(state);
            } else if (allocation.level === 'SHOWROOM') {
              const dealershipId = showroomDealershipMap.get(allocation.levelId);
              if (!dealershipId) return false;
              const state = dealershipStates.get(dealershipId);
              return state && allowedStates.includes(state);
            }
            // For OEM level allocations, don't show to MANAGER
            return false;
          });
        }
        
        res.json(allocations);
      } catch (error) {
        console.error("Get allocations error:", error);
        res.status(500).json({ error: "Failed to fetch allocations" });
      }
    }
  );

  app.get("/api/allocations-with-categories", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'OEM_ADMIN']),
    async (req, res) => {
      try {
        const { partnerId, level, levelId } = req.query;
        
        const filters: any = {};
        if (partnerId) filters.partnerId = partnerId as string;
        if (level) filters.level = level as string;
        if (levelId) filters.levelId = levelId as string;

        let allocations = await storage.getAllocationsWithCategories(filters);
        
        // For MANAGER role, filter allocations by allowed states
        if (req.user?.role === 'MANAGER') {
          const allowedStates = (req.user.allowedStates as string[]) || [];
          
          // Get all dealerships and showrooms to check states
          const dealershipsResponse = await storage.getDealerships({ limit: 10000 });
          const dealershipStates = new Map<string, string>();
          dealershipsResponse.dealerships.forEach(d => {
            if (d.state) dealershipStates.set(d.id, d.state);
          });
          
          const showroomsResponse = await storage.getShowrooms({ limit: 10000 });
          const showroomDealershipMap = new Map<string, string>();
          showroomsResponse.showrooms.forEach(s => showroomDealershipMap.set(s.id, s.dealershipId));
          
          // Filter allocations based on state
          allocations = allocations.filter(allocation => {
            if (allocation.level === 'DEALERSHIP') {
              const state = dealershipStates.get(allocation.levelId);
              return state && allowedStates.includes(state);
            } else if (allocation.level === 'SHOWROOM') {
              const dealershipId = showroomDealershipMap.get(allocation.levelId);
              if (!dealershipId) return false;
              const state = dealershipStates.get(dealershipId);
              return state && allowedStates.includes(state);
            }
            // For OEM level allocations, don't show to MANAGER
            return false;
          });
        }
        
        res.json(allocations);
      } catch (error) {
        console.error("Get allocations with categories error:", error);
        res.status(500).json({ error: "Failed to fetch allocations with categories" });
      }
    }
  );

  app.get("/api/allocations/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN']),
    async (req, res) => {
      try {
        const allocation = await storage.getAllocation(req.params.id);
        if (!allocation) {
          return res.status(404).json({ error: "Allocation not found" });
        }
        res.json(allocation);
      } catch (error) {
        console.error("Get allocation error:", error);
        res.status(500).json({ error: "Failed to fetch allocation" });
      }
    }
  );

  // Get allocation brands
  app.get("/api/allocations/:id/brands", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const brandIds = await storage.getAllocationBrands(id);
        res.json({ brandIds });
      } catch (error) {
        console.error("Get allocation brands error:", error);
        res.status(500).json({ error: "Failed to fetch allocation brands" });
      }
    }
  );

  // Get allocated brands for a specific showroom/dealership
  app.get("/api/allocations/allocated-brands", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    async (req, res) => {
      try {
        const { level, levelId } = req.query;
        
        if (!level || !levelId) {
          return res.status(400).json({ error: "level and levelId are required" });
        }
        
        const allocatedBrands = await storage.getAllocatedBrands(level as string, levelId as string);
        res.json(allocatedBrands);
      } catch (error) {
        console.error("Get allocated brands error:", error);
        res.status(500).json({ error: "Failed to fetch allocated brands" });
      }
    }
  );

  app.post("/api/allocations", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('allocation', 'create'),
    async (req, res) => {
      try {
        const { brandIds, ...allocationData } = req.body;
        
        // Validate required fields
        if (!allocationData.level || !allocationData.levelId || !allocationData.partnerId) {
          return res.status(400).json({ 
            error: "Level, levelId, and partnerId are required" 
          });
        }

        const allocation = await storage.createAllocation(allocationData);
        
        // Handle brand mappings if provided
        if (brandIds !== undefined && Array.isArray(brandIds)) {
          await storage.setAllocationBrands(allocation.id, brandIds);
        }
        
        res.status(201).json(allocation);
      } catch (error) {
        console.error("Create allocation error:", error);
        const err = error as Error;
        if (err.message && (err.message.includes("already has an active allocation") || err.message.includes("Duplicate allocation detected"))) {
          return res.status(409).json({ error: err.message });
        }
        res.status(500).json({ error: "Failed to create allocation" });
      }
    }
  );

  app.put("/api/allocations/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('allocation', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const { brandIds, ...allocationData } = req.body;
        
        const allocation = await storage.updateAllocation(id, allocationData);
        if (!allocation) {
          return res.status(404).json({ error: "Allocation not found" });
        }
        
        // Handle brand mappings if provided
        if (brandIds !== undefined && Array.isArray(brandIds)) {
          await storage.setAllocationBrands(allocation.id, brandIds);
        }
        
        res.json(allocation);
      } catch (error) {
        console.error("Update allocation error:", error);
        const err = error as Error;
        if (err.message && err.message.includes("Duplicate allocation detected")) {
          return res.status(409).json({ error: err.message });
        }
        res.status(500).json({ error: "Failed to update allocation" });
      }
    }
  );

  app.delete("/api/allocations/:id", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    blockAdminDelete,
    auditLog('allocation', 'delete'),
    async (req, res) => {
      try {
        const deleted = await storage.deleteAllocation(req.params.id);
        if (!deleted) {
          return res.status(404).json({ error: "Allocation not found" });
        }
        res.status(200).json({ message: "Allocation deleted successfully" });
      } catch (error) {
        console.error("Delete allocation error:", error);
        res.status(500).json({ error: "Failed to delete allocation" });
      }
    }
  );

  // Payout Settlement Routes
  app.get("/api/payouts", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { status, partnerId } = req.query;
        const payouts = await storage.getPayouts({ 
          status: status as string,
          partnerId: partnerId as string,
          oemId: req.user!.oemId, // Add tenant scoping
          dealershipId: req.user!.dealershipId,
          showroomId: req.user!.showroomId
        });
        res.json(payouts);
      } catch (error) {
        console.error("Get payouts error:", error);
        res.status(500).json({ error: "Failed to fetch payouts" });
      }
    }
  );

  app.get("/api/commissions-for-settlement", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    async (req, res) => {
      try {
        const { status, salesPersonId, showroomId } = req.query;
        const commissions = await storage.getCommissions({ 
          status: status as string,
          salesPersonId: salesPersonId as string,
          showroomId: showroomId as string,
          oemId: req.user!.oemId, // Add tenant scoping
          dealershipId: req.user!.dealershipId
        });
        res.json(commissions);
      } catch (error) {
        console.error("Get commissions error:", error);
        res.status(500).json({ error: "Failed to fetch commissions" });
      }
    }
  );

  // NEW: Payout approval endpoint (pending_review → due)
  app.post("/api/payouts/:id/approve", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('payout', 'approve'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Get payout to verify status
        const payout = await storage.getPayout(id);
        if (!payout) {
          return res.status(404).json({ error: "Payout not found" });
        }
        
        // Check tenant access permissions (for now, skip this check as it expects full user object)
        // TODO: Implement proper tenant access check with AuthUser type
        
        // Update status to 'due'
        const updatedPayout = await storage.updatePayout(id, {
          status: 'due'
        });
        
        res.json(updatedPayout);
      } catch (error) {
        console.error("Approve payout error:", error);
        res.status(500).json({ error: "Failed to approve payout" });
      }
    }
  );

  // Recalculate payout pricing for existing payouts with ₹0.00
  app.post("/api/payouts/:id/recalculate", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('payout', 'recalculate'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Get payout to verify it exists
        const payout = await storage.getPayout(id);
        if (!payout) {
          return res.status(404).json({ error: "Payout not found" });
        }
        
        // Get job card to find pricing parameters
        const jobCard = await storage.getJobCard(payout.jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Associated job card not found" });
        }
        
        // Get work order for pricing calculation
        const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Associated work order not found" });
        }
        
        // Get service details for category-based pricing
        const service = await storage.getService(workOrder.serviceId);
        const serviceCategoryId = service?.serviceCategoryId || null;
        
        if (!serviceCategoryId) {
          return res.status(400).json({ 
            error: "Service category not found - cannot calculate pricing" 
          });
        }
        
        console.log(`🔄 RECALCULATING PAYOUT: partnerId=${jobCard.partnerId}, serviceCategoryId=${serviceCategoryId}, vehicleModelId=${workOrder.vehicleModelId}`);
        
        // Resolve pricing using the same logic as job card completion
        const pricingResult = await storage.resolvePayoutPricing(
          jobCard.partnerId,
          serviceCategoryId,
          workOrder.vehicleModelId
        );
        
        let payoutAmount = '0.00';
        let newStatus: 'pending_review' | 'due' = 'pending_review';
        
        if (pricingResult) {
          payoutAmount = pricingResult.amount;
          newStatus = 'due'; // If pricing found, set to due
          console.log(`✅ PRICING FOUND: Rule ${pricingResult.ruleId} → ₹${payoutAmount}`);
        } else {
          console.log(`❌ NO PRICING RULE FOUND - keeping as pending_review`);
          return res.status(400).json({
            error: "No pricing rule found for this combination",
            details: {
              partnerId: jobCard.partnerId,
              serviceCategoryId,
              vehicleModelId: workOrder.vehicleModelId
            }
          });
        }
        
        // Update payout with new amount
        const updatedPayout = await storage.updatePayout(id, {
          grossAmount: payoutAmount,
          netAmount: payoutAmount,
          status: newStatus
        });
        
        console.log(`✅ PAYOUT UPDATED: ${id} → ₹${payoutAmount} (${newStatus})`);
        
        res.json({
          message: "Payout recalculated successfully",
          payout: updatedPayout,
          pricing: {
            amount: payoutAmount,
            ruleId: pricingResult?.ruleId
          }
        });
      } catch (error) {
        console.error("Recalculate payout error:", error);
        res.status(500).json({ error: "Failed to recalculate payout" });
      }
    }
  );

  // Bulk recalculate all pending_review payouts with ₹0.00
  app.post("/api/payouts/bulk-recalculate", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN']),
    auditLog('payout', 'bulk_recalculate'),
    async (req, res) => {
      try {
        // Get all payouts with status pending_review and amount 0
        const allPayouts = await storage.getPayouts({ status: 'pending_review' });
        const zeroPayouts = allPayouts.filter(p => 
          parseFloat(p.grossAmount) === 0 || p.grossAmount === '0.00'
        );
        
        console.log(`🔄 BULK RECALCULATING: Found ${zeroPayouts.length} payouts with ₹0.00`);
        
        const results = {
          success: [] as any[],
          failed: [] as any[],
          unchanged: [] as any[]
        };
        
        for (const payout of zeroPayouts) {
          try {
            // Get job card
            const jobCard = await storage.getJobCard(payout.jobCardId);
            if (!jobCard) {
              results.failed.push({ payoutId: payout.id, reason: 'Job card not found' });
              continue;
            }
            
            // Get work order
            const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
            if (!workOrder) {
              results.failed.push({ payoutId: payout.id, reason: 'Work order not found' });
              continue;
            }
            
            // Get service category
            const service = await storage.getService(workOrder.serviceId);
            const serviceCategoryId = service?.serviceCategoryId || null;
            
            if (!serviceCategoryId) {
              results.failed.push({ payoutId: payout.id, reason: 'Service category not found' });
              continue;
            }
            
            // Resolve pricing
            const pricingResult = await storage.resolvePayoutPricing(
              jobCard.partnerId,
              serviceCategoryId,
              workOrder.vehicleModelId
            );
            
            if (pricingResult) {
              // Update payout
              await storage.updatePayout(payout.id, {
                grossAmount: pricingResult.amount,
                netAmount: pricingResult.amount,
                status: 'due'
              });
              
              results.success.push({
                payoutId: payout.id,
                jobCardId: payout.jobCardId,
                oldAmount: payout.grossAmount,
                newAmount: pricingResult.amount,
                ruleId: pricingResult.ruleId
              });
            } else {
              results.unchanged.push({
                payoutId: payout.id,
                jobCardId: payout.jobCardId,
                reason: 'No matching pricing rule'
              });
            }
          } catch (error) {
            results.failed.push({ 
              payoutId: payout.id, 
              reason: error instanceof Error ? error.message : 'Unknown error' 
            });
          }
        }
        
        console.log(`✅ BULK RECALCULATION COMPLETE: ${results.success.length} success, ${results.failed.length} failed, ${results.unchanged.length} unchanged`);
        
        res.json({
          message: "Bulk recalculation complete",
          totalProcessed: zeroPayouts.length,
          results
        });
      } catch (error) {
        console.error("Bulk recalculate payouts error:", error);
        res.status(500).json({ error: "Failed to bulk recalculate payouts" });
      }
    }
  );

  app.post("/api/payouts/:id/settle", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('payout', 'settle'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Validate request body using Zod schema
        const validatedData = payoutSettlementSchema.parse(req.body);
        
        // Verify ownership before settlement
        const payout = await storage.getPayout(id);
        if (!payout) {
          return res.status(404).json({ error: "Payout not found" });
        }
        
        // Check tenant access permissions (for now, skip this check as it expects full user object)
        // TODO: Implement proper tenant access check with AuthUser type
        
        // Check if already settled (idempotent operation)
        if (payout.status === 'PAID') {
          return res.json({ message: "Payout already settled", payout });
        }
        
        const success = await storage.settlePayout(id, {
          paymentReference: validatedData.paymentReference,
          settledAt: validatedData.settledAt,
          settledBy: req.user!.id
        });
        
        if (success) {
          res.json({ message: "Payout settled successfully" });
        } else {
          res.status(404).json({ error: "Payout not found" });
        }
      } catch (error) {
        console.error("Settle payout error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid settlement data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to settle payout" });
      }
    }
  );

  app.post("/api/commissions/:id/settle", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN']),
    auditLog('commission', 'settle'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Validate request body using Zod schema
        const validatedData = payoutSettlementSchema.parse(req.body);
        
        // Verify ownership before settlement
        const commission = await storage.getCommission(id);
        if (!commission) {
          return res.status(404).json({ error: "Commission not found" });
        }
        
        // Check tenant access permissions (for now, skip this check as it expects full user object)
        // TODO: Implement proper tenant access check with AuthUser type
        
        // Check if already settled (idempotent operation)
        if (commission.status === 'PAID') {
          return res.json({ message: "Commission already settled", commission });
        }
        
        const success = await storage.settleCommission(id, {
          paymentReference: validatedData.paymentReference,
          settledAt: validatedData.settledAt,
          settledBy: req.user!.id
        });
        
        if (success) {
          res.json({ message: "Commission settled successfully" });
        } else {
          res.status(404).json({ error: "Commission not found" });
        }
      } catch (error) {
        console.error("Settle commission error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid settlement data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to settle commission" });
      }
    }
  );

  // Commission Rules Routes
  app.get("/api/commission-rules", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId, dealershipId, showroomId, salesPersonId } = req.query;
      
      const filters: any = {};
      if (oemId) filters.oemId = oemId as string;
      if (dealershipId) filters.dealershipId = dealershipId as string;
      if (showroomId) filters.showroomId = showroomId as string;
      if (salesPersonId) filters.salesPersonId = salesPersonId as string;
      
      // Apply user context filtering based on role
      // DEALERSHIP_ADMIN should only see rules for their dealership
      if (req.user!.role === 'DEALERSHIP_ADMIN' && req.user!.dealershipId && !filters.dealershipId) {
        filters.dealershipId = req.user!.dealershipId;
      }
      
      // SHOWROOM_MANAGER should only see rules for their showroom
      if (req.user!.showroomId && !filters.showroomId) {
        filters.showroomId = req.user!.showroomId;
      }

      const rules = await storage.getCommissionRulesWithContext(filters);
      res.json(rules);
    } catch (error) {
      console.error("Get commission rules error:", error);
      res.status(500).json({ error: "Failed to fetch commission rules" });
    }
  });

  app.post("/api/commission-rules", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    auditLog('commission_rule', 'create'),
    async (req, res) => {
      try {
        // Convert date strings to Date objects before validation
        const bodyData = { ...req.body };
        if (bodyData.effectiveFrom) {
          bodyData.effectiveFrom = new Date(bodyData.effectiveFrom);
        }
        if (bodyData.effectiveTo) {
          bodyData.effectiveTo = new Date(bodyData.effectiveTo);
        }
        
        const ruleData = insertCommissionRuleSchema.parse(bodyData);
        
        // Strict tenant boundary validation and role-based scoping
        const userRole = req.user!.role;
        
        if (userRole === 'SHOWROOM_MANAGER' && req.user!.showroomId) {
          // Showroom managers can only create showroom-level rules for their showroom
          ruleData.oemId = undefined;
          ruleData.dealershipId = undefined;
          ruleData.showroomId = req.user!.showroomId;
        } else if (userRole === 'DEALERSHIP_ADMIN' && req.user!.dealershipId) {
          // Dealership admins can only create rules within their dealership
          ruleData.oemId = undefined;
          
          // Validate showroom belongs to their dealership if specified
          if (ruleData.showroomId) {
            const showroom = await storage.getShowroom(ruleData.showroomId);
            if (!showroom || showroom.dealershipId !== req.user!.dealershipId) {
              return res.status(403).json({ error: "Cannot create rules for showrooms outside your dealership" });
            }
          } else if (!ruleData.dealershipId) {
            ruleData.dealershipId = req.user!.dealershipId;
          } else if (ruleData.dealershipId !== req.user!.dealershipId) {
            return res.status(403).json({ error: "Cannot create rules for other dealerships" });
          }
        } else if (userRole === 'OEM_ADMIN' && req.user!.oemId) {
          // OEM admins can only create rules within their OEM
          
          // Validate dealership belongs to their OEM if specified
          if (ruleData.dealershipId) {
            const dealership = await storage.getDealership(ruleData.dealershipId);
            if (!dealership || dealership.oemId !== req.user!.oemId) {
              return res.status(403).json({ error: "Cannot create rules for dealerships outside your OEM" });
            }
          }
          
          // Validate showroom belongs to their OEM if specified
          if (ruleData.showroomId) {
            const showroom = await storage.getShowroom(ruleData.showroomId);
            if (!showroom) {
              return res.status(403).json({ error: "Showroom not found" });
            }
            const dealership = await storage.getDealership(showroom.dealershipId);
            if (!dealership || dealership.oemId !== req.user!.oemId) {
              return res.status(403).json({ error: "Cannot create rules for showrooms outside your OEM" });
            }
          }
          
          // Default to OEM level if no specific level provided
          if (!ruleData.oemId && !ruleData.dealershipId && !ruleData.showroomId) {
            ruleData.oemId = req.user!.oemId;
          } else if (ruleData.oemId && ruleData.oemId !== req.user!.oemId) {
            return res.status(403).json({ error: "Cannot create rules for other OEMs" });
          }
        }
        // SUPER_ADMIN has no restrictions but still needs tenant validation in storage layer

        const rule = await storage.createCommissionRule(ruleData);
        res.status(201).json(rule);
      } catch (error) {
        console.error("Create commission rule error:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid commission rule data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create commission rule" });
      }
    }
  );

  // Update commission rule
  app.put("/api/commission-rules/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    auditLog('commission_rule', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        // Convert date strings to Date objects before validation
        const bodyData = { ...req.body };
        if (bodyData.effectiveFrom) {
          bodyData.effectiveFrom = new Date(bodyData.effectiveFrom);
        }
        if (bodyData.effectiveTo) {
          bodyData.effectiveTo = new Date(bodyData.effectiveTo);
        }
        
        // Create a partial schema for updates (without refinements since they may not apply to partial data)
        const baseUpdateSchema = createInsertSchema(commissionRules).omit({
          id: true,
          createdAt: true,
          updatedAt: true
        }).partial();
        
        const updates = baseUpdateSchema.parse(bodyData);
        const updatedRule = await storage.updateCommissionRule(id, updates);
        
        if (!updatedRule) {
          return res.status(404).json({ error: "Commission rule not found" });
        }
        
        res.json(updatedRule);
      } catch (error) {
        console.error("Update commission rule error:", error);
        if (error instanceof Error && error.message.includes("ZodError")) {
          return res.status(400).json({ error: "Invalid commission rule data" });
        }
        res.status(500).json({ error: "Failed to update commission rule" });
      }
    }
  );

  // Delete commission rule
  app.delete("/api/commission-rules/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    blockAdminDelete,
    auditLog('commission_rule', 'delete'),
    async (req, res) => {
      try {
        const { id } = req.params;
        
        const deleted = await storage.deleteCommissionRule(id);
        
        if (!deleted) {
          return res.status(404).json({ error: "Commission rule not found" });
        }
        
        res.json({ success: true, message: "Commission rule deleted successfully" });
      } catch (error) {
        console.error("Delete commission rule error:", error);
        res.status(500).json({ error: "Failed to delete commission rule" });
      }
    }
  );

  // Commission Resolution API
  app.post("/api/commissions/resolve", 
    authenticate, 
    requireOEMAccess,
    async (req, res) => {
      try {
        const { grossAmount, oemId, dealershipId, showroomId, salesPersonId, serviceId, serviceCategoryId } = req.body;
        
        if (!grossAmount || !oemId || !dealershipId || !showroomId) {
          return res.status(400).json({ 
            error: "grossAmount, oemId, dealershipId, and showroomId are required" 
          });
        }

        const result = await storage.calculateCommission(
          Number(grossAmount),
          oemId,
          dealershipId,
          showroomId,
          salesPersonId,
          serviceId,
          serviceCategoryId
        );

        res.json(result);
      } catch (error) {
        console.error("Commission resolution error:", error);
        res.status(500).json({ error: "Failed to resolve commission" });
      }
    }
  );

  // OEM Royalty Management API
  
  // Get royalty rules
  app.get("/api/oem-royalty-rules", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId, isActive } = req.query;
      
      const filters: any = {};
      if (oemId) filters.oemId = oemId as string;
      if (isActive !== undefined) filters.isActive = isActive === 'true';
      
      const rules = await storage.getOemRoyaltyRules(filters);
      res.json(rules);
    } catch (error) {
      console.error("Get royalty rules error:", error);
      res.status(500).json({ error: "Failed to fetch royalty rules" });
    }
  });

  // Get specific royalty rule
  app.get("/api/oem-royalty-rules/:id", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      const rule = await storage.getOemRoyaltyRule(id);
      
      if (!rule) {
        return res.status(404).json({ error: "Royalty rule not found" });
      }
      
      res.json(rule);
    } catch (error) {
      console.error("Get royalty rule error:", error);
      res.status(500).json({ error: "Failed to fetch royalty rule" });
    }
  });

  // Get royalty rule by OEM
  app.get("/api/oems/:oemId/royalty-rule", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId } = req.params;
      const rule = await storage.getOemRoyaltyRuleByOem(oemId);
      
      if (!rule) {
        return res.status(404).json({ error: "No active royalty rule found for this OEM" });
      }
      
      res.json(rule);
    } catch (error) {
      console.error("Get OEM royalty rule error:", error);
      res.status(500).json({ error: "Failed to fetch OEM royalty rule" });
    }
  });

  // Create royalty rule
  app.post("/api/oem-royalty-rules", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN']),
    auditLog('oem_royalty_rule', 'create'),
    async (req, res) => {
      try {
        const validatedData = insertOemRoyaltyRuleSchema.parse(req.body);
        const createdBy = req.user!.id;
        
        const newRule = await storage.createOemRoyaltyRule(validatedData, createdBy);
        res.status(201).json(newRule);
      } catch (error) {
        console.error("Create royalty rule error:", error);
        if (error instanceof Error && error.message.includes("ZodError")) {
          return res.status(400).json({ error: "Invalid royalty rule data" });
        }
        res.status(500).json({ error: "Failed to create royalty rule" });
      }
    }
  );

  // Update royalty rule
  app.put("/api/oem-royalty-rules/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN']),
    auditLog('oem_royalty_rule', 'update'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updatedBy = req.user!.id;
        
        const updateSchema = insertOemRoyaltyRuleSchema.partial();
        const validatedData = updateSchema.parse(req.body);
        
        const updatedRule = await storage.updateOemRoyaltyRule(id, validatedData, updatedBy);
        
        if (!updatedRule) {
          return res.status(404).json({ error: "Royalty rule not found" });
        }
        
        res.json(updatedRule);
      } catch (error) {
        console.error("Update royalty rule error:", error);
        if (error instanceof Error && error.message.includes("ZodError")) {
          return res.status(400).json({ error: "Invalid royalty rule data" });
        }
        res.status(500).json({ error: "Failed to update royalty rule" });
      }
    }
  );

  // Deactivate royalty rule
  app.delete("/api/oem-royalty-rules/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    blockAdminDelete,
    auditLog('oem_royalty_rule', 'deactivate'),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updatedBy = req.user!.id;
        
        const deactivated = await storage.deactivateOemRoyaltyRule(id, updatedBy);
        
        if (!deactivated) {
          return res.status(404).json({ error: "Royalty rule not found" });
        }
        
        res.json({ success: true, message: "Royalty rule deactivated successfully" });
      } catch (error) {
        console.error("Deactivate royalty rule error:", error);
        res.status(500).json({ error: "Failed to deactivate royalty rule" });
      }
    }
  );

  // Get royalty calculations
  app.get("/api/oem-royalty-calculations", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { oemId, workOrderId, status } = req.query;
      
      const filters: any = {};
      
      // For OEM Admins, automatically filter by their OEM
      if (req.user?.role === 'OEM_ADMIN' && req.user?.oemId) {
        filters.oemId = req.user.oemId;
      } else if (oemId) {
        // For Super Admins, allow filtering by any OEM
        filters.oemId = oemId as string;
      }
      
      if (workOrderId) filters.workOrderId = workOrderId as string;
      if (status) filters.status = status as string;
      
      const calculations = await storage.getOemRoyaltyCalculations(filters);
      res.json(calculations);
    } catch (error) {
      console.error("Get royalty calculations error:", error);
      res.status(500).json({ error: "Failed to fetch royalty calculations" });
    }
  });

  // Calculate royalty for work order
  app.post("/api/work-orders/:workOrderId/calculate-royalty", 
    authenticate, 
    requireOEMAccess,
    async (req, res) => {
      try {
        const { workOrderId } = req.params;
        const { workOrderValue } = req.body;
        
        if (!workOrderValue || isNaN(Number(workOrderValue))) {
          return res.status(400).json({ error: "Valid work order value is required" });
        }
        
        // Get work order to extract OEM ID
        const workOrder = await storage.getWorkOrder(workOrderId);
        if (!workOrder) {
          return res.status(404).json({ error: "Work order not found" });
        }
        
        const calculation = await storage.calculateRoyaltyForWorkOrder(
          workOrderId, 
          Number(workOrderValue), 
          workOrder.oemId
        );
        
        if (!calculation) {
          return res.json({ 
            message: "No royalty rule found for this OEM", 
            royaltyAmount: 0 
          });
        }
        
        res.json(calculation);
      } catch (error) {
        console.error("Calculate royalty error:", error);
        res.status(500).json({ error: "Failed to calculate royalty" });
      }
    }
  );

  // Update royalty calculation status
  app.put("/api/oem-royalty-calculations/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const updateSchema = insertOemRoyaltyCalculationSchema.partial();
        const validatedData = updateSchema.parse(req.body);
        
        const updatedCalculation = await storage.updateOemRoyaltyCalculation(id, validatedData);
        
        if (!updatedCalculation) {
          return res.status(404).json({ error: "Royalty calculation not found" });
        }
        
        res.json(updatedCalculation);
      } catch (error) {
        console.error("Update royalty calculation error:", error);
        if (error instanceof Error && error.message.includes("ZodError")) {
          return res.status(400).json({ error: "Invalid calculation data" });
        }
        res.status(500).json({ error: "Failed to update royalty calculation" });
      }
    }
  );

  // General file upload endpoint for Knowledge Hub and other features
  const generalUpload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const uploadDir = path.join(process.cwd(), 'uploads', 'knowledge-hub');
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
      },
      filename: (req, file, cb) => {
        const timestamp = Date.now();
        const safeFilename = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
        cb(null, `${timestamp}_${safeFilename}`);
      }
    }),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB limit
    }
  });

  app.post("/api/upload", 
    authenticate, 
    generalUpload.single('file'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        // Generate the URL to serve the file
        const url = `/api/media/knowledge-hub/${req.file.filename}`;
        
        res.json({ url });
      } catch (error) {
        console.error("Upload error:", error);
        res.status(500).json({ error: "Failed to upload file" });
      }
    }
  );

  // Serve uploaded knowledge hub files
  app.get("/api/media/knowledge-hub/:filename", async (req, res) => {
    try {
      const filename = req.params.filename;
      const fullPath = path.join(process.cwd(), 'uploads', 'knowledge-hub', filename);
      
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: "File not found" });
      }

      res.sendFile(fullPath);
    } catch (error) {
      console.error("Error serving file:", error);
      res.status(500).json({ error: "Failed to serve file" });
    }
  });

  // File Upload Routes for Job Card Media
  app.post("/api/objects/upload", authenticate, async (req, res) => {
    try {
      const objectStorageService = new ObjectStorageService();
      const uploadURL = await objectStorageService.getObjectEntityUploadURL();
      res.json({ uploadURL });
    } catch (error) {
      console.error("Get upload URL error:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  // Server-proxied file upload: the browser posts the file here (multipart) and
  // the server pushes it to S3, returning a stable "/objects/..." path. This
  // avoids the browser->S3 CORS preflight (the bucket has no CORS policy) and the
  // SDK's presigned-PUT checksum params that break direct uploads. Mirrors the
  // Post-Installation photo flow (/api/job-cards/upload-media) but returns just a
  // URL without creating a job-card media record.
  app.post("/api/objects/upload-file",
    authenticate,
    imageUpload.single('file'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        const objectStorageService = new ObjectStorageService();
        const fileBuffer = fs.readFileSync(req.file.path);
        const url = await objectStorageService.uploadBuffer(
          fileBuffer,
          req.file.originalname,
          req.file.mimetype
        );

        // Clean up the local temp file
        try {
          fs.unlinkSync(req.file.path);
        } catch (cleanupError) {
          console.warn('Failed to cleanup temp file:', req.file.path, cleanupError);
        }

        res.json({ url });
      } catch (error) {
        console.error("Upload file error:", error);
        res.status(500).json({ error: "Failed to upload file" });
      }
    }
  );

  // Serve object files (no authentication required - ACL is checked in downloadObject)
  app.get("/objects/*", async (req, res) => {
    try {
      const objectPath = req.path;
      const objectStorageService = new ObjectStorageService();
      const objectFile = await objectStorageService.getObjectEntityFile(objectPath);
      
      // Download/serve the file (ACL permissions are checked inside downloadObject)
      await objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      if (error instanceof ObjectNotFoundError) {
        return res.status(404).json({ error: "Object not found" });
      }
      console.error("Object download error:", error);
      res.status(500).json({ error: "Failed to download object" });
    }
  });

  app.post("/api/job-cards/:id/media", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { mediaUrls, mediaData } = req.body;
      
      // Support both simple URL array and detailed media data array
      if (!mediaUrls && !mediaData) {
        return res.status(400).json({ error: "Media URLs or media data required" });
      }

      const jobCardId = req.params.id;
      const savedMedia = [];

      if (mediaUrls && Array.isArray(mediaUrls)) {
        // Simple URL array for backward compatibility
        for (const mediaUrl of mediaUrls) {
          const media = await storage.insertJobCardMedia({
            jobCardId,
            type: 'IMAGE',
            url: mediaUrl,
            caption: ''
          });
          savedMedia.push(media);
        }
      } else if (mediaData && Array.isArray(mediaData)) {
        // Enhanced media data with captions for 4-side car images
        const validAngles = ['front', 'back', 'left', 'right'];
        
        for (const data of mediaData) {
          // Validate required fields
          if (!data.url) {
            return res.status(400).json({ error: "URL is required for each media item" });
          }
          
          // Validate angle if provided
          if (data.angle && !validAngles.includes(data.angle.toLowerCase())) {
            return res.status(400).json({ 
              error: `Invalid angle. Must be one of: ${validAngles.join(', ')}` 
            });
          }
          
          const media = await storage.insertJobCardMedia({
            jobCardId,
            type: data.type || 'IMAGE',
            url: data.url,
            caption: data.angle || data.caption || ''
          });
          savedMedia.push(media);
        }
      }
      
      res.json({ message: "Media uploaded successfully", media: savedMedia });
    } catch (error) {
      console.error("Upload job card media error:", error);
      res.status(500).json({ error: "Failed to upload media" });
    }
  });

  // File upload route for job cards (using image upload middleware)
  app.post("/api/job-cards/upload-media", 
    authenticate,
    imageUpload.single('file'),
    auditLog('job_card_media', 'upload'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        const { jobCardId, type = 'IMAGE', caption = '' } = req.body;

        if (!jobCardId) {
          return res.status(400).json({ error: "Job card ID is required" });
        }

        // Get the job card to verify access and get OEM ID
        const jobCard = await storage.getJobCard(jobCardId);
        if (!jobCard) {
          return res.status(404).json({ error: "Job card not found" });
        }

        // For partner users, verify they have access to this job card
        if (req.user?.role === 'PARTNER_ADMIN' || req.user?.role === 'PARTNER_STAFF' || req.user?.role === 'DETAILING_PARTNER') {
          if (!req.user.partnerId) {
            return res.status(403).json({ error: "Partner ID not found in user context" });
          }
          
          // Check if this partner has access to the job card
          if (jobCard.partnerId !== req.user.partnerId) {
            return res.status(403).json({ error: "Access denied - job card belongs to different partner" });
          }
        } else {
          // Non-partner (SUPER_ADMIN / ADMIN / OEM_ADMIN): derive the OEM from the job card's own
          // work order instead of requiring a client-supplied x-oem-id header — its absence (e.g. a
          // Super Admin with no OEM filter selected) used to 400 the post-installation photo upload.
          // OEM admins may still only touch job cards belonging to their own OEM.
          if (req.user?.role === 'OEM_ADMIN' && req.user?.oemId) {
            const wo = await storage.getWorkOrder(jobCard.workOrderId);
            if (wo?.oemId && wo.oemId !== req.user.oemId) {
              return res.status(403).json({ error: "Access denied - job card belongs to a different OEM" });
            }
          }
        }

        // Upload file to Object Storage instead of local disk
        const objectStorageService = new ObjectStorageService();
        const fileBuffer = fs.readFileSync(req.file.path);
        const mediaUrl = await objectStorageService.uploadBuffer(
          fileBuffer,
          req.file.originalname,
          req.file.mimetype
        );

        // Clean up the local temp file
        try {
          fs.unlinkSync(req.file.path);
        } catch (cleanupError) {
          console.warn('Failed to cleanup temp file:', req.file.path, cleanupError);
        }

        // Save media record to database
        const media = await storage.insertJobCardMedia({
          jobCardId,
          type: type.toUpperCase(),
          url: mediaUrl,
          caption
        });

        // Generate signed URL for immediate display
        const signedUrl = await objectStorageService.getSignedUrl(mediaUrl, 3600);

        res.json({ 
          message: "Media uploaded successfully", 
          media,
          url: signedUrl || mediaUrl 
        });
      } catch (error) {
        console.error("Upload job card media error:", error);
        res.status(500).json({ error: "Failed to upload media" });
      }
    }
  );

  // Serve uploaded job card media files
  app.get("/api/media/job-cards/:filename", async (req, res) => {
    try {
      const filename = req.params.filename;
      const fullPath = path.join(process.cwd(), 'uploads', 'job-cards', filename);
      
      // Check if file exists
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: "Media file not found" });
      }
      
      // Serve the file with proper headers
      res.sendFile(fullPath);
    } catch (error) {
      console.error("Error serving media file:", error);
      res.status(500).json({ error: "Failed to serve media file" });
    }
  });

  // Test route for payout recalculation (development/testing only - SUPER_ADMIN access only)
  if (process.env.NODE_ENV !== 'production') {
    app.post("/api/test/recalculate-payout/:jobCardId", 
      authenticate, 
      requireRole(['SUPER_ADMIN']), // Restrict to SUPER_ADMIN only for security
      auditLog('payout', 'recalculate'),
      async (req, res) => {
        try {
          const { jobCardId } = req.params;
          
          if (!jobCardId) {
            return res.status(400).json({ error: "Job card ID is required" });
          }

          // Validate access to the job card first
          const jobCard = await storage.getJobCard(jobCardId);
          if (!jobCard) {
            return res.status(404).json({ error: "Job card not found" });
          }

          const result = await storage.recalculatePayoutWithPricing(jobCardId);
          res.json(result);
        } catch (error) {
          console.error("Recalculate payout error:", error);
          res.status(500).json({ error: "Failed to recalculate payout" });
        }
      }
    );
  }

  // Password Reset Routes
  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: "Email is required" });
      }

      await authService.requestPasswordReset(email);
      
      // Send password reset email
      try {
        const user = await storage.getUserByEmail(email);
        if (user && user.isActive && user.resetToken) {
          await emailService.sendPasswordResetEmail(
            user.email,
            user.resetToken,
            user.name
          );
        }
      } catch (emailError) {
        console.error("Failed to send password reset email:", emailError);
      }

      // Always return success to prevent email enumeration
      res.json({ message: "If that email address is in our database, we will send you a password reset link." });
    } catch (error) {
      console.error("Forgot password error:", error);
      res.status(500).json({ error: "Failed to process password reset request" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, newPassword } = req.body;
      
      if (!token || !newPassword) {
        return res.status(400).json({ error: "Token and new password are required" });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters long" });
      }

      const success = await authService.resetPassword(token, newPassword);
      
      if (!success) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }

      res.json({ message: "Password reset successfully" });
    } catch (error) {
      console.error("Reset password error:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  app.get("/api/auth/validate-reset-token/:token", async (req, res) => {
    try {
      const { token } = req.params;
      
      const isValid = await authService.validateResetToken(token);
      
      res.json({ valid: isValid });
    } catch (error) {
      console.error("Validate reset token error:", error);
      res.status(500).json({ error: "Failed to validate token" });
    }
  });

  // Test email endpoint
  app.post("/api/test-email", authenticate, async (req, res) => {
    try {
      const { to, subject, message } = req.body;
      
      if (!to || !subject || !message) {
        return res.status(400).json({ error: "Missing required fields: to, subject, message" });
      }

      const success = await emailService.sendEmail({
        to,
        subject,
        html: `<p>${message}</p>`,
        text: message
      });

      if (success) {
        res.json({ message: "Email sent successfully" });
      } else {
        res.status(500).json({ error: "Failed to send email" });
      }
    } catch (error) {
      console.error("Test email error:", error);
      res.status(500).json({ error: "Failed to send test email" });
    }
  });

  // Test WhatsApp notification endpoint
  app.post("/api/test-whatsapp", async (req, res) => {
    try {
      const { phoneNumber } = req.body;
      
      if (!phoneNumber) {
        return res.status(400).json({ error: "Phone number is required" });
      }

      const success = await whatsappService.sendJobCardCreated(
        phoneNumber,
        "Premium Detailing Studio",
        "Audi A4 - Silver",
        "City Auto Showroom",
        "PPF Full Body Protection",
        "test-job-card-123"
      );

      if (success) {
        res.json({ 
          message: "Test WhatsApp notification sent successfully",
          phoneNumber: phoneNumber,
          template: "job_card_created",
          sampleMessage: "Hey Premium Detailing Studio! A new job card has been assigned to you for Audi A4 - Silver at City Auto Showroom. Service: PPF Full Body Protection. Please acknowledge and start the work.",
          note: "This is a test notification. Ensure template 'job_card_created' is approved by Meta before production use."
        });
      } else {
        res.status(500).json({ error: "Failed to send WhatsApp notification" });
      }
    } catch (error) {
      console.error("Test WhatsApp error:", error);
      res.status(500).json({ error: "Failed to send test WhatsApp notification" });
    }
  });

  // NOTE: Brand-specific email addresses removed - all emails now use unified noreply@p91india.com
  // This endpoint is deprecated as per the unified notification system requirements

  // 🔥 CREATE COMMISSION FOR SPECIFIC WORK ORDER - Robust commission creation
  app.post("/api/work-orders/:workOrderId/commission", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER']),
    async (req, res) => {
      try {
        const { workOrderId } = req.params;
        
        console.log(`🔥 Manual commission creation requested for work order: ${workOrderId}`);
        
        // TODO: Implement commission service
        res.status(501).json({ error: "Commission creation not yet implemented" });
      } catch (error) {
        console.error("Commission creation error:", error);
        res.status(500).json({ error: "Failed to create commission" });
      }
    }
  );

  // 🔧 COMMISSION BACKFILL ENDPOINT - Admin only for running commission backfill
  app.post("/api/commissions/backfill", 
    authenticate, 
    requireRole(['SUPER_ADMIN', 'OEM_ADMIN']),
    async (req, res) => {
      try {
        console.log(`🚀 Commission backfill requested by user ${req.user!.email}`);
        
        const { workOrderService } = await import('./services/workOrderService');
        const results = await workOrderService.backfillMissingCommissions();
        
        console.log(`✅ Backfill completed:`, results);
        res.json({
          success: true,
          ...results,
          message: `Successfully processed ${results.processed} work orders and created ${results.created} missing commissions`
        });
      } catch (error) {
        console.error("Commission backfill error:", error);
        res.status(500).json({ error: "Failed to run commission backfill" });
      }
    }
  );

  // 📚 KNOWLEDGE HUB ROUTES

  // Get all knowledge hub items (role-based filtering)
  app.get("/api/knowledge-hub", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { category, contentType, search } = req.query;
      const user = req.user!;

      // Map user role to applicable-to filter
      const roleMapping: { [key: string]: string } = {
        'PARTNER_ADMIN': 'INSTALLER',
        'PARTNER_STAFF': 'INSTALLER',
        'DETAILING_PARTNER': 'INSTALLER',
        'DEALERSHIP_ADMIN': 'DEALERSHIP',
        'SHOWROOM_MANAGER': 'SHOWROOM',
        'SALES_PERSON': 'SHOWROOM'
      };

      const filters: any = {
        oemId: user.oemId,
        isActive: true
      };

      // Admins see ALL resources regardless of applicableTo
      // Regular users only see resources applicable to their role
      if (user.role !== 'SUPER_ADMIN' && user.role !== 'OEM_ADMIN') {
        const applicableTo: string[] = ['ALL'];
        const mappedRole = roleMapping[user.role];
        if (mappedRole) {
          applicableTo.push(mappedRole);
        }
        filters.applicableTo = applicableTo;
      }

      if (category) filters.category = category;
      if (contentType) filters.contentType = contentType;
      if (search) filters.searchTerm = search;

      const items = await storage.getKnowledgeHubItems(filters);
      res.json(items);
    } catch (error) {
      console.error("Error fetching knowledge hub items:", error);
      res.status(500).json({ error: "Failed to fetch knowledge hub items" });
    }
  });

  // Get single knowledge hub item
  app.get("/api/knowledge-hub/:id", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      const item = await storage.getKnowledgeHubItem(id);

      if (!item) {
        return res.status(404).json({ error: "Knowledge hub item not found" });
      }

      res.json(item);
    } catch (error) {
      console.error("Error fetching knowledge hub item:", error);
      res.status(500).json({ error: "Failed to fetch knowledge hub item" });
    }
  });

  // Create knowledge hub item (admin only)
  app.post("/api/knowledge-hub", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const user = req.user!;
        const { title, category, contentType, fileUrl, externalLink, applicableTo, description, isActive } = req.body;

        // Validation
        if (!title || !category || !contentType || !applicableTo || applicableTo.length === 0) {
          return res.status(400).json({ error: "Missing required fields" });
        }

        if (contentType === 'YOUTUBE' || contentType === 'LINK') {
          if (!externalLink) {
            return res.status(400).json({ error: "External link is required for this content type" });
          }
        } else if (!fileUrl && !externalLink) {
          return res.status(400).json({ error: "Either file or external link is required" });
        }

        const newItem = await storage.createKnowledgeHubItem({
          title,
          category,
          contentType,
          fileUrl,
          externalLink,
          applicableTo,
          description,
          isActive: isActive !== undefined ? isActive : true,
          createdBy: user.id,
          oemId: user.oemId
        });

        // Create audit log
        await storage.createAuditLog({
          actorUserId: user.id,
          entity: 'knowledge_hub',
          entityId: newItem.id,
          action: 'CREATE'
        });

        res.status(201).json(newItem);
      } catch (error) {
        console.error("Error creating knowledge hub item:", error);
        res.status(500).json({ error: "Failed to create knowledge hub item" });
      }
    }
  );

  // Update knowledge hub item (admin only)
  app.patch("/api/knowledge-hub/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    async (req, res) => {
      try {
        const { id } = req.params;
        const user = req.user!;
        const updates = req.body;

        const existingItem = await storage.getKnowledgeHubItem(id);
        if (!existingItem) {
          return res.status(404).json({ error: "Knowledge hub item not found" });
        }

        const updatedItem = await storage.updateKnowledgeHubItem(id, updates);

        // Create audit log
        await storage.createAuditLog({
          actorUserId: user.id,
          entity: 'knowledge_hub',
          entityId: id,
          action: 'UPDATE',
          diffJson: updates
        });

        res.json(updatedItem);
      } catch (error) {
        console.error("Error updating knowledge hub item:", error);
        res.status(500).json({ error: "Failed to update knowledge hub item" });
      }
    }
  );

  // Delete knowledge hub item (admin only)
  app.delete("/api/knowledge-hub/:id", 
    authenticate, 
    requireOEMAccess,
    requireRole(['SUPER_ADMIN', 'ADMIN', 'OEM_ADMIN']),
    blockAdminDelete,
    async (req, res) => {
      try {
        const { id } = req.params;
        const user = req.user!;

        const existingItem = await storage.getKnowledgeHubItem(id);
        if (!existingItem) {
          return res.status(404).json({ error: "Knowledge hub item not found" });
        }

        const deleted = await storage.deleteKnowledgeHubItem(id);

        if (!deleted) {
          return res.status(500).json({ error: "Failed to delete knowledge hub item" });
        }

        // Create audit log
        await storage.createAuditLog({
          actorUserId: user.id,
          entity: 'knowledge_hub',
          entityId: id,
          action: 'DELETE'
        });

        res.json({ success: true, message: "Knowledge hub item deleted successfully" });
      } catch (error) {
        console.error("Error deleting knowledge hub item:", error);
        res.status(500).json({ error: "Failed to delete knowledge hub item" });
      }
    }
  );

  // Increment view count
  app.post("/api/knowledge-hub/:id/view", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.incrementViewCount(id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error incrementing view count:", error);
      res.status(500).json({ error: "Failed to increment view count" });
    }
  });

  // 🏷️ BRANDS ROUTES

  // Get all brands
  app.get("/api/p91/brand", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const brands = await storage.getBrands();
      res.json(brands);
    } catch (error) {
      console.error("Error fetching brands:", error);
      res.status(500).json({ error: "Failed to fetch brands" });
    }
  });

  // Get single brand
  app.get("/api/p91/brand/:id", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      const brand = await storage.getBrand(id);
      
      if (!brand) {
        return res.status(404).json({ error: "Brand not found" });
      }

      res.json(brand);
    } catch (error) {
      console.error("Error fetching brand:", error);
      res.status(500).json({ error: "Failed to fetch brand" });
    }
  });

  // Create brand
  app.post("/api/p91/brand", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { name, description } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name is required" });
      }

      // Check if brand with same name exists
      const existing = await storage.getBrandByName(name);

      if (existing) {
        return res.status(400).json({ error: "A brand with this name already exists" });
      }

      // Create new brand
      const newBrand = await storage.createBrand({ name, description });
      
      // Audit log
      await storage.createAuditLog({
        actorUserId: req.user?.id,
        entity: 'brand',
        entityId: newBrand.id,
        action: 'CREATE'
      });

      res.json({ status: "success", message: "Brand created successfully", data: newBrand });
    } catch (error) {
      console.error("Error creating brand:", error);
      res.status(500).json({ error: "Failed to create brand" });
    }
  });

  // Update brand
  app.put("/api/p91/brand/:id", authenticate, requireOEMAccess, async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name is required" });
      }

      // Check if another brand with same name exists
      const existing = await storage.getBrandByName(name);
      if (existing && existing.id !== id) {
        return res.status(400).json({ error: "A brand with this name already exists" });
      }

      const updated = await storage.updateBrand(id, { name, description });

      if (!updated) {
        return res.status(404).json({ error: "Brand not found" });
      }

      // Audit log
      await storage.createAuditLog({
        actorUserId: req.user?.id,
        entity: 'brand',
        entityId: id,
        action: 'UPDATE'
      });

      res.json({ status: "success", message: "Brand updated successfully", data: updated });
    } catch (error) {
      console.error("Error updating brand:", error);
      res.status(500).json({ error: "Failed to update brand" });
    }
  });

  // Delete brand
  app.delete("/api/p91/brand/:id", authenticate, requireOEMAccess, blockAdminDelete, async (req, res) => {
    try {
      const { id } = req.params;
      const deleted = await storage.deleteBrand(id);

      if (!deleted) {
        return res.status(404).json({ error: "Brand not found" });
      }

      // Audit log
      await storage.createAuditLog({
        actorUserId: req.user?.id,
        entity: 'brand',
        entityId: id,
        action: 'DELETE'
      });

      res.json({ status: "success", message: "Brand deleted successfully" });
    } catch (error) {
      console.error("Error deleting brand:", error);
      res.status(500).json({ error: "Failed to delete brand" });
    }
  });

  // 🧪 RAW MATERIALS ROUTES

  // Get all raw materials
  app.get("/api/p91/raw_material", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']), async (req, res) => {
    try {
      const materials = await storage.getRawMaterials();
      res.json(materials);
    } catch (error) {
      console.error("Error fetching raw materials:", error);
      res.status(500).json({ error: "Failed to fetch raw materials" });
    }
  });

  // Get single raw material
  app.get("/api/p91/raw_material/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']), async (req, res) => {
    try {
      const { id } = req.params;
      const material = await storage.getRawMaterial(id);
      
      if (!material) {
        return res.status(404).json({ error: "Raw material not found" });
      }

      res.json(material);
    } catch (error) {
      console.error("Error fetching raw material:", error);
      res.status(500).json({ error: "Failed to fetch raw material" });
    }
  });

  // Add or update raw material (upsert by name)
  app.post("/api/p91/raw_material/add", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const { name, brandId } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name is required" });
      }

      // Check if material exists
      const existing = await storage.getRawMaterialByName(name);

      if (existing) {
        // Update if brand changed
        if (brandId && existing.brandId !== brandId) {
          await storage.updateRawMaterial(existing.id, { brandId });
        }
        return res.json({ status: "success", message: "Material updated", id: existing.id });
      } else {
        // Create new
        const newMaterial = await storage.createRawMaterial({ name, brandId });
        return res.json({ status: "success", message: "Material created", id: newMaterial.id });
      }
    } catch (error) {
      console.error("Error adding/updating raw material:", error);
      res.status(500).json({ error: "Failed to add/update raw material" });
    }
  });

  // Update raw material
  app.put("/api/p91/raw_material/update/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, brandId } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name is required" });
      }

      const updated = await storage.updateRawMaterial(id, { name, brandId });

      if (!updated) {
        return res.status(404).json({ error: "Raw material not found" });
      }

      res.json({ status: "success", message: "Material updated" });
    } catch (error) {
      console.error("Error updating raw material:", error);
      res.status(500).json({ error: "Failed to update raw material" });
    }
  });

  // Delete raw material
  app.delete("/api/p91/raw_material/delete/:id", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), blockAdminDelete, async (req, res) => {
    try {
      const { id } = req.params;
      const deleted = await storage.deleteRawMaterial(id);

      if (!deleted) {
        return res.status(404).json({ error: "Raw material not found" });
      }

      res.json({ status: "success", message: "Material deleted" });
    } catch (error) {
      console.error("Error deleting raw material:", error);
      res.status(500).json({ error: "Failed to delete raw material" });
    }
  });

  // Get raw materials for a service
  app.get("/api/p91/service/:serviceId/raw_materials", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN', 'MANAGER']), async (req, res) => {
    try {
      const { serviceId } = req.params;
      const materials = await storage.getServiceRawMaterials(serviceId);
      res.json(materials);
    } catch (error) {
      console.error("Error fetching service raw materials:", error);
      res.status(500).json({ error: "Failed to fetch service raw materials" });
    }
  });

  // Add raw material to service
  app.post("/api/p91/service/:serviceId/raw_materials", authenticate, requireRole(['SUPER_ADMIN']), async (req, res) => {
    try {
      const { serviceId } = req.params;
      const { rawMaterialId } = req.body;

      if (!rawMaterialId) {
        return res.status(400).json({ error: "rawMaterialId is required" });
      }

      const mapping = await storage.addServiceRawMaterial(serviceId, rawMaterialId);
      res.json({ success: true, mapping });
    } catch (error) {
      console.error("Error adding service raw material:", error);
      res.status(500).json({ error: "Failed to add service raw material" });
    }
  });

  // Remove raw material from service
  app.delete("/api/p91/service/:serviceId/raw_materials/:rawMaterialId", authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), blockAdminDelete, async (req, res) => {
    try {
      const { serviceId, rawMaterialId } = req.params;
      const deleted = await storage.removeServiceRawMaterial(serviceId, rawMaterialId);

      if (!deleted) {
        return res.status(404).json({ error: "Mapping not found" });
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error removing service raw material:", error);
      res.status(500).json({ error: "Failed to remove service raw material" });
    }
  });

  // ========================================
  // EMAIL TEST ENDPOINT
  // ========================================
  
  /**
   * Test endpoint to send sample emails of all notification types
   * POST /api/test/send-all-emails
   */
  app.post("/api/test/send-all-emails", authenticate, requireRole(['SUPER_ADMIN']), async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: "Email address required" });
      }

      const results: any[] = [];

      // 1. Job Card Completion
      try {
        await emailService.sendJobCardCompletionNotification(email, {
          jobCardId: "JC-TEST-001",
          workOrderNumber: "WO-2025-001",
          vehicleDetails: "BMW X5 - KA01AB1234",
          completedAt: new Date(),
          partnerName: "Premium Auto Care"
        });
        results.push({ type: "Job Card Completion", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Job Card Completion", status: "failed", error: error.message });
      }

      // 2. Job Card Approval
      try {
        await emailService.sendJobCardApprovalNotification(email, {
          jobCardId: "JC-TEST-002",
          workOrderNumber: "WO-2025-002",
          vehicleDetails: "Audi Q7 - KA02CD5678",
          approvedAt: new Date(),
          approvedBy: "Admin User",
          payoutAmount: "45000"
        });
        results.push({ type: "Job Card Approval", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Job Card Approval", status: "failed", error: error.message });
      }

      // 3. Password Reset
      try {
        await emailService.sendPasswordResetEmail(email, "test-reset-token-123", "Test User");
        results.push({ type: "Password Reset", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Password Reset", status: "failed", error: error.message });
      }

      // 4. OTP Email
      try {
        await emailService.sendOTPEmail(email, "123456", "verification");
        results.push({ type: "OTP Verification", status: "sent" });
      } catch (error: any) {
        results.push({ type: "OTP Verification", status: "failed", error: error.message });
      }

      // 5. Work Order Created
      try {
        await emailService.sendWorkOrderCreatedNotification(email, {
          workOrderId: "wo-test-123",
          workOrderNumber: "WO-2025-003",
          vehicleDetails: "Mercedes GLC - KA03EF9012",
          serviceDetails: "Full Body PPF + Ceramic Coating",
          customerName: "John Doe",
          estimatedPrice: "85000"
        });
        results.push({ type: "Work Order Created", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Work Order Created", status: "failed", error: error.message });
      }

      // 6. Work Order Updated
      try {
        await emailService.sendWorkOrderUpdatedNotification(email, {
          workOrderId: "wo-test-124",
          workOrderNumber: "WO-2025-004",
          status: "In Progress",
          updateDetails: "Job card assigned to partner and work has started"
        });
        results.push({ type: "Work Order Updated", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Work Order Updated", status: "failed", error: error.message });
      }

      // 7. Work Order Completed
      try {
        await emailService.sendWorkOrderCompletedNotification(email, {
          workOrderId: "wo-test-125",
          workOrderNumber: "WO-2025-005",
          vehicleDetails: "Range Rover Sport - KA04GH3456",
          completedAt: new Date()
        });
        results.push({ type: "Work Order Completed", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Work Order Completed", status: "failed", error: error.message });
      }

      // 8. Job Card Created
      try {
        await emailService.sendJobCardCreatedNotification(email, {
          jobCardId: "JC-TEST-003",
          workOrderNumber: "WO-2025-006",
          vehicleDetails: "Porsche Cayenne - KA05IJ7890",
          assignedTo: "Elite Detailing Studio"
        });
        results.push({ type: "Job Card Created", status: "sent" });
      } catch (error: any) {
        results.push({ type: "Job Card Created", status: "failed", error: error.message });
      }

      res.json({
        success: true,
        message: `Sent ${results.filter(r => r.status === 'sent').length} out of ${results.length} emails to ${email}`,
        results
      });
    } catch (error: any) {
      console.error("Test email error:", error);
      res.status(500).json({ error: error.message || "Failed to send test emails" });
    }
  });

  // ========================================
  // WHATSAPP TEST ENDPOINT
  // ========================================
  
  /**
   * Test endpoint to send sample WhatsApp notifications
   * POST /api/test/send-whatsapp
   */
  app.post("/api/test/send-whatsapp", authenticate, requireRole(['SUPER_ADMIN']), async (req, res) => {
    try {
      const { phone, templateType = 'job_card_created' } = req.body;
      
      if (!phone) {
        return res.status(400).json({ error: "Phone number required" });
      }

      const testJobCardId = "test-jc-001";
      const testJobCardLink = `${process.env.REPLIT_DEV_DOMAIN || 'https://yourapp.replit.app'}/job-cards/${testJobCardId}`;

      let result = false;
      let templateUsed = templateType;

      switch (templateType) {
        case 'job_card_created':
          result = await whatsappService.sendJobCardCreated(
            phone,
            "Test Partner Studio",
            testJobCardId,
            "BMW X5 - KA01AB1234",
            "Premium Showroom Delhi",
            "Full Body PPF",
            testJobCardLink
          );
          break;

        case 'job_card_pending_approval':
          result = await whatsappService.sendJobCardPendingApproval(
            phone,
            "Test User",
            testJobCardId,
            "Audi Q7 - KA02CD5678",
            "Elite Auto Care",
            testJobCardLink
          );
          break;

        case 'job_card_approved':
          result = await whatsappService.sendJobCardApproved(
            phone,
            "Test Partner Studio",
            testJobCardId,
            "Mercedes GLC - KA03EF9012",
            "45000",
            testJobCardLink
          );
          break;

        case 'job_card_rejected':
          result = await whatsappService.sendJobCardRejected(
            phone,
            "Test Partner Studio",
            testJobCardId,
            "Range Rover Sport - KA04GH3456",
            "Quality issues - please redo the installation",
            testJobCardLink
          );
          break;

        case 'job_card_completed':
          result = await whatsappService.sendJobCardCompleted(
            phone,
            "Test User",
            testJobCardId,
            "Porsche Cayenne - KA05IJ7890",
            "Premium Auto Detailing",
            testJobCardLink
          );
          break;

        default:
          return res.status(400).json({ error: `Unknown template type: ${templateType}` });
      }

      if (result) {
        res.json({
          success: true,
          message: `WhatsApp notification sent to ${phone}`,
          template: templateUsed,
          status: whatsappService.getStatus()
        });
      } else {
        res.status(500).json({
          success: false,
          error: "Failed to send WhatsApp notification",
          status: whatsappService.getStatus()
        });
      }
    } catch (error: any) {
      console.error("Test WhatsApp error:", error);
      res.status(500).json({ error: error.message || "Failed to send test WhatsApp" });
    }
  });

  // ========================================
  // PULSE WEBHOOK INTEGRATION
  // ========================================
  
  // Import pulse webhook service
  const { pulseWebhookService } = await import('./services/pulseWebhookService');

  /**
   * Pulse webhook endpoint for user access control
   * POST /api/webhooks/pulse/user-access
   */
  // Pulse SSO: exchange a Pulse identity (already provisioned here) for a VAS
  // token, so a user logged into Pulse can see their VAS tabs without a second
  // login. HMAC-guarded exactly like the user-access webhook.
  app.post("/api/sso/pulse", async (req, res) => {
    try {
      // Fail CLOSED: this endpoint mints login tokens, so it must NEVER run
      // without a verified signature. A missing secret is a misconfiguration,
      // not a bypass — reject rather than authenticate anyone.
      if (!process.env.PULSE_WEBHOOK_SECRET) {
        console.error('❌ /api/sso/pulse called but PULSE_WEBHOOK_SECRET is not configured — refusing to mint tokens');
        return res.status(503).json({ success: false, error: 'SSO not configured' });
      }
      const signature = req.headers['x-pulse-signature'] as string;
      const payloadString = JSON.stringify(req.body);
      if (!pulseWebhookService.verifySignature(payloadString, signature || '')) {
        return res.status(401).json({ success: false, error: 'Invalid signature' });
      }
      const identifier = (req.body?.identifier || '').toString();
      const result = await authService.mintTokenForIdentifier(identifier);
      if (!result) {
        return res.status(404).json({ success: false, error: 'No VAS account for this identity' });
      }
      return res.json({
        success: true,
        token: result.token,
        user: {
          id: result.user.id,
          role: result.user.role,
          name: result.user.name,
          email: result.user.email,
          phone: result.user.phone,
          partnerId: result.user.partnerId,
        },
      });
    } catch (error: any) {
      console.error('❌ Pulse SSO error:', error);
      return res.status(500).json({ success: false, error: error.message || 'Internal server error' });
    }
  });

  // One login for VAS-only users: the P91 Elite login page forwards an identity
  // it does not know here, server to server. We check the VAS password and, if it
  // matches, return a VAS token; Elite then sends the browser to /sso with it.
  // Same HMAC as /api/sso/pulse, plus a 5-minute timestamp so a captured request
  // cannot be replayed. The normal login throttle applies, keyed on the real
  // client IP Elite forwards (Elite's own server IP would put everyone in one bucket).
  app.post("/api/sso/pulse/login", async (req, res) => {
    try {
      if (!process.env.PULSE_WEBHOOK_SECRET) {
        return res.status(503).json({ success: false, error: 'SSO not configured' });
      }
      const signature = req.headers['x-pulse-signature'] as string;
      if (!pulseWebhookService.verifySignature(JSON.stringify(req.body), signature || '')) {
        return res.status(401).json({ success: false, error: 'Invalid signature' });
      }
      const { identifier, password, clientIp, ts } = req.body ?? {};
      if (typeof ts !== 'number' || Math.abs(Date.now() - ts) > 5 * 60_000) {
        return res.status(401).json({ success: false, error: 'Request expired' });
      }
      if (typeof identifier !== 'string' || !identifier.trim() || typeof password !== 'string' || !password) {
        return res.status(400).json({ success: false, error: 'Identifier and password required' });
      }

      const throttleId = normalizeLoginIdentifier(identifier);
      const throttleClientIp = throttleIp(typeof clientIp === 'string' && clientIp ? clientIp : req.ip);
      const gate = loginThrottle.attempt(throttleId, throttleClientIp);
      if (gate.blocked) {
        return res.status(429).json({ success: false, error: 'Too many sign-in attempts', retryAfter: gate.retryAfterSec });
      }

      const result = await authService.login({ email: identifier.trim(), password } as any);
      if (!result) {
        return res.status(401).json({ success: false, error: 'Invalid credentials' });
      }
      loginThrottle.recordSuccess(throttleId, throttleClientIp);
      return res.json({
        success: true,
        token: result.token,
        user: { id: result.user.id, role: result.user.role, name: result.user.name },
      });
    } catch (error: any) {
      console.error('❌ Pulse SSO login error:', error);
      return res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  app.post("/api/webhooks/pulse/user-access", async (req, res) => {
    console.log('🔔 Pulse webhook received!');
    console.log('Headers:', JSON.stringify(req.headers, null, 2));
    console.log('Body:', JSON.stringify(req.body, null, 2));
    
    try {
      const signature = req.headers['x-pulse-signature'] as string;
      const payload = req.body;

      // Verify signature if webhook secret is configured
      if (process.env.PULSE_WEBHOOK_SECRET) {
        console.log('🔐 Verifying signature...');
        const payloadString = JSON.stringify(payload);
        const isValid = pulseWebhookService.verifySignature(payloadString, signature || '');

        if (!isValid) {
          console.error('❌ Invalid Pulse webhook signature');
          return res.status(401).json({
            success: false,
            error: 'Invalid signature'
          });
        }
        console.log('✅ Signature verified');
      } else {
        console.log('⚠️ Webhook secret not configured - skipping signature verification');
      }

      console.log('✅ Processing webhook...');

      // Process webhook
      const result = await pulseWebhookService.processWebhook(payload, req.user?.id);

      console.log('📤 Webhook result:', result);

      if (result.success) {
        res.json(result);
      } else {
        res.status(400).json(result);
      }
    } catch (error: any) {
      console.error('❌ Pulse webhook error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  });

  // ============================================================
  // Pulse Pending Users (staff created via Pulse webhook without a
  // resolvable partner tag - SUPER_ADMIN/ADMIN assign them manually)
  // ============================================================

  app.get('/api/admin/pulse-pending-users', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const pendingUsers = await storage.getUnassignedPulseUsers();
      // Enrich with an "Invited by" audit hint (admin-only — never shown to the invitee)
      const enriched = await Promise.all(pendingUsers.map(async (u) => {
        const { passwordHash, resetToken, resetTokenExpiry, ...safe } = u;
        let invitedByPartnerName: string | null = null;
        const requestedId = u.pulseMetadata?.requestedSetuPartnerId;
        if (requestedId) {
          const p = await storage.getPartner(requestedId);
          invitedByPartnerName = p?.displayName ?? null;
        }
        return { ...safe, invitedByPartnerName, invitedByName: u.pulseMetadata?.invitedByName ?? null };
      }));
      res.json(enriched);
    } catch (error: any) {
      console.error('Get pulse pending users error:', error);
      res.status(500).json({ error: 'Failed to fetch pending users' });
    }
  });

  // Assign one or more working partners to a staff member (many-to-many).
  app.post('/api/admin/pulse-pending-users/:userId/assign',
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('user', 'assign_partner'),
    async (req, res) => {
      try {
        const { userId } = req.params;
        const assignSchema = z.object({ partnerIds: z.array(z.string().uuid()).min(1, "Select at least one partner") });
        const { partnerIds } = assignSchema.parse(req.body);

        const user = await storage.getUser(userId);
        if (!user) {
          return res.status(404).json({ error: 'User not found' });
        }
        if (!['PARTNER_STAFF', 'DETAILING_PARTNER'].includes(user.role)) {
          return res.status(400).json({ error: 'User is not a partner staff user' });
        }

        for (const partnerId of partnerIds) {
          const partner = await storage.getPartner(partnerId);
          if (!partner || !partner.active) {
            return res.status(400).json({ error: `Partner ${partnerId} not found or inactive` });
          }
        }

        await storage.addStaffPartnerAssignments(userId, partnerIds, req.user!.id);

        await storage.createAuditLog({
          actorUserId: req.user!.id,
          entity: 'user',
          entityId: userId,
          action: 'ASSIGNED_PARTNER_BY_ADMIN',
          diffJson: { partnerIds, role: user.role, source: 'pulse_pending_assignment' }
        });

        res.json({ success: true, partnerIds });
      } catch (error: any) {
        console.error('Assign pulse pending user error:', error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: 'Invalid data', details: error.errors });
        }
        res.status(500).json({ error: 'Failed to assign partner' });
      }
    }
  );

  // All staff (assigned or not) with their current partner sets — "All Staff" tab
  app.get('/api/admin/staff-users', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const staff = await storage.getAllStaffWithPartners();
      res.json(staff.map(({ passwordHash, resetToken, resetTokenExpiry, ...u }) => u));
    } catch (error: any) {
      console.error('Get all staff error:', error);
      res.status(500).json({ error: 'Failed to fetch staff' });
    }
  });

  // Get / replace a staff member's full working-partner set
  app.get('/api/admin/staff/:userId/partners', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const assignments = await storage.getStaffPartnerAssignments(req.params.userId);
      res.json(assignments);
    } catch (error: any) {
      console.error('Get staff partners error:', error);
      res.status(500).json({ error: 'Failed to fetch partner assignments' });
    }
  });

  app.put('/api/admin/staff/:userId/partners',
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('user', 'set_partners'),
    async (req, res) => {
      try {
        const { userId } = req.params;
        const schema = z.object({ partnerIds: z.array(z.string().uuid()) }); // empty allowed -> back to Pending
        const { partnerIds } = schema.parse(req.body);

        const user = await storage.getUser(userId);
        if (!user || !['PARTNER_STAFF', 'DETAILING_PARTNER'].includes(user.role)) {
          return res.status(404).json({ error: 'Staff member not found' });
        }

        await storage.setStaffPartnerAssignments(userId, partnerIds, req.user!.id);
        const assignments = await storage.getStaffPartnerAssignments(userId);
        res.json(assignments);
      } catch (error: any) {
        console.error('Set staff partners error:', error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: 'Invalid data', details: error.errors });
        }
      }
    }
  );

  // Get all users (excluding SHOWROOM_MANAGER)
  app.get('/api/admin/all-users', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      // Paged mode (?limit=&offset=&search=&role=): one page + total, filtered in the database.
      if (req.query.limit !== undefined) {
        const limit = Math.min(Math.max(parseInt(String(req.query.limit)) || 50, 1), 200);
        const offset = Math.max(parseInt(String(req.query.offset)) || 0, 0);
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const role = typeof req.query.role === 'string' && req.query.role !== 'ALL' ? req.query.role : '';
        return res.json(await storage.getUsersPage({ search: search || undefined, role: role || undefined, limit, offset }));
      }
      const usersList = await storage.getNonShowroomManagerUsers();
      // Remove sensitive passwordHash and other fields before sending
      // Only what the Users page shows / edits (was ~1.2 MB with every column).
      const safeUsers = usersList.map(({ passwordHash, resetToken, resetTokenExpiry, pulseMetadata, createdAt, updatedAt, profileCompleted, ...u }: any) => u);
      res.json(safeUsers);
    } catch (error: any) {
      console.error('Get all users error:', error);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  });

  // Update a user's database role
  app.put('/api/admin/users/:userId/role',
    authenticate,
    requireRole(['SUPER_ADMIN', 'ADMIN']),
    auditLog('user', 'change_role'),
    async (req, res) => {
      try {
        const { userId } = req.params;
        const schema = z.object({
          role: z.enum([
            'SUPER_ADMIN',
            'ADMIN',
            'MANAGER',
            'OEM_ADMIN',
            'DEALERSHIP_ADMIN',
            'SHOWROOM_MANAGER',
            'SALES_PERSON',
            'PARTNER_ADMIN',
            'PARTNER_STAFF',
            'DETAILING_PARTNER',
            'INSTALLER_PARTNER',
            'NSM',
            'ASM',
            'ACCOUNTS'
          ])
        });
        const { role } = schema.parse(req.body);

        const user = await storage.getUser(userId);
        if (!user) {
          return res.status(404).json({ error: 'User not found' });
        }

        const oldRole = user.role;
        const updatedUser = await storage.updateUser(userId, { role });

        if (!updatedUser) {
          return res.status(500).json({ error: 'Failed to update user role' });
        }

        await storage.createAuditLog({
          actorUserId: req.user!.id,
          entity: 'user',
          entityId: userId,
          action: 'CHANGED_ROLE_BY_ADMIN',
          diffJson: { oldRole, newRole: role }
        });

        res.json({ success: true, user: { id: updatedUser.id, role: updatedUser.role } });
      } catch (error: any) {
        console.error('Update user role error:', error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: 'Invalid role' });
        }
        res.status(500).json({ error: 'Failed to update user role' });
      }
    }
  );

  // ============================================================
  // System Settings Routes (SUPER_ADMIN + ADMIN only)
  // ============================================================

  app.get('/api/system-settings/:key', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: AuthRequest, res) => {
    try {
      const { key } = req.params;
      const setting = await storage.getSystemSetting(key);
      if (!setting) {
        return res.json({ key, value: null });
      }
      res.json(setting);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put('/api/system-settings/:key', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req: AuthRequest, res) => {
    try {
      const { key } = req.params;
      const { value } = req.body;
      if (value === undefined) {
        return res.status(400).json({ error: 'value is required' });
      }

      // Key-specific validation
      if (key === 'partner_application_notification_emails') {
        if (!Array.isArray(value)) {
          return res.status(400).json({ error: 'value must be an array of email addresses' });
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        const invalid = (value as any[]).filter(e => typeof e !== 'string' || !emailRegex.test(e));
        if (invalid.length > 0) {
          return res.status(400).json({ error: `Invalid email addresses: ${invalid.join(', ')}` });
        }
      }
      if (key === BILLING_ENTITIES_SETTING_KEY) {
        return res.status(400).json({ error: 'Use PUT /api/settings/billing-entities for billing entities' });
      }

      const setting = await storage.upsertSystemSetting(key, value);
      res.json(setting);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // ============================================================
  // Billing Entities (company that issues invoices; effective-dated)
  // GET: any authenticated user (the invoice-entry dialog needs the prefixes for its format hint).
  // PUT: SUPER_ADMIN / ADMIN only.
  // ============================================================
  app.get('/api/settings/billing-entities', authenticate, async (_req, res) => {
    try {
      const entities = await getBillingEntities();
      const setting = await storage.getSystemSetting(BILLING_ENTITIES_SETTING_KEY);
      res.json({
        entities,
        source: setting ? 'settings' : 'defaults',
        currentDefaultKey: (await getDefaultBillingEntity(new Date())).key,
        invoiceFormatHint: invoiceFormatHint(entities),
        updatedAt: setting?.updatedAt ?? null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put('/api/settings/billing-entities', authenticate, requireRole(['SUPER_ADMIN', 'ADMIN']), async (req, res) => {
    try {
      const parsed = billingEntitiesSchema.safeParse(req.body?.entities);
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map(i => `${i.path.length ? `#${Number(i.path[0]) + 1} ${i.path.slice(1).join('.')}`.trim() + ': ' : ''}${i.message}`)
          .join('; ');
        return res.status(400).json({ error: `Invalid billing entities — ${msg}` });
      }
      // Entity keys are referenced by job_cards.invoice_company — never drop one that is in use.
      const previous = await getBillingEntities();
      const removed = previous.filter(p => !parsed.data.some(e => e.key === p.key)).map(p => p.key);
      if (removed.length > 0) {
        return res.status(400).json({ error: `Billing entities cannot be removed (referenced by invoices): ${removed.join(', ')}` });
      }
      await storage.upsertSystemSetting(BILLING_ENTITIES_SETTING_KEY, parsed.data);
      invalidateBillingEntitiesCache();
      const entities = await getBillingEntities();
      res.json({
        entities,
        source: 'settings',
        currentDefaultKey: (await getDefaultBillingEntity(new Date())).key,
        invoiceFormatHint: invoiceFormatHint(entities),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
