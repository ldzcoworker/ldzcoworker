// =============================================================================
// API Client Tests — Auth Header, Refresh, Errors
// =============================================================================

import { describe, it, expect, vi } from 'vitest';
import { ApiClient, ApiError } from './api';

type Call = { url: string; init?: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function build(
  handler: (call: Call) => Response,
  token: string | null = 'token-1',
  options: { refreshRaceRetryDelayMs?: number } = {}
) {
  const calls: Call[] = [];
  const refreshed: string[] = [];
  const unauthorized = vi.fn();

  const client = new ApiClient({
    baseUrl: '/api/v1',
    getToken: () => token,
    fetchImpl: async (url, init) => {
      const call = { url, init };
      calls.push(call);
      return handler(call);
    },
    onRefreshed: (t) => refreshed.push(t),
    onUnauthorized: unauthorized,
    refreshRaceRetryDelayMs: options.refreshRaceRetryDelayMs ?? 0,
    delay: async () => {},
  });

  return { client, calls, refreshed, unauthorized };
}

describe('ApiClient', () => {
  it('attaches the bearer token', async () => {
    const { client, calls } = build(() => jsonResponse({ success: true, data: { ok: 1 } }));
    await client.get('/things');
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
  });

  it('omits the header when unauthenticated', async () => {
    const { client, calls } = build(() => jsonResponse({ success: true, data: [] }), null);
    await client.get('/things');
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('returns typed data and pagination', async () => {
    const { client } = build(() =>
      jsonResponse({
        success: true,
        data: [{ id: '1' }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
      })
    );
    const res = await client.get<Array<{ id: string }>>('/tasks');
    expect(res.data).toHaveLength(1);
    expect(res.pagination?.total).toBe(1);
  });

  it('refreshes once on 401 and retries the request', async () => {
    let attempt = 0;
    const { client, calls, refreshed } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        return jsonResponse({ success: true, data: { accessToken: 'token-2' } });
      }
      attempt += 1;
      return attempt === 1
        ? jsonResponse({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'expired' } }, 401)
        : jsonResponse({ success: true, data: { ok: true } });
    });

    const res = await client.get('/things');
    expect(res.data).toEqual({ ok: true });
    expect(refreshed).toEqual(['token-2']);
    expect(calls.filter((c) => c.url.endsWith('/auth/refresh'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/things'))).toHaveLength(2);
  });

  it('shares a single refresh request between concurrent calls', async () => {
    let refreshCount = 0;
    const { client } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        refreshCount += 1;
        return jsonResponse({ success: true, data: { accessToken: 'token-2' } });
      }
      return jsonResponse({ success: true, data: {} }, 200);
    });

    await Promise.all([client.refresh(), client.refresh(), client.refresh()]);
    expect(refreshCount).toBe(1);
  });

  it('signals unauthorized when refresh fails', async () => {
    const { client, unauthorized } = build((call) =>
      call.url.endsWith('/auth/refresh')
        ? jsonResponse({ success: false }, 401)
        : jsonResponse({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'expired' } }, 401)
    );

    await expect(client.get('/things')).rejects.toBeInstanceOf(ApiError);
    expect(unauthorized).toHaveBeenCalled();
  });

  it('retries once after a concurrent-refresh race (409)', async () => {
    let refreshCalls = 0;
    const { client, refreshed } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        refreshCalls += 1;
        // First attempt loses the race; the winner's cookie is present for retry.
        return refreshCalls === 1
          ? jsonResponse(
              { success: false, error: { code: 'REFRESH_RACE', message: 'race' } },
              409
            )
          : jsonResponse({ success: true, data: { accessToken: 'token-2' } });
      }
      return jsonResponse({ success: true, data: { ok: true } });
    });

    await expect(client.refreshDetailed()).resolves.toEqual({ token: 'token-2', reason: 'ok' });
    expect(refreshCalls).toBe(2);
    expect(refreshed).toEqual(['token-2']);
  });

  it('reports race_unresolved without unauthorized after two 409s', async () => {
    const { client, unauthorized } = build(() =>
      jsonResponse({ success: false, error: { code: 'REFRESH_RACE', message: 'race' } }, 409)
    );

    await expect(client.refreshDetailed()).resolves.toEqual({
      token: null,
      reason: 'race_unresolved',
    });
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('does not clear auth state on a transient refresh network failure', async () => {
    let refreshCalls = 0;
    const { client, unauthorized } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        refreshCalls += 1;
        throw new Error('network down');
      }
      return jsonResponse({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'x' } }, 401);
    });

    await expect(client.get('/things')).rejects.toMatchObject({
      status: 503,
      code: 'AUTH_REFRESH_UNAVAILABLE',
    });
    expect(refreshCalls).toBe(1);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('does not clear auth when the refresh race cannot be resolved', async () => {
    const { client, unauthorized } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        return jsonResponse(
          { success: false, error: { code: 'REFRESH_RACE', message: 'race' } },
          409
        );
      }
      return jsonResponse({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'x' } }, 401);
    });

    await expect(client.get('/things')).rejects.toMatchObject({
      status: 503,
      code: 'AUTH_REFRESH_UNAVAILABLE',
    });
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('does not retry more than once per request', async () => {
    let thingsCalls = 0;
    const { client } = build((call) => {
      if (call.url.endsWith('/auth/refresh')) {
        return jsonResponse({ success: true, data: { accessToken: 'token-2' } });
      }
      thingsCalls += 1;
      return jsonResponse({ success: false, error: { code: 'UNAUTHORIZED', message: 'nope' } }, 401);
    });

    await expect(client.get('/things')).rejects.toMatchObject({ status: 401 });
    expect(thingsCalls).toBe(2);
  });

  it('surfaces server error codes', async () => {
    const { client } = build(() =>
      jsonResponse({ success: false, error: { code: 'FORBIDDEN', message: 'Not allowed' } }, 403)
    );

    await expect(client.post('/things')).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      message: 'Not allowed',
    });
  });

  it('handles non-JSON error bodies', async () => {
    const { client } = build(
      () =>
        ({
          ok: false,
          status: 502,
          json: async () => {
            throw new Error('not json');
          },
        }) as unknown as Response
    );

    await expect(client.get('/things')).rejects.toMatchObject({ status: 502 });
  });

  it('sends JSON bodies for writes', async () => {
    const { client, calls } = build(() => jsonResponse({ success: true, data: {} }));
    await client.post('/tasks', { title: 'x' });
    expect(calls[0]!.init?.body).toBe(JSON.stringify({ title: 'x' }));
    expect(calls[0]!.init?.method).toBe('POST');
  });
});
