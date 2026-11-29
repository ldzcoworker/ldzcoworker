import assert from 'node:assert/strict';

// Run before the worker's integration bootstrap supplies any defaults.
for (const [key, scheme, defaultPort] of [
  ['MONGODB_URI', 'mongodb:', '27017'],
  ['REDIS_URL', 'redis:', '6379'],
]) {
  const endpoint = new URL(process.env[key]);
  assert.equal(endpoint.protocol, scheme);
  assert.equal(endpoint.hostname, '127.0.0.1');
  assert.ok(
    endpoint.port && endpoint.port !== defaultPort,
    'Use a dedicated disposable listener for ' + key
  );
}
assert.match(process.env.MONGODB_DB_NAME ?? '', /_(?:integration|test)$/);
