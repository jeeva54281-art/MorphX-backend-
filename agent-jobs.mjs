import { fail } from './http-guards.mjs';

const jobFields = 'id,status,result,error_code,cancel_requested_at';
const jobMessages = {
  revision_conflict: 'The workspace changed while this agent was running. Reload the app and try again.',
  dispatch_uncertain: 'The worker could not confirm the outcome. Review the provider before starting a new run.',
  agent_failed: 'The agent could not complete this request.',
  agent_unavailable: 'This agent is unavailable.',
  deadline: 'The agent exceeded its time limit.'
};

function publicJob(row) {
  if (!row?.id) throw fail(404, 'Agent job not found.');
  return {
    id: row.id,
    status: row.status,
    cancelRequested: Boolean(row.cancel_requested_at),
    ...(row.status === 'completed' ? { result: row.result } : {}),
    ...(row.error_code ? { error: jobMessages[row.error_code] ?? jobMessages.agent_failed } : {})
  };
}

export class AgentJobs {
  constructor(client) { this.client = client; }

  async rpc(name, args) {
    const { data, error } = await this.client.rpc(name, args);
    if (error?.code === '23505') throw fail(409, 'An agent is already working or the request key was already used.');
    if (error?.code === 'P0002') throw fail(409, 'Initialize the app first.');
    if (error) throw fail(503, 'The agent job store is unavailable.');
    return data;
  }

  async ready() {
    const { error } = await this.client.from('morphx_agent_jobs').select('id').limit(0);
    return !error;
  }

  async enqueue(userId, key, agentId, text) {
    return publicJob(await this.rpc('morphx_enqueue_agent_job', {
      p_user: userId, p_key: key, p_agent: agentId, p_prompt: text
    }));
  }

  async status(userId, id) {
    const { data, error } = await this.client.from('morphx_agent_jobs')
      .select(jobFields).eq('user_id', userId).eq('id', id).maybeSingle();
    if (error) throw fail(503, 'The agent job store is unavailable.');
    return publicJob(data);
  }

  async cancel(userId, id) {
    return publicJob(await this.rpc('morphx_cancel_agent_job', { p_user: userId, p_job: id }));
  }

  async claim() {
    return this.rpc('morphx_claim_agent_job');
  }

  async cancelled(job) {
    const { data, error } = await this.client.from('morphx_agent_jobs').select('cancel_requested_at')
      .eq('id', job.id).eq('lease_token', job.lease_token).maybeSingle();
    return !error && (!data || Boolean(data.cancel_requested_at));
  }

  async finish(job, status, work, error) {
    return this.rpc('morphx_finish_agent_job', {
      p_job: job.id, p_lease: job.lease_token, p_status: status,
      p_revision: work?.revision ?? null, p_state: work?.state ?? null,
      p_execution: work?.result.execution ?? null, p_result: work?.result ?? null, p_error: error ?? null
    });
  }
}

export function startAgentWorker(store, execute, { intervalMs = 1000, timeoutMs = 140000 } = {}) {
  let timer;
  let running;
  const stop = new AbortController();
  let delay = intervalMs;

  async function processJob(job) {
    const cancel = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([stop.signal, cancel.signal, deadline]);
    let active = true;
    let watch;
    async function checkCancellation() {
      try { if (await store.cancelled(job)) cancel.abort(); }
      catch {}
      if (active && !signal.aborted) watch = setTimeout(checkCancellation, intervalMs);
    }
    watch = setTimeout(checkCancellation, intervalMs);
    let work;
    let status;
    let reason;
    try {
      if (job.cancel_requested_at || await store.cancelled(job)) cancel.abort();
      signal.throwIfAborted();
      work = await execute(job, signal);
      signal.throwIfAborted();
      status = 'completed';
    } catch (error) {
      status = stop.signal.aborted ? 'interrupted' : 'failed';
      reason = stop.signal.aborted ? 'dispatch_uncertain' : deadline.aborted ? 'deadline'
        : [401, 403, 404].includes(error.status) ? 'agent_unavailable' : 'agent_failed';
    } finally {
      active = false;
      clearTimeout(watch);
    }
    await store.finish(job, status, work, reason);
  }

  async function next() {
    try {
      delay = intervalMs;
      const job = await store.claim();
      if (job?.id) {
        if (!stop.signal.aborted) await processJob(job);
        delay = 0;
      }
    } catch {
      console.error(JSON.stringify({ event: 'agent.worker.error' }));
      delay = 15000;
    }
  }

  function schedule(ms) {
    timer = setTimeout(() => {
      running = next().finally(() => {
        if (!stop.signal.aborted) schedule(delay);
      });
    }, ms);
    timer.unref();
  }

  schedule(0);
  return {
    async close() {
      stop.abort();
      clearTimeout(timer);
      await running;
    }
  };
}
