import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackend } from './api.mjs';
import { Store } from './store.mjs';
import { SupabaseAuth } from './auth-provider.mjs';
import { createMorphXEmail } from './morphx-email.mjs';

const alice = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'alice@example.test', name: 'Alice' };
const bob = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'bob@example.test', name: 'Bob' };
const seed = () => ({ agents: [{ id: 'morph', name: 'MORPH', role: 'AI Orchestrator', tools: [], permissions: {}, memory: {}, active: true }], conversations: [], drafts: [], calendar: {}, inbox: [], reminders: [], automations: [], activity: [] });

async function fixture(t, configured = true, workspaceStore = null, databasePath = ':memory:', emailEnabled = configured && !workspaceStore) {
  if (!process.loadEnvFile.mock) t.mock.method(process, 'loadEnvFile', () => {});
  const calls = [];
  const provider = {
    configured,
    async oauth(type, redirectTo, storage) {
      calls.push({ type, redirectTo });
      await storage.setItem('morphx-auth-code-verifier', 'test-verifier');
      return `https://auth.example.test/authorize?provider=${type}`;
    },
    async exchange(code, storage) {
      if (code !== 'valid-code' || await storage.getItem('morphx-auth-code-verifier') !== 'test-verifier') throw Object.assign(new Error('Invalid callback.'), { status: 401 });
      return alice;
    }
  };
  const mailer = { secret: 'ab'.repeat(32), async send(email, code) { calls.push({ email, code }); } };
  let backend;
  const server = createServer((request, response) => backend.handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  backend = createBackend({ host: '127.0.0.1', port, databasePath, authProvider: provider, emailDelivery: emailEnabled ? mailer : null, workspaceStore, ai: { status: async () => ({ ready: true }), chat: async () => 'Verified workspace reply.' } });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  const root = `http://127.0.0.1:${port}`;
  return {
    calls,
    provider,
    mailer,
    latestCode: () => calls.findLast(call => call.code)?.code || '000000',
    client() {
      const jar = new Map();
      return async (path, method = 'GET', data, headers = {}) => {
        const response = await fetch(root + path, { method, redirect: 'manual', headers: { Cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; '), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined });
        const cookies = response.headers.getSetCookie();
        for (const cookie of cookies) { const [key, value] = cookie.split(';')[0].split('='); if (value) jar.set(key, value); else jar.delete(key); }
        const body = response.status === 303 ? null : await response.json();
        return { status: response.status, body, cookies, location: response.headers.get('location'), retryAfter: response.headers.get('retry-after') };
      };
    }
  };
}

async function signInSocial(app, client, account) {
  app.provider.exchange = async () => account;
  assert.equal((await client('/api/auth/oauth', 'POST', { provider: 'google' })).status, 200);
  assert.equal((await client('/api/auth/callback?code=valid-code')).location, '/index.html');
}

test('invite-only access gates email delivery and Google and Apple sessions', async t => {
  const key = 'MORPHX_INVITED_EMAILS';
  const prior = process.env[key];
  process.env[key] = alice.email.toUpperCase();
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
  const app = await fixture(t);
  const client = app.client();
  assert.equal((await client('/api/auth/session')).body.inviteOnly, true);
  assert.equal((await client('/api/auth/email', 'POST', { email: bob.email })).status, 403);
  assert.equal(app.calls.length, 0);
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email })).status, 200);
  const other = app.client();
  assert.equal((await other('/api/auth/email', 'POST', { email: alice.email })).status, 429);
  assert.equal(app.calls.length, 1);
  assert.equal((await client('/api/auth/verify', 'POST', { token: app.latestCode() })).body.user.email, alice.email);

  const exchange = app.provider.exchange;
  for (const provider of ['google', 'apple']) {
    const denied = app.client();
    app.provider.exchange = async (...args) => { await exchange(...args); return bob; };
    assert.equal((await denied('/api/auth/oauth', 'POST', { provider, returnTo: '/iphone-preview.html' })).status, 200);
    assert.equal((await denied('/api/auth/callback?code=valid-code')).location, '/iphone-preview.html?auth_error=account_not_invited');
    assert.equal((await denied('/api/state')).status, 401);

    const invited = app.client();
    app.provider.exchange = exchange;
    assert.equal((await invited('/api/auth/oauth', 'POST', { provider })).status, 200);
    assert.equal((await invited('/api/auth/callback?code=valid-code')).location, '/index.html');
    assert.equal((await invited('/api/auth/session')).body.user.id, alice.id);
  }
});

