import { createClient } from '@supabase/supabase-js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// This client is server-only. Every operation takes the verified account ID,
// never an owner supplied by the request body or by the browser.
export class SupabaseWorkspaceStore {
  constructor({ url = process.env.MORPHX_SUPABASE_URL, key = process.env.MORPHX_SUPABASE_SECRET_KEY, fetchImpl = fetch } = {}) {
    if (!url || !key) throw new Error('Supabase storage needs MORPHX_SUPABASE_URL and a server-only MORPHX_SUPABASE_SECRET_KEY in .env.');
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) throw new Error('Supabase storage requires HTTPS, except for local development.');
    let legacyRole;
    if (key.split('.').length === 3) {
      try { legacyRole = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role; } catch {}
    }
    if (!key.startsWith('sb_secret_') && legacyRole !== 'service_role') throw new Error('Supabase storage requires a server secret key. Keep it out of the browser, source control, and chat.');
    this.client = createClient(parsed.origin, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (target, options) => fetchImpl(target, { ...options, signal: AbortSignal.timeout(15000) }) }
    });
    this.provider = 'supabase';
  }

  owner(userId) {
    if (typeof userId !== 'string' || !uuid.test(userId)) throw fail(401, 'A verified Supabase account is required.');
    return userId;
  }

  result(data, error) {
    if (error) {
      if (error.code === '40001') throw fail(409, 'This workspace changed. Reload the app before trying again.');
      if (['42P01', '42883', 'PGRST202', 'PGRST205'].includes(error.code)) throw fail(503, 'Apply the MorphX database migration in your Supabase project first.');
      throw fail(503, 'The Supabase database could not complete this request. Try again shortly.');
    }
    if (!data || !data.state || typeof data.state !== 'object' || Array.isArray(data.state) || !Number.isSafeInteger(data.revision) || data.revision < 0) throw fail(502, 'Supabase returned an invalid workspace response.');
    return { state: data.state, revision: data.revision };
  }

  async read(userId) {
    const { data, error } = await this.client.from('morphx_workspaces').select('state,revision').eq('user_id', this.owner(userId)).maybeSingle();
    return this.result(data || (!error ? { state: {}, revision: 0 } : null), error);
  }

  async write(userId, state, revision, execution = null, bootstrap = false) {
    const { data, error } = await this.client.rpc('morphx_save_workspace', {
      p_user_id: this.owner(userId), p_state: state, p_revision: revision,
      p_execution: execution, p_bootstrap: bootstrap
    });
    return this.result(data, error);
  }

  async health() {
    try {
      const { data, error } = await this.client.rpc('morphx_storage_health');
      return { provider: this.provider, ready: !error && data?.schemaVersion === 1 };
    } catch { return { provider: this.provider, ready: false }; }
  }
}
