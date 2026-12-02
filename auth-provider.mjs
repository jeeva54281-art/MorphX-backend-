import { createClient } from '@supabase/supabase-js';

const fail = (status, message) => Object.assign(new Error(message), { status });

export class SupabaseAuth {
  constructor({ url = process.env.MORPHX_SUPABASE_URL, key = process.env.MORPHX_SUPABASE_PUBLISHABLE_KEY, fetchImpl = fetch } = {}) {
    this.configured = Boolean(url && key);
    if (Boolean(url) !== Boolean(key)) throw new Error('Supabase sign-in requires both the project URL and publishable key.');
    if (!this.configured) return;
    let legacyRole;
    if (key.split('.').length === 3) {
      try { legacyRole = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role; } catch {}
    }
    if (key.startsWith('sb_secret_') || legacyRole === 'service_role') throw new Error('Use a publishable key for Supabase sign-in. A server secret key belongs only in MORPHX_SUPABASE_SECRET_KEY.');
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) throw new Error('Supabase must use HTTPS, except for a local development instance.');
    this.url = parsed.origin;
    this.key = key;
    this.fetch = fetchImpl;
  }

  client(storage) {
    if (!this.configured) throw fail(503, 'Sign-in is not connected yet. Configure the Supabase project to enable Google, Apple and email sign-in.');
    return createClient(this.url, this.key, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, storage, storageKey: 'morphx-auth' },
      global: { fetch: (url, options) => this.fetch(url, { ...options, signal: AbortSignal.timeout(20000) }) }
    });
  }

  check(error, message) {
    if (!error) return;
    const reason = ['otp_expired', 'flow_state_expired'].includes(error.code) ? 'link_expired' : ['bad_code_verifier', 'flow_state_not_found', 'pkce_code_verifier_not_found'].includes(error.code) ? 'link_invalid' : undefined;
    throw Object.assign(fail(error.status === 429 ? 429 : 400, error.status === 429 ? 'Too many sign-in attempts. Please wait and try again.' : message), { reason });
  }

  async oauth(provider, redirectTo, storage) {
    const { data, error } = await this.client(storage).auth.signInWithOAuth({ provider, options: { redirectTo, skipBrowserRedirect: true } });
    this.check(error, `Unable to start ${provider === 'apple' ? 'Apple' : 'Google'} sign-in. Check that the provider is enabled in Supabase.`);
    if (!data.url || new URL(data.url).origin !== this.url) throw fail(502, 'The sign-in provider returned an invalid redirect.');
    return data.url;
  }

  async verified(client, data, error) {
    this.check(error, 'This sign-in link or code is invalid or expired. Request a new one.');
    if (!data?.session?.access_token) throw fail(401, 'Sign-in did not return a verified session.');
    // Ask the Auth server for the identity; never trust a decoded client JWT or metadata alone.
    const result = await client.auth.getUser(data.session.access_token);
    this.check(result.error, 'The sign-in provider could not verify this account.');
    const user = result.data?.user;
    if (!user || user.is_anonymous || !user.email || !user.email_confirmed_at || !/^[a-zA-Z0-9-]{1,80}$/.test(user.id)) throw fail(401, 'A verified account is required.');
    return { id: user.id, email: user.email, name: String(user.user_metadata?.full_name || user.user_metadata?.name || '').slice(0, 120) };
  }

  async exchange(code, storage) {
    const client = this.client(storage);
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    return this.verified(client, data, error);
  }
}
