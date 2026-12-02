import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createBackend } from './api.mjs';
import { AUDIO_LIMIT } from './speech.mjs';

async function fixture(t) {
  let backend; const calls = [];
  const server = createServer((request, response) => backend.handle(request, response));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  backend = createBackend({ host: '127.0.0.1', port, databasePath: ':memory:', workspaceStore: null,
    authProvider: { configured: true },
    speech: { status: () => ({ available: true, engine: 'local' }), close() {},
      async transcribe(audio, language) { calls.push({ length: audio.length, language }); return { text: 'Schedule a meeting tomorrow.', engine: 'local' }; } }
  });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  return { calls, request: (path, options) => fetch(`http://127.0.0.1:${port}` + path, options) };
}

test('local preview can transcribe without an account while account and workspace routes remain protected', async t => {
  const app = await fixture(t);
  const status = await app.request('/api/voice/status');
  assert.deepEqual(await status.json(), { available: true, engine: 'local' });
  assert.equal(status.headers.get('set-cookie'), null);
  const headers = { 'Content-Type': 'audio/wav', 'X-MorphX-Speech-Language': 'en-IN' };
  assert.equal((await app.request('/api/voice/transcribe', { method: 'POST', headers, body: 'test' })).status, 401);
  const result = await app.request('/api/voice/transcribe', { method: 'POST', headers: { ...headers, 'X-MorphX-Preview': 'app' }, body: 'test' });
  assert.equal(result.status, 200); assert.equal((await result.json()).text, 'Schedule a meeting tomorrow.');
  assert.equal(result.headers.get('set-cookie'), null);
  assert.deepEqual(app.calls, [{ length: 4, language: 'en-IN' }]);
  assert.equal((await app.request('/api/state')).status, 401);
});

test('local speech rejects cross-site requests, invalid formats, empty audio and oversized recordings before model execution', async t => {
  const app = await fixture(t), base = { 'X-MorphX-Preview': 'app', 'Content-Type': 'audio/webm' };
  assert.equal((await app.request('/api/voice/transcribe', { method: 'POST', headers: { ...base, Origin: 'https://untrusted.test' }, body: 'test' })).status, 403);
  assert.equal((await app.request('/api/voice/transcribe', { method: 'POST', headers: { ...base, 'Content-Type': 'text/plain' }, body: 'test' })).status, 415);
  assert.equal((await app.request('/api/voice/transcribe', { method: 'POST', headers: base, body: '' })).status, 400);
  assert.equal((await app.request('/api/voice/transcribe', { method: 'POST', headers: base, body: Buffer.alloc(AUDIO_LIMIT + 1) })).status, 413);
  assert.equal(app.calls.length, 0);
});

test('local speech cannot be exposed through a LAN-bound server', async () => {
  const backend = createBackend({ host: '0.0.0.0', port: 8001, databasePath: ':memory:', workspaceStore: null,
    authProvider: { configured: false }, speech: { close() {}, status() { throw new Error('must not reach local speech'); } } });
  let status, body;
  try {
    await backend.handle({ url: '/api/voice/status', method: 'GET', headers: { host: '0.0.0.0:8001' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead(value) { status = value; }, end(value) { body = JSON.parse(value); } });
    assert.equal(status, 403); assert.match(body.error, /laptop preview/);
  } finally { backend.close(); }
});
