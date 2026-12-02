import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createBackend } from './api.mjs';

const seed = () => ({ agents: [{ id: 'morph', name: 'MORPH', role: 'AI companion', active: true, memory: {}, tools: [] }],
  conversations: [], drafts: [], calendar: {}, reminders: [], inbox: [], automations: [], activity: [] });
async function fixture(t, chat = async messages => 'Local: ' + messages.at(-1).content) {
  let backend; const calls = []; let storageCalls = 0;
  const server = createServer((request, response) => backend.handle(request, response));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  backend = createBackend({ host: '127.0.0.1', port, databasePath: ':memory:', authProvider: { configured: true },
    workspaceStore: { async read() { storageCalls++; throw new Error('Preview touched account storage.'); }, async write() { storageCalls++; throw new Error('Preview wrote account storage.'); } },
    ai: { status: async () => ({ ready: true }), chat: async messages => { calls.push(messages); return chat(messages); } },
    speech: { close() {} }
  });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  const root = `http://127.0.0.1:${port}`;
  const request = async (path, method = 'GET', body, headers = {}) => {
    const response = await fetch(root + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json', 'X-MorphX-Preview': 'app' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: response.status, cookie: response.headers.get('set-cookie'), body: await response.json() };
  };
  return { request, calls, storageCalls: () => storageCalls,
    run: (text = 'Hello', state = seed(), headers = {}) => request('/api/preview/agents/run', 'POST', { agentId: 'morph', text, state }, headers) };
}

test('local sample chat returns model output and context without sessions or cloud workspace access', async t => {
  const app = await fixture(t);
  const first = await app.run();
  assert.equal(first.status, 200); assert.equal(first.body.reply, 'Local: Hello'); assert.equal(first.cookie, null);
  assert.equal(first.body.preview, true); assert.equal(first.body.state.conversations.length, 2);
  const next = await app.run('What did I say?', first.body.state);
  assert.equal(next.body.state.conversations.length, 4);
  assert.ok(app.calls[1].some(message => message.content === 'Hello'));
  assert.equal((await app.run('Separate sample')).body.state.conversations.length, 2);
  assert.equal(app.storageCalls(), 0);
  for (const path of ['/api/state', '/api/state?preview=app', '/api/agents/run']) {
    assert.equal((await app.request(path)).status, 401, 'sample execution cannot unlock account endpoints');
  }
});

test('sample AI rejects cross-site calls, invalid input and missing preview intent before inference', async t => {
  const app = await fixture(t);
  for (const headers of [{ Origin: 'https://untrusted.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await app.run('Hello', seed(), headers)).status, 403);
  }
  assert.equal((await app.run('Hello', seed(), { 'X-MorphX-Preview': '' })).status, 400);
  assert.equal((await app.run('Hello', seed(), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await app.run('x'.repeat(12001))).status, 400);
  assert.equal((await app.run('')).status, 400);
  assert.equal((await app.run('Hello', { agents: 'bad' })).status, 400);
  assert.equal((await app.request('/api/preview/agents/run', 'POST', null)).status, 400);
  assert.equal((await app.request('/api/preview/state')).status, 404);
  assert.equal(app.calls.length, 0); assert.equal(app.storageCalls(), 0);
});

test('sample execution preserves paused agents and truthful unavailable external actions', async t => {
  const app = await fixture(t), state = seed(); state.agents[0].active = false;
  assert.equal((await app.run('Hello', state)).status, 409);
  const blocked = await app.run('Send an email to my team.');
  assert.equal(blocked.body.ok, false); assert.equal(blocked.body.execution.status, 'blocked');
  assert.match(blocked.body.reply, /not connected/); assert.equal(app.calls.length, 0);
});

test('preview inference is bounded to one run and releases its lock after completion or failure', async t => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const app = await fixture(t, async () => { entered(); return new Promise(resolve => { release = resolve; }); });
  const first = app.run('First'); await started;
  assert.equal((await app.run('Concurrent')).status, 429);
  release('Finished'); assert.equal((await first).body.reply, 'Finished');
  let attempt = 0;
  const recovered = await fixture(t, async () => {
    if (!attempt++) throw Object.assign(new Error('Local AI is offline.'), { status: 503 });
    return 'Recovered';
  });
  assert.equal((await recovered.run()).status, 503);
  assert.equal((await recovered.run()).body.reply, 'Recovered');
});

test('a LAN listener, non-loopback client or public origin cannot expose sample inference', async () => {
  const originalOrigin = process.env.MORPHX_PUBLIC_ORIGIN;
  try {
    for (const [host, remote, origin] of [['0.0.0.0', '127.0.0.1', ''], ['127.0.0.1', '192.168.1.10', ''], ['127.0.0.1', '127.0.0.1', 'https://morphx.example.test']]) {
      if (origin) process.env.MORPHX_PUBLIC_ORIGIN = origin; else delete process.env.MORPHX_PUBLIC_ORIGIN;
      let status;
      const backend = createBackend({ host, port: 8000, databasePath: ':memory:', workspaceStore: null, authProvider: { configured: true }, ai: { async chat() { throw new Error('must not infer'); } }, speech: { close() {} } });
      try {
        await backend.handle({ url: '/api/preview/agents/run', method: 'POST', socket: { remoteAddress: remote }, headers: { host: host + ':8000', 'x-morphx-preview': 'app' } }, { writeHead(value) { status = value; }, end() {} });
        assert.equal(status, 403);
      } finally { backend.close(); }
    }
  } finally {
    if (originalOrigin === undefined) delete process.env.MORPHX_PUBLIC_ORIGIN; else process.env.MORPHX_PUBLIC_ORIGIN = originalOrigin;
  }
});