test('email sign-in verifies identity, rotates a protected session and survives reload until logout', async t => {
  const app = await fixture(t, false, null, ':memory:', true);
  const client = app.client();
  assert.equal((await client('/api/auth/session')).body.socialConfigured, false);
  assert.equal((await client('/api/state')).status, 401);
  assert.equal((await client('/api/state?preview=app')).status, 401);
  assert.equal((await client('/api/auth/session')).body.user, null);
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' })).status, 200);
  assert.equal(app.calls[0].email, alice.email);
  assert.equal((await client('/api/auth/verify', 'POST', { token: '000000' })).status, 401);
  const result = await client('/api/auth/verify', 'POST', { token: app.latestCode() });
  assert.equal(result.body.user.email, alice.email);
  assert.ok(result.cookies.some(cookie => cookie.startsWith('morphx_auth=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Lax')));
  assert.ok(!JSON.stringify(result.body).includes('access_token'));
  await client('/api/bootstrap', 'POST', { state: seed() });
  assert.equal((await client('/api/agents/run', 'POST', { agentId: 'morph', text: 'Hello' })).body.reply, 'Verified workspace reply.');
  assert.equal((await client('/api/auth/session')).body.user.email, alice.email);
  assert.equal((await client('/api/state')).body.state.conversations.length, 2);
  assert.equal((await client('/api/auth/verify', 'POST', { token: app.latestCode() })).status, 401);
  await client('/api/auth/logout', 'POST', {});
  assert.equal((await client('/api/state')).status, 401);
  assert.equal((await client('/api/auth/session')).body.user, null);
});

test('Google and Apple callbacks require a matching browser flow and reject replays or open redirects', async t => {
  const app = await fixture(t);
  for (const provider of ['google', 'apple']) {
    const client = app.client();
    const stranger = app.client();
    const start = await client('/api/auth/oauth', 'POST', { provider, returnTo: provider === 'google' ? '/iphone-preview.html' : 'https://evil.example' });
    assert.equal(start.status, 200);
    assert.equal(app.calls.at(-1).type, provider);
    assert.ok(app.calls.at(-1).redirectTo.endsWith('/api/auth/callback'));
    const stolen = await stranger('/api/auth/callback?code=valid-code', 'GET', undefined, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(stolen.status, 303);
    assert.ok(stolen.location.includes('auth_error='));
    assert.equal((await stranger('/api/state')).status, 401);
    const callback = await client('/api/auth/callback?code=valid-code', 'GET', undefined, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(callback.location, provider === 'google' ? '/iphone-preview.html?preview=account' : '/index.html');
    assert.equal((await client('/api/auth/session')).body.user.id, alice.id);
    assert.ok((await client('/api/auth/callback?code=valid-code')).location.includes('auth_error='));
  }
});

test('accounts share their own workspace across sessions and remain isolated from other accounts', async t => {
  const app = await fixture(t);
  const owner = app.client();
  const sameAccount = app.client();
  const other = app.client();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [client, email] of [[owner, alice.email], [sameAccount, alice.email], [other, bob.email]]) {
    now += 61000;
    await client('/api/auth/email', 'POST', { email, mode: 'signup' });
    await client('/api/auth/verify', 'POST', { token: app.latestCode() });
  }
  await owner('/api/bootstrap', 'POST', { state: seed() });
  await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Private plan' });
  assert.equal((await sameAccount('/api/state')).body.state.conversations[0].text, 'Private plan');
  assert.deepEqual((await other('/api/state')).body.state, {});
});

test('email codes require the initiating cookie and cannot be redeemed through a provider callback', async t => {
  const app = await fixture(t);
  const client = app.client();
  const start = await client('/api/auth/email', 'POST', { email: alice.email, returnTo: '/iphone-preview.html' });
  const code = app.calls.at(-1).code;
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(start.body).includes(code));
  const other = app.client();
  assert.equal((await other('/api/auth/verify', 'POST', { token: code })).status, 401);
  assert.equal((await client('/api/auth/confirm?token_hash=unused')).location, '/iphone-preview.html?auth_error=email_code_required');
  assert.equal((await client('/api/auth/verify', 'POST', { token: code })).body.user.email, alice.email);
  assert.equal((await client('/api/auth/verify', 'POST', { token: code })).status, 401);
});

