// Standalone GA2 reproduction script
// Sets up the exact scenario and runs the ga2-direct-exec-worker against isolated services
// Set required env vars BEFORE any imports that trigger config validation
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
process.env.S3_BUCKET = process.env.S3_BUCKET || 'repro-bucket';
process.env.S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID || 'repro-key';
process.env.S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY || 'repro-secret';
process.env.S3_REGION = process.env.S3_REGION || 'us-east-1';
process.env.AUTH_ACCESS_TOKEN_SECRET = process.env.AUTH_ACCESS_TOKEN_SECRET || 'repro-access-secret-0123456789abcdef';
process.env.AUTH_REFRESH_TOKEN_SECRET = process.env.AUTH_REFRESH_TOKEN_SECRET || 'repro-refresh-secret-0123456789abcdef';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'repro-encryption-key-0123456789abcdef';
process.env.PUBLIC_APP_URL = process.env.PUBLIC_APP_URL || 'http://localhost:5173';
process.env.RATE_LIMIT_DISABLED = 'true';

import { spawn } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import mongoose from 'mongoose';
import {
  TaskModel, EmployeeModel, LLMProviderConfigModel, ModelProfileModel,
  ProviderAttemptModel, ExecutionBudgetModel, AgentSessionModel, RuntimeCheckpointModel,
  encryptApiKey, snapshotEmployeeVersion, prepareAttemptIndexes,
} from '@ai-coworker/database';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27840';
const MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || 'b3c_ga2_repro_integration';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379/15';

const GA2_ENTRY = fileURLToPath(new URL('../dist/__integration__/fixtures/ga2-direct-exec-worker.js', import.meta.url));

async function createEndpoint(label) {
  const requests = [];
  const responses = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ body, headers: req.headers });
    const status = responses.shift() ?? 200;
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
    if (status === 429) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '0',
        'x-ratelimit-remaining': '0',
      }).end(JSON.stringify({
        error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
        usage,
      }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: `completion-${label}-${requests.length}`,
        model: label,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${label} result` } }],
        usage,
      }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}`, requests, responses, server };
}

