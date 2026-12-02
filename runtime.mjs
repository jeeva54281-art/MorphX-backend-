import { accessSync, constants } from 'node:fs';

function requireSetting(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(name + ' is required in production.');
  return value;
}

function requireHttpsOrigin(env, name) {
  let url;
  const value = requireSetting(env, name);
  try { url = new URL(value); } catch {}
  if (url?.protocol !== 'https:' || url.origin !== value) {
    throw new Error(name + ' must be an HTTPS origin.');
  }
}

function enabled(env, name) {
  const value = env[name] ?? '0';
  if (!['0', '1'].includes(value)) throw new Error(name + ' must be 0 or 1.');
  return value === '1';
}

export function readRuntimeConfig(env = process.env) {
  const mode = env.MORPHX_RUNTIME || 'development';
  if (!['development', 'production'].includes(mode)) {
    throw new Error('MORPHX_RUNTIME must be development or production.');
  }
  const production = mode === 'production';
  const invitedEmails = (env.MORPHX_INVITED_EMAILS?.trim() || '').split(',').map(email => email.trim().toLowerCase());
  if (invitedEmails.length === 1 && !invitedEmails[0]) invitedEmails.pop();
  if ((production && !invitedEmails.length) || invitedEmails.some(email => email.length > 254 || !/^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/.test(email))) {
    throw new Error('Set MORPHX_INVITED_EMAILS to a comma-separated list of full email addresses. Production requires at least one invitation.');
  }
  const flights = !production || enabled(env, 'MORPHX_ENABLE_FLIGHTS');
  const scrape = !production || enabled(env, 'MORPHX_ENABLE_SCRAPE');
  const hostedVoice = enabled(env, 'MORPHX_HOSTED_VOICE');
  const nativeSignIn = enabled(env, 'MORPHX_NATIVE_SIGN_IN');
  if (nativeSignIn) requireHttpsOrigin(env, 'MORPHX_PUBLIC_ORIGIN');
  const agentJobs = enabled(env, 'MORPHX_AGENT_JOBS');
  if (agentJobs && env.MORPHX_STORAGE !== 'supabase') throw new Error('Agent jobs require MORPHX_STORAGE=supabase.');
  const dataDir = env.MORPHX_DATA_DIR?.trim() || null;

  if (production) {
    requireHttpsOrigin(env, 'MORPHX_PUBLIC_ORIGIN');
    requireHttpsOrigin(env, 'MORPHX_SUPABASE_URL');
    requireSetting(env, 'MORPHX_SUPABASE_PUBLISHABLE_KEY');
    requireSetting(env, 'MORPHX_SUPABASE_SECRET_KEY');
    if (env.MORPHX_STORAGE !== 'supabase') throw new Error('Production requires MORPHX_STORAGE=supabase.');
    const ai = requireSetting(env, 'MORPHX_AI_PROVIDER');
    if (ai === 'ollama') requireSetting(env, 'MORPHX_OLLAMA_BASE_URL');
    if (ai === 'sarvam') requireSetting(env, 'SARVAM_API_KEY');
    if (env.MORPHX_LANGSMITH_ENABLED === '1') requireSetting(env, 'MORPHX_LANGSMITH_OWNER_USER_ID');
    if (flights) {
      requireSetting(env, 'SERPAPI_API_KEY');
      const worker = requireSetting(env, 'MORPHX_FLIGHT_SEARCH_BIN');
      try { accessSync(worker, constants.X_OK); }
      catch { throw new Error('MORPHX_FLIGHT_SEARCH_BIN must point to an executable worker.'); }
    }
  }

  if (hostedVoice) {
    requireHttpsOrigin(env, 'MORPHX_PUBLIC_ORIGIN');
    if (env.MORPHX_SPEECH_PROVIDER !== 'sarvam') throw new Error('Hosted voice requires MORPHX_SPEECH_PROVIDER=sarvam.');
    requireSetting(env, 'SARVAM_API_KEY');
  }

  return { production, flights, scrape, hostedVoice, nativeSignIn, agentJobs, dataDir, invitedEmails };
}