test('invalid email, callback cancellation, CSRF, resend throttling and OTP guessing are rejected', async t => {
  const app = await fixture(t);
  const client = app.client();
  assert.equal((await client('/api/auth/email', 'POST', { email: 'not-an-email', mode: 'signin' })).status, 400);
  assert.equal((await client('/api/auth/oauth', 'POST', { provider: 'unsupported' })).status, 400);
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' }, { Origin: 'https://evil.example' })).status, 403);
  await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' });
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' })).status, 429);
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await client('/api/auth/verify', 'POST', { token: '000000' })).status, 401);
  assert.equal((await client('/api/auth/verify', 'POST', { token: '000000' })).status, 429);
  await client('/api/auth/oauth', 'POST', { provider: 'google' });
  const cancelled = await client('/api/auth/callback?error=access_denied');
  assert.ok(cancelled.location.includes('auth_error='));
  assert.equal((await client('/api/auth/session')).body.user, null);
});

test('a failed email send starts no cooldown and cannot leave a usable verification flow', async t => {
  const app = await fixture(t);
  const send = app.mailer.send;
  let failNext = true;
  app.mailer.send = async (...args) => {
    await send(...args);
    if (failNext) { failNext = false; throw Object.assign(new Error('Email delivery is unavailable.'), { status: 503 }); }
  };
  const client = app.client();
  const failed = await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' });
  assert.equal(failed.status, 503);
  assert.ok(!failed.cookies.some(value => value.startsWith('morphx_auth_flow=')));
  assert.equal((await client('/api/auth/verify', 'POST', { token: app.latestCode() })).status, 401);
  const retried = await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signup' });
  assert.equal(retried.status, 200);
  assert.ok(retried.cookies.some(value => value.startsWith('morphx_auth_flow=')));
  assert.equal((await client('/api/auth/verify', 'POST', { token: app.latestCode() })).status, 200);
});

test('a failed resend preserves the previously delivered code', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const app = await fixture(t);
  const client = app.client();
  await client('/api/auth/email', 'POST', { email: alice.email });
  const code = app.calls.at(-1).code;
  app.mailer.send = async () => { throw Object.assign(new Error('Delivery failed.'), { status: 503 }); };
  now += 61000;
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email })).status, 503);
  assert.equal((await client('/api/auth/verify', 'POST', { token: code })).body.user.email, alice.email);
});

test('callback failures return safe, actionable error categories to the iPhone preview', async t => {
  const app = await fixture(t);
  assert.equal((await app.client()('/api/auth/callback?code=valid-code')).location, '/index.html?auth_error=browser_session_missing');
  const expired = app.client();
  await expired('/api/auth/oauth', 'POST', { provider: 'google', returnTo: '/iphone-preview.html' });
  assert.equal((await expired('/api/auth/callback?error=access_denied&error_code=otp_expired&error_description=PRIVATE')).location, '/iphone-preview.html?auth_error=link_expired');
  const mismatch = app.client();
  await mismatch('/api/auth/oauth', 'POST', { provider: 'google', returnTo: '/iphone-preview.html' });
  app.provider.exchange = async () => { throw Object.assign(new Error('Private provider response'), { status: 400, reason: 'link_invalid' }); };
  assert.equal((await mismatch('/api/auth/callback?code=wrong')).location, '/iphone-preview.html?auth_error=link_invalid');
  assert.equal((await mismatch('/api/state')).status, 401);
});

