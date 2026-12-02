import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Separate from app accounts, cookies and workspace data. Remote IDs never come from the browser.
export class LangSmithThreadStore {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS fleet_threads (scope_hash TEXT NOT NULL, agent_id TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY(scope_hash,agent_id)) STRICT;`);
  }
  key(scope) { return createHash('sha256').update(scope).digest('hex'); }
  get(scope, agentId) {
    const row = this.db.prepare('SELECT record FROM fleet_threads WHERE scope_hash=? AND agent_id=?').get(this.key(scope), agentId);
    return row ? JSON.parse(row.record) : null;
  }
  set(scope, agentId, record) {
    this.db.prepare('INSERT INTO fleet_threads(scope_hash,agent_id,record) VALUES(?,?,?) ON CONFLICT(scope_hash,agent_id) DO UPDATE SET record=excluded.record').run(this.key(scope), agentId, JSON.stringify(record));
  }
  close() { this.db.close(); }
}
