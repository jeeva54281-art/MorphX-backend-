import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { langsmithFetch } from './langsmith-transport.mjs';
import { LangSmithThreadStore } from './langsmith-store.mjs';

export const LANGSMITH_ROLES = Object.freeze({
  'orch-ceo-founders': 'MORPHX_LANGSMITH_CEO_AGENT_ID',
  'orch-sales-business': 'MORPHX_LANGSMITH_SALES_AGENT_ID',
  'orch-real-estate': 'MORPHX_LANGSMITH_ESTATE_AGENT_ID',
  'orch-legal-consultants': 'MORPHX_LANGSMITH_LEGAL_AGENT_ID',
  'orch-clinics-wellness': 'MORPHX_LANGSMITH_WELLNESS_AGENT_ID'
});
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });
const hash = value => createHash('sha256').update(value).digest('hex');
export function finalText(snapshot) {
  const values = snapshot?.values || snapshot;
  const messages = values?.messages;
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (['human', 'user'].includes(message?.type || message?.role)) return ''; 
    if (!['ai', 'assistant'].includes(message?.type || message?.role) || message.tool_calls?.length || message.additional_kwargs?.tool_calls?.length) continue;
    const content = message.content;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
    if (text.trim()) return text.trim().slice(0, 16000);
  }
  return '';
}
function interrupted(snapshot) {
  const values = snapshot?.values || snapshot;
  return Boolean(snapshot?.has_interrupts || snapshot?.status === 'interrupted' || snapshot?.interrupts?.length || values?.__interrupt__?.length || snapshot?.tasks?.some(task => task?.interrupts?.length));
}
export class LangSmithFleet {
  constructor({ env = process.env, mapping, key = env.LANGSMITH_API_KEY, fetchImpl = langsmithFetch, store, storePath,
    pollMs = 1000, timeoutMs = 115000, sleep = delay, now = Date.now } = {}) {
    this.key = key;
    this.mapping = mapping || Object.fromEntries(Object.entries(LANGSMITH_ROLES).map(([id, name]) => [id, env[name]]));
    if (!key || Object.keys(LANGSMITH_ROLES).some(id => !uuid.test(this.mapping[id] || ''))) throw new Error('Configure the LangSmith server key and all five agent IDs in .env.');
    this.fetch = fetchImpl;
    this.store = store || new LangSmithThreadStore(storePath ?? fileURLToPath(new URL('../.data/langsmith-threads.sqlite', import.meta.url)));
    this.pollMs = pollMs; this.timeoutMs = timeoutMs; this.sleep = sleep; this.now = now;
    this.locks = new Set(); this.cachedStatus = null;
    this.ownerId = env.MORPHX_LANGSMITH_OWNER_USER_ID || '';
    this.workspaceId = uuid.test(env.MORPHX_LANGSMITH_WORKSPACE_ID || '') ? env.MORPHX_LANGSMITH_WORKSPACE_ID : '';
  }
  has(id) { return Object.hasOwn(LANGSMITH_ROLES, id); }
  close() { this.store.close(); }
  async call(path, method = 'GET', data, signal) {
    const timeout = AbortSignal.timeout(25000);
    let response;
    try {
      response = await this.fetch('https://api.smith.langchain.com/v1/fleet' + path, {
        method, headers: { 'X-Api-Key': this.key, 'X-Auth-Scheme': 'langsmith-api-key', ...(data ? { 'Content-Type': 'application/json' } : {}) },
        body: data ? JSON.stringify(data) : undefined, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
    } catch { signal?.throwIfAborted(); throw fail(503, 'Cannot reach LangSmith. Check the laptop connection and try again.'); }
    if (!response.ok) {
      const message = response.status === 401 ? 'The LangSmith key is no longer valid. Update it in the private .env file.'
        : response.status === 403 ? 'This LangSmith key cannot run the selected private orchestrator.'
        : response.status === 429 ? 'LangSmith is busy or has reached its usage limit. Try again shortly.'
        : response.status === 409 ? 'This orchestrator already has a run in progress. Wait for it to finish.'
        : 'LangSmith could not complete this request. Check the agent in LangSmith and try again.';
      throw Object.assign(fail([401,403,429,409].includes(response.status) ? response.status : 502, message), { upstreamStatus: response.status, operation: method + ' ' + path.replace(/[a-f0-9-]{36}/g, '[id]') });
    }
    try { return await response.json(); } catch { throw fail(502, 'LangSmith returned an unreadable response.'); }
  }
  async status() {
    if (this.cachedStatus && this.now() - this.cachedStatus.at < 30000) return this.cachedStatus.value;
    let value;
    try {
      const body = await this.call('/agents?page_size=100');
      const agents = Array.isArray(body) ? body : body.items || [];
      const count = Object.values(this.mapping).filter(id => agents.some(a => a.id === id && a.is_owner === true)).length;
      value = { provider: 'langsmith', configured: true, connected: true, ready: count === 5, mapped: count };
    } catch { value = { provider: 'langsmith', configured: true, connected: false, ready: false, mapped: 0 }; }
    this.cachedStatus = { at: this.now(), value };return value;
  }
  review(record, remoteId) {
    const prefix = this.workspaceId ? '/o/' + this.workspaceId : '';
    return 'https://smith.langchain.com' + prefix + '/agents/chat?agentId=' + remoteId + '&threadId=' + record.threadId;
  }
  approvalRequired(record, remoteId) {
    const reviewUrl = this.review(record, remoteId);
    return {
      ok: false,
      summary: 'The agent paused for a review in LangSmith.\n\n[Open the pending action in LangSmith](' + reviewUrl + ')\n\nApprove or reject the pending step there. Once it is resolved, return here and send your message again. No action has been approved by MorphX.',
      data: { provider: 'langsmith', needsApproval: true, reviewUrl }
    };
  }
  async run(agentId, text, { scope, preview = false, signal } = {}) {
    signal?.throwIfAborted();
    const call = (path, method, body) => this.call(path, method, body, signal);
    if (!this.has(agentId)) throw fail(400, 'Unknown orchestrator.');
    if (typeof scope !== 'string' || !/^(?:preview:[a-f\d-]{36}|account:[a-f\d-]{36}|local:[a-f\d]{64})$/i.test(scope)) throw fail(400, 'Reload this preview to start a private orchestrator conversation.');
    const lock = hash(scope + ':' + agentId);
    if (this.locks.has(lock)) throw fail(429, 'This orchestrator is already working. Please wait.');
    this.locks.add(lock);
    const remoteId = this.mapping[agentId], promptHash = hash(text);
    try {
      let record = this.store.get(scope, agentId);
      if (!record || record.remoteId !== remoteId) {
        const created = await call('/threads', 'POST', { agent_id: remoteId, options: { test_run: preview, skip_memory_write_protection: false } });
        const threadId = created.thread_id || created.id;
        if (!uuid.test(threadId || '')) throw fail(502, 'LangSmith did not create a valid conversation.');
        record = { threadId, remoteId, runId: null };this.store.set(scope, agentId, record);
      }
      if (record.uncertain) throw fail(409, 'The previous request could not be confirmed. Review this conversation in LangSmith before retrying.');
      if (record.blocked) {
        const state = await call('/threads/' + record.threadId);
        if (interrupted(state) || state.next?.length) return this.approvalRequired(record, remoteId);
        record.blocked = false;record.runId = null;this.store.set(scope, agentId, record);
      }
      if (record.runId && record.promptHash !== promptHash) throw fail(409, 'The previous request is still running. Submit the same message to retrieve its result before starting a new one.');
      if (!record.runId) {
        // Persist before dispatch. An ambiguous POST is never silently retried.
        record = { ...record, promptHash, uncertain: true };this.store.set(scope, agentId, record);
        let run;
        try {
          run = await call('/threads/' + record.threadId + '/runs', 'POST', {
            assistant_id: remoteId, input: { messages: [{ role: 'user', content: text }] }, multitask_strategy: 'reject'
          });
        } catch (error) {
          if ([400,401,403,404,409,422,429].includes(error.upstreamStatus)) this.store.set(scope, agentId, { ...record, uncertain: false });
          throw error;
        }
        const runId = run.run_id || run.id;
        if (!uuid.test(runId || '')) throw fail(502, 'LangSmith did not return a valid run. Review the conversation before retrying.');
        record = { ...record, runId, uncertain: false };this.store.set(scope, agentId, record);
      }
      const deadline = this.now() + this.timeoutMs;
      while (this.now() < deadline) {
        const run = await call('/threads/' + record.threadId + '/runs/' + record.runId);
        if (['success','completed','interrupted','error','timeout','cancelled'].includes(run.status)) {
          if (['error','timeout','cancelled'].includes(run.status)) {
            this.store.set(scope, agentId, { ...record, runId: null });
            throw fail(502, 'The orchestrator could not finish this run. Check it in LangSmith and try again.');
          }
          const state = await call('/threads/' + record.threadId);
          if (run.status === 'interrupted' || interrupted(state)) {
            this.store.set(scope, agentId, { ...record, blocked: true });
            return this.approvalRequired(record, remoteId);
          }
          const reply = finalText(state);
          if (!reply) { this.store.set(scope, agentId, { ...record, runId: null }); throw fail(502, 'The orchestrator finished without a user-facing reply. Review the run in LangSmith.'); }
          this.store.set(scope, agentId, { ...record, runId: null });
          return { ok: true, summary: reply, data: { provider: 'langsmith' } };
        }
        await this.sleep(this.pollMs, undefined, { signal });
      }
      throw fail(504, 'The orchestrator is still working. Submit the same message again to retrieve its result; it will not start a duplicate run.');
    } finally { this.locks.delete(lock); }
  }
}
