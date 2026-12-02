import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childEnv } from './http-guards.mjs';

const executable = process.platform === 'win32' ? 'worker.exe' : 'worker';
const defaultBinary = fileURLToPath(new URL('../.data/flight-search/' + executable, import.meta.url));
const fail = (status, message) => Object.assign(new Error(message), { status });

export function createFlightSearch({
  binary = process.env.MORPHX_FLIGHT_SEARCH_BIN || defaultBinary,
  apiKey = process.env.SERPAPI_API_KEY || ''
} = {}) {
  return function searchFlights(input, { signal } = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(binary, [], {
        env: childEnv({ SERPAPI_API_KEY: apiKey }),
        signal, timeout: 47_000, killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024, windowsHide: true
      }, (error, stdout) => {
        if (signal?.aborted) return reject(signal.reason);
        if (error?.code === 'ENOENT') return reject(fail(503, 'Build the C++ flight search worker to enable flight search.'));
        if (error?.killed) return reject(fail(504, 'Flight search took too long. Try again.'));
        if (error) return reject(fail(502, 'The flight search worker failed. Try again.'));

        let reply;
        try { reply = JSON.parse(stdout); }
        catch { return reject(fail(502, 'The flight search worker returned an invalid response.')); }
        if ([400, 413, 502, 503, 504].includes(reply?.status) && typeof reply.error === 'string') {
          return reject(fail(reply.status, reply.error));
        }
        if (reply?.result?.source !== 'google_flights') {
          return reject(fail(502, 'The flight search worker returned an invalid response.'));
        }
        resolve(reply.result);
      });
      child.stdin.on('error', () => {}); // The worker may exit before reading the request.
      child.stdin.end(JSON.stringify(input), 'utf8');
    });
  };
}
