import { Request, Response, NextFunction } from 'express';
import { authService, type AuthUser } from './auth';
import { storage } from './storage.js';
import { baseRole, isAliasRole, companyRoleBlock, asmDealershipIds } from './companyRoles';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

// Staff roles whose working-partner set lives in partnerStaffAssignments
// (many-to-many). PARTNER_ADMIN keeps the single users.partnerId scalar.
const STAFF_ROLES = ['PARTNER_STAFF', 'DETAILING_PARTNER'];

// Effective working-partner ids for scoping: admins → their single partner,
// staff → the fresh per-request set attached by `authenticate`.
export const userPartnerIds = (user: AuthUser): string[] =>
  STAFF_ROLES.includes(user.role)
    ? (user.partnerIds ?? [])
    : (user.partnerId ? [user.partnerId] : []);

export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const token = authHeader.substring(7);
    const user = await authService.verifyToken(token);

    if (!user) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    // Alias roles reuse a base role's permissions (see companyRoles.ts); keep the real name.
    if (isAliasRole(user.role)) {
      user.roleName = user.role;
      user.role = baseRole(user.role);
      if (user.roleName === 'ASM') {
        const fresh = await storage.getUser(user.id);
        // Ticked dealerships plus every dealership in the ASM's states (users.allowed_states).
        user.allowedDealershipIds = await asmDealershipIds((fresh as any)?.allowedDealershipIds, (fresh as any)?.allowedStates);
      }
    }

    // Staff partner sets are NOT trusted from the (7-day) token — attach fresh
    // so Pending Partners edits take effect without re-login.
    if (STAFF_ROLES.includes(user.role)) {
      user.partnerIds = await storage.getActiveStaffPartnerIds(user.id);
    }

    // ── "View as user" (SUPER_ADMIN-only impersonation) ──────────────────────
    // A token carrying impersonatorId resolves to the VIEWED user, so every route
    // scopes exactly as it would for them. The real admin is re-checked on every
    // request: if they were deactivated or lost SUPER_ADMIN, the token dies now,
    // not when its 4h expiry comes round.
    if (user.impersonatorId) {
      const real = await storage.getUser(user.impersonatorId);
      if (!real || !real.isActive || real.role !== 'SUPER_ADMIN') {
        return res.status(401).json({ error: 'View-as session ended', code: 'VIEW_AS_ENDED' });
      }
      // Writes are made AS the viewed user, so each one is also recorded in
      // audit_logs under the REAL admin. Best-effort: a failed insert is logged,
      // never turned into a failed request.
      // The view-as endpoints log their own start/stop rows.
      const isViewAsEndpoint = req.originalUrl.startsWith('/api/admin/view-as');
      if (!isViewAsEndpoint && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const path = req.originalUrl.split('?')[0].slice(0, 500);
        const adminId = real.id;
        const viewedId = user.id;
        res.on('finish', () => {
          storage.createAuditLog({
            actorUserId: adminId,
            entity: 'view_as',
            entityId: viewedId,
            action: 'VIEW_AS_ACTION',
            diffJson: { method: req.method, path, status: res.statusCode, viewedRole: user.role },
          }).catch((e) => console.error('[view-as] audit insert failed:', e));
        });
        console.log(`[view-as] ${real.name} (${adminId}) as ${user.name} (${viewedId}): ${req.method} ${path}`);
      }
    }

    const blocked = await companyRoleBlock(req, user);
    if (blocked) return res.status(403).json({ error: blocked });

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Authentication failed' });
  }
};

export const requireRole = (roles: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    next();
  };
};

