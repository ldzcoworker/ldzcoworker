import './fixtures/recovery-environment.mjs';
import '../../api/dist/test-utils/env.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import mongoose from 'mongoose';
import {
  LLMProviderConfigModel as Config,
  isProviderConfigRevision,
  decryptApiKey,
  OrgMembershipModel,
} from '@ai-coworker/database';
import { getOrCreateProvider, clearRegistry } from '@ai-coworker/agent-runtime';
import { backfillProviderConfigRevisions as backfill } from '../../../packages/database/dist/provider-config-revision-backfill.js';
import { createActor } from '../../api/dist/test-utils/db.js';
import { llmProviderRouter } from '../../api/dist/routes/llm-provider.routes.js';
import { errorHandler } from '../../api/dist/middleware/error-handler.js';
import { signAccessToken } from '../../api/dist/services/session.service.js';
import {
  createProviderConfig,
  updateProviderConfig,
} from '../../api/dist/services/llm-provider.service.js';
import { providerCredentialPort } from '../dist/runtime/ports.js';
import { createWorkerRuntime, getWorkerRegistry } from '../dist/runtime/host.js';
import { closePublisher } from '../dist/runtime/publisher.js';
import { resolveFallbackCandidate } from '../dist/runtime/fallback-candidate.js';
import { ledgerProviderFixture } from '../dist/__integration__/fixtures/ledger-provider.js';

