import { test, expect, request } from '@playwright/test';
import { API_BASE, PASSWORD, loginActor, createProvider, createEmployee } from '../utils/api';

/**
 * Scenario B — human approval:
 * employee may use filesystem.write (approval required) → task becomes
 * waiting_for_input → owner approves in the UI → task is re-queued → the same
 * session resumes, the tool runs with the grant, and the task completes.
 */
const unique = Date.now();
const email = `e2e-b-${unique}@example.test`;

test('Scenario B: approval gate suspends and resumes execution', async ({ page }) => {
  // Setup through the API (provider + employee allowed to write files).
  await page.goto('/register');
  await page.locator('#name').fill('E2E Owner B');
  await page.locator('#organizationName').fill(`E2E B Org ${unique}`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  const api = await request.newContext({ baseURL: API_BASE });
  const actor = await loginActor(api, email, PASSWORD);
  await createProvider(api, actor);
  const employeeId = await createEmployee(api, actor, {
    name: 'Writer B',
    allowedTools: ['filesystem.write'],
  });
  await api.dispose();

  // Create + queue the task.
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'New Task' }).click();
  await page.locator('#task-title').fill(`Approval task ${unique}`);
  await page.locator('#task-desc').fill('Write a file; requires approval.');
  await page.locator('#task-employee').selectOption(employeeId);
  await page.getByRole('button', { name: 'Create task' }).click();

  const row = page.locator('.card', { hasText: `Approval task ${unique}` });
  await expect(row).toBeVisible({ timeout: 30_000 });

  // The task must stop and wait for a human decision.
  await expect(row.getByText('Needs approval', { exact: true })).toBeVisible({ timeout: 90_000 });

  // Approve in the Approval Center.
  await page.goto('/approvals');
  await expect(page.getByRole('heading', { name: 'Approvals' })).toBeVisible();

  const approvalCard = page.getByRole('button', { name: /filesystem\.write/ }).first();
  await expect(approvalCard).toBeVisible({ timeout: 30_000 });
  await approvalCard.click();

  await expect(page.getByText('write_reversible', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();

  // The task resumes and completes after the approved tool runs.
  await page.goto('/tasks');
  const resumed = page.locator('.card', { hasText: `Approval task ${unique}` });
  await expect(resumed.getByText('Completed', { exact: true })).toBeVisible({ timeout: 120_000 });

  // Execution inspector shows the tool receipt and the approval.
  await resumed.getByRole('link', { name: `Approval task ${unique}` }).click();
  await expect(page.getByText('Tool receipts')).toBeVisible();
  await expect(page.getByText('filesystem.write').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('approved', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
});


