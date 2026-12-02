import { randomUUID } from 'node:crypto';

export const fail = (status, message) => Object.assign(new Error(message), { status });

// JSON body reader that only yields a plain object. `null`, arrays and scalars are
// valid JSON but crash handlers that read `body.field`, which surfaced as a 500.
export function readJsonObject(request, limit = 300_000) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    return Promise.reject(fail(415, 'Use application/json.'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => { size += chunk.length; if (size <= limit) chunks.push(chunk); });
    request.on('end', () => {
      if (size > limit) return reject(fail(413, 'Request is too large.'));
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return reject(fail(400, 'Invalid JSON.')); }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return reject(fail(400, 'Send a JSON object.'));
      resolve(value);
    });
    request.on('error', () => reject(fail(400, 'Request interrupted.')));
  });
}

// Sliding-window limiter. The map is bounded: when it grows past maxKeys the
// least recently used key is evicted, so an attacker rotating keys cannot grow memory.
export function createRateLimiter({ limit, windowMs, maxKeys = 10_000, now = Date.now, message = 'Too many requests. Please wait and try again.' }) {
  const hits = new Map();
  return function check(key) {
    const time = now();
    const recent = (hits.get(key) ?? []).filter(at => at > time - windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      throw Object.assign(fail(429, message), { retryAfter: Math.ceil((recent[0] + windowMs - time) / 1000) });
    }
    recent.push(time);
    hits.delete(key);
    hits.set(key, recent);
    if (hits.size > maxKeys) hits.delete(hits.keys().next().value);
  };
}

// Fail-fast concurrency cap. Rejects instead of queueing so slow upstreams cannot pile up child processes.
export function createSemaphore(max, message = 'The server is busy. Try again shortly.') {
  let active = 0;
  return {
    async run(task) {
      if (active >= max) throw fail(429, message);
      active++;
      try { return await task(); } finally { active--; }
    }
  };
}

// Environment for child processes: an allowlist, so server secrets such as the
// Supabase secret key, LangSmith and Sarvam keys never reach the scraper, the
// speech worker or the flight worker. Pass the one secret a worker needs via `extra`.
const PASS = [
  'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC'
];
export function childEnv(extra = {}) {
  const env = {};
  for (const key of PASS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}

// Client address for rate limiting. Behind a reverse proxy every socket address is the
// proxy, so set MORPHX_TRUSTED_PROXY_HOPS to the number of proxies you control.
export function clientAddress(request, hops = Number(process.env.MORPHX_TRUSTED_PROXY_HOPS || 0)) {
  const remote = request.socket?.remoteAddress ?? 'unknown';
  const forwarded = String(request.headers?.['x-forwarded-for'] ?? '').split(',').map(part => part.trim()).filter(Boolean);
  if (!(hops > 0) || !forwarded.length) return remote;
  return forwarded[Math.max(0, forwarded.length - hops)];
}

// The API turns every unexpected error into a generic 500 with no log. This records
// server faults (5xx) as one JSON line. It logs the path only, never the query string,
// because auth callbacks carry one-time codes there. Expected 4xx are skipped.
export function logFailure(request, pathname, error, { redact = false } = {}) {
  const status = error?.status ?? 500;
  if (status < 500) return;
  console.error(JSON.stringify({
    at: new Date().toISOString(),
    id: request.id ?? randomUUID(),
    method: request.method,
    path: pathname,
    status,
    name: error?.name,
    message: redact ? undefined : String(error?.message ?? error).slice(0, 500),
    stack: redact || error?.status ? undefined : String(error?.stack ?? '').split('\n').slice(0, 6)
  }));
}