test('the MorphX sender sends the code by email and hides delivery-provider errors', async () => {
  let accepted = true;
  const delivery = createMorphXEmail({
    key: 'test-key', from: 'code@example.test', secret: 'ab'.repeat(32),
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.resend.com/emails');
      const body = JSON.parse(request.body);
      assert.equal(body.from, 'MorphX <code@example.test>');
      assert.deepEqual(body.to, [alice.email]);
      assert.match(body.text, /654321/);
      return new Response('private provider details', { status: accepted ? 200 : 403 });
    }
  });
  await delivery.send(alice.email, '654321');
  accepted = false;
  await assert.rejects(delivery.send(alice.email, '654321'), error => error.status === 503 && !error.message.includes('private'));
});

test('opening a link twice cannot invalidate the first verification while it is in progress', async t => {
  const app = await fixture(t);
  let started, release;
  const began = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  app.provider.exchange = async () => { started(); await gate; return alice; };
  const client = app.client();
  await client('/api/auth/oauth', 'POST', { provider: 'google', returnTo: '/iphone-preview.html' });
  const first = client('/api/auth/callback?code=valid-code');
  await began;
  try {
    const repeated = await client('/api/auth/callback?code=valid-code');
    assert.equal(repeated.location, '/iphone-preview.html?auth_error=signin_pending');
    assert.ok(!repeated.cookies.some(value => value.startsWith('morphx_auth_flow=;')));
  } finally { release(); }
  assert.equal((await first).location, '/iphone-preview.html?preview=account');
  assert.equal((await client('/api/auth/session')).body.user.id, alice.id);
});

