// =============================================================================
// Authentication Context — Memory-Only Access Token (P29-1a)
// =============================================================================
// The access token lives only in module memory (tokenStore). Persistent browser
// storage holds no credential; the session is restored on boot through the
// HttpOnly refresh cookie. All authorization remains server-side.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { SafeUser, SafeOrganization } from '@ai-coworker/shared';
import { api, ApiError } from '../lib/api';
import { tokenStore } from './tokenStore';

/** Non-sensitive UX preference only (never a credential). */
const ORG_KEY = 'ac.org';
/** Legacy persistent token key — actively removed on boot. */
const LEGACY_KEY = 'ac.auth';

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';
export type AuthIssue = 'session_expired' | 'network' | null;

export interface AuthContextValue {
  status: AuthStatus;
  user: SafeUser | null;
  organizations: SafeOrganization[];
  currentOrganization: SafeOrganization | null;
  accessToken: string | null;
  /** Why the last silent sign-in attempt failed, if it did. */
  authIssue: AuthIssue;
  login(email: string, password: string): Promise<void>;
  register(input: {
    email: string;
    password: string;
    name: string;
    organizationName: string;
  }): Promise<void>;
  logout(): Promise<void>;
  switchOrganization(organizationId: string): Promise<void>;
  refreshOrganizations(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function readPreferredOrg(): string | null {
  try {
    return localStorage.getItem(ORG_KEY);
  } catch {
    return null;
  }
}

function writePreferredOrg(organizationId: string | null): void {
  try {
    if (organizationId) localStorage.setItem(ORG_KEY, organizationId);
    else localStorage.removeItem(ORG_KEY);
  } catch {
    /* storage may be unavailable */
  }
}

/** Remove the legacy persistent credential. Never migrate it. */
function removeLegacyToken(): void {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* ignore */
  }
}

export function AuthProvider({ children }: { children: ReactNode }): JSX.Element {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<SafeUser | null>(null);
  const [organizations, setOrganizations] = useState<SafeOrganization[]>([]);
  const [currentOrganizationId, setCurrentOrganizationId] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(tokenStore.get());
  const [authIssue, setAuthIssue] = useState<AuthIssue>(null);

  // Keep React state in sync with the in-memory token store.
  useEffect(() => tokenStore.subscribe(setAccessToken), []);

  const clear = useCallback(() => {
    tokenStore.clear();
    setUser(null);
    setOrganizations([]);
    setCurrentOrganizationId(null);
    setStatus('anonymous');
    writePreferredOrg(null);
  }, []);

  // Wire the API client once.
  useEffect(() => {
    api.setTokenGetter(() => tokenStore.get());
    api.setCallbacks({
      onRefreshed: (token) => tokenStore.set(token),
      onUnauthorized: () => clear(),
    });
  }, [clear]);

  // Restore the session on boot via the HttpOnly refresh cookie.
  useEffect(() => {
    let cancelled = false;
    removeLegacyToken();

    (async () => {
      const refreshed = await api.refreshDetailed();

      if (cancelled) return;

      if (!refreshed.token) {
        // Only an authorization rejection means the session is gone; network
        // failures and concurrent-refresh contention are retryable.
        setAuthIssue(refreshed.reason === 'unauthorized' ? 'session_expired' : 'network');
        setStatus('anonymous');
        return;
      }

      try {
        const me = await api.get<SafeUser>('/auth/me');
        const orgs = await api.get<SafeOrganization[]>('/auth/organizations');
        if (cancelled) return;

        if (orgs.data.length === 0) {
          clear();
          return;
        }

        const preferred = readPreferredOrg();
        const current = orgs.data.find((o) => o.id === preferred) ?? orgs.data[0]!;
        writePreferredOrg(current.id);

        setUser(me.data);
        setOrganizations(orgs.data);
        setCurrentOrganizationId(current.id);
        setAuthIssue(null);
        setStatus('authenticated');
      } catch (error) {
        if (cancelled) return;

        // Only an explicit authorization failure invalidates the session.
        const isAuthFailure =
          error instanceof ApiError && (error.status === 401 || error.status === 403);

        if (isAuthFailure) {
          clear();
          setAuthIssue('session_expired');
        } else {
          setStatus('anonymous');
          setAuthIssue('network');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [clear]);

  const login = useCallback(async (email: string, password: string) => {
    const response = await api.post<{
      user: SafeUser;
      accessToken: string;
      organizations: SafeOrganization[];
    }>('/auth/login', { email, password });

    const first = response.data.organizations[0];
    if (!first)
      throw new ApiError(403, { code: 'NO_ORGANIZATION', message: 'No organization membership' });

    tokenStore.set(response.data.accessToken);
    writePreferredOrg(first.id);
    setUser(response.data.user);
    setOrganizations(response.data.organizations);
    setCurrentOrganizationId(first.id);
    setAuthIssue(null);
    setStatus('authenticated');
  }, []);

  const register = useCallback(
    async (input: { email: string; password: string; name: string; organizationName: string }) => {
      const response = await api.post<{
        user: SafeUser;
        accessToken: string;
        organizations: SafeOrganization[];
      }>('/auth/register', input);

      const first = response.data.organizations[0];
      if (!first)
        throw new ApiError(500, { code: 'NO_ORGANIZATION', message: 'Registration incomplete' });

      tokenStore.set(response.data.accessToken);
      writePreferredOrg(first.id);
      setUser(response.data.user);
      setOrganizations(response.data.organizations);
      setCurrentOrganizationId(first.id);
      setAuthIssue(null);
      setStatus('authenticated');
    },
    []
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* logout is best-effort locally; the server session may already be gone */
    } finally {
      clear();
    }
  }, [clear]);

  const switchOrganization = useCallback(async (organizationId: string) => {
    const response = await api.post<{ accessToken: string }>('/auth/switch-organization', {
      organizationId,
    });
    tokenStore.set(response.data.accessToken);
    writePreferredOrg(organizationId);
    setCurrentOrganizationId(organizationId);
  }, []);

  const refreshOrganizations = useCallback(async () => {
    const orgs = await api.get<SafeOrganization[]>('/auth/organizations');
    setOrganizations(orgs.data);
    setCurrentOrganizationId((current) => current ?? orgs.data[0]?.id ?? null);
  }, []);

  const value = useMemo<AuthContextValue>(() => {
    const currentOrganization =
      organizations.find((o) => o.id === currentOrganizationId) ?? null;

    return {
      status,
      user,
      organizations,
      currentOrganization,
      accessToken,
      authIssue,
      login,
      register,
      logout,
      switchOrganization,
      refreshOrganizations,
    };
  }, [
    status,
    user,
    organizations,
    currentOrganizationId,
    accessToken,
    authIssue,
    login,
    register,
    logout,
    switchOrganization,
    refreshOrganizations,
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}

/** Current organization id, or null while loading. */
export function useOrgId(): string | null {
  return useAuth().currentOrganization?.id ?? null;
}
