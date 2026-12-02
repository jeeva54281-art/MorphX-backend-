import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { AgentJobs } from './agent-jobs.mjs';
import { SupabaseAuth } from './auth-provider.mjs';
import { SupabaseWorkspaceStore } from './supabase-store.mjs';

// Read-only connection checks. Never include keys, server responses or tokens in diagnostics.
export async function checkSupabase({ env = process.env, fetchImpl = fetch } = {}) {
  const checks = [];
  const add = (name, status, message) => checks.push({ name, status, message });
  const settings = [
    ['MORPHX_SUPABASE_URL', 'Project URL'],
    ['MORPHX_SUPABASE_PUBLISHABLE_KEY', 'Publishable key'],
    ['MORPHX_SUPABASE_SECRET_KEY', 'Server secret key']
  ];
  for (const [key, name] of settings) if (!env[key]) add(name, 'missing', `Set ${key} in the private mobile-app/.env file.`);
  const activeStorage = env.MORPHX_STORAGE || 'sqlite';
  if (checks.length) return { ready: false, activeStorage, checks };
  let auth, storage;
  try {
    auth = new SupabaseAuth({ url: env.MORPHX_SUPABASE_URL, key: env.MORPHX_SUPABASE_PUBLISHABLE_KEY, fetchImpl });
    storage = new SupabaseWorkspaceStore({ url: env.MORPHX_SUPABASE_URL, key: env.MORPHX_SUPABASE_SECRET_KEY, fetchImpl });
  } catch {
    add('Configuration', 'error', 'Check the project URL and key types. Use HTTPS, a publishable Auth key, and a separate server secret key.');
    return { ready: false, activeStorage, checks };
  }
  let authReady = false;
  try {
    const response = await fetchImpl(`${auth.url}/auth/v1/settings`, { headers: { apikey: auth.key }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Auth unavailable');
    const body = await response.json();
    if (!body.external || typeof body.external !== 'object') throw new Error('Unexpected Auth response');
    authReady = true;
    add('Authentication', 'ok', 'The project accepts the publishable key.');
    for (const [provider, label] of [['email', 'Email'], ['google', 'Google'], ['apple', 'Apple']]) {
      add(label, body.external[provider] === true ? 'ok' : 'pending', body.external[provider] === true ? 'Provider enabled; complete a real sign-in to verify delivery or consent.' : 'Enable and configure this provider in Supabase Authentication.');
    }
    if (body.disable_signup === true) add('Account creation', 'pending', 'New account registration is disabled in Supabase.');
  } catch { add('Authentication', 'error', 'Cannot verify Auth. Check the project URL, publishable key and whether the project is running.'); }
  const database = await storage.health();
  add('Database', database.ready ? 'ok' : 'error', database.ready ? 'MorphX schema version 1 is available with the server key.' : 'Check the server key and apply supabase/migrations/202610170001_morphx_backend.sql.');
  let jobsReady = true;
  if (env.MORPHX_AGENT_JOBS === '1') {
    try { jobsReady = await new AgentJobs(storage.client).ready(); }
    catch { jobsReady = false; }
    add('Agent jobs', jobsReady ? 'ok' : 'error', jobsReady
      ? 'The durable jobs table is accessible; the SQL regression suite verifies RPC behavior separately.'
      : 'Apply supabase/migrations/202611270001_agent_jobs.sql to staging before enabling durable runs.');
  }
  add('Active storage', activeStorage === 'supabase' ? 'ok' : 'pending', activeStorage === 'supabase' ? 'Configured for Supabase; restart the preview after .env changes.' : 'Still using SQLite. Set MORPHX_STORAGE=supabase only after the checks pass.');
  return { ready: authReady && database.ready && jobsReady, activeStorage, checks };
}

async function main() {
  try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const result = await checkSupabase();
  console.log('MorphX Supabase connection check (no data is changed)');
  for (const check of result.checks) console.log(`[${check.status}] ${check.name}: ${check.message}`);
  console.log(result.ready ? 'Project checks passed. Real login, email delivery and account data still need end-to-end verification.' : 'Supabase is not ready. The running preview configuration has not been changed.');
  if (!result.ready) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => { console.error('Unable to check Supabase. Check the private .env file and network connection.'); process.exitCode = 1; });
}
