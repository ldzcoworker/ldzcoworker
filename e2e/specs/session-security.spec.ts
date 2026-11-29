import { test, expect, request } from '@playwright/test';

/**
 * P29-1a — session security E2E.
 * Verifies memory-only token storage, refresh-on-reload, logout, revoke-all and
 * multi-tab behaviour against the real stack.
 */

const API = 'http://127.0.0.1:3000';
const APP_ORIGIN = 'http://127.0.0.1:5173';
const PASSWORD = 'Password123!';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@example.test`;
}

test('no token in browser storage; reload restores session via refresh; logout ends it', async ({
  page,
  context,
}) => {
  const email = uniqueEmail('e2e-session');

  await page.goto('/register');
  await page.locator('#name').fill('Session E2E');
  await page.locator('#organizationName').fill(`Session Org ${Date.now()}`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  // 1. No JWT is persisted anywhere in localStorage.
  const stored = await page.evaluate(() => {
    const out: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      out[key] = localStorage.getItem(key) ?? '';
    }
    return out;
  });
  expect(stored['ac.auth']).toBeUndefined();
  for (const value of Object.values(stored)) {
    expect(value).not.toMatch(/^eyJ/);
  }

  // 2. Reload: authenticated through the HttpOnly refresh cookie.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  // 3. Logout clears state and the server session.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'AI Coworker' })).toBeVisible({ timeout: 30_000 });

  const refreshed = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/refresh', { method: 'POST' });
    return response.status;
  });
  expect(refreshed).toBe(401);

  await page.goto('/tasks');
  await expect(page.getByRole('heading', { name: 'AI Coworker' })).toBeVisible({ timeout: 30_000 });

  // 4. Clearing the refresh cookie forces reauthentication on reload.
  await context.clearCookies();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'AI Coworker' })).toBeVisible({ timeout: 30_000 });
});

test('revoke-all invalidates a captured refresh cookie server-side', async () => {
  const email = uniqueEmail('e2e-revoke');

  const owner = await request.newContext({ baseURL: API });
  const registered = await owner.post('/api/v1/auth/register', {
    data: { email, password: PASSWORD, name: 'Revoke', organizationName: `Revoke Org ${Date.now()}` },
  });
  expect(registered.ok()).toBe(true);
  const body = await registered.json();
  const accessToken = body.data.accessToken as string;

  const setCookie = (await registered.headersArray()).find((h) =>
    h.name.toLowerCase() === 'set-cookie'
  )?.value;
  expect(setCookie).toBeDefined();
  const refreshCookie = /refreshToken=([^;]+)/.exec(setCookie!)?.[1];
  expect(refreshCookie).toBeTruthy();

  // A second client proves the captured cookie works before revocation.
  const replay = await request.newContext({ baseURL: API });
  const beforeRevoke = await replay.post('/api/v1/auth/refresh', {
    headers: { Cookie: `refreshToken=${refreshCookie}`, Origin: APP_ORIGIN },
  });
  expect(beforeRevoke.status()).toBe(200);

  const revoked = await owner.post('/api/v1/auth/sessions/revoke-all', {
    headers: { Authorization: `Bearer ${accessToken}`, Origin: APP_ORIGIN },
  });
  expect(revoked.status()).toBe(200);

  // The previously valid credential is now rejected by the server.
  const afterRevoke = await replay.post('/api/v1/auth/refresh', {
    headers: { Cookie: `refreshToken=${refreshCookie}`, Origin: APP_ORIGIN },
  });
  expect(afterRevoke.status()).toBe(401);

  await owner.dispose();
  await replay.dispose();
});

test('two tabs reload concurrently and both stay authenticated', async ({ page, context }) => {
  const email = uniqueEmail('e2e-multitab');

  await page.goto('/register');
  await page.locator('#name').fill('Multi Tab');
  await page.locator('#organizationName').fill(`Multi Org ${Date.now()}`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  const second = await context.newPage();
  await second.goto('/tasks');
  await expect(second.getByRole('heading', { name: 'Task Center' })).toBeVisible({
    timeout: 30_000,
  });

  await page.goto('/tasks');
  await expect(page.getByRole('heading', { name: 'Task Center' })).toBeVisible({
    timeout: 30_000,
  });

  // Both tabs refresh the shared cookie at the same time: one wins the CAS, the
  // other retries after 409 REFRESH_RACE and must still end up authenticated.
  await Promise.all([page.reload(), second.reload()]);

  await expect(page.getByRole('heading', { name: 'Task Center' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(second.getByRole('heading', { name: 'Task Center' })).toBeVisible({
    timeout: 30_000,
  });

  await second.close();
});
