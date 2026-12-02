import { scrapePage } from './scrape.mjs';
import { createFlightSearch } from './flight-search.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { Ollama } from './ollama.mjs';
import { SarvamChat, SarvamSpeech } from './sarvam.mjs';
import { runAgent } from './engine.mjs';
import { LangSmithFleet } from './langsmith.mjs';
import { readRuntimeConfig } from './runtime.mjs';
import { AgentJobs, startAgentWorker } from './agent-jobs.mjs';
import { validateWorkspaceEntries } from './workspace-entries.mjs';
import { createAuth } from './auth.mjs';
import { createMorphXEmail } from './morphx-email.mjs';
import { SupabaseWorkspaceStore } from './supabase-store.mjs';
import { createLocalSpeech, readAudio } from './speech.mjs';
import { readJsonObject as readJson, createRateLimiter, createSemaphore, clientAddress, logFailure } from './http-guards.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
const signInRequired = message => Object.assign(fail(401, message), { authCode: 'session_required' });
const digest = value => createHash('sha256').update(value).digest('hex');
const flightGate = createSemaphore(3);
const flightLimit = createRateLimiter({ limit: 20, windowMs: 3600000 });
const scrapeLimit = createRateLimiter({ limit: 30, windowMs: 3600000 });
const agentLimit = createRateLimiter({ limit: 60, windowMs: 3600000 });
const voiceLimit = createRateLimiter({ limit: 45, windowMs: 3600000 });
const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fields = ['agents', 'calendar', 'inbox', 'reminders', 'automations', 'drafts', 'conversations', 'activity'];
export function validateState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'A workspace object is required.');
  const state = Object.fromEntries(fields.map(key => [key, input[key] ?? (key === 'calendar' ? {} : [])]));
  if (JSON.stringify(state).length > 250000) throw fail(413, 'Workspace data is too large.');
  if (!state.calendar || typeof state.calendar !== 'object' || Array.isArray(state.calendar)) throw fail(400, 'Invalid calendar data.');
  for (const key of fields.filter(key => key !== 'calendar')) if (!Array.isArray(state[key])) throw fail(400, `Invalid ${key} data.`);
  validateWorkspaceEntries(state);
  if (state.agents.length > 40) throw fail(400, 'Up to 40 agents are supported.');
  const ids = new Set();
  state.agents = state.agents.map(agent => {
    if (!agent || !/^[a-z0-9-]{1,80}$/.test(agent.id) || ids.has(agent.id) || typeof agent.name !== 'string' || typeof agent.role !== 'string') throw fail(400, 'Invalid agent configuration.');
    ids.add(agent.id);
    const safe = {};
    for (const key of ['id', 'name', 'role', 'orb', 'personality', 'quote', 'description']) safe[key] = String(agent[key] || '').slice(0, key === 'personality' || key === 'description' ? 1200 : 280);
    for (const key of ['capabilities', 'tools', 'triggers', 'routeKeywords']) safe[key] = Array.isArray(agent[key]) ? agent[key].filter(value => typeof value === 'string').slice(0, 30).map(value => value.slice(0, 100)) : [];
    safe.permissions = Object.fromEntries(Object.entries(agent.permissions || {}).filter(([key, value]) => /^[a-z_]+$/.test(key) && typeof value === 'boolean'));
    safe.memory = Object.fromEntries(Object.entries(agent.memory || {}).filter(([key, value]) => !['__proto__', 'constructor', 'prototype'].includes(key) && typeof value === 'string').slice(0, 40).map(([key, value]) => [key.slice(0, 80), value.slice(0, 4000)]));
    safe.active = agent.active !== false;
    safe.custom = agent.custom === true;
    safe.history = (Array.isArray(agent.history) ? agent.history : []).slice(0, 20).filter(item => item && typeof item.tool === 'string' && typeof item.summary === 'string').map(item => ({ tool: item.tool.slice(0, 80), summary: item.summary.slice(0, 4000), at: Number(item.at) || 0 }));
    safe.lastActivity = Number(agent.lastActivity) || 0;
    safe.lastActivityText = String(agent.lastActivityText || '').slice(0, 100);
    return safe;
  });
  state.conversations = state.conversations.slice(-100);
  for (const item of state.conversations) if (!item || !['user', 'agent'].includes(item.role) || typeof item.text !== 'string' || item.text.length > 16000) throw fail(400, 'Invalid conversation data.');
  state.activity = state.activity.slice(0, 30);
  state.drafts = state.drafts.slice(-100);
  state.reminders = state.reminders.slice(-200);
  return state;
}

