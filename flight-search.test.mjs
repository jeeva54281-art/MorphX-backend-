import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackend } from './api.mjs';
import { createFlightSearch } from './flight-search.mjs';

const futureDate = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const query = { origin: 'del', destination: 'blr', departureDate: futureDate(21) };
const executable = process.platform === 'win32' ? 'worker.exe' : 'worker';
const worker = fileURLToPath(new URL('../.data/flight-search/' + executable, import.meta.url));

test('the Node gateway reports a missing C++ binary as temporarily unavailable', async () => {
  const search = createFlightSearch({ binary: worker + '.not-built', apiKey: '' });
  await assert.rejects(search(query), { status: 503, message: /Build the C\+\+ flight search worker/ });
});

test('the Node gateway passes JSON to the compiled worker and receives safe errors', {
  skip: !existsSync(worker) && 'Build the C++ worker first'
}, async () => {
  const search = createFlightSearch({ binary: worker, apiKey: '' });
  await assert.rejects(search({ ...query, departureDate: '2099-02-29' }), {
    status: 400, message: /valid departure date/
  });
  await assert.rejects(search(query), { status: 503, message: /server is configured/ });
  await assert.rejects(search({ ...query, ignored: 'x'.repeat(300_000) }), { status: 413 });
});

test('the HTTP route supports local preview without account workspace reads or cross-site calls', async t => {
  let backend;
  let calls = 0;
  const server = createServer((req, res) => backend.handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  backend = createBackend({
    host: '127.0.0.1', port, databasePath: ':memory:', authProvider: { configured: true },
    ai: {}, fleet: null, speech: { close() {} },
    workspaceStore: { read() { throw new Error('Unexpected workspace read'); } },
    searchFlights: async (body, { signal }) => {
      calls++;
      assert.deepEqual(body, query);
      assert.ok(signal instanceof AbortSignal);
      return { source: 'google_flights', bestFlights: [{ price: 10342 }] };
    }
  });
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  const url = `http://127.0.0.1:${port}/api/flights/search`;
  const post = headers => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(query) });
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ Origin: 'https://other.example', 'X-MorphX-Preview': 'app' })).status, 403);
  const response = await post({ 'X-MorphX-Preview': 'app' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await response.json()).bestFlights[0].price, 10342);
  assert.equal(calls, 1);
});
