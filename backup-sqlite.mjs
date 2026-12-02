import { randomUUID } from 'node:crypto';
import { chmod, link, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

async function main(args) {
  if (args.length !== 2) throw new Error('Usage: node scripts/backup-sqlite.mjs SOURCE.sqlite DESTINATION.sqlite');
  const [source, destination] = args.map(path => resolve(path));
  if (!(await stat(source)).isFile()) throw new Error('The source must be a SQLite file.');
  const staged = destination + '.new-' + randomUUID();
  const input = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    await backup(input, staged);
    await chmod(staged, 0o600);
    const check = new DatabaseSync(staged, { readOnly: true });
    try {
      const result = check.prepare('PRAGMA quick_check').all();
      if (result.length !== 1 || result[0].quick_check !== 'ok') throw new Error('SQLite backup failed its integrity check.');
    } finally {
      check.close();
    }
    await link(staged, destination);
    console.log('SQLite backup created and verified.');
  } finally {
    input.close();
    await rm(staged, { force: true });
  }
}

process.umask(0o077);
main(process.argv.slice(2)).catch(error => {
  console.error(error.code === 'EEXIST' ? 'Destination already exists.' : error.message);
  process.exitCode = 1;
});