const express = createRequire(new URL('../../api/package.json', import.meta.url))('express');
const dbName = 'cfg_revision_' + new mongoose.Types.ObjectId() + '_test';
const raw = (id) => Config.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const request = { model: 'qwen-max', messages: [{ role: 'user', content: 'test' }], maxTokens: 32 };
const target = { providerType: 'qwen', modelId: request.model };
const canary = () => 'revision-fixture-' + randomUUID();
let server;
before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  assert.equal(mongoose.connection.name, dbName);
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.equal(hello.setName, undefined);
  const app = express();
  app.use(express.json(), llmProviderRouter, errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  clearRegistry();
  await closePublisher();
  assert.equal(mongoose.connection.name, dbName);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
async function api(actor, org, method, id, body) {
  const { accessToken } = signAccessToken({ ...actor, tokenGeneration: 0 });
  const result = await fetch(
    'http://127.0.0.1:' +
      server.address().port +
      '/organizations/' +
      org +
      '/providers' +
      (id ? '/' + id : ''),
    {
      method,
      headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
  return { status: result.status, body: await result.json() };
}
async function fixture(extra = {}) {
  const actor = await createActor(),
    key = canary();
  const input = { providerType: 'qwen', displayName: 'local', apiKey: key, ...extra };
  const { id } = await createProviderConfig(actor.organizationId, actor.userId, input);
  return {
    actor,
    id,
    key,
    update: (patch) => updateProviderConfig(id, actor.organizationId, actor.userId, patch),
    primary: () => providerCredentialPort.resolve(actor.organizationId, 'qwen', request.model),
    candidate: () => resolveFallbackCandidate(actor.organizationId, target, request),
  };
}
async function endpoint(t, key, hold, model = request.model) {
  const matches = [];
  const listener = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    matches.push(req.headers.authorization === 'Bearer ' + key && JSON.parse(body).model === model);
    if (hold) await hold();
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify({
          id: 'test',
          model,
          choices: [
            { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        })
      );
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  return { url: 'http://127.0.0.1:' + listener.address().port, matches };
}
function gate() {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  return {
    entered: entered.promise,
    release: release.resolve,
    pause: async () => {
      entered.resolve();
      await release.promise;
    },
  };
}

test('A/M malicious revision input is ignored and credential stays encrypted and redacted', async () => {
  const a = await createActor(),
    key = canary(),
    fake = randomUUID();
  const r = await api(a, a.organizationId, 'POST', null, {
    providerType: 'qwen',
    displayName: 'test',
    apiKey: key,
    configRevision: fake,
  });
  assert.equal(r.status, 201);
  const doc = await raw(r.body.data.id);
  assert.ok(isProviderConfigRevision(doc.configRevision));
  assert.notEqual(doc.configRevision, fake);
  assert.ok(!JSON.stringify(doc).includes(key));
  assert.ok(decryptApiKey(doc.apiKeyEncrypted) === key);
  const patch = await api(a, a.organizationId, 'PATCH', r.body.data.id, {
    displayName: 'new',
    configRevision: fake,
  });
  assert.equal(patch.status, 200);
  for (const response of [
    r.body,
    patch.body,
    (await api(a, a.organizationId, 'GET', doc._id)).body,
  ]) {
    assert.ok(!JSON.stringify(response).includes(key));
    assert.ok(!('configRevision' in response.data));
    assert.ok(!('apiKeyEncrypted' in response.data));
  }
  assert.notEqual((await raw(doc._id)).configRevision, fake);
});

test('B/E each mutation rotates under a fixed clock, including no-op and field removal', async (t) => {
  const f = await fixture(),
    seen = new Set([(await raw(f.id)).configRevision]);
  const fixed = new Date();
  t.mock.method(mongoose, 'now', () => fixed);
  const rotated = canary();
  for (const patch of [
    { displayName: 'local' },
    { baseUrl: 'http://127.0.0.1:11' },
    { defaultModel: 'qwen-max' },
    { isActive: false },
    { isActive: true },
    { apiKey: rotated },
    { baseUrl: null, defaultModel: null },
  ]) {
    await f.update(patch);
    const d = await raw(f.id);
    assert.ok(isProviderConfigRevision(d.configRevision));
    assert.ok(!seen.has(d.configRevision));
    seen.add(d.configRevision);
    assert.equal(+d.updatedAt, +fixed);
    for (const [field, value] of Object.entries(patch)) {
      if (field === 'apiKey') assert.ok(decryptApiKey(d.apiKeyEncrypted) === rotated);
      else if (value === null) assert.ok(!(field in d));
      else assert.equal(d[field], value);
    }
  }
});

test('C/D invalid input, non-admin and foreign mutations/deletions preserve stored snapshot', async () => {
  const f = await fixture(),
    other = await createActor(),
    member = await createActor();
  await OrgMembershipModel.create({
    userId: member.userId,
    organizationId: f.actor.organizationId,
    role: 'member',
  });
  const original = await raw(f.id);
  assert.equal(
    (await api(f.actor, f.actor.organizationId, 'PATCH', f.id, { baseUrl: 'bad' })).status,
    400
  );
  for (const verb of ['PATCH', 'DELETE']) {
    const body = verb === 'PATCH' ? { isActive: false } : undefined;
    for (const who of [member, other])
      assert.equal((await api(who, f.actor.organizationId, verb, f.id, body)).status, 403);
    assert.equal((await api(other, other.organizationId, verb, f.id, body)).status, 404);
  }
  assert.deepEqual(await raw(f.id), original);
});

test('F concurrent API edits at the same read frontier have one winner and one 409', async (t) => {
  const f = await fixture(),
    barrier = gate();
  const original = Config.findOneAndUpdate.bind(Config);
  let calls = 0;
  t.mock.method(Config, 'findOneAndUpdate', async (...args) => {
    if (++calls === 1) await barrier.pause();
    return original(...args);
  });
  const first = api(f.actor, f.actor.organizationId, 'PATCH', f.id, { displayName: 'old' });
  await barrier.entered;
  try {
    assert.equal(
      (await api(f.actor, f.actor.organizationId, 'PATCH', f.id, { displayName: 'winner' })).status,
      200
    );
  } finally {
    barrier.release();
  }
  assert.equal((await first).status, 409);
  assert.equal((await raw(f.id)).displayName, 'winner');
});

test('G/H/K legacy and malformed revisions remain distinct on reads and writes', async () => {
  const f = await fixture(),
    id = new mongoose.Types.ObjectId(f.id);
  await Config.collection.updateOne({ _id: id }, { $unset: { configRevision: 1 } });
  assert.equal((await Config.findById(id).select('+configRevision')).configRevision, undefined);
  assert.equal((await f.primary()).binding.reason, 'missing_revision');
  assert.equal((await f.candidate()).binding.reason, 'missing_revision');
  assert.ok(!Object.hasOwn(await raw(id), 'configRevision'));
  await f.update({ displayName: 'legacy' });
  assert.ok(isProviderConfigRevision((await raw(id)).configRevision));
  for (const bad of [null, 42, [randomUUID()], 'malformed']) {
    await Config.collection.updateOne({ _id: id }, { $set: { configRevision: bad } });
    assert.equal((await f.primary()).binding.reason, 'invalid_revision');
    assert.equal((await f.candidate()).binding.reason, 'invalid_revision');
    await assert.rejects(f.update({ isActive: false }), { code: 'CONFLICT' });
    assert.deepEqual((await raw(id)).configRevision, bad);
  }
});

test('I bounded page backfill preserves all other BSON fields and is idempotent', async () => {
  const f = await fixture(),
    id = new mongoose.Types.ObjectId(f.id);
  await Config.collection.updateOne({ _id: id }, { $unset: { configRevision: 1 } });
  const invalidFixture = await fixture();
  await Config.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(invalidFixture.id) },
    { $set: { configRevision: null } }
  );
  const before = await raw(id);
  let cursor,
    modified = 0,
    invalid = 0;
  do {
    const page = await backfill(2, cursor);
    assert.ok(page.scanned <= 2);
    modified += page.modified;
    invalid += page.invalid;
    cursor = page.next;
  } while (cursor);
  assert.equal(modified, 1);
  assert.ok(invalid >= 1);
  const { configRevision, ...rest } = await raw(id);
  assert.ok(isProviderConfigRevision(configRevision));
  assert.deepEqual(rest, before);
  assert.equal((await backfill(1000)).modified, 0);
});

test('J missing-only backfill cannot overwrite a concurrent API mutation', async (t) => {
  const f = await fixture(),
    id = new mongoose.Types.ObjectId(f.id);
  await Config.collection.updateOne({ _id: id }, { $unset: { configRevision: 1 } });
  const barrier = gate(),
    original = Config.collection.updateOne.bind(Config.collection);
  t.mock.method(Config.collection, 'updateOne', async (...args) => {
    await barrier.pause();
    return original(...args);
  });
  const running = backfill(1000);
  await barrier.entered;
  let updated;
  try {
    await f.update({ displayName: 'won' });
    updated = await raw(id);
  } finally {
    barrier.release();
  }
  const result = await running;
  assert.equal(result.modified, 0);
  assert.ok(result.skipped >= 1);
  assert.deepEqual(await raw(id), updated);
});

test('L/S delete/recreate and disable/re-enable keep existing resolver behavior', async () => {
  const f = await fixture(),
    old = await raw(f.id);
  await f.update({ isActive: false });
  assert.equal(await f.primary(), null);
  await assert.rejects(f.candidate(), /MISSING_CREDENTIAL/);
  await f.update({ isActive: true });
  assert.notEqual((await f.primary()).binding.configRevision, old.configRevision);
  await Config.collection.insertOne({ ...old, _id: new mongoose.Types.ObjectId() });
  await assert.rejects(f.candidate(), /AMBIGUOUS_CREDENTIAL/);
  assert.ok(await f.primary());
  await Config.collection.deleteOne({ _id: { $ne: old._id }, organizationId: old.organizationId });
  assert.equal((await api(f.actor, f.actor.organizationId, 'DELETE', f.id)).status, 200);
  assert.equal(await f.primary(), null);
  const fresh = await createProviderConfig(f.actor.organizationId, f.actor.userId, {
    providerType: 'qwen',
    displayName: 'again',
    apiKey: canary(),
  });
  assert.notEqual(fresh.id, f.id);
  assert.notEqual((await raw(fresh.id)).configRevision, old.configRevision);
});

test('O/R candidate held in flight retains its POST credential, endpoint and revision', async (t) => {
  const held = gate(),
    key = canary(),
    next = canary();
  const a = await endpoint(t, key, held.pause),
    b = await endpoint(t, next);
  const f = await fixture({ apiKey: key, baseUrl: a.url }),
    old = await f.candidate(),
    revision = (await raw(f.id)).configRevision;
  assert.equal(old.binding.configRevision, revision);
  const running = old.invoke(request);
  await held.entered;
  try {
    await f.update({ apiKey: next, baseUrl: b.url });
    const current = await f.candidate();
    await current.invoke(request);
    assert.notEqual(current.binding.configRevision, revision);
    assert.equal(current.binding.configRevision, (await raw(f.id)).configRevision);
  } finally {
    held.release();
  }
  await running;
  assert.equal(old.binding.configRevision, revision);
  assert.deepEqual(a.matches, [true]);
  assert.deepEqual(b.matches, [true]);
});

test('Q cached adapter keeps its own credentials and has no revision authority', async (t) => {
  const oldKey = canary(),
    next = canary(),
    a = await endpoint(t, oldKey),
    b = await endpoint(t, next);
  const f = await fixture({ apiKey: oldKey, baseUrl: a.url });
  const adapter = async () => {
    const c = await f.primary();
    return getOrCreateProvider(f.actor.organizationId, 'qwen', {
      apiKey: c.apiKey,
      baseUrl: c.baseUrl,
      defaultModel: request.model,
      maxRetries: 0,
    });
  };
  const first = await adapter();
  assert.equal(first, await adapter());
  await f.update({ apiKey: next, baseUrl: b.url });
  const second = await adapter();
  assert.notEqual(first, second);
  await first.chatCompletion(request);
  await second.chatCompletion(request);
  assert.deepEqual(a.matches, [true]);
  assert.deepEqual(b.matches, [true]);
  assert.equal(first.binding, undefined);
  assert.equal(second.binding, undefined);
});

test('N/P/T primary RuntimeManager rotates after read and still constructs from the original image', async (t) => {
  const fixture = await ledgerProviderFixture();
  t.after(() => fixture.close());
  const task = await fixture.task(false),
    cfg = await Config.findOne({ organizationId: task.organizationId }).lean();
  await OrgMembershipModel.create({
    organizationId: cfg.organizationId,
    userId: cfg.createdBy,
    role: 'owner',
  });
  const update = (patch) =>
    updateProviderConfig(cfg._id.toString(), task.organizationId, cfg.createdBy.toString(), patch);
  const key = canary(),
    remote = await endpoint(t, key, undefined, 'deepseek-chat');
  await update({ displayName: 'original', apiKey: key, baseUrl: remote.url });
  const old = await raw(cfg._id);
  getWorkerRegistry();
  const manager = createWorkerRuntime(),
    deps = manager.deps;
  const original = providerCredentialPort.resolve.bind(providerCredentialPort);
  t.mock.method(providerCredentialPort, 'resolve', async (...args) => {
    const image = await original(...args);
    await update({ apiKey: canary(), baseUrl: 'http://127.0.0.1:1' });
    return image;
  });
  let actual;
  const factory = deps.createProvider;
  t.mock.method(deps, 'createProvider', (...args) => {
    actual = factory(...args);
    return actual;
  });
  const result = await manager.executeTask(task);
  assert.equal(result.status, 'completed');
  assert.deepEqual(remote.matches, [true]);
  assert.deepEqual(actual.binding, {
    status: 'verified',
    organizationId: task.organizationId,
    providerType: 'deepseek',
    modelId: 'deepseek-chat',
    providerConfigId: cfg._id.toString(),
    configRevision: old.configRevision,
  });
  assert.notEqual((await raw(cfg._id)).configRevision, old.configRevision);
});

test('E simultaneous accepted mutations with identical persisted times receive independent revisions', async (t) => {
  const a = await fixture(),
    b = await fixture(),
    fixed = new Date();
  t.mock.method(mongoose, 'now', () => fixed);
  await Promise.all([a.update({ displayName: 'one' }), b.update({ displayName: 'two' })]);
  const [left, right] = await Promise.all([raw(a.id), raw(b.id)]);
  assert.equal(+left.updatedAt, +fixed);
  assert.equal(+right.updatedAt, +fixed);
  assert.notEqual(left.configRevision, right.configRevision);
});

test('J backfill winning the missing-field race forces a stale service edit to conflict', async (t) => {
  const f = await fixture(),
    id = new mongoose.Types.ObjectId(f.id);
  await Config.collection.updateOne({ _id: id }, { $unset: { configRevision: 1 } });
  const held = gate(),
    original = Config.findOneAndUpdate.bind(Config);
  t.mock.method(Config, 'findOneAndUpdate', async (...args) => {
    await held.pause();
    return original(...args);
  });
  const edit = f.update({ displayName: 'stale' });
  await held.entered;
  let migrated;
  try {
    assert.equal((await backfill(1000)).modified, 1);
    migrated = await raw(id);
  } finally {
    held.release();
  }
  await assert.rejects(edit, { code: 'CONFLICT' });
  assert.deepEqual(await raw(id), migrated);
});
