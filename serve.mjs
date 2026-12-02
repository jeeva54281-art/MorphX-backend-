import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendAsset } from './http-asset.mjs';
import { createBackend } from '../backend/api.mjs';

const webDir = fileURLToPath(new URL('../www/', import.meta.url));
let host = '127.0.0.1';
let port = 5173;
let liveReload = false;
for (let i = 2; i < process.argv.length; i++) {
  const option = process.argv[i];
  if (option === '--host') host = process.argv[++i];
  else if (option === '--port') port = Number(process.argv[++i]);
  else if (option === '--live-reload') liveReload = true;
  else throw new Error(`Unknown option: ${option}`);
}
if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Provide a valid host and port.');

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.mp4': 'video/mp4'
};

const backend = createBackend({ host, port });
const versionPath = '/__morphx_preview_version';
let previewVersion = randomUUID();
let updateTimer;
const watcher = liveReload && !backend.production ? watch(webDir, { recursive: true, persistent: false }, () => {
  // Coalesce the rename/write events produced by editors saving files atomically.
  clearTimeout(updateTimer);
  updateTimer = setTimeout(() => { previewVersion = randomUUID(); }, 150);
}) : null;
watcher?.on('error', error => console.error('Preview live reload could not watch app files:', error.message));

function liveReloadScript(version) {
  return `<script id="morphx-live-reload">
  (() => {
    const loadedVersion = ${JSON.stringify(version)};
    let checking = false;
    async function check() {
      if (document.hidden || checking) return;
      checking = true;
      try {
        const response = await fetch(${JSON.stringify(versionPath)}, {
          cache: 'no-store',
          signal: AbortSignal.timeout(3000)
        });
        if (response.ok && await response.text() !== loadedVersion) location.reload();
      } catch {
        // Retry when the Mac is reachable again.
      } finally {
        checking = false;
      }
    }
    setInterval(check, 1250);
    document.addEventListener('visibilitychange', check);
  })();
</script>`;
}

let draining = false;
const server = createServer(async (request, response) => {
  if (watcher && request.method === 'GET' && request.url === versionPath) {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(previewVersion);
    return;
  }
  if (request.method === 'GET' && ['/livez', '/readyz'].includes(request.url)) {
    const ready = request.url === '/livez' || (!draining && await backend.ready());
    response.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ ok: ready }));
    return;
  }
  if (backend.production && request.url?.startsWith('/api/')) {
    const started = performance.now();
    response.once('finish', () => {
      console.info(JSON.stringify({
        event: 'api.response',
        id: response.getHeader('X-Request-Id'),
        method: request.method,
        status: response.statusCode,
        durationMs: Math.round(performance.now() - started)
      }));
    });
  }
  if (await backend.handle(request, response)) return;
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' });
    response.end('Method not allowed');
    return;
  }
  try {
    const url = new URL(request.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    const path = resolve(webDir, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!path.startsWith(resolve(webDir) + sep) || pathname.includes('\0')) {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }
    const version = previewVersion;
    let content = await readFile(path);
    if (watcher && path === resolve(webDir, 'index.html') && url.searchParams.get('preview') === 'app') {
      content = Buffer.from(content.toString('utf8').replace('</body>', liveReloadScript(version) + '</body>'));
    }
    sendAsset(request, response, content, types[extname(path)] || 'application/octet-stream', 'no-cache');
  } catch (error) {
    response.writeHead(error instanceof URIError ? 400 : error.code === 'ENOENT' || error.code === 'EISDIR' ? 404 : 500);
    response.end('Unable to load this app resource');
  }
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
server.on('close', () => {
  watcher?.close();
  clearTimeout(updateTimer);
  backend.close();
});
function shutdown() {
  if (draining) return;
  draining = true;
  server.close();
  const deadline = setTimeout(() => server.closeAllConnections(), 15000);
  deadline.unref();
  server.once('close', () => clearTimeout(deadline));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
server.requestTimeout = 30000;
server.listen(port, host, () => console.log(`MorphX running at http://${host}:${port}/`));
