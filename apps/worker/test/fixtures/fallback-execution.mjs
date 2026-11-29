import './recovery-environment.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { recoveryFixture } from './pinned-recovery.mjs';
import {
  EmployeeModel,
  TaskModel,
  AgentSessionModel,
  ExecutionBudgetModel,
  ProviderAttemptModel,
  LLMProviderConfigModel,
  snapshotEmployeeVersion,
  encryptApiKey,
} from '@ai-coworker/database';
export const primary = { providerType: 'deepseek', modelId: 'deepseek-chat' };
export const second = { providerType: 'qwen', modelId: 'qwen-max' };
export const third = { providerType: 'openai', modelId: 'gpt-4o' };
export async function fallbackFixture(
  t,
  policy = { enabled: true, candidates: [second, third] },
  onPrimaryRequest
) {
  const f = await recoveryFixture(t, onPrimaryRequest);
  const original = await TaskModel.findById(f.task.taskId).lean().orFail();
  const employee = await EmployeeModel.findOneAndUpdate(
    { _id: original.assignedEmployeeId },
    { $set: { providerFallback: policy } },
    { new: true }
  ).orFail();
  const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'create' });
  const sessionId = new mongoose.Types.ObjectId().toString();
  const marker = ['v2', sessionId, employee.id, snapshot.version, snapshot.fingerprint].join(':');
  const task = await TaskModel.create({
    ...original,
    _id: new mongoose.Types.ObjectId(),
    providerLedgerSessionV1: marker,
  });
  const scope = {
    taskId: task.id,
    organizationId: f.task.organizationId,
    sessionId,
    executionGeneration: 1,
    logicalTurnId: sessionId + ':1',
  };
  const filter = { taskId: scope.taskId, organizationId: scope.organizationId };
  const state = async () => ({
    task: await TaskModel.findById(task.id).lean(),
    session: await AgentSessionModel.findById(sessionId).lean(),
    rows: await ProviderAttemptModel.find(filter).sort({ attemptOrdinal: 1 }).lean(),
    budget: await ExecutionBudgetModel.findOne(filter).lean(),
  });
  const endpoints = [];
  for (const target of [second, third]) {
    let expectedKey = 'local-key';
    const requests = [],
      responses = [];
    const server = http.createServer(async (req, res) => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({
        model: JSON.parse(body).model,
        fixtureKeyMatched: req.headers.authorization === 'Bearer ' + expectedKey,
      });
      const status = responses.shift() ?? 200;
      const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '0' }).end(
        JSON.stringify(
          status === 200
            ? {
                id: 'local',
                model: target.modelId,
                usage,
                choices: [
                  {
                    finish_reason: 'stop',
                    message: { role: 'assistant', content: 'candidate result' },
                  },
                ],
              }
            : { error: { message: 'local rejection' }, usage }
        )
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const config = await LLMProviderConfigModel.create({
      organizationId: scope.organizationId,
      createdBy: original.createdBy,
      providerType: target.providerType,
      displayName: 'fixture',
      defaultModel: 'never-use-this',
      isActive: true,
      apiKeyEncrypted: encryptApiKey('local-key'),
      baseUrl: 'http://127.0.0.1:' + server.address().port,
    });
    endpoints.push({
      requests,
      responses,
      config,
      expectKey(value) {
        expectedKey = value;
      },
    });
  }
  return { ...f, scope, filter, marker, employee, snapshot, task, state, endpoints };
}
