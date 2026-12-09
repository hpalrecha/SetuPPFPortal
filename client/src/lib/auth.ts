import { apiRequest } from "./api";
import { queryClient } from "./queryClient";
import { enterViewAs, restoreAdmin, clearViewAs, VIEW_AS_RESTORED } from "./view-as";

export interface LoginCredentials {
  email: string;
  password: string;
  oemId?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  role: string;
  oemId?: string;
  dealershipId?: string;
  showroomId?: string;
  partnerId?: string;
  name: string;
  allowedOemIds?: string[];
  profileCompleted?: boolean;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  phone?: string;
  showServicePrices?: boolean;
}

export interface LoginResponse {
  user: AuthUser;
  token: string;
}

export class AuthService {
  private static TOKEN_KEY = 'auth_token';
  private static USER_KEY = 'auth_user';

  static async login(credentials: LoginCredentials): Promise<LoginResponse> {
    const response = await apiRequest('POST', '/api/auth/login', credentials);
    const data = await response.json();
    
    // Store token and user info
    localStorage.setItem(this.TOKEN_KEY, data.token);
    localStorage.setItem(this.USER_KEY, JSON.stringify(data.user));
    
    return data;
  }

  static async logout(): Promise<void> {
    try {
      await apiRequest('POST', '/api/auth/logout');
    } catch (error) {
      // Continue with logout even if API call fails
      console.error('Logout API call failed:', error);
    } finally {
      localStorage.removeItem(this.TOKEN_KEY);
      localStorage.removeItem(this.USER_KEY);
      // Logging out while viewing as someone signs the admin out too.
      clearViewAs();
      localStorage.removeItem('notifications_read');
      // Drop any per-user OEM selections so the next login starts clean.
      Object.keys(localStorage)
        .filter((k) => k.startsWith('selected_oem_id_'))
        .forEach((k) => localStorage.removeItem(k));
      // Wipe the in-memory React Query cache. Query keys like ['jobCards'] and
      // ['/api/work-orders', ...] are not namespaced per user and staleTime is
      // Infinity, so without this the next user who logs in on this browser
      // sees the previous user's cached job cards / work orders until a refetch.
      queryClient.clear();
    }
  }

  static async getCurrentUser(): Promise<AuthUser | null> {
    const token = this.getToken();
    if (!token) return null;

    try {
      const response = await apiRequest('GET', '/api/auth/me');
      const data = await response.json();
      
      // Update stored user info
      localStorage.setItem(this.USER_KEY, JSON.stringify(data.user));
      return data.user;
    } catch (error) {
      // apiRequest already put the admin back and is redirecting — don't log them out.
      if ((error as Error)?.message === VIEW_AS_RESTORED) return null;
      // If token is invalid, clear storage
      this.logout();
      return null;
    }
  }

  /** SUPER_ADMIN only: switch into another user's account. Reloads the app. */
  static async startViewAs(userId: string): Promise<void> {
    const response = await apiRequest('POST', `/api/admin/view-as/${userId}`);
    const data: LoginResponse = await response.json();
    enterViewAs(data.token, data.user);
    // Full reload, not a cache invalidate: screens, OEM context and query keys
    // are not namespaced per user, so a partial refresh would mix identities.
    queryClient.clear();
    window.location.href = '/';
  }

  /** Leave view-as and return to the admin's own account. Reloads the app. */
  static async exitViewAs(): Promise<void> {
    try {
      await apiRequest('POST', '/api/admin/view-as-exit');
    } catch (error) {
      // Only records the exit server-side; never let it trap the admin.
      console.error('View-as exit call failed:', error);
    }
    restoreAdmin();
    queryClient.clear();
    window.location.href = '/';
  }

  static getToken(): string | null {
    return localStorage.getItem(this.TOKEN_KEY);
  }

  static getStoredUser(): AuthUser | null {
    const userStr = localStorage.getItem(this.USER_KEY);
    if (!userStr) return null;
    
    try {
      return JSON.parse(userStr);
    } catch {
      return null;
    }
  }

  static isAuthenticated(): boolean {
    return !!this.getToken();
  }
}
