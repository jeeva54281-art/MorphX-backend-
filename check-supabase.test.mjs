import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSupabase } from './check-supabase.mjs';

test('setup checks report missing configuration without contacting a service', async () => {
  const result = await checkSupabase({ env: {}, fetchImpl: () => { throw new Error('Unexpected network request'); } });
  assert.equal(result.ready, false);
  assert.equal(result.activeStorage, 'sqlite');
  assert.equal(result.checks.filter(check => check.status === 'missing').length, 3);
});

test('setup checks distinguish available services, disabled providers and unchanged local storage', async () => {
  const env = { MORPHX_SUPABASE_URL: 'https://project.supabase.co', MORPHX_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test-only', MORPHX_SUPABASE_SECRET_KEY: 'sb_secret_test-only' };
  const result = await checkSupabase({ env, fetchImpl: async url => new Response(JSON.stringify(String(url).includes('/settings') ? { external: { email: true, google: false, apple: false } } : { schemaVersion: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) });
  assert.equal(result.ready, true);
  assert.equal(result.activeStorage, 'sqlite');
  assert.equal(result.checks.find(check => check.name === 'Google').status, 'pending');
  assert.equal(result.checks.find(check => check.name === 'Database').status, 'ok');
  assert.ok(!JSON.stringify(result).includes(env.MORPHX_SUPABASE_SECRET_KEY));
  const rejected = await checkSupabase({ env, fetchImpl: async () => new Response(JSON.stringify({ message: env.MORPHX_SUPABASE_SECRET_KEY }), { status: 401, headers: { 'Content-Type': 'application/json' } }) });
  assert.equal(rejected.ready, false);
  assert.ok(!JSON.stringify(rejected).includes(env.MORPHX_SUPABASE_SECRET_KEY));
});

test('enabled durable runs require the jobs migration and never expose upstream errors', async () => {
  const env = { MORPHX_SUPABASE_URL: 'https://project.supabase.co', MORPHX_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test-only', MORPHX_SUPABASE_SECRET_KEY: 'sb_secret_test-only', MORPHX_STORAGE: 'supabase', MORPHX_AGENT_JOBS: '1' };
  for (const available of [false, true]) {
    const result = await checkSupabase({ env, fetchImpl: async url => {
      if (String(url).includes('/morphx_agent_jobs')) return Response.json(available ? [] : { message: env.MORPHX_SUPABASE_SECRET_KEY }, { status: available ? 200 : 404 });
      return Response.json(String(url).includes('/settings') ? { external: { email: true, google: true, apple: true } } : { schemaVersion: 1 });
    } });
    assert.equal(result.ready, available);
    assert.equal(result.checks.find(check => check.name === 'Agent jobs').status, available ? 'ok' : 'error');
    assert.ok(!JSON.stringify(result).includes(env.MORPHX_SUPABASE_SECRET_KEY));
  }
});
