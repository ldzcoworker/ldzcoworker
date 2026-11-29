// =============================================================================
// E2E API helpers — set up deterministic data through the real REST API
// =============================================================================
// Absolute URLs are used everywhere: Playwright request contexts resolve a
// leading '/' against the origin, which would silently drop the /api/v1 prefix.

import { request, type APIRequestContext } from '@playwright/test';

export const API_ORIGIN = 'http://127.0.0.1:3000';
export const API_BASE = `${API_ORIGIN}/api/v1`;
export const FAKE_LLM_BASE = 'http://127.0.0.1:4010/v1';
export const PASSWORD = 'Password123!';

export interface Actor {
  token: string;
  organizationId: string;
  email: string;
  name: string;
}

export async function newApi(): Promise<APIRequestContext> {
  return request.newContext();
}

function auth(token: string) {
  return { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

export async function registerActor(
  api: APIRequestContext,
  options: { orgName?: string; name?: string; email?: string } = {}
): Promise<Actor> {
  const email = options.email ?? `e2e-${Date.now()}-${Math.floor(Math.random() * 10000)}@example.test`;
  const name = options.name ?? 'E2E User';
  const organizationName = options.orgName ?? `E2E Org ${Date.now()}`;

  const res = await api.post(`${API_BASE}/auth/register`, {
    data: { email, password: PASSWORD, name, organizationName },
  });
  if (!res.ok()) throw new Error(`register failed: ${res.status()} ${await res.text()}`);

  const body = await res.json();
  return {
    token: body.data.accessToken as string,
    organizationId: body.data.organizations[0].id as string,
    email,
    name,
  };
}

export async function loginActor(
  api: APIRequestContext,
  email: string,
  password = PASSWORD
): Promise<Actor> {
  const res = await api.post(`${API_BASE}/auth/login`, { data: { email, password } });
  if (!res.ok()) throw new Error(`login failed: ${res.status()} ${await res.text()}`);
  const body = await res.json();
  return {
    token: body.data.accessToken as string,
    organizationId: body.data.organizations[0].id as string,
    email,
    name: body.data.user?.name ?? 'E2E User',
  };
}

export async function createProvider(api: APIRequestContext, actor: Actor): Promise<void> {
  const res = await api.post(`${API_BASE}/organizations/${actor.organizationId}/providers`, {
    ...auth(actor.token),
    data: {
      providerType: 'openai-compatible',
      displayName: 'Fake LLM',
      apiKey: 'e2e-fake-key',
      baseUrl: FAKE_LLM_BASE,
      defaultModel: 'fake-model',
    },
  });
  if (!res.ok()) throw new Error(`provider failed: ${res.status()} ${await res.text()}`);
}

export async function createEmployee(
  api: APIRequestContext,
  actor: Actor,
  options: { name?: string; allowedTools?: string[] } = {}
): Promise<string> {
  const res = await api.post(`${API_BASE}/organizations/${actor.organizationId}/employees`, {
    ...auth(actor.token),
    data: {
      name: options.name ?? 'E2E Employee',
      description: 'Created by the E2E suite',
      systemPrompt: 'You are an E2E test employee. Complete the task concisely.',
      providerType: 'openai-compatible',
      modelName: 'fake-model',
      temperature: 0,
      maxTokens: 512,
      maxSteps: 4,
      timeoutSeconds: 120,
      maxCostUsd: 1,
      allowedTools: options.allowedTools ?? [],
      status: 'active',
    },
  });
  if (!res.ok()) throw new Error(`employee failed: ${res.status()} ${await res.text()}`);
  const body = await res.json();
  return body.data.id as string;
}

export async function createTask(
  api: APIRequestContext,
  actor: Actor,
  input: {
    title: string;
    description?: string;
    employeeId?: string;
    executionMode?: 'immediate' | 'manual';
  }
): Promise<string> {
  const res = await api.post(`${API_BASE}/organizations/${actor.organizationId}/tasks`, {
    ...auth(actor.token),
    data: {
      title: input.title,
      description: input.description ?? 'Created by the E2E suite',
      priority: 'normal',
      executionMode: input.executionMode ?? 'manual',
      ...(input.employeeId ? { assignedEmployeeId: input.employeeId } : {}),
    },
  });
  if (!res.ok()) throw new Error(`task failed: ${res.status()} ${await res.text()}`);
  const body = await res.json();
  return body.data.id as string;
}

export async function getTask(
  api: APIRequestContext,
  actor: Actor,
  taskId: string
): Promise<Record<string, unknown>> {
  const res = await api.get(`${API_BASE}/organizations/${actor.organizationId}/tasks/${taskId}`, auth(actor.token));
  if (!res.ok()) throw new Error(`get task failed: ${res.status()}`);
  return (await res.json()).data;
}