test('the Supabase SDK exchanges a social callback with the original stored PKCE verifier', async () => {
  const values = new Map(), requests = [];
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => { if (key.endsWith('-code-verifier')) values.set(key, value); }, removeItem: key => values.delete(key) };
  const access = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: alice.id, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
  const provider = new SupabaseAuth({ url: 'https://project.supabase.co', key: 'public-test-key', fetchImpl: async (url, options = {}) => {
    requests.push({ url: String(url), body: options.body && JSON.parse(options.body) });
    const body = String(url).includes('/user') ? { ...alice, email_confirmed_at: new Date().toISOString() } : String(url).includes('/token') ? { access_token: access, refresh_token: 'test-refresh', expires_in: 3600, token_type: 'bearer', user: alice } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  await provider.oauth('google', 'http://localhost:8000/api/auth/callback', storage);
  const verifier = values.get('morphx-auth-code-verifier');
  assert.ok(verifier);
  assert.equal((await provider.exchange('test-social-auth-code', storage)).id, alice.id);
  const exchange = requests.find(request => request.url.includes('grant_type=pkce'));
  assert.deepEqual(exchange.body, { auth_code: 'test-social-auth-code', code_verifier: JSON.parse(verifier) });
  assert.equal(values.has('morphx-auth-code-verifier'), false);
  assert.ok(requests.some(request => request.url.endsWith('/user')));
});

test('unconfigured authentication returns an honest setup error while preserving the local development API', async t => {
  const app = await fixture(t, false);
  const client = app.client();
  assert.equal((await client('/api/auth/session')).body.configured, false);
  assert.equal((await client('/api/auth/oauth', 'POST', { provider: 'google' })).status, 503);
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' })).status, 503);
  assert.equal((await client('/api/bootstrap', 'POST', { state: seed() })).status, 200);
});

test('existing anonymous data can be claimed once, and expired account sessions cannot access it', () => {
  const store = new Store(':memory:');
  try {
    store.create('anonymous');
    store.write('anonymous', { note: 'Existing local data' }, 0);
    assert.equal(store.login(alice, 'alice-token', 'anonymous', Date.now() + 60000).workspace, 'anonymous');
    const other = store.login(bob, 'bob-token', 'anonymous', Date.now() + 60000);
    assert.notEqual(other.workspace, 'anonymous');
    assert.deepEqual(store.read(other.workspace).state, {});
    store.login(alice, 'expired', null, Date.now() - 1);
    assert.equal(store.accountSession('expired'), null);
    store.saveFlow('old-flow', {}, Date.now() - 1);
    assert.equal(store.flow('old-flow'), null);
  } finally { store.close(); }
});

test('cloud API uses the signed-in owner, preserves returning workspaces and never falls back on failure', async t => {
  const data = new Map();
  const calls = [];
  let offline = false;
  const cloud = {
    health: async () => ({ provider: 'supabase', ready: !offline }),
    async read(owner) {
      if (offline) throw Object.assign(new Error('Supabase is temporarily unavailable.'), { status: 503 });
      return structuredClone(data.get(owner) || { state: {}, revision: 0 });
    },
    async write(owner, state, revision, execution, bootstrap) {
      calls.push({ owner, execution, bootstrap });
      const current = await this.read(owner);
      if (bootstrap && current.revision) return current;
      if (revision !== current.revision) throw Object.assign(new Error('This workspace changed.'), { status: 409 });
      const saved = { state: structuredClone(state), revision: revision + 1 };
      data.set(owner, saved);
      return saved;
    }
  };
  const app = await fixture(t, true, cloud);
  const owner = app.client(), returning = app.client(), other = app.client();
  assert.equal((await owner('/api/state')).status, 401);
  assert.deepEqual((await owner('/api/health')).body.storage, { provider: 'supabase', ready: true });
  for (const [client, email] of [[owner, alice.email], [returning, alice.email], [other, bob.email]]) {
    await signInSocial(app, client, email === alice.email ? alice : bob);
  }
  await owner('/api/bootstrap', 'POST', { state: seed(), userId: bob.id });
  assert.equal(calls.at(-1).owner, alice.id);
  assert.equal(calls.at(-1).bootstrap, true);
  const run = await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Save this in the cloud', userId: bob.id });
  assert.equal(run.status, 200);
  assert.equal(calls.at(-1).execution.reply, 'Verified workspace reply.');
  assert.equal(calls.at(-1).owner, alice.id);
  assert.ok(!JSON.stringify(run.body).includes('sb_secret_'));
  const restored = await returning('/api/bootstrap', 'POST', { state: { agents: 'invalid stale client cache' } });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.state.conversations.length, 2);
  assert.deepEqual((await other('/api/state')).body, { state: {}, revision: 0 });
  assert.equal((await owner('/api/state', 'PUT', { state: seed(), revision: 0 })).status, 409);
  offline = true;
  assert.equal((await owner('/api/state')).status, 503);
  assert.equal((await owner('/api/bootstrap', 'POST', { state: seed() })).status, 503);
  offline = false;
  assert.equal((await returning('/api/state')).body.state.conversations.length, 2);
});

test('cloud storage cannot start with unconfigured account authentication', t => {
  t.mock.method(process, 'loadEnvFile', () => {});
  assert.throws(() => createBackend({ host: '127.0.0.1', port: 8000, databasePath: ':memory:', authProvider: { configured: false }, workspaceStore: {} }), /requires configured account authentication/);
});

test('first cloud bootstrap migrates only the verified account’s existing local workspace', async t => {
  const root = fileURLToPath(new URL('../.data/', import.meta.url));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'cloud-import-test-'));
  const databasePath = resolve(directory, 'import.sqlite');
  const local = new Store(databasePath);
  const owned = local.login(alice, 'old-local-session', null, Date.now() + 60000);
  const original = seed();
  original.conversations.push({ role: 'user', text: 'Keep my local conversation' });
  local.write(owned.workspace, original, 0);
  local.close();
  const imported = new Map();
  const cloud = {
    async read(owner) { return imported.get(owner) || { state: {}, revision: 0 }; },
    async write(owner, state) { const result = { state, revision: 1 }; imported.set(owner, result); return result; }
  };
  const app = await fixture(t, true, cloud, databasePath);
  t.after(async () => {
    if (!resolve(directory).startsWith(resolve(root) + sep)) throw new Error('Test cleanup escaped its directory.');
    await rm(directory, { recursive: true, force: true });
  });
  for (const account of [alice, bob]) {
    const client = app.client();
    await signInSocial(app, client, account);
    const result = await client('/api/bootstrap', 'POST', { state: seed() });
    assert.equal(result.status, 200);
    assert.equal(result.body.state.conversations.length, account === alice ? 1 : 0);
  }
  assert.equal(imported.get(alice.id).state.conversations[0].text, 'Keep my local conversation');
  const preserved = new Store(databasePath);
  assert.equal(preserved.read(owned.workspace).state.conversations[0].text, 'Keep my local conversation');
  preserved.close();
});


