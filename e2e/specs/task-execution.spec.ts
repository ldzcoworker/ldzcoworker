import { test, expect, request } from '@playwright/test';
import { API_BASE, PASSWORD, loginActor, createProvider, createEmployee } from '../utils/api';

/**
 * Scenario A — normal execution:
 * register (UI) → configure provider/employee → create task (UI) → worker claims
 * → agent runs → task completes → UI reflects completion.
 */
const unique = Date.now();
const email = `e2e-a-${unique}@example.test`;
const orgName = `E2E A Org ${unique}`;

test('Scenario A: register, create task, execute and complete', async ({ page }) => {
  // 1. Register through the UI.
  await page.goto('/register');
  await expect(page.getByRole('heading', { name: 'Create your AI organization' })).toBeVisible();

  await page.locator('#name').fill('E2E Owner A');
  await page.locator('#organizationName').fill(orgName);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();

  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  // 2. Configure the provider + employee through the real API.
  const api = await request.newContext({ baseURL: API_BASE });
  const actor = await loginActor(api, email, PASSWORD);
  await createProvider(api, actor);
  const employeeId = await createEmployee(api, actor, { name: 'Worker A' });
  await api.dispose();

  // 3. Create a task in the UI and queue it.
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'New Task' }).click();
  await page.locator('#task-title').fill(`E2E task ${unique}`);
  await page.locator('#task-desc').fill('Execute through the native agent runtime.');
  await page.locator('#task-employee').selectOption(employeeId);
  await page.getByRole('button', { name: 'Create task' }).click();

  const row = page.locator('.card', { hasText: `E2E task ${unique}` });
  await expect(row).toBeVisible({ timeout: 30_000 });

  // 4. Wait for the worker to execute and the UI to reflect completion.
  await expect(row.getByText('Completed', { exact: true })).toBeVisible({ timeout: 90_000 });

  // 5. The execution inspector shows the session and steps.
  await row.getByRole('link', { name: `E2E task ${unique}` }).click();
  await expect(page.getByRole('heading', { name: 'Execution' })).toBeVisible();
  await expect(page.getByText('Sessions')).toBeVisible();
  await expect(page.getByText('Steps')).toBeVisible();
  await expect(page.getByText('task.completed')).toBeVisible({ timeout: 30_000 });
});

/**
 * Scenario C (reconnection): the browser reloads while the task is running and
 * must converge to the correct final state by refetching authoritative data.
 */
test('Scenario C: reload during execution converges to completed', async ({ page }) => {
  const reconnectEmail = `e2e-c-${unique}@example.test`;

  await page.goto('/register');
  await page.locator('#name').fill('E2E Owner C');
  await page.locator('#organizationName').fill(`E2E C Org ${unique}`);
  await page.locator('#email').fill(reconnectEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  const api = await request.newContext({ baseURL: API_BASE });
  const actor = await loginActor(api, reconnectEmail, PASSWORD);
  await createProvider(api, actor);
  const employeeId = await createEmployee(api, actor, { name: 'Worker C' });
  await api.dispose();

  await page.goto('/tasks');
  await page.getByRole('button', { name: 'New Task' }).click();
  await page.locator('#task-title').fill(`Reconnect task ${unique}`);
  await page.locator('#task-desc').fill('Reload while running.');
  await page.locator('#task-employee').selectOption(employeeId);
  await page.getByRole('button', { name: 'Create task' }).click();

  const row = page.locator('.card', { hasText: `Reconnect task ${unique}` });
  await expect(row).toBeVisible({ timeout: 30_000 });

  // Drop the page (simulating a reconnect) and reload again while it runs.
  await page.reload();
  // The session must survive the reload and stay on the current route.
  await expect(page.getByRole('heading', { name: 'Task Center' })).toBeVisible({ timeout: 30_000 });
  await page.reload();

  const afterReload = page.locator('.card', { hasText: `Reconnect task ${unique}` });
  await expect(afterReload.getByText('Completed', { exact: true })).toBeVisible({ timeout: 90_000 });
});


