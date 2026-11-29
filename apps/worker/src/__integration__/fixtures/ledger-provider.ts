import http from 'node:http';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { EmployeeModel, LLMProviderConfigModel, TaskModel, encryptApiKey } from '@ai-coworker/database';

export async function ledgerProviderFixture(onRequest?: () => Promise<void>) {
  let requests = 0;
  const responses: ('success' | 'tool' | 'metered429' | 'delayed429' | 'unknown429' | 'invalid429' | 'unavailable' | 'forbidden')[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/chat/completions') return void res.writeHead(404).end();
    if (onRequest) for await (const _chunk of req) { /* receive the complete POST */ }
    requests++;
    if (onRequest) await onRequest();
    const kind = responses.shift() ?? 'success';
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
    if (kind === 'tool') {
      res.writeHead(200).end(JSON.stringify({ id: 'tool-test', model: 'deepseek-chat', usage,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'datetime.now', arguments: '{}' } }] } }] }));
    } else if (kind === 'success') {
      res.writeHead(200).end(JSON.stringify({ id: 'test', model: 'deepseek-chat', usage,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }] }));
    } else {
      const status = kind === 'forbidden' ? 403 : kind === 'unavailable' ? 503 : 429;
      res.writeHead(status, { 'retry-after': kind === 'delayed429' ? '1' : '0' }).end(JSON.stringify({
        error: { message: kind }, ...((kind === 'metered429' || kind === 'delayed429') ? { usage } : {}),
        ...(kind === 'invalid429' ? { usage: { ...usage, total_tokens: 100 } } : {}),
      }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  const organizationId = new mongoose.Types.ObjectId().toString();
  const createdBy = new mongoose.Types.ObjectId();
  const employee = await EmployeeModel.create({ organizationId, createdBy, name: 'Ledger fixture',
    systemPrompt: 'Answer', providerType: 'deepseek', modelName: 'deepseek-chat', temperature: 0,
    maxTokens: 128, maxSteps: 6, timeoutSeconds: 45, maxCostUsd: 1, allowedTools: ['datetime.now'], status: 'active' });
  await LLMProviderConfigModel.create({ organizationId, createdBy, providerType: 'deepseek', displayName: 'Local',
    apiKeyEncrypted: encryptApiKey('fixture'), baseUrl: 'http://127.0.0.1:' + address.port, isActive: true });
  return {
    responses, count: () => requests, reset: () => { requests = 0; responses.length = 0; },
    close: () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())),
    async task(pinned = true) {
      const sessionId = new mongoose.Types.ObjectId().toString();
      const doc = await TaskModel.create({ organizationId, createdBy, title: 'Test execution', description: 'Ledger wiring', status: 'queued',
        priority: 'normal', executionMode: 'manual', assignedEmployeeId: employee._id,
        ...(pinned ? { providerLedgerSessionV1: sessionId } : {}) });
      return { taskId: doc.id as string, organizationId, sessionId };
    },
  };
}