test('sample AI ignores a signed-in account cookie and cannot read or overwrite that account workspace', async t => {
  const app = await fixture(t), owner = app.client(), visitor = app.client();
  await owner('/api/auth/email', 'POST', { email: alice.email, mode: 'signin' });
  await owner('/api/auth/verify', 'POST', { token: app.latestCode() });
  await owner('/api/bootstrap', 'POST', { state: seed() });
  await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Private account plan' });
  const before = (await owner('/api/state')).body;
  const result = await owner('/api/preview/agents/run', 'POST', { agentId: 'morph', text: 'Sample hello', state: seed() }, { 'X-MorphX-Preview': 'app' });
  assert.equal(result.status, 200); assert.deepEqual(result.cookies, []);
  assert.equal(result.body.state.conversations.length, 2);
  assert.ok(!JSON.stringify(result.body).includes('Private account plan'));
  assert.deepEqual((await owner('/api/state')).body, before);
  assert.equal((await visitor('/api/state', 'GET', undefined, { 'X-MorphX-Preview': 'app' })).status, 401);
});

test('signing out all devices revokes this account’s other MorphX sessions only', async t => {
  const app = await fixture(t);
  const devices = [app.client(), app.client()];
  const third = app.client();
  for (const device of devices) await signInSocial(app, device, alice);
  assert.equal((await third('/api/auth/logout-all', 'POST', {})).status, 401);
  await signInSocial(app, third, bob);
  assert.equal((await devices[0]('/api/auth/logout-all', 'POST', {})).status, 200);
  for (const device of devices) assert.equal((await device('/api/state')).status, 401);
  assert.equal((await third('/api/auth/session')).body.user.id, bob.id);
});