export function createBackend({ host, port, databasePath, ai, fleet, authProvider, emailDelivery, workspaceStore, speech, searchFlights } = {}) {
  try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const runtime = readRuntimeConfig();
  if (emailDelivery === undefined) emailDelivery = createMorphXEmail();
  const dataDir = runtime.dataDir ?? fileURLToPath(new URL('../.data/', import.meta.url));
  searchFlights ??= createFlightSearch();
  if (workspaceStore === undefined && process.env.MORPHX_STORAGE && !['sqlite', 'supabase'].includes(process.env.MORPHX_STORAGE)) throw new Error('MORPHX_STORAGE must be sqlite or supabase.');
  const cloud = workspaceStore === undefined ? (process.env.MORPHX_STORAGE === 'supabase' ? new SupabaseWorkspaceStore() : null) : workspaceStore;
  if (fleet === undefined) fleet = !ai && process.env.MORPHX_LANGSMITH_ENABLED === '1' ? new LangSmithFleet({ storePath: resolve(dataDir, 'langsmith-threads.sqlite') }) : null;
  if (!ai && process.env.MORPHX_AI_PROVIDER && !['ollama','sarvam'].includes(process.env.MORPHX_AI_PROVIDER)) throw new Error('MORPHX_AI_PROVIDER must be ollama or sarvam.');
  ai ||= process.env.MORPHX_AI_PROVIDER === 'sarvam' ? new SarvamChat() : new Ollama({ baseUrl: process.env.MORPHX_OLLAMA_BASE_URL, model: process.env.MORPHX_OLLAMA_MODEL });
  if (!speech && process.env.MORPHX_SPEECH_PROVIDER && !['local','sarvam'].includes(process.env.MORPHX_SPEECH_PROVIDER)) throw new Error('MORPHX_SPEECH_PROVIDER must be local or sarvam.');
  speech ||= process.env.MORPHX_SPEECH_PROVIDER === 'sarvam' ? new SarvamSpeech() : createLocalSpeech();
  const hosts = new Set([`${host}:${port}`]);
  if (host === '127.0.0.1') hosts.add(`localhost:${port}`);
  const publicOrigin = process.env.MORPHX_PUBLIC_ORIGIN;
  if (publicOrigin) {
    const parsed = new URL(publicOrigin);
    if (parsed.origin !== publicOrigin || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))) throw new Error('MORPHX_PUBLIC_ORIGIN must be an HTTPS origin, or localhost for development.');
    hosts.add(parsed.host);
  }
  const store = new Store(databasePath || resolve(dataDir, 'morphx.sqlite'));
  const originFor = request => publicOrigin || `http://${request.headers.host}`;
  const busy = new Set();
  let previewBusy = false;
  const localPreview = request => ['127.0.0.1', 'localhost', '::1'].includes(host) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) &&
    (!publicOrigin || ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(publicOrigin).hostname));
  const json = (response, status, data) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(JSON.stringify(data));
  };
  function session(request, response) {
    const token = /(?:^|;\s*)morphx_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1];
    if (token && store.exists(digest(token))) return digest(token);
    const next = randomBytes(32).toString('hex');
    const id = digest(next);
    store.create(id);
    const existing = response.getHeader?.('Set-Cookie');
    const cookie = `morphx_session=${next}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${originFor(request).startsWith('https:') ? '; Secure' : ''}`;
    response.setHeader('Set-Cookie', existing === undefined ? cookie : [...(Array.isArray(existing) ? existing : [existing]), cookie]);
    return id;
  }
  // The cloud schema currently references Supabase Auth user IDs. Keep MorphX email accounts on SQLite.
  const cloudEmailUnavailable = Boolean(cloud && emailDelivery);
  let auth;
  try { auth = createAuth({ store, provider: authProvider, json, readJson, workspaceSession: session, originFor, nativeSignIn: runtime.nativeSignIn, invitedEmails: runtime.invitedEmails, emailDelivery: cloudEmailUnavailable ? null : emailDelivery }); }
  catch (error) { store.close(); throw error; }
  if ((cloud || runtime.production || runtime.hostedVoice || runtime.nativeSignIn) && !auth.configured) { store.close(); throw new Error('Supabase database storage requires configured account authentication.'); }
  const jobs = runtime.agentJobs ? new AgentJobs(cloud.client) : null;
  function agentContext(account, id, agentId, allowLocal = false) {
    if (!fleet?.has(agentId)) return {};
    if (!allowLocal && (!account || !fleet.ownerId || account.id !== fleet.ownerId)) {
      throw fail(403, 'These private orchestrators are available in your desktop preview. Sign in as the configured owner to use them remotely.');
    }
    return { fleet, scope: account ? 'account:' + account.id : 'local:' + id };
  }
  const worker = jobs && startAgentWorker(jobs, async (job, signal) => {
    const context = agentContext({ id: job.user_id }, null, job.agent_id);
    const current = await cloud.read(job.user_id);
    signal.throwIfAborted();
    if (!current.state.agents) throw fail(409, 'Initialize the app first.');
    const state = structuredClone(current.state);
    const result = await runAgent(job.agent_id, job.prompt, state, ai, { ...context, signal });
    return { state, revision: current.revision, result };
  });
  function close() { speech.close(); fleet?.close(); store.close(); }

  let readiness;
  let checking;
  return {
    async ready() {
      if (!cloud) return true;
      if (readiness && readiness.until > Date.now()) return readiness.ready;
      checking ??= Promise.resolve().then(() => Promise.all([cloud.health(), jobs ? jobs.ready() : true])).then(
        ([storage, jobReady]) => Boolean(storage.ready && jobReady), () => false
      ).then(ready => {
        readiness = { ready, until: Date.now() + 5000 };
        checking = null;
        return ready;
      });
      return checking;
    },
    production: runtime.production,
    close: () => worker ? worker.close().finally(close) : close(),
    async handle(request, response) {
      const url = new URL(request.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) return false;
      request.id ??= randomUUID();
      response.setHeader?.('X-Request-Id', request.id);
      try {
        const callback = request.method === 'GET' && ['/api/auth/callback', '/api/auth/confirm'].includes(url.pathname);
        if (!hosts.has(request.headers.host) || (!callback && (request.headers['sec-fetch-site'] === 'cross-site' || (request.headers.origin && request.headers.origin !== originFor(request))))) throw fail(403, 'Use the app on this server to access its API.');
        if (url.pathname === '/api/health' && request.method === 'GET') {
          const [model, storage, orchestrators] = await Promise.all([ai.status(), cloud ? cloud.health() : { provider: 'sqlite', ready: true }, fleet ? fleet.status() : { provider: 'langsmith', configured: false, ready: false }]);
          json(response, 200, { apiVersion: 1, ai: model, storage, orchestrators }); return true;
        }
        if (url.pathname.startsWith('/api/preview/')) {
          if (!localPreview(request)) throw fail(403, 'Local AI preview is available on this laptop. Sign in to use AI from another device.');
          if (url.pathname !== '/api/preview/agents/run' || request.method !== 'POST') throw fail(404, 'Preview endpoint not found.');
          if (request.headers['x-morphx-preview'] !== 'app') throw fail(400, 'Open the sample app to use local preview AI.');
          const body = await readJson(request);
          if (!body || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 12000 || typeof body.agentId !== 'string') throw fail(400, 'Provide an agent and a message of up to 12000 characters.');
          const state = validateState(body.state);
          if (previewBusy) throw fail(429, 'Local preview AI is already working. Please wait.');
          previewBusy = true;
          try {
            // Run only the sample state supplied by this page. No cookies,
            // account lookup, account database writes or Supabase access belong here.
            const remote = fleet?.has(body.agentId) === true;
            if (remote && (typeof body.previewSession !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(body.previewSession))) throw fail(400, 'Reload this preview to connect your private orchestrators.');
            const task = await runAgent(body.agentId, body.text.trim(), state, ai, remote ? { fleet, scope: 'preview:' + body.previewSession, preview: true } : {});
            json(response, 200, { ...task, state, preview: true });
          } finally { previewBusy = false; }
          return true;
        }
        if (await auth.handle(request, response, url)) return true;
        const hostedVoice = url.pathname.startsWith('/api/account/voice/');
        if (hostedVoice || url.pathname.startsWith('/api/voice/')) {
          const path = hostedVoice ? url.pathname.slice('/api/account/voice'.length) : url.pathname.slice('/api/voice'.length);
          const account = hostedVoice ? auth.user(request) : null;
          if (hostedVoice) {
            if (!runtime.hostedVoice) throw fail(404, 'Voice endpoint not found.');
            if (!account) throw signInRequired('Sign in to use account voice input.');
          } else if (!localPreview(request)) {
            throw fail(403, 'Local voice input is available on the laptop preview.');
          }
          if (path === '/status' && request.method === 'GET') {
            if (!hostedVoice) speech.warm?.();
            json(response, 200, speech.status()); return true;
          }
          if (path === '/transcribe' && request.method === 'POST') {
            if (hostedVoice) voiceLimit(account.id);
            else if (auth.configured && !auth.user(request) && request.headers['x-morphx-preview'] !== 'app') throw fail(401, 'Sign in to use account voice input.');
            const audio = await readAudio(request);
            const abort = new AbortController();
            const cancel = () => { if (!response.writableEnded) abort.abort(); };
            response.on('close', cancel);
            try { json(response, 200, await speech.transcribe(audio, request.headers['x-morphx-speech-language'], { signal: abort.signal, contentType: request.headers['content-type'] })); }
            finally { response.removeListener('close', cancel); }
            return true;
          }
          throw fail(404, 'Voice endpoint not found.');
        }
        if (url.pathname === '/api/flights/search') {
          if (!runtime.flights) throw fail(404, 'Flight search is unavailable.');
          if (request.method !== 'POST') {
            response.setHeader('Allow', 'POST');
            throw fail(405, 'Use POST to search for flights.');
          }
          const localSearch = localPreview(request) && (!auth.configured || request.headers['x-morphx-preview'] === 'app');
          if (!localSearch && !auth.user(request)) throw signInRequired('Sign in to MorphX to search for flights.');
          flightLimit(auth.user(request)?.id ?? clientAddress(request));
          const body = await readJson(request);
          if (response.destroyed) return true;
          const abort = new AbortController();
          const cancel = () => { if (!response.writableEnded) abort.abort(); };
          response.on('close', cancel);
          try {
            const result = await flightGate.run(() => searchFlights(body, { signal: abort.signal }));
            if (!abort.signal.aborted) json(response, 200, result);
          } catch (error) {
            if (!abort.signal.aborted) throw error;
          } finally { response.removeListener('close', cancel); }
          return true;
        }
        const account = auth.user(request);
        if (auth.configured && !account) throw signInRequired('Sign in to MorphX to access this workspace.');
        if (url.pathname === '/api/scrape') {
          if (!runtime.scrape) throw fail(404, 'PageSift is unavailable.');
          if (request.method !== 'POST') {
            response.setHeader('Allow', 'POST');
            throw fail(405, 'Use POST to scrape a page.');
          }
          if (!account && !localPreview(request)) throw fail(403, 'Sign in or use the local MorphX server to scrape pages.');
          scrapeLimit(account?.id ?? clientAddress(request));
          const body = await readJson(request);
          json(response, 200, await scrapePage(body?.url));
          return true;
        }
        if (jobs && url.pathname.startsWith('/api/agents/jobs/')) {
          const jobId = url.pathname.slice('/api/agents/jobs/'.length);
          if (!jobIdPattern.test(jobId)) throw fail(404, 'Agent job not found.');
          if (request.method === 'GET') json(response, 200, await jobs.status(account.id, jobId));
          else if (request.method === 'DELETE') json(response, 200, await jobs.cancel(account.id, jobId));
          else {
            response.setHeader('Allow', 'GET, DELETE');
            throw fail(405, 'Use GET or DELETE for an agent job.');
          }
          return true;
        }
        const id = account ? account.workspace : session(request, response);
        const current = cloud ? await cloud.read(account.id) : store.read(id);
        if (url.pathname === '/api/state' && request.method === 'GET') json(response, 200, current);
        else if (url.pathname === '/api/bootstrap' && request.method === 'POST') {
          const body = await readJson(request);
          if (cloud && current.revision === 0) {
            // Carry this account's claimed local workspace over once. A returning
            // cloud account always keeps its existing Supabase state.
            const local = store.read(id);
            const seed = validateState(local.revision > 0 && local.state.agents ? local.state : body.state);
            json(response, 200, { ...await cloud.write(account.id, seed, 0, null, true), ...(jobs ? { agentJobs: true } : {}) });
          } else {
            const workspace = current.revision === 0 ? store.write(id, validateState(body.state), 0) : current;
            json(response, 200, jobs ? { ...workspace, agentJobs: true } : workspace);
          }
        } else if (url.pathname === '/api/state' && request.method === 'PUT') {
          if (busy.has(id)) throw fail(409, 'An agent is working. Wait for it to finish.');
          const body = await readJson(request);
          if (!Number.isSafeInteger(body.revision)) throw fail(400, 'A workspace revision is required.');
          const next = validateState(body.state);
          json(response, 200, cloud ? await cloud.write(account.id, next, body.revision) : store.write(id, next, body.revision));
        } else if (url.pathname === '/api/agents/run' && request.method === 'POST') {
          const body = await readJson(request);
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 12000 || typeof body.agentId !== 'string') throw fail(400, 'Provide an agent and a message of up to 12000 characters.');
          agentLimit(account?.id ?? id);
          if (jobs) {
            const key = request.headers['idempotency-key'];
            if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw fail(400, 'Provide a valid Idempotency-Key.');
            if (!/^[a-z0-9-]{1,80}$/.test(body.agentId)) throw fail(400, 'Provide a valid agent.');
            agentContext(account, id, body.agentId, localPreview(request));
            const job = await jobs.enqueue(account.id, key, body.agentId, body.text.trim());
            response.setHeader('Location', '/api/agents/jobs/' + job.id);
            json(response, 202, { job });
            return true;
          }
          if (busy.has(id)) throw fail(429, 'An agent is already working. Please wait.');
          if (!current.state.agents) throw fail(409, 'Initialize the app first.');
          busy.add(id);
          const client = new AbortController();
          const cancel = () => { if (!response.writableEnded) client.abort(); };
          response.on?.('close', cancel);
          const signal = runtime.production
            ? AbortSignal.any([client.signal, AbortSignal.timeout(140000)])
            : undefined;
          try {
            const state = structuredClone(current.state);
            const context = agentContext(account, id, body.agentId, localPreview(request));
            const task = await runAgent(body.agentId, body.text.trim(), state, ai, { ...context, signal });
            const saved = cloud ? await cloud.write(account.id, state, current.revision, task.execution) : store.write(id, state, current.revision, task.execution);
            json(response, 200, { ...task, ...saved });
          } catch (error) {
            if (signal?.aborted && !client.signal.aborted) throw fail(504, 'The agent exceeded its time limit.');
            throw error;
          } finally {
            response.removeListener?.('close', cancel);
            busy.delete(id);
          }
        } else json(response, 404, { error: 'API endpoint not found.' });
      } catch (error) {
        if (response.destroyed) return true;
        if (error.status === 429 && Number.isSafeInteger(error.retryAfter)) response.setHeader('Retry-After', String(error.retryAfter));
        logFailure(request, url.pathname, error, { redact: runtime.production });
        json(response, error.status || 500, {
          error: error.status ? error.message : 'The backend could not complete this request.',
          ...(error.authCode ? { code: error.authCode } : {})
        });
      }
      return true;
    }
  };
}
