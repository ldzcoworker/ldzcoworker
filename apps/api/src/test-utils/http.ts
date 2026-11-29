// =============================================================================
// Minimal HTTP test helper — real Express app, real cookies, no extra deps
// =============================================================================

import type { Server } from 'node:http';
import { createServer } from '../server.js';

export interface TestHttpServer {
  baseUrl: string;
  close(): Promise<void>;
}

export async function startTestHttpServer(): Promise<TestHttpServer> {
  const app = createServer();
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export interface HttpResult {
  status: number;
  body: any;
  setCookie: string[];
}

export interface HttpOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  token?: string;
  cookie?: string;
  origin?: string | null;
}

/** Perform one request against the test server. */
export async function httpRequest(
  server: TestHttpServer,
  path: string,
  options: HttpOptions = {}
): Promise<HttpResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.origin !== null) headers.Origin = options.origin ?? 'http://localhost:5173';

  const response = await fetch(`${server.baseUrl}${path}`, {
    method: options.method ?? 'POST',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  const rawCookies =
    typeof (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie ===
    'function'
      ? (response.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : [response.headers.get('set-cookie') ?? ''].filter(Boolean);

  return { status: response.status, body, setCookie: rawCookies };
}

/** Extract `refreshToken=<value>` from Set-Cookie headers. */
export function extractRefreshCookie(setCookie: string[]): string | null {
  for (const raw of setCookie) {
    const match = /(?:^|,\s*)refreshToken=([^;]+)/.exec(raw);
    if (match) return `refreshToken=${match[1]}`;
  }
  return null;
}

/** Full Set-Cookie attribute string for the refresh cookie. */
export function refreshCookieHeader(setCookie: string[]): string | undefined {
  return setCookie.find((raw) => raw.startsWith('refreshToken='));
}
