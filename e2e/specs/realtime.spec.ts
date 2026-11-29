import { test, expect, request } from '@playwright/test';
import { API_BASE, PASSWORD, loginActor, createProvider, createEmployee, createTask } from '../utils/api';

/**
 * Realtime connectivity: the browser must establish an authenticated WebSocket
 * through the dev proxy and receive durable events for its organization.
 */
const unique = Date.now();

test('Realtime: authenticated WebSocket connects and delivers task events', async ({ page }) => {
  const email = `e2e-ws-${unique}@example.test`;

  await page.goto('/register');
  await page.locator('#name').fill('Realtime User');
  await page.locator('#organizationName').fill(`Realtime Org ${unique}`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  // The header indicator turns "Live" once the socket is open and subscribed.
  await expect(page.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 });

  // Capture the durable events the browser receives.
  const events: string[] = [];
  page.on('websocket', (ws) => {
    ws.on('framereceived', (frame) => {
      const payload = String(frame.payload);
      if (payload.includes('"type":"event"')) events.push(payload);
    });
  });

  const api = await request.newContext();
  const actor = await loginActor(api, email, PASSWORD);
  await createProvider(api, actor);
  const employeeId = await createEmployee(api, actor, { name: 'Realtime Worker' });

  await page.goto('/tasks');
  await createTask(api, actor, {
    title: `WS task ${unique}`,
    employeeId,
    executionMode: 'immediate',
  });
  await api.dispose();

  // Task appears and completes; the row is updated by polling and/or events.
  const row = page.locator('.card', { hasText: `WS task ${unique}` });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByText('Completed', { exact: true })).toBeVisible({ timeout: 90_000 });

  // At minimum the gateway delivered at least one task event to this client.
  expect(events.length).toBeGreaterThan(0);
});