test('hosted voice requires a verified account and keeps the loopback route isolated', async t => {
  t.mock.method(process, 'loadEnvFile', () => {});
  const config = {
    MORPHX_PUBLIC_ORIGIN: 'https://morphx.example.test',
    MORPHX_HOSTED_VOICE: '1',
    MORPHX_SPEECH_PROVIDER: 'sarvam',
    SARVAM_API_KEY: 'test'
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const app = await fixture(t);
  const client = app.client();
  assert.equal((await client('/api/account/voice/status')).status, 401);
  assert.equal((await client('/api/account/voice/transcribe', 'POST', {}, { 'X-MorphX-Preview': 'app' })).status, 401);
  assert.equal((await client('/api/voice/status')).status, 403);
  await signInSocial(app, client, alice);
  const status = await client('/api/account/voice/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.engine, 'sarvam');
  assert.equal((await client('/api/account/voice/transcribe', 'POST', {})).status, 415);
});

test('the authenticated job API advertises durable mode, polls and cancels only the owner’s job', async t => {
  t.mock.method(process, 'loadEnvFile', () => {});
  const oldJobs = process.env.MORPHX_AGENT_JOBS;
  const oldStorage = process.env.MORPHX_STORAGE;
  Object.assign(process.env, { MORPHX_AGENT_JOBS: '1', MORPHX_STORAGE: 'supabase' });
  t.after(() => {
    if (oldJobs === undefined) delete process.env.MORPHX_AGENT_JOBS;
    else process.env.MORPHX_AGENT_JOBS = oldJobs;
    if (oldStorage === undefined) delete process.env.MORPHX_STORAGE;
    else process.env.MORPHX_STORAGE = oldStorage;
  });
  const jobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  let job;
  const workspaceStore = {
    async read() { return { state: seed(), revision: 1 }; },
    client: {
      async rpc(name, args) {
        if (name === 'morphx_claim_agent_job') return { data: null };
        if (name === 'morphx_enqueue_agent_job') {
          assert.equal(args.p_user, alice.id);
          assert.equal(args.p_key, 'first-agent-request');
          assert.equal(args.p_agent, 'morph');
          assert.equal(args.p_prompt, 'Plan');
          job = { id: jobId, status: 'queued' };
          return { data: job };
        }
        assert.equal(name, 'morphx_cancel_agent_job');
        assert.equal(args.p_job, jobId);
        if (args.p_user !== alice.id) return { data: null };
        job = { ...job, status: 'cancelled', cancel_requested_at: new Date().toISOString() };
        return { data: job };
      },
      from(table) {
        assert.equal(table, 'morphx_agent_jobs');
        const filters = {};
        return {
          select() { return this; },
          eq(key, value) { filters[key] = value; return this; },
          async maybeSingle() {
            return { data: filters.id === jobId && filters.user_id === alice.id ? job : null };
          }
        };
      }
    }
  };
  const app = await fixture(t, true, workspaceStore);
  const owner = app.client();
  const other = app.client();
  for (const [client, account] of [[owner, alice], [other, bob]]) {
    await signInSocial(app, client, account);
  }
  assert.equal((await owner('/api/bootstrap', 'POST', { state: seed() })).body.agentJobs, true);
  const start = await owner('/api/agents/run', 'POST', { agentId: 'morph', text: 'Plan' }, { 'Idempotency-Key': 'first-agent-request' });
  assert.equal(start.status, 202);
  assert.equal(start.location, '/api/agents/jobs/' + jobId);
  assert.equal((await owner(start.location)).body.status, 'queued');
  assert.equal((await other(start.location)).status, 404);
  assert.equal((await other(start.location, 'DELETE')).status, 404);
  assert.equal((await owner(start.location, 'DELETE')).body.status, 'cancelled');
});

test('the unified email action recovers the challenge after a refresh and supports changing the address', async t => {
  const app = await fixture(t);
  const owner = app.client();
  const other = app.client();
  const start = await owner('/api/auth/email', 'POST', { email: alice.email });
  assert.equal(start.status, 200);
  assert.equal(start.body.resendAfter, 60);
  const first = await owner('/api/auth/session');
  assert.equal(first.body.emailChallenge.email, alice.email);
  assert.ok(first.body.emailChallenge.resendAfter > 0);
  assert.equal((await other('/api/auth/session')).body.emailChallenge, undefined);
  const early = await owner('/api/auth/email', 'POST', { email: alice.email });
  assert.equal(early.status, 429);
  assert.equal(early.body.code, 'resend_cooldown');
  assert.ok(Number(early.retryAfter) > 0);
  assert.equal((await owner('/api/auth/email', 'POST', { email: bob.email })).status, 200);
  assert.equal((await owner('/api/auth/session')).body.emailChallenge.email, bob.email);
  const verified = await owner('/api/auth/verify', 'POST', { token: app.latestCode() });
  assert.equal(verified.body.user.email, bob.email);
  assert.equal((await owner('/api/auth/session')).body.emailChallenge, undefined);
});

test('an expired email code offers a new attempt without waiting for the original resend period', async t => {
  const app = await fixture(t);
  const client = app.client();
  await client('/api/auth/email', 'POST', { email: alice.email });
  const expiredAt = Date.now() + 601000;
  t.mock.method(Date, 'now', () => expiredAt);
  const expired = await client('/api/auth/verify', 'POST', { token: app.latestCode() });
  assert.equal(expired.body.code, 'code_unavailable');
  assert.equal((await client('/api/auth/session')).body.emailChallenge, undefined);
  assert.equal((await client('/api/auth/email', 'POST', { email: alice.email })).status, 200);
});

async function nativeOAuthFixture(t) {
  t.mock.method(process, 'loadEnvFile', () => {});
  for (const [name, value] of [
    ['MORPHX_NATIVE_SIGN_IN', '1'], ['MORPHX_PUBLIC_ORIGIN', 'https://morphx.example.test']
  ]) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => previous === undefined ? delete process.env[name] : process.env[name] = previous);
  }
  return fixture(t);
}

