import { request } from 'node:https';
import { getCACertificates, rootCertificates } from 'node:tls';

// Use the OS trust store and IPv4 for this HTTPS service, without altering global TLS settings.
// Redirects are returned to the caller; credentials are never forwarded to another origin.
export function langsmithFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.origin !== 'https://api.smith.langchain.com') return reject(new Error('Invalid LangSmith origin.'));
    const req = request(target, { method, headers, family: 4, ca: [...rootCertificates, ...getCACertificates('system')], signal }, res => {
      const chunks = []; let length = 0;
      res.on('data', chunk => { length += chunk.length; if (length > 4000000) req.destroy(new Error('LangSmith response exceeded the size limit.')); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
    });
    req.setTimeout(25000, () => req.destroy(new Error('LangSmith request timed out.')));
    req.on('error', reject);
    req.end(body);
  });
}
