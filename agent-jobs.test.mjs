import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { startAgentWorker } from './agent-jobs.mjs';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const execution = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', agentId: 'morph', text: 'Plan', reply: 'Plan 1', status: 'completed' };
const url = name => new URL('../supabase/migrations/' + name + '.sql', import.meta.url);

test('Postgres agent jobs are durable, deduplicated, fenced and committed with their workspace', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
  for (const name of ['202610170001_morphx_backend', '202611270001_agent_jobs']) {
    await db.exec(await readFile(url(name), 'utf8'));
  }
  await db.query('insert into auth.users values ($1), ($2)', [owner, other]);
  await db.query('insert into public.morphx_workspaces(user_id, revision) values ($1, 1), ($2, 1)', [owner, other]);

  const queryAs = (role, statement, args) => db.transaction(async tx => {
    await tx.exec('set local role ' + role);
    return (await tx.query(statement, args)).rows[0];
  });
  const rpc = (name, args = []) => queryAs('service_role',
    'select public.morphx_' + name + '(' + args.map((_, index) => '$' + (index + 1)).join(',') + ') as job', args
  ).then(row => row.job);
  const enqueue = (key, prompt = 'Plan') => rpc('enqueue_agent_job', [owner, key, 'morph', prompt]);
  const read = id => queryAs('service_role', 'select * from public.morphx_agent_jobs where id = $1', [id]);

  await assert.rejects(queryAs('authenticated', 'select * from public.morphx_agent_jobs'), { code: '42501' });
  await assert.rejects(queryAs('authenticated', 'select public.morphx_claim_agent_job()'), { code: '42501' });
  const queued = await enqueue('request-key-000001');
  assert.equal(queued.status, 'queued');
  assert.equal((await enqueue('request-key-000001')).id, queued.id);
  await assert.rejects(enqueue('request-key-000001', 'Different'), { code: '23505' });
  await assert.rejects(enqueue('request-key-000002'), { code: '23505' });
  assert.equal((await rpc('cancel_agent_job', [other, queued.id]))?.id, undefined);

  const claimed = await rpc('claim_agent_job');
  assert.equal(claimed.id, queued.id);
  assert.equal(claimed.status, 'running');
  assert.equal((await rpc('claim_agent_job'))?.id, undefined);
  const finish = lease => rpc('finish_agent_job', [
    claimed.id, lease, 'completed', 1, { reply: 'Plan 1' }, execution, { ok: true }, null
  ]);
  await finish('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.equal((await read(claimed.id)).status, 'running');
  await finish(claimed.lease_token);
  const completed = await read(claimed.id);
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.result, { ok: true, state: { reply: 'Plan 1' }, revision: 2 });
  assert.equal((await enqueue('request-key-000001')).status, 'completed');
  assert.equal((await db.query('select count(*)::int as count from public.morphx_executions')).rows[0].count, 1);

  const expired = await enqueue('request-key-000002');
  await rpc('claim_agent_job');
  await db.query("update public.morphx_agent_jobs set lease_until = now() - interval '1 second' where id = $1", [expired.id]);
  assert.equal((await rpc('claim_agent_job'))?.id, undefined);
  assert.equal((await read(expired.id)).status, 'interrupted');
  assert.equal((await enqueue('request-key-000002')).status, 'interrupted');

  const running = await enqueue('request-key-000003');
  const lease = await rpc('claim_agent_job');
  assert.ok((await rpc('cancel_agent_job', [owner, running.id])).cancel_requested_at);
  await rpc('finish_agent_job', [running.id, lease.lease_token, 'completed', 2, {}, null, {}, null]);
  assert.equal((await read(running.id)).status, 'cancelled');
  assert.equal((await db.query('select revision::int from public.morphx_workspaces where user_id = $1', [owner])).rows[0].revision, 2);

  const stale = await enqueue('request-key-000004');
  const staleLease = await rpc('claim_agent_job');
  await rpc('finish_agent_job', [stale.id, staleLease.lease_token, 'completed', 1, {}, null, {}, null]);
  assert.equal((await read(stale.id)).error_code, 'revision_conflict');
});

test('job worker executes a claimed job once and records the result', async t => {
  const job = { id: 'job-id' };
  const completion = Promise.withResolvers();
  let claimed = false;
  let calls = 0;
  const store = {
    async claim() { if (!claimed) { claimed = true; return job; } },
    async cancelled() { return false; },
    async finish(...args) { completion.resolve(args); }
  };
  const worker = startAgentWorker(store, async (input, signal) => {
    assert.equal(input, job);
    signal.throwIfAborted();
    calls++;
    return { result: { ok: true } };
  }, { intervalMs: 2 });
  t.after(() => worker.close());
  const args = await Promise.race([completion.promise, wait(250, null)]);
  assert.deepEqual(args, [job, 'completed', { result: { ok: true } }, undefined]);
  assert.equal(calls, 1);
});
