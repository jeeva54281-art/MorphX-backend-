import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  childEnv, clientAddress, createRateLimiter, createSemaphore, logFailure, readJsonObject
} from './http-guards.mjs';

const post = (body, type = 'application/json') =>
  Object.assign(Readable.from([Buffer.from(body)]), { headers: { 'content-type': type } });

test('readJsonObject returns a plain object', async () => {
  assert.deepEqual(await readJsonObject(post('{"a":1}')), { a: 1 });
  assert.deepEqual(await readJsonObject(post('{}', 'application/json; charset=utf-8')), {});
});

test('readJsonObject rejects null, arrays and scalars with 400 instead of letting handlers crash', async () => {
  for (const body of ['null', '[]', '1', '"x"', 'true']) {
    await assert.rejects(readJsonObject(post(body)), { status: 400 }, body);
  }
});

test('readJsonObject rejects invalid JSON, wrong content type and oversized bodies', async () => {
  await assert.rejects(readJsonObject(post('{')), { status: 400 });
  await assert.rejects(readJsonObject(post('{}', 'text/plain')), { status: 415 });
  await assert.rejects(readJsonObject(post('{}', 'application/jsonx')), { status: 415 });
  await assert.rejects(readJsonObject(post(JSON.stringify({ a: 'x'.repeat(50) })), 10), { status: 413 });
});

test('rate limiter allows the limit, rejects the next call with 429 and recovers after the window', () => {
  let now = 1_000;
  const check = createRateLimiter({ limit: 2, windowMs: 100, now: () => now });
  check('a'); check('a');
  assert.throws(() => check('a'), { status: 429 });
  check('b'); // keys are independent
  now += 101;
  check('a');
});

test('rate limiter memory is bounded by maxKeys', () => {
  const check = createRateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 3 });
  for (const key of ['a', 'b', 'c', 'd']) check(key);
  check('a'); // evicted as the oldest key, so it starts a fresh window instead of being rejected
});

test('semaphore fails fast above its limit and always releases, even when the task throws', async () => {
  const gate = createSemaphore(1);
  let release;
  const held = gate.run(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(gate.run(async () => 'x'), { status: 429 });
  release('done');
  assert.equal(await held, 'done');
  await assert.rejects(gate.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await gate.run(async () => 'again'), 'again');
});

test('childEnv passes an allowlist and never leaks application secrets', () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    MORPHX_SUPABASE_SECRET_KEY: 'secret-1', LANGSMITH_API_KEY: 'secret-2',
    SARVAM_API_KEY: 'secret-3', SERPAPI_API_KEY: 'secret-4', PATH: '/usr/bin'
  });
  try {
    const env = childEnv({ SERPAPI_API_KEY: 'explicit' });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.SERPAPI_API_KEY, 'explicit');
    for (const key of ['MORPHX_SUPABASE_SECRET_KEY', 'LANGSMITH_API_KEY', 'SARVAM_API_KEY']) assert.equal(env[key], undefined, key);
    assert.equal(childEnv().SERPAPI_API_KEY, undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('clientAddress uses the socket unless trusted proxy hops are configured', () => {
  const request = { socket: { remoteAddress: '10.0.0.9' }, headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' } };
  assert.equal(clientAddress(request, 0), '10.0.0.9');
  assert.equal(clientAddress(request, 1), '2.2.2.2');
  assert.equal(clientAddress(request, 2), '1.1.1.1');
  assert.equal(clientAddress(request, 5), '1.1.1.1');
  assert.equal(clientAddress({ socket: { remoteAddress: '10.0.0.9' }, headers: {} }, 1), '10.0.0.9');
});

test('logFailure records server faults without query strings and skips expected client errors', () => {
  const lines = [];
  const original = console.error;
  console.error = line => lines.push(line);
  try {
    const request = { method: 'GET', url: '/api/auth/callback?code=secret-code' };
    logFailure(request, '/api/auth/callback', Object.assign(new Error('bad input'), { status: 400 }));
    assert.equal(lines.length, 0);
    logFailure(request, '/api/auth/callback', new Error('database exploded'));
    logFailure(request, '/api/flights/search', Object.assign(new Error('worker down'), { status: 503 }));
  } finally { console.error = original; }
  assert.equal(lines.length, 2);
  const [unexpected, upstream] = lines.map(line => JSON.parse(line));
  assert.equal(unexpected.status, 500);
  assert.equal(unexpected.path, '/api/auth/callback');
  assert.ok(Array.isArray(unexpected.stack));
  assert.ok(!lines[0].includes('secret-code'));
  assert.equal(upstream.status, 503);
  assert.equal(upstream.stack, undefined);
});
