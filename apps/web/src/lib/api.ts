// =============================================================================
// API Client — Bearer auth with single-flight refresh
// =============================================================================

const API_BASE = '/api/v1';

export interface ApiErrorShape {
  code: string;
  message: string;
  details?: unknown;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(status: number, error: ApiErrorShape) {
    super(error.message);
    this.name = 'ApiError';
    this.status = status;
    this.code = error.code;
    this.details = error.details;
  }
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  baseUrl?: string;
  /** Injected for tests. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  getToken?: () => string | null;
  onRefreshed?: (token: string) => void;
  onUnauthorized?: () => void;
  /** Delay before retrying a concurrent-refresh race (P29-1a). */
  refreshRaceRetryDelayMs?: number;
  /** Bounded attempts for a concurrent-refresh race (default 3). */
  refreshRaceMaxAttempts?: number;
  /** Injected for tests. */
  delay?: (ms: number) => Promise<void>;
}

export type RefreshReason = 'ok' | 'unauthorized' | 'network' | 'race_unresolved' | 'error';

export interface RefreshResult {
  token: string | null;
  reason: RefreshReason;
}

/**
 * Minimal typed client. All authorization is enforced server-side; this class
 * only attaches the bearer token and retries once after a refresh.
 */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private getToken: () => string | null;
  private onRefreshed?: (token: string) => void;
  private onUnauthorized?: () => void;
  private refreshInFlight: Promise<RefreshResult> | null = null;
  private readonly refreshRaceRetryDelayMs: number;
  private readonly refreshRaceMaxAttempts: number;
  private readonly delay: (ms: number) => Promise<void>;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? API_BASE;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.getToken = options.getToken ?? (() => null);
    this.onRefreshed = options.onRefreshed;
    this.onUnauthorized = options.onUnauthorized;
    this.refreshRaceRetryDelayMs = options.refreshRaceRetryDelayMs ?? 250;
    this.refreshRaceMaxAttempts = options.refreshRaceMaxAttempts ?? 4;
    this.delay =
      options.delay ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  setTokenGetter(getter: () => string | null): void {
    this.getToken = getter;
  }

  setCallbacks(callbacks: { onRefreshed?: (token: string) => void; onUnauthorized?: () => void }): void {
    this.onRefreshed = callbacks.onRefreshed;
    this.onUnauthorized = callbacks.onUnauthorized;
  }

  /** Refresh the access token. Concurrent callers share one request. */
  async refresh(): Promise<string | null> {
    const result = await this.refreshDetailed();
    return result.token;
  }

  /**
   * Refresh with a classified outcome so callers can distinguish an
   * authorization failure from a transient network error or a concurrent race.
   * A 409 REFRESH_RACE is retried once: the winning tab's Set-Cookie is already
   * in the shared cookie jar by then.
   */
  async refreshDetailed(): Promise<RefreshResult> {
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async (): Promise<RefreshResult> => {
      for (let attempt = 0; attempt < this.refreshRaceMaxAttempts; attempt += 1) {
        let response: Response;
        try {
          response = await this.fetchImpl(`${this.baseUrl}/auth/refresh`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
          });
        } catch {
          return { token: null, reason: 'network' };
        }

        if (response.ok) {
          try {
            const body = (await response.json()) as ApiResponse<{ accessToken: string }>;
            const token = body.data?.accessToken ?? null;
            if (token) {
              this.onRefreshed?.(token);
              return { token, reason: 'ok' };
            }
            return { token: null, reason: 'error' };
          } catch {
            return { token: null, reason: 'error' };
          }
        }

        if (response.status === 409 && attempt < this.refreshRaceMaxAttempts - 1) {
          // The winning tab's Set-Cookie is applied to the shared jar; retry.
          await this.delay(this.refreshRaceRetryDelayMs * Math.pow(2, attempt));
          continue;
        }

        if (response.status === 401 || response.status === 403) {
          return { token: null, reason: 'unauthorized' };
        }
        return {
          token: null,
          reason: response.status === 409 ? 'race_unresolved' : 'error',
        };
      }

      return { token: null, reason: 'race_unresolved' };
    })().finally(() => {
      this.refreshInFlight = null;
    });

    return this.refreshInFlight;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { retryOn401?: boolean } = {}
  ): Promise<ApiResponse<T>> {
    const token = this.getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      credentials: 'include',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    // Single refresh attempt for expired access tokens. Retried at most once.
    if (response.status === 401 && options.retryOn401 !== false) {
      const refreshed = await this.refreshDetailed();
      if (refreshed.token) {
        return this.request<T>(method, path, body, { retryOn401: false });
      }
      if (
        refreshed.reason === 'network' ||
        refreshed.reason === 'error' ||
        refreshed.reason === 'race_unresolved'
      ) {
        // Transient / concurrent-refresh contention: do NOT destroy auth state.
        throw new ApiError(503, {
          code: 'AUTH_REFRESH_UNAVAILABLE',
          message: 'Could not refresh the session. Check your connection and retry.',
        });
      }
      this.onUnauthorized?.();
      throw new ApiError(401, { code: 'UNAUTHORIZED', message: 'Session expired' });
    }

    const payload = (await response.json().catch(() => null)) as
      | { success?: boolean; data?: T; error?: ApiErrorShape; pagination?: ApiResponse<T>['pagination'] }
      | null;

    if (!response.ok || !payload?.success) {
      const error = payload?.error ?? { code: 'INTERNAL_ERROR', message: 'Request failed' };
      throw new ApiError(response.status, error);
    }

    return {
      success: true,
      data: payload.data as T,
      ...(payload.pagination ? { pagination: payload.pagination } : {}),
    };
  }

  get<T>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path);
  }

  post<T>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, body);
  }

  patch<T>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PATCH', path, body);
  }

  delete<T>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path);
  }
}

/** Shared browser instance. */
export const api = new ApiClient();