test('native OAuth establishes a separate session only after a correct, single-use handoff', async t => {
  const app = await nativeOAuthFixture(t);
  const browser = app.client();
  const device = app.client();
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const start = await browser('/api/auth/native/start?provider=google&challenge=' + challenge);
  assert.equal(start.status, 303);
  assert.equal(new URL(start.location).hostname, 'auth.example.test');
  const handoff = await browser('/api/auth/callback?code=valid-code');
  const target = new URL(handoff.location);
  const code = target.searchParams.get('code');
  assert.equal(target.protocol, 'com.morphx.app:');
  assert.equal(target.hostname, 'auth');
  assert.equal(target.pathname, '/callback');
  assert.match(code, /^[a-f0-9]{64}$/);
  assert.equal((await browser('/api/auth/session')).body.user, null);

  assert.equal((await device('/api/auth/native/exchange', 'POST', { code, verifier: 'x'.repeat(43) })).status, 401);
  const exchanged = await device('/api/auth/native/exchange', 'POST', { code, verifier });
  assert.equal(exchanged.body.user.id, alice.id);
  assert.ok(exchanged.cookies.some(cookie => cookie.startsWith('morphx_auth=') && cookie.includes('Secure') && cookie.includes('HttpOnly')));
  assert.equal((await device('/api/auth/native/exchange', 'POST', { code, verifier })).status, 401);
  assert.equal((await device('/api/auth/session')).body.user.id, alice.id);
  assert.equal((await browser('/api/auth/session')).body.user, null);
  await browser('/api/auth/native/start?provider=apple&challenge=' + challenge);
  const cancel = await browser('/api/auth/callback?error=access_denied');
  assert.equal(cancel.location, 'com.morphx.app://auth/callback?error=cancelled');
});


test('an iPhone OAuth handoff expires at the deadline and a fresh handoff can sign in', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const app = await nativeOAuthFixture(t);
  const browser = app.client();
  const device = app.client();
  const beginHandoff = async verifier => {
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    assert.equal((await browser('/api/auth/native/start?provider=apple&challenge=' + challenge)).status, 303);
    const callback = await browser('/api/auth/callback?code=valid-code');
    assert.equal(callback.status, 303);
    return new URL(callback.location).searchParams.get('code');
  };

  const verifier = 'v'.repeat(43);
  const code = await beginHandoff(verifier);
  assert.match(code, /^[a-f0-9]{64}$/);
  now += 120000;
  const expired = await device('/api/auth/native/exchange', 'POST', { code, verifier });
  assert.equal(expired.status, 401);
  assert.deepEqual(expired.cookies, []);
  assert.equal((await device('/api/auth/session')).body.user, null);

  const freshVerifier = 'w'.repeat(43);
  const freshCode = await beginHandoff(freshVerifier);
  const retried = await device('/api/auth/native/exchange', 'POST', { code: freshCode, verifier: freshVerifier });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.user.id, alice.id);
});
