// =============================================================================
// INTEGRATION — P29-5.1 model registry + curated catalog endpoint (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
} from '../test-utils/db.js';
import { startTestHttpServer, httpRequest, type TestHttpServer } from '../test-utils/http.js';
import { register } from '../services/auth.service.js';
import {
  ModelProfileModel,
  upsertModelProfile,
  listModelProfiles,
} from '@ai-coworker/database';
import { clearRegistry } from '@ai-coworker/agent-runtime';

const PASSWORD = 'Str0ng-Passw0rd!2026';
let server: TestHttpServer;
let token = '';
let counter = 0;

async function newUserToken(): Promise<{ token: string; organizationId: string }> {
  counter += 1;
  const result = await register({
    email: `catalog-${Date.now()}-${counter}@test.local`,
    password: PASSWORD,
    name: `Catalog ${counter}`,
    organizationName: `Catalog Org ${counter}`,
  });
  return {
    token: result.tokens.accessToken,
    organizationId: result.organizations[0]!.id,
  };
}

describe('INTEGRATION: P29-5.1 model registry & catalog', () => {
  beforeAll(async () => {
    await connectTestDb();
    server = await startTestHttpServer();
  });

  afterAll(async () => {
    await server?.close();
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await ModelProfileModel.deleteMany({});
    clearRegistry();
    token = (await newUserToken()).token;
  });

  it('serves the static fallback when the registry is empty', async () => {
    const response = await httpRequest(server, '/api/v1/models', {
      method: 'GET',
      token,
    });
    expect(response.status).toBe(200);
    expect(response.body.meta.source).toBe('static');
    expect(response.body.meta.registryCount).toBe(0);
    expect(response.body.data.length).toBeGreaterThan(0);
    expect(response.body.data[0]).toMatchObject({
      providerType: expect.any(String),
      modelId: expect.any(String),
      source: 'static',
    });
  });

  it('requires authentication and never exposes credentials', async () => {
    const anonymous = await httpRequest(server, '/api/v1/models', { method: 'GET' });
    expect(anonymous.status).toBe(401);

    const authenticated = await httpRequest(server, '/api/v1/models', { method: 'GET', token });
    const serialized = JSON.stringify(authenticated.body);
    expect(serialized).not.toMatch(/apiKey|apiKeyEncrypted|sk-|secret|organizationId/);
  });

  it('merges registry entries over the static catalog and reports mixed provenance', async () => {
    await upsertModelProfile({
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      displayName: 'Company DeepSeek',
      capabilities: { toolCalling: true, structuredOutput: true },
      limits: { contextWindow: 128000 },
      pricing: { inputPer1M: 0.2, outputPer1M: 0.8, source: 'manual', updatedAt: new Date() },
    });

    const response = await httpRequest(server, '/api/v1/models?providerType=deepseek', {
      method: 'GET',
      token,
    });
    expect(response.status).toBe(200);
    expect(response.body.meta.source).toBe('mixed');
    expect(response.body.meta.registryRevision).toBe(1);
    const override = response.body.data.find((m: { modelId: string }) => m.modelId === 'deepseek-chat');
    expect(override.source).toBe('registry');
    expect(override.displayName).toBe('Company DeepSeek');
    expect(override.capabilities.structuredOutput).toBe(true);
    expect(override.limits.contextWindow).toBe(128000);
  });

  it('validates filters and paginates a bounded result set', async () => {
    for (let index = 0; index < 6; index += 1) {
      await upsertModelProfile({
        providerType: 'openai-compatible',
        modelId: `local-model-${index}`,
        displayName: `Local ${index}`,
        capabilities: { toolCalling: index % 2 === 0 },
      });
    }

    const firstPage = await httpRequest(
      server,
      '/api/v1/models?providerType=openai-compatible&limit=2&page=1',
      { method: 'GET', token }
    );
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(2);
    expect(firstPage.body.meta.total).toBe(6);

    const secondPage = await httpRequest(
      server,
      '/api/v1/models?providerType=openai-compatible&limit=2&page=2',
      { method: 'GET', token }
    );
    expect(secondPage.body.data[0].modelId).not.toBe(firstPage.body.data[0].modelId);

    const toolsOnly = await httpRequest(
      server,
      '/api/v1/models?providerType=openai-compatible&capability=toolCalling&limit=100',
      { method: 'GET', token }
    );
    expect(toolsOnly.body.data.every((m: { capabilities: { toolCalling: boolean } }) => m.capabilities.toolCalling)).toBe(true);

    const invalid = await httpRequest(server, '/api/v1/models?limit=1000', { method: 'GET', token });
    expect(invalid.status).toBe(400);
  });

  it('keeps registry identity unique under concurrent upserts', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, index) =>
        upsertModelProfile({
          providerType: 'qwen',
          modelId: 'qwen-max',
          displayName: `Qwen ${index}`,
        })
      )
    );
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    const docs = await ModelProfileModel.find({ providerType: 'qwen', modelId: 'qwen-max' }).lean();
    expect(docs).toHaveLength(1);
    // Every successful write advanced the registry revision.
    expect(docs[0]!.registryRevision).toBeGreaterThanOrEqual(1);
  });

  it('lists registry entries with explicit unknown fields and no tenant data', async () => {
    await upsertModelProfile({
      providerType: 'openai',
      modelId: 'unknown-metadata-model',
      displayName: 'Unknown Metadata',
    });
    const entries = await listModelProfiles({ providerType: 'openai' });
    const entry = entries.find((candidate) => candidate.modelId === 'unknown-metadata-model');
    expect(entry).toBeDefined();
    expect(entry!.limits.contextWindow).toBeNull();
    expect(entry!.capabilities.toolCalling).toBeNull();
    expect(JSON.stringify(entries)).not.toMatch(/organizationId|createdBy/);
  });

});
