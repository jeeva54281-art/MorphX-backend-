import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childEnv } from './http-guards.mjs';

const worker = fileURLToPath(new URL('./scraper.py', import.meta.url));
const fail = (status, message) => Object.assign(new Error(message), { status });
let active = 0;

export async function scrapePage(url) {
  if (typeof url !== 'string' || !url.trim() || url.length > 4096) {
    throw fail(400, 'Provide a public page URL of up to 4096 characters.');
  }
  if (active >= 4) throw fail(429, 'Four scrapes are already running. Try again shortly.');
  active++;
  try {
    const python = process.env.MORPHX_SCRAPER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    return await new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-B', worker], {
        env: childEnv(), timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, windowsHide: true
      }, (error, stdout) => {
        if (error?.code === 'ENOENT') return reject(fail(503, 'Install Python 3.9+ or set MORPHX_SCRAPER_PYTHON.'));
        if (error?.killed) return reject(fail(504, 'The scrape timed out.'));
        if (error) return reject(fail(502, 'The scraper worker failed.'));
        try {
          const page = JSON.parse(stdout);
          if (page.error) return reject(fail(422, page.error));
          resolve(page);
        } catch { reject(fail(502, 'The scraper returned an invalid response.')); }
      });
      // An early worker exit is reported through the execFile callback.
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(url), "utf8");
    });
  } finally { active--; }
}
