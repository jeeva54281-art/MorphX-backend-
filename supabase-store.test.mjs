import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { SupabaseWorkspaceStore } from './supabase-store.mjs';
import { SupabaseAuth } from './auth-provider.mjs';

const alice = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const bob = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const execution = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', agentId: 'morph', text: 'Hello', reply: 'Hello back', status: 'completed' };
const migration = new URL('../supabase/migrations/202610170001_morphx_backend.sql', import.meta.url);

test('Supabase adapter scopes requests to the verified owner and keeps privileged keys server-side', async () => {
  const requests = [];
  let next = { state: { agents: [] }, revision: 3 };
  let status = 200;
  const store = new SupabaseWorkspaceStore({ url: 'https://project.supabase.co', key: 'sb_secret_test-only', fetchImpl: async (target, options) => {
    requests.push({ url: new URL(target), headers: new Headers(options.headers), body: options.body && JSON.parse(options.body) });
    return new Response(JSON.stringify(next), { status, headers: { 'Content-Type': 'application/json' } });
  } });
  assert.deepEqual(await store.read(alice), next);
  assert.equal(requests.at(-1).url.searchParams.get('user_id'), `eq.${alice}`);
  assert.equal(requests.at(-1).headers.get('apikey'), 'sb_secret_test-only');
  await store.write(bob, { agents: [] }, 3, execution);
  assert.deepEqual(requests.at(-1).body, { p_user_id: bob, p_state: { agents: [] }, p_revision: 3, p_execution: execution, p_bootstrap: false });
  assert.ok(requests.at(-1).url.pathname.endsWith('/rpc/morphx_save_workspace'));
  await assert.rejects(store.read('not-an-account'), { status: 401 });
  await assert.rejects(store.write(null, {}, 0), { status: 401 });
  next = { code: '40001', message: 'Internal database details' }; status = 409;
  await assert.rejects(store.write(alice, {}, 0), error => error.status === 409 && !error.message.includes('Internal'));
  next = { code: 'PGRST202', message: 'Missing schema' }; status = 404;
  await assert.rejects(store.write(alice, {}, 0), error => error.status === 503 && /migration/.test(error.message));
  next = { code: 'XX000', message: 'Private backend details' }; status = 500;
  await assert.rejects(store.read(alice), error => error.status === 503 && !error.message.includes('Private'));
  next = { schemaVersion: 1 }; status = 200;
  assert.deepEqual(await store.health(), { provider: 'supabase', ready: true });
  next = { schemaVersion: 0 };
  assert.equal((await store.health()).ready, false);
  next = { state: [], revision: 1 };
  await assert.rejects(store.read(alice), { status: 502 });
});

test('database and Auth configuration reject the wrong key type', () => {
  assert.throws(() => new SupabaseWorkspaceStore({ url: 'https://project.supabase.co', key: 'sb_publishable_test' }), /server secret/);
  assert.throws(() => new SupabaseWorkspaceStore({ url: 'http://project.supabase.co', key: 'sb_secret_test' }), /HTTPS/);
  assert.throws(() => new SupabaseAuth({ url: 'https://project.supabase.co', key: 'sb_secret_test' }), /publishable key/);
  assert.throws(() => new SupabaseAuth({ url: 'https://project.supabase.co', key: '' }), /both/);
});

test('the actual Postgres migration enforces ownership, permissions and atomic revision writes', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  // Minimal Supabase-managed roles and Auth objects for an isolated SQL test.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    grant usage on schema auth to authenticated;
  `);
  const sql = await readFile(migration, 'utf8');
  await db.exec(sql);
  await db.query('insert into auth.users(id) values ($1), ($2)', [alice, bob]);
  const role = (name, owner, action) => db.transaction(async tx => {
    assert.ok(['anon', 'authenticated', 'service_role'].includes(name));
    await tx.exec(`set local role ${name}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [owner || '']);
    return action(tx);
  });
  const save = (owner, state, revision, task = null, bootstrap = false) => role('service_role', null, async tx => {
    const result = await tx.query('select public.morphx_save_workspace($1, $2::jsonb, $3, $4::jsonb, $5) as result', [owner, JSON.stringify(state), revision, task && JSON.stringify(task), bootstrap]);
    return result.rows[0].result;
  });

  await t.test('bootstrap imports once and an execution commits with its matching workspace', async () => {
    assert.equal((await save(alice, { note: 'Original' }, 0, null, true)).revision, 1);
    const saved = await save(alice, { note: 'Reply', conversations: [execution.reply] }, 1, execution);
    assert.equal(saved.revision, 2);
    assert.equal((await save(alice, { note: 'Overwrite attempt' }, 0, null, true)).state.note, 'Reply');
    assert.equal((await db.query('select count(*)::int as count from public.morphx_executions')).rows[0].count, 1);
    await db.exec(sql); // Reapplying must preserve existing data and permissions.
    assert.equal((await save(alice, {}, 0, null, true)).state.note, 'Reply');
  });
  await t.test('stale writes and failed execution inserts roll back the entire save', async () => {
    await assert.rejects(save(alice, { note: 'Stale' }, 1), { code: '40001' });
    await assert.rejects(save(alice, { note: 'Duplicate execution' }, 2, execution), { code: '23505' });
    const row = (await db.query('select state, revision from public.morphx_workspaces where user_id = $1', [alice])).rows[0];
    assert.equal(Number(row.revision), 2);
    assert.equal(row.state.note, 'Reply');
    await assert.rejects(save(bob, [], 0), { code: '22023' });
    await assert.rejects(save('dddddddd-dddd-4ddd-8ddd-dddddddddddd', {}, 0), { code: '23503' });
  });
  await t.test('authenticated reads see only their own rows and browser writes cannot bypass the server', async () => {
    await save(bob, { note: 'Bob only' }, 0);
    for (const owner of [alice, bob]) {
      const result = await role('authenticated', owner, tx => tx.query('select user_id from public.morphx_workspaces'));
      assert.deepEqual(result.rows.map(row => row.user_id), [owner]);
      const tasks = await role('authenticated', owner, tx => tx.query('select user_id from public.morphx_executions'));
      assert.deepEqual(tasks.rows.map(row => row.user_id), owner === alice ? [alice] : []);
    }
    await assert.rejects(role('anon', null, tx => tx.query('select * from public.morphx_workspaces')), { code: '42501' });
    for (const statement of [
      "insert into public.morphx_workspaces(user_id) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')",
      "update public.morphx_workspaces set state = '{}'::jsonb",
      'delete from public.morphx_workspaces',
      "select public.morphx_save_workspace('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '{}'::jsonb, 2)"
    ]) await assert.rejects(role('authenticated', alice, tx => tx.query(statement)), { code: '42501' });
    const health = await role('service_role', null, tx => tx.query('select public.morphx_storage_health() as health'));
    assert.equal(health.rows[0].health.schemaVersion, 1);
  });
  await t.test('deleting an Auth user cascades only that user’s app data', async () => {
    await db.query('delete from auth.users where id = $1', [alice]);
    assert.deepEqual((await db.query('select user_id from public.morphx_workspaces')).rows.map(row => row.user_id), [bob]);
    assert.equal((await db.query('select count(*)::int as count from public.morphx_executions')).rows[0].count, 0);
  });
});