async function main() {
  const encKey = process.env.ENCRYPTION_KEY ?? 'UNSET';
  console.log('=== GA2 Reproduction ===');
  console.log('Parent ENCRYPTION_KEY length:', encKey.length, 'prefix:', encKey.substring(0, 8));
  console.log('MongoDB:', MONGODB_URI, 'DB:', MONGODB_DB_NAME);
  console.log('Redis:', REDIS_URL);
  console.log('Worker entry:', GA2_ENTRY);
  console.log('Worker exists:', existsSync(GA2_ENTRY));

  // Connect to isolated MongoDB
  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB_NAME });
  console.log('Connected to DB:', mongoose.connection.name);
  await mongoose.connection.dropDatabase();
  await prepareAttemptIndexes();

  // Create endpoints
  const primary = await createEndpoint('deepseek-chat');
  const candidate1 = await createEndpoint('qwen-max');
  const candidate2 = await createEndpoint('gpt-4o');
  console.log('Primary:', primary.url);
  console.log('Candidate1:', candidate1.url);
  console.log('Candidate2:', candidate2.url);

  // Set up primary response as metered 429
  primary.responses.push(429);
  // Candidate succeeds
  candidate1.responses.push(200);

  // Create actor data
  const userId = new mongoose.Types.ObjectId();
  const orgId = new mongoose.Types.ObjectId();

  // Create employee with fallback policy
  const employee = await EmployeeModel.create({
    organizationId: orgId,
    name: 'GA2 Test Agent',
    slug: 'ga2-test-agent',
    modelName: 'deepseek-chat',
    systemPrompt: 'You are a test assistant.',
    providerType: 'deepseek',
    temperature: 0.5,
    maxTokens: 512,
    allowedTools: [],
    memoryScopes: ['employee', 'task'],
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    status: 'active',
    createdBy: userId,
    version: 1,
    providerFallback: { enabled: true, candidates: [
      { providerType: 'qwen', modelId: 'qwen-max' },
      { providerType: 'openai', modelId: 'gpt-4o' },
    ]},
  });

  // Snapshot the employee version
  const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'create' });
  console.log('Snapshot version:', snapshot.version, 'fingerprint:', snapshot.fingerprint?.substring(0, 16));

  // Create v2 marker
  const sessionId = new mongoose.Types.ObjectId().toString();
  const marker = ['v2', sessionId, employee.id, snapshot.version, snapshot.fingerprint].join(':');
  console.log('Marker:', marker.substring(0, 60) + '...');

  // Create task
  const task = await TaskModel.create({
    organizationId: orgId,
    createdBy: userId,
    title: 'GA2 repro',
    description: 'reproduce LEDGER_STORAGE_UNRESOLVED',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
    providerLedgerSessionV1: marker,
  });
  console.log('Task ID:', task.id);

  // Create provider configs for all three providers
  for (const [target, ep] of [
    [{ providerType: 'deepseek' }, primary],
    [{ providerType: 'qwen' }, candidate1],
    [{ providerType: 'openai' }, candidate2],
  ]) {
    await LLMProviderConfigModel.create({
      organizationId: orgId,
      providerType: target.providerType,
      displayName: `GA2 ${target.providerType}`,
      apiKeyEncrypted: encryptApiKey('ga2-test-key'),
      baseUrl: ep.url,
      createdBy: userId,
      isActive: true,
    });
  }

  // Create model profiles for candidates
  for (const target of [
    { providerType: 'qwen', modelId: 'qwen-max' },
    { providerType: 'openai', modelId: 'gpt-4o' },
  ]) {
    await ModelProfileModel.findOneAndUpdate(
      { providerType: target.providerType, modelId: target.modelId },
      {
        providerType: target.providerType, modelId: target.modelId,
        displayName: `${target.providerType} ${target.modelId}`,
        status: 'available',
        modalities: { input: ['text'], output: ['text'] },
        pricing: { currency: 'USD', inputPer1M: 3, outputPer1M: 12, source: 'static', updatedAt: new Date() },
        limits: { contextWindow: 32000, maxOutputTokens: 4096 },
        capabilities: { toolCalling: true },
      },
      { upsert: true, new: true },
    );
  }

  console.log('\n=== Spawning GA2 worker ===');

  // Spawn the GA2 direct-exec worker
  // CRITICAL: Pass the SAME encryption key used by this parent process
  const child = spawn(process.execPath, [GA2_ENTRY], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      MONGODB_URI,
      MONGODB_DB_NAME,
      REDIS_URL,
      TASK_ID: task.id,
      ORGANIZATION_ID: orgId.toString(),
      // Must match the parent's encryption key for credential decryption
      ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
      AUTH_ACCESS_TOKEN_SECRET: process.env.AUTH_ACCESS_TOKEN_SECRET,
      AUTH_REFRESH_TOKEN_SECRET: process.env.AUTH_REFRESH_TOKEN_SECRET,
      S3_BUCKET: process.env.S3_BUCKET,
      S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
      S3_REGION: process.env.S3_REGION,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); process.stdout.write(`[CHILD STDOUT] ${chunk}`); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const exitCode = await new Promise((resolve) => {
    child.on('exit', (code) => resolve(code));
  });

  console.log('\n=== Results ===');
  console.log('Exit code:', exitCode);
  console.log('Stdout:', stdout.trim());
  if (stderr.trim()) console.log('Stderr (last 500):', stderr.trim().slice(-500));

  // Read final state
  const finalTask = await TaskModel.findById(task.id).lean();
  console.log('\nTask status:', finalTask?.status);
  console.log('Task error:', finalTask?.error);

  const rows = await ProviderAttemptModel.find({ taskId: task.id }).sort({ attemptOrdinal: 1 }).lean();
  console.log('Attempt rows:', rows.length);
  for (const r of rows) {
    console.log(`  ordinal=${r.attemptOrdinal} gen=${r.executionGeneration} provider=${r.providerType} model=${r.modelId} state=${r.dispatchState} outcome=${r.outcome} lease=${r.budgetReservationId}`);
  }

  const budget = await ExecutionBudgetModel.findOne({ taskId: task.id }).lean();
  console.log('Budget:', budget ? `v=${budget.version} calls=${budget.consumed?.providerCalls} tokens=${budget.consumed?.tokensTotal} cost=${budget.consumed?.costMicros} lease=${!!budget.activeLease} receipts=${budget.settlementReceipts?.length ?? 0}` : 'none');
  if (budget?.settlementReceipts) {
    for (const r of budget.settlementReceipts) {
      console.log(`  receipt: lease=${r.leaseId} disp=${r.disposition} gen=${r.executionGeneration} calls=${r.charged?.providerCalls}`);
    }
  }

  const session = await AgentSessionModel.findOne({ taskId: task.id }).lean();
  console.log('Session:', session ? `status=${session.status} step=${session.currentStep} gen=${session.metadata?.providerLedgerGeneration}` : 'none');

  const checkpoints = await RuntimeCheckpointModel.find({ taskId: task.id }).lean();
  console.log('Checkpoints:', checkpoints.length);

  console.log('\nHTTP counts: primary=', primary.requests.length, 'candidate1=', candidate1.requests.length, 'candidate2=', candidate2.requests.length);

  // Cleanup
  primary.server.close();
  candidate1.server.close();
  candidate2.server.close();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  console.log('\nCleanup complete');
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