export const requireOEMAccess = async (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  // Super admin, Admin, and Manager can access any OEM
  if (req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN' || req.user.role === 'MANAGER') {
    return next();
  }

  // For OEM-based roles (OEM_ADMIN, DEALERSHIP_ADMIN, SHOWROOM_MANAGER, SALES_PERSON), use their assigned oemId
  if (['OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER', 'SALES_PERSON'].includes(req.user.role)) {
    if (!req.user.oemId) {
      return res.status(400).json({ error: 'OEM ID required for this user role' });
    }
    return next();
  }

  // For partner users, partner scope drives their data — no OEM header required.
  // If x-oem-id is provided, validate they have access to it via ANY of their
  // working partners; otherwise let through. Staff with zero partners pass with
  // empty scope (their data queries return nothing).
  if (req.user.role === 'PARTNER_ADMIN' || req.user.role === 'PARTNER_STAFF' || req.user.role === 'DETAILING_PARTNER') {
    const pids = userPartnerIds(req.user);

    const oemId = req.headers['x-oem-id'] as string | undefined;

    if (oemId && pids.length > 0) {
      try {
        const accessChecks = await Promise.all(pids.map(pid => storage.checkPartnerOemAccess(pid, oemId)));
        if (!accessChecks.some(Boolean)) {
          return res.status(403).json({ error: 'Access denied to this OEM' });
        }
      } catch (error) {
        console.error('Error checking partner OEM access:', error);
        return res.status(500).json({ error: 'Internal server error' });
      }
    }

    return next();
  }

  // Fallback for any other roles - should not normally reach here
  return res.status(403).json({ error: 'Access denied' });
};

// Helper function to check if Manager has access to a specific state
export const hasStateAccess = (user: AuthUser, state: string | null | undefined): boolean => {
  if (!state) return false;
  
  // SUPER_ADMIN and ADMIN have access to all states
  if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
    return true;
  }
  
  // MANAGER must check allowedStates
  if (user.role === 'MANAGER') {
    const allowedStates = user.allowedStates as string[] | undefined;
    return allowedStates ? allowedStates.includes(state) : false;
  }
  
  // Other roles have access to their specific state via their entities
  return true;
};

// Middleware to check if Manager can access a specific dealership
export const checkDealershipAccess = async (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  // SUPER_ADMIN and ADMIN have full access
  if (req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN') {
    return next();
  }

  // MANAGER must check state access
  if (req.user.role === 'MANAGER') {
    const dealershipId = req.params.id || req.body.dealershipId;
    if (!dealershipId) {
      return res.status(400).json({ error: 'Dealership ID required' });
    }

    try {
      const dealership = await storage.getDealership(dealershipId);
      if (!dealership) {
        return res.status(404).json({ error: 'Dealership not found' });
      }

      if (!hasStateAccess(req.user, dealership.state)) {
        return res.status(403).json({ error: 'Access denied: State not in your allowed states' });
      }

      return next();
    } catch (error) {
      console.error('Error checking dealership access:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  next();
};

// Middleware to block ADMIN from delete operations
export const blockAdminDelete = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  if (req.user.role === 'ADMIN') {
    return res.status(403).json({ error: 'Admin users cannot perform delete operations' });
  }

  next();
};

export const auditLog = (entity: string, action: string) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const originalSend = res.send;
    
    res.send = function(body) {
      // Log successful operations (2xx status codes)
      if (res.statusCode >= 200 && res.statusCode < 300) {
        let entityId = req.params.id;
        
        // Safely parse body if it's a string
        if (!entityId && typeof body === 'string') {
          try {
            const parsedBody = JSON.parse(body);
            entityId = parsedBody?.id;
          } catch (error) {
            // If JSON parsing fails, skip audit logging for this response
            console.warn('Audit log: Failed to parse response body as JSON:', error);
          }
        } else if (!entityId && body) {
          entityId = body?.id;
        }
        
        if (entityId && req.user) {
          // Async log without blocking response
          setImmediate(async () => {
            try {
              await storage.createAuditLog({
                actorUserId: req.user!.id,
                entity,
                entityId,
                action,
                diffJson: {
                  method: req.method,
                  path: req.path,
                  body: req.body,
                  timestamp: new Date().toISOString()
                }
              });
            } catch (error) {
              console.error('Audit log failed:', error);
            }
          });
        }
      }
      
      return originalSend.call(this, body);
    };
    
    next();
  };
};
