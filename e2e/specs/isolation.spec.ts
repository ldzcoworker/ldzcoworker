import { test, expect, request } from '@playwright/test';
import {
  API_BASE,
  PASSWORD,
  registerActor,
  loginActor,
  createProvider,
  createEmployee,
  createTask,
} from '../utils/api';

/**
 * Scenario D — organization isolation:
 * two organizations, two users. Cross-organization access must be rejected by
 * the API and invisible in the UI.
 */
const unique = Date.now();

test('Scenario D: cross-organization access is rejected', async ({ request }) => {
  // Two independent actors, each with their own organization.
  const alice = await registerActor(request, { orgName: `Iso Alice ${unique}`, name: 'Alice' });
  const bob = await registerActor(request, { orgName: `Iso Bob ${unique}`, name: 'Bob' });

  expect(alice.organizationId).not.toBe(bob.organizationId);

  await createProvider(request, alice);
  await createProvider(request, bob);
  const aliceEmployee = await createEmployee(request, alice, { name: 'Alice Worker' });
  const bobEmployee = await createEmployee(request, bob, { name: 'Bob Worker' });

  const aliceTask = await createTask(request, alice, {
    title: `Alice task ${unique}`,
    employeeId: aliceEmployee,
  });
  const bobTask = await createTask(request, bob, {
    title: `Bob task ${unique}`,
    employeeId: bobEmployee,
  });

  const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

  // Alice cannot list Bob's organization.
  const crossList = await request.get(`${API_BASE}/organizations/${bob.organizationId}/tasks`, auth(alice.token));
  expect([403, 404]).toContain(crossList.status());

  // Alice cannot read Bob's task even via her own organization path.
  const crossGet = await request.get(
    `${API_BASE}/organizations/${alice.organizationId}/tasks/${bobTask}`,
    auth(alice.token)
  );
  expect([403, 404]).toContain(crossGet.status());

  // Alice's list contains only her task.
  const ownList = await request.get(`${API_BASE}/organizations/${alice.organizationId}/tasks`, auth(alice.token));
  expect(ownList.ok()).toBe(true);
  const ownBody = await ownList.json();
  const titles = (ownBody.data as Array<{ title: string }>).map((t) => t.title);
  expect(titles).toContain(`Alice task ${unique}`);
  expect(titles).not.toContain(`Bob task ${unique}`);

  // Alice cannot read Bob's execution inspector.
  const crossExecution = await request.get(
    `${API_BASE}/organizations/${alice.organizationId}/tasks/${bobTask}/execution`,
    auth(alice.token)
  );
  expect([403, 404]).toContain(crossExecution.status());

  // Durable event replay is organization-scoped too.
  const crossEvents = await request.get(
    `${API_BASE}/organizations/${bob.organizationId}/events`,
    auth(alice.token)
  );
  expect([403, 404]).toContain(crossEvents.status());

  void aliceTask;
});

test('Scenario D: UI only exposes the current organization', async ({ page }) => {
  const email = `e2e-iso-ui-${unique}@example.test`;
  const api = await request.newContext();

  const registerRes = await api.post(`${API_BASE}/auth/register`, {
    data: {
      email,
      password: PASSWORD,
      name: 'Iso UI User',
      organizationName: `Iso UI Org ${unique}`,
    },
  });
  expect(registerRes.ok()).toBe(true);
  const actor = await loginActor(api, email, PASSWORD);
  await createProvider(api, actor);
  const employeeId = await createEmployee(api, actor, { name: 'UI Worker' });
  await createTask(api, actor, { title: `Only my task ${unique}`, employeeId });
  await api.dispose();

  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 30_000 });

  const switcher = page.getByLabel('Organization');
  await expect(switcher).toBeVisible();
  const optionCount = await switcher.locator('option').count();
  expect(optionCount).toBe(1);

  await page.goto('/tasks');
  await expect(page.getByText(`Only my task ${unique}`)).toBeVisible({ timeout: 30_000 });
});

