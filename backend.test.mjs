import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackend } from './api.mjs';
import { Store } from './store.mjs';

const seed = () => ({ agents: [
  { id: 'morph', name: 'MORPH', role: 'AI Orchestrator', active: true, memory: {}, tools: ['inspect_roster'], permissions: { memory: true } },
  { id: 'echo', name: 'ECHO', role: 'Email Agent', active: true, memory: {}, tools: ['draft_email'], permissions: {} },
  { id: 'nova', name: 'NOVA', role: 'Daily Manager', active: false, memory: {}, tools: ['set_reminder'], permissions: {} }
], conversations: [], drafts: [], calendar: {}, inbox: [], reminders: [], automations: [], activity: [] });

async function fixture(t, ai = { status: async () => ({ ready: true }), chat: async messages => `AI: ${messages.at(-1).content}` }) {
  let backend;
  const server = createServer((request, response) => backend.handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  backend = createBackend({ host: '127.0.0.1', port, databasePath: ':memory:', ai, authProvider: { configured: false }, workspaceStore: null });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  const root = `http://127.0.0.1:${port}`;
  return { async client() {
    let cookie = '';
    return async (path, method = 'GET', data, extra = {}) => {
      const response = await fetch(root + path, {
        method, headers: { Cookie: cookie, ...(data ? { 'Content-Type': 'application/json' } : {}), ...extra },
        body: data ? JSON.stringify(data) : undefined
      });
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, body: await response.json() };
    };
  } };
}

test('real provider replies persist in a workspace, without duplicate turns or cross-device disclosure', async t => {
  const messages = [];
  const app = await fixture(t, { status: async () => ({ ready: true }), chat: async input => { messages.push(input); return `AI: ${input.at(-1).content}`; } });
  const owner = await app.client();
  const other = await app.client();
  const boot = await owner('/api/bootstrap', 'POST', { state: seed() });
  assert.equal(boot.status, 200);
  const first = await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Hello, I am testing persistence.' });
  assert.equal(first.body.reply, 'AI: Hello, I am testing persistence.');
  assert.equal(first.body.state.conversations.length, 2);
  const second = await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'What did I just say?' });
  assert.equal(second.body.state.conversations.length, 4);
  assert.ok(messages[1].some(item => item.content === 'Hello, I am testing persistence.'));
  assert.equal((await other('/api/state')).body.revision, 0);
  assert.deepEqual((await other('/api/state')).body.state, {});
  assert.equal((await owner('/api/state')).body.state.conversations.length, 4);
});

test('draft execution is saved and unavailable send/inbox actions never reach AI', async t => {
  let calls = 0;
  const app = await fixture(t, { status: async () => ({ ready: true }), chat: async () => { calls++; return 'Dear team, thanks for your help.'; } });
  const owner = await app.client();
  await owner('/api/bootstrap', 'POST', { state: seed() });
  const draft = await owner('/api/agents/run', 'POST', { agentId: 'echo', text: 'Draft an email thanking the team.' });
  assert.equal(draft.body.state.drafts.length, 1);
  assert.equal(draft.body.plan[0].tool, 'draft_email');
  const blocked = await owner('/api/agents/run', 'POST', { agentId: 'echo', text: 'Send an email to the team.' });
  assert.equal(blocked.body.ok, false);
  assert.equal(blocked.body.execution.status, 'blocked');
  await owner('/api/agents/run', 'POST', { agentId: 'echo', text: 'Triage my inbox.' });
  assert.equal(calls, 1);
});

test('paused agents, cross-origin requests and stale updates are rejected', async t => {
  const app = await fixture(t);
  const owner = await app.client();
  const boot = await owner('/api/bootstrap', 'POST', { state: seed() });
  assert.equal((await owner('/api/agents/run', 'POST', { agentId: 'nova', text: 'Hello' })).status, 409);
  assert.equal((await owner('/api/state', 'PUT', { state: seed(), revision: boot.body.revision }, { Origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await owner('/api/state', 'PUT', { state: seed(), revision: 0 })).status, 409);
  assert.equal((await owner('/api/agents/run', 'POST', { agentId: 'unknown', text: 'Hello' })).status, 404);
  assert.equal((await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'x'.repeat(12001) })).status, 400);
});

test('provider failures do not write a successful task or leave the workspace busy', async t => {
  let failNext = true;
  const app = await fixture(t, { status: async () => ({ ready: false }), chat: async () => {
    if (failNext) { failNext = false; throw Object.assign(new Error('Local AI is offline.'), { status: 503 }); }
    return 'Recovered';
  } });
  const owner = await app.client();
  await owner('/api/bootstrap', 'POST', { state: seed() });
  assert.equal((await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Hello' })).status, 503);
  assert.equal((await owner('/api/state')).body.state.conversations.length, 0);
  assert.equal((await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Hello again' })).body.reply, 'Recovered');
});

test('SQLite data survives reopening and stale writers cannot overwrite it', async t => {
  const root = fileURLToPath(new URL('../.data/', import.meta.url));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'backend-test-'));
  let reopened;
  t.after(async () => {
    reopened?.close();
    if (!resolve(directory).startsWith(resolve(root) + sep)) throw new Error('Test cleanup escaped its directory.');
    await rm(directory, { recursive: true, force: true });
  });
  const path = resolve(directory, 'test.sqlite');
  const first = new Store(path);
  first.create('owner');
  first.write('owner', seed(), 0);
  first.close();
  const second = new Store(path);
  reopened = second;
  assert.equal(second.read('owner').state.agents[0].name, 'MORPH');
  assert.throws(() => second.write('owner', {}, 0), /workspace changed/);
  assert.equal(second.read('owner').revision, 1);
});

test('scraper validates JSON input and excludes private destinations', async t => {
  const client = await (await fixture(t)).client();
  assert.equal((await client('/api/scrape')).status, 405);
  assert.equal((await client('/api/scrape', 'POST', {})).status, 400);
  const blocked = await client('/api/scrape', 'POST', { url: 'http://127.0.0.1/' });
  assert.equal(blocked.status, 422);
  assert.match(blocked.body.error, /publicly reachable/);
});
