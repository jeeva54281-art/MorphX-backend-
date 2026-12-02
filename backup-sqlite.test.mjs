import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('SQLite backup includes live WAL data and can be restored without overwriting an old backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'morphx-backup-'));
  const source = join(directory, 'workspace.sqlite');
  const output = join(directory, 'backup.sqlite');
  const run = promisify(execFile);
  const script = fileURLToPath(new URL('backup-sqlite.mjs', import.meta.url));
  const db = new DatabaseSync(source);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('workspace');");
  await run(process.execPath, [script, source, output]);
  if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o600);
  const restored = new DatabaseSync(output);
  try {
    assert.equal(restored.prepare('SELECT value FROM fixture').get().value, 'workspace');
  } finally {
    restored.close();
  }
  await assert.rejects(run(process.execPath, [script, source, output]), /Destination already exists/);
});
