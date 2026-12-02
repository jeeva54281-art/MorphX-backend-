import { createHash, randomBytes } from 'node:crypto';
import { SupabaseAuth } from './auth-provider.mjs';
import { emailCodeDigest, matchesEmailCode, newEmailCode } from './morphx-email.mjs';
import { clientAddress, createRateLimiter } from './http-guards.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
const digest = value => createHash('sha256').update(value).digest('hex');
const lifetime = 7 * 24 * 60 * 60;
const resendInterval = 60000;
const nativeCallback = 'com.morphx.app://auth/callback';
const oauthProviders = ['google', 'apple'];
const authErrorReasons = ['browser_session_missing', 'link_expired', 'link_invalid', 'cancelled', 'signin_pending', 'account_not_invited', 'email_code_required'];
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const token = (request, name) => new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]{64})(?:;|$)`).exec(request.headers.cookie || '')?.[1];
const returnPath = value => value === '/iphone-preview.html' ? value : '/index.html';
const profile = user => user ? { id: user.id, email: user.email, name: user.name } : null;

export function createAuth({ store, provider = new SupabaseAuth(), json, readJson, workspaceSession, originFor, nativeSignIn = false, invitedEmails = [], emailDelivery = null }) {
  const configured = Boolean(provider.configured || emailDelivery);
  const sending = new Set();
  const lastSent = new Map();
  const allowed = new Set(invitedEmails);
  const inviteOnly = allowed.size > 0;
  const limitAddress = createRateLimiter({ limit: 20, windowMs: 3600000, message: 'Too many sign-in attempts. Please wait and try again.' });
  const limitEmail = createRateLimiter({ limit: 6, windowMs: 3600000, message: 'Too many code requests for this email address. Try again later.' });
  const allows = address => !inviteOnly || allowed.has(address?.trim().toLowerCase());
  function requireInvitation(address) {
    if (!allows(address)) throw Object.assign(fail(403, 'Use an email address invited to MorphX.'), { reason: 'account_not_invited' });
  }
  const pending = new Set();
  function cookie(response, name, value, maxAge, origin) {
    const existing = response.getHeader('Set-Cookie') || [];
    response.setHeader('Set-Cookie', [...(Array.isArray(existing) ? existing : [existing]), `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${origin.startsWith('https:') ? '; Secure' : ''}`]);
  }
  function user(request) {
    const value = token(request, 'morphx_auth');
    const account = value ? store.accountSession(digest(value)) : null;
    if (account && !allows(account.email)) {
      store.logout(digest(value));
      return null;
    }
    return account;
  }
  function currentFlow(request, origin) {
    const value = token(request, 'morphx_auth_flow');
    const id = value && digest(value);
    const data = id && store.flow(id);
    if (!data || data.origin !== origin) throw Object.assign(fail(401, 'This sign-in attempt expired. Start again from the login screen.'), { reason: 'browser_session_missing' });
    return { id, data };
  }
  function storage(flow) {
    return {
      getItem: key => key.endsWith('-code-verifier') ? flow.data.verifier || null : null,
      setItem: (key, value) => {
        if (!key.endsWith('-code-verifier')) return; // Provider access/refresh tokens are never persisted.
        flow.data.verifier = value;
        store.saveFlow(flow.id, flow.data, flow.data.expiresAt);
      },
      removeItem: key => { if (key.endsWith('-code-verifier')) { delete flow.data.verifier; store.saveFlow(flow.id, flow.data, flow.data.expiresAt); } }
    };
  }
  function rateLimit(request) {
    limitAddress(clientAddress(request));
  }
  function emailChallenge(request, origin) {
    const value = token(request, 'morphx_auth_flow');
    const flow = value && store.flow(digest(value));
    if (flow?.origin !== origin || !flow.email || !flow.sentAt || !flow.codeDigest || !emailDelivery) return null;
    return { email: flow.email, resendAfter: Math.max(0, Math.ceil((flow.sentAt + resendInterval - Date.now()) / 1000)) };
  }
  function begin(request, response, body, origin, nativeChallenge) {
    const previousToken = token(request, 'morphx_auth_flow');
    const previous = previousToken && store.flow(digest(previousToken));
    if (previous && previous.email && body.email === previous.email) {
      const retryAfter = Math.ceil((previous.sentAt + resendInterval - Date.now()) / 1000);
      if (retryAfter > 0) {
        throw Object.assign(fail(429, 'Your code was already sent. Please wait before requesting another.'), {
          authCode: 'resend_cooldown', retryAfter
        });
      }
    }
    const value = randomBytes(32).toString('hex');
    const id = digest(value);
    const data = { origin, returnTo: returnPath(body.returnTo), workspace: nativeChallenge ? null : workspaceSession(request, response), nativeChallenge, expiresAt: Date.now() + 900000, attempts: 0 };
    store.saveFlow(id, data, data.expiresAt);
    return { id, data, value, previousId: previousToken && digest(previousToken) };
  }
  function activate(response, flow, origin) {
    // A failed provider request must not replace the browser's working link or
    // start a resend cooldown for an email that was never sent.
    if (flow.previousId) store.deleteFlow(flow.previousId);
    cookie(response, 'morphx_auth_flow', flow.value, 900, origin);
  }
  function establishSession(request, response, verified, workspace, origin) {
    requireInvitation(verified.email);
    const value = randomBytes(32).toString('hex');
    const old = token(request, 'morphx_auth');
    if (old) store.logout(digest(old));
    const account = store.login(verified, digest(value), workspace, Date.now() + lifetime * 1000);
    cookie(response, 'morphx_auth', value, lifetime, origin);
    return profile(account);
  }
  function complete(request, response, flow, verified, origin) {
    if (flow.data.email && verified.email.toLowerCase() !== flow.data.email) throw fail(401, 'The verified email does not match this sign-in attempt.');
    const account = establishSession(request, response, verified, flow.data.workspace, origin);
    store.deleteFlow(flow.id);
    cookie(response, 'morphx_auth_flow', '', 0, origin);
    return account;
  }
  function redirectTo(response, location) {
    response.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    response.end();
  }
  async function startOAuth(request, response, body, origin, challenge) {
    if (!oauthProviders.includes(body.provider)) throw fail(400, 'Choose Google or Apple.');
    rateLimit(request);
    const flow = begin(request, response, body, origin, challenge);
    let redirect;
    try { redirect = await provider.oauth(body.provider, `${origin}/api/auth/callback`, storage(flow)); }
    catch (error) { store.deleteFlow(flow.id); throw error; }
    activate(response, flow, origin);
    return redirect;
  }

  return {
    configured,
    user,
    async handle(request, response, url) {
      if (!url.pathname.startsWith('/api/auth/')) return false;
      const origin = originFor(request);
      if (url.pathname === '/api/auth/session' && request.method === 'GET') {
        const account = profile(user(request));
        const challenge = account ? null : emailChallenge(request, origin);
        json(response, 200, { configured, emailConfigured: Boolean(emailDelivery), socialConfigured: Boolean(provider.configured), user: account, ...(inviteOnly ? { inviteOnly: true } : {}), ...(challenge ? { emailChallenge: challenge } : {}) });
        return true;
      }
      if (['/api/auth/logout', '/api/auth/logout-all'].includes(url.pathname) && request.method === 'POST') {
        const value = token(request, 'morphx_auth');
        if (url.pathname === '/api/auth/logout-all') {
          const account = user(request);
          if (!account) throw fail(401, 'Sign in to manage your sessions.');
          store.logoutAll(account.id);
        } else if (value) store.logout(digest(value));
        const flow = token(request, 'morphx_auth_flow');
        if (flow) store.deleteFlow(digest(flow));
        cookie(response, 'morphx_auth', '', 0, origin);
        cookie(response, 'morphx_auth_flow', '', 0, origin);
        cookie(response, 'morphx_session', '', 0, origin);
        json(response, 200, { user: null });
        return true;
      }
      if (!provider.configured && !['/api/auth/email', '/api/auth/verify'].includes(url.pathname)) {
        throw fail(503, 'Google and Apple sign-in are not configured.');
      }
      if (nativeSignIn && url.pathname === '/api/auth/native/start' && request.method === 'GET') {
        const challenge = url.searchParams.get('challenge');
        const requestedProvider = url.searchParams.get('provider');
        if (!/^[A-Za-z0-9_-]{43}$/.test(challenge || '') || !oauthProviders.includes(requestedProvider)) {
          throw fail(400, 'Invalid native sign-in request.');
        }
        try {
          redirectTo(response, await startOAuth(request, response, { provider: requestedProvider }, origin, challenge));
        } catch {
          redirectTo(response, nativeCallback + '?error=signin_failed');
        }
      } else if (nativeSignIn && url.pathname === '/api/auth/native/exchange' && request.method === 'POST') {
        const { code, verifier } = await readJson(request);
        if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) || typeof verifier !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) {
          throw fail(400, 'Invalid native sign-in request.');
        }
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const verified = store.consumeNativeSignIn(digest(code), challenge);
        if (!verified) throw fail(401, 'This sign-in has expired. Try again.');
        json(response, 200, { user: establishSession(request, response, verified, null, origin) });
      } else if (url.pathname === '/api/auth/oauth' && request.method === 'POST') {
        const body = await readJson(request);
        json(response, 200, { url: await startOAuth(request, response, body, origin) });
      } else if (url.pathname === '/api/auth/email' && request.method === 'POST') {
        const body = await readJson(request);
        if (typeof body.email !== 'string' || body.email.length > 254 || !emailPattern.test(body.email.trim())) throw fail(400, 'Enter a valid email address.');
        if (!emailDelivery) throw fail(503, 'MorphX email delivery is not configured yet.');
        rateLimit(request);
        body.email = body.email.trim().toLowerCase();
        requireInvitation(body.email);
        const flow = begin(request, response, body, origin);
        const email = body.email;
        try {
          const now = Date.now();
          for (const [address, sentAt] of lastSent) {
            if (sentAt + resendInterval <= now) lastSent.delete(address);
          }
          const retryAfter = Math.ceil(((lastSent.get(email) ?? 0) + resendInterval - now) / 1000);
          if (sending.has(email) || retryAfter > 0) {
            throw Object.assign(fail(429, 'Please wait before requesting another code.'), { retryAfter: Math.max(1, retryAfter) });
          }
          limitEmail(email);
          const code = newEmailCode();
          sending.add(email);
          try { await emailDelivery.send(email, code); }
          finally { sending.delete(email); }
          const sentAt = Date.now();
          lastSent.set(email, sentAt);
          flow.data = { ...flow.data, email, codeDigest: emailCodeDigest(emailDelivery.secret, flow.id, code), sentAt, expiresAt: sentAt + 600000 };
          store.saveFlow(flow.id, flow.data, flow.data.expiresAt);
          activate(response, flow, origin);
        } catch (error) { store.deleteFlow(flow.id); throw error; }
        json(response, 200, {
          sent: true, message: 'Check your inbox for your MorphX verification code.', resendAfter: resendInterval / 1000
        });
      } else if (url.pathname === '/api/auth/verify' && request.method === 'POST') {
        const body = await readJson(request);
        if (typeof body.token !== 'string' || !/^\d{6}$/.test(body.token)) throw fail(400, 'Enter the verification code from your email.');
        let flow;
        try { flow = currentFlow(request, origin); }
        catch (error) {
          if (error.reason === 'browser_session_missing') error.authCode = 'code_unavailable';
          throw error;
        }
        if (!flow.data.codeDigest || !emailDelivery) throw Object.assign(fail(400, 'Request a sign-in email first.'), { authCode: 'code_unavailable' });
        if (pending.has(flow.id)) throw fail(429, 'A sign-in is already being verified.');
        if (++flow.data.attempts > 5) {
          store.deleteFlow(flow.id);
          throw Object.assign(fail(429, 'Too many incorrect codes. Request a new code.'), { authCode: 'code_unavailable' });
        }
        store.saveFlow(flow.id, flow.data, flow.data.expiresAt);
        if (!matchesEmailCode(emailDelivery.secret, flow.id, body.token, flow.data.codeDigest)) {
          throw fail(401, 'That code is incorrect. Check the latest MorphX email and try again.');
        }
        requireInvitation(flow.data.email);
        const verified = store.emailIdentity(flow.data.email);
        json(response, 200, { user: complete(request, response, flow, verified, origin) });
      } else if (['/api/auth/callback', '/api/auth/confirm'].includes(url.pathname) && request.method === 'GET') {
        let flow;
        let ownsPending = false;
        try {
          flow = currentFlow(request, origin);
          if (url.searchParams.has('error')) {
            const reason = url.searchParams.get('error_code') === 'otp_expired' ? 'link_expired' : url.searchParams.get('error') === 'access_denied' ? 'cancelled' : 'signin_failed';
            throw Object.assign(fail(401, 'The sign-in link could not be completed.'), { reason });
          }
          if (pending.has(flow.id)) throw Object.assign(fail(429, 'Sign-in is already being verified.'), { reason: 'signin_pending' });
          pending.add(flow.id);
          ownsPending = true;
          if (flow.data.email || url.pathname.endsWith('confirm')) {
            throw Object.assign(fail(400, 'Enter your MorphX verification code on the login screen.'), { reason: 'email_code_required' });
          }
          const code = url.searchParams.get('code');
          if (!code || code.length > 2048) throw fail(400, 'Missing sign-in code.');
          const verified = await provider.exchange(code, storage(flow));
          requireInvitation(verified.email);
          if (nativeSignIn && flow.data.nativeChallenge) {
            const handoff = randomBytes(32).toString('hex');
            store.saveNativeSignIn(digest(handoff), flow.data.nativeChallenge, verified, Date.now() + 120000);
            store.deleteFlow(flow.id);
            cookie(response, 'morphx_auth_flow', '', 0, origin);
            redirectTo(response, nativeCallback + '?code=' + handoff);
          } else {
            complete(request, response, flow, verified, origin);
            const destination = flow.data.returnTo === '/iphone-preview.html' ? '/iphone-preview.html?preview=account' : flow.data.returnTo;
            redirectTo(response, destination);
          }
        } catch (error) {
          if (!['signin_pending', 'email_code_required'].includes(error.reason)) {
            if (flow) store.deleteFlow(flow.id);
            cookie(response, 'morphx_auth_flow', '', 0, origin);
          }
          const reason = authErrorReasons.includes(error.reason) ? error.reason : 'signin_failed';
          const target = nativeSignIn && flow?.data.nativeChallenge ? nativeCallback + '?error='
            : (flow?.data.returnTo || '/index.html') + '?auth_error=';
          redirectTo(response, target + reason);
        } finally { if (ownsPending) pending.delete(flow.id); }
      } else json(response, 404, { error: 'Authentication endpoint not found.' });
      return true;
    }
  };
}
