import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createBackend } from './api.mjs';
import { readRuntimeConfig } from './runtime.mjs';

test('production refuses insecure origins, missing authentication and unconfigured optional providers', () => {
  const env = {
    MORPHX_RUNTIME: 'production',
    MORPHX_INVITED_EMAILS: 'owner@example.test',
    MORPHX_PUBLIC_ORIGIN: 'https://morphx.example.test',
    MORPHX_SUPABASE_URL: 'https://supabase.example.test',
    MORPHX_SUPABASE_PUBLISHABLE_KEY: 'test',
    MORPHX_SUPABASE_SECRET_KEY: 'test',
    MORPHX_STORAGE: 'supabase',
    MORPHX_AI_PROVIDER: 'sarvam',
    SARVAM_API_KEY: 'test'
  };
  assert.equal(readRuntimeConfig(env).production, true);
  assert.throws(() => readRuntimeConfig({ ...env, MORPHX_INVITED_EMAILS: '' }), /INVITED_EMAILS/);
  assert.throws(() => readRuntimeConfig({ ...env, MORPHX_PUBLIC_ORIGIN: 'http://localhost' }), /HTTPS/);
  assert.throws(() => readRuntimeConfig({ ...env, MORPHX_SUPABASE_PUBLISHABLE_KEY: '' }), /PUBLISHABLE_KEY/);
  assert.throws(() => readRuntimeConfig({ ...env, MORPHX_ENABLE_FLIGHTS: '1' }), /SERPAPI_API_KEY/);
  assert.throws(() => readRuntimeConfig({ ...env, MORPHX_HOSTED_VOICE: '1' }), /SPEECH_PROVIDER/);
});

test('HTTP bootstrap rejects null and flight quotas return Retry-After', async t => {
  let backend;
  const server = createServer((request, response) => backend.handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  let flightCalls = 0;
  backend = createBackend({
    host: '127.0.0.1', port, databasePath: ':memory:', authProvider: { configured: false },
    searchFlights: async () => {
      flightCalls++;
      throw Object.assign(new Error('Provide an origin.'), { status: 400 });
    }
  });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  const post = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
  });
  const bootstrap = await post('/api/bootstrap', 'null');
  assert.equal(bootstrap.status, 400);
  assert.match(bootstrap.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
  await bootstrap.json();

  for (let i = 0; i < 22; i++) {
    const response = await post('/api/flights/search', '{}');
    assert.equal(response.status, i < 20 ? 400 : 429);
    if (i >= 20) assert.ok(Number(response.headers.get('retry-after')) > 0);
    await response.json();
  }
  assert.equal(flightCalls, 20);
});

test('HTTPS session cookies append securely to an existing header', async t => {
  t.mock.method(process, 'loadEnvFile', () => {});
  const prior = process.env.MORPHX_PUBLIC_ORIGIN;
  process.env.MORPHX_PUBLIC_ORIGIN = 'https://morphx.example.test';
  t.after(() => {
    if (prior === undefined) delete process.env.MORPHX_PUBLIC_ORIGIN;
    else process.env.MORPHX_PUBLIC_ORIGIN = prior;
  });
  const backend = createBackend({
    host: '127.0.0.1', port: 5173, databasePath: ':memory:', authProvider: { configured: false }
  });
  t.after(() => backend.close());
  const request = Object.assign(Readable.from([]), {
    url: '/api/state', method: 'GET', headers: { host: 'morphx.example.test' }, socket: { remoteAddress: '127.0.0.1' }
  });
  const headers = { 'Set-Cookie': 'previous=keep; Secure' };
  const response = {
    getHeader: key => headers[key], setHeader: (key, value) => { headers[key] = value; },
    writeHead: status => { assert.equal(status, 200); }, end() {}
  };
  await backend.handle(request, response);
  assert.equal(headers['Set-Cookie'][0], 'previous=keep; Secure');
  assert.match(headers['Set-Cookie'][1], /^morphx_session=.*; Secure$/);
});

test('workspace entry validation supports legacy calendar days and reminder dates', async () => {
  const { validateState } = await import('./api.mjs');
  const state = validateState({
    calendar: { '20': [{ title: 'A legacy event' }], '2026-11-27': [{ notes: ['A note'] }] },
    reminders: [{ text: 'Legacy reminder', date: '2026-11-27' }, { text: 'Timed reminder', dueAt: Date.now() }],
    drafts: [{ body: 'Draft text', at: Date.now() }],
    automations: [{ name: 'Evening wrap', on: true }]
  });
  assert.equal(state.calendar['20'][0].title, 'A legacy event');
  assert.throws(() => validateState({ reminders: [{ dueAt: {} }] }), { status: 400 });
  assert.throws(() => validateState({ calendar: { '2026-11-27': [42] } }), { status: 400 });
  assert.throws(() => validateState({ drafts: [false] }), { status: 400 });
  assert.throws(() => validateState({ automations: [{ on: 'yes' }] }), { status: 400 });
});
