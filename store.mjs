import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS workspaces (
        session_hash TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES workspaces(session_hash),
        agent_id TEXT NOT NULL, prompt TEXT NOT NULL, reply TEXT NOT NULL,
        status TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS execution_owner ON executions(session_hash, created_at);
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS email_identities (
        email TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS account_workspaces (
        user_id TEXT PRIMARY KEY REFERENCES accounts(id),
        workspace_hash TEXT NOT NULL UNIQUE REFERENCES workspaces(session_hash)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id), expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
      CREATE TABLE IF NOT EXISTS auth_flows (
        token_hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_sign_in_codes (
        token_hash TEXT PRIMARY KEY, challenge TEXT NOT NULL, profile TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_sign_in_expiry ON native_sign_in_codes(expires_at);
    `);
  }
  exists(id) { return Boolean(this.db.prepare('SELECT 1 FROM workspaces WHERE session_hash = ?').get(id)); }
  create(id) { this.db.prepare('INSERT INTO workspaces(session_hash, updated_at) VALUES (?, ?)').run(id, Date.now()); }
  flow(id) {
    const row = this.db.prepare('SELECT data FROM auth_flows WHERE token_hash = ? AND expires_at > ?').get(id, Date.now());
    return row ? JSON.parse(row.data) : null;
  }
  saveFlow(id, data, expiresAt) {
    this.db.prepare('DELETE FROM auth_flows WHERE expires_at <= ?').run(Date.now());
    this.db.prepare('INSERT INTO auth_flows VALUES (?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at').run(id, JSON.stringify(data), expiresAt);
  }
  deleteFlow(id) { this.db.prepare('DELETE FROM auth_flows WHERE token_hash = ?').run(id); }
  saveNativeSignIn(id, challenge, user, expiresAt) {
    this.db.prepare('DELETE FROM native_sign_in_codes WHERE expires_at <= ?').run(Date.now());
    this.db.prepare('INSERT INTO native_sign_in_codes VALUES (?, ?, ?, ?)').run(id, challenge, JSON.stringify(user), expiresAt);
  }
  consumeNativeSignIn(id, challenge) {
    const row = this.db.prepare(`DELETE FROM native_sign_in_codes
      WHERE token_hash = ? AND challenge = ? AND expires_at > ? RETURNING profile`).get(id, challenge, Date.now());
    return row ? JSON.parse(row.profile) : null;
  }
  accountSession(id) {
    return this.db.prepare(`SELECT a.id, a.email, a.name, w.workspace_hash AS workspace
      FROM auth_sessions s JOIN accounts a ON a.id = s.user_id JOIN account_workspaces w ON w.user_id = a.id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(id, Date.now()) || null;
  }
  emailIdentity(email) {
    this.db.prepare('INSERT INTO email_identities VALUES (?, ?) ON CONFLICT(email) DO NOTHING').run(email, randomUUID());
    return { id: this.db.prepare('SELECT id FROM email_identities WHERE email = ?').get(email).id, email };
  }
  login(user, sessionHash, anonymousWorkspace, expiresAt) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name').run(user.id, user.email, user.name || '', Date.now());
      const existing = this.db.prepare('SELECT workspace_hash FROM account_workspaces WHERE user_id = ?').get(user.id);
      if (!existing) {
        let workspace = anonymousWorkspace;
        // A workspace already claimed by another account must never be attached to this one.
        if (!workspace || !this.exists(workspace) || this.db.prepare('SELECT 1 FROM account_workspaces WHERE workspace_hash = ?').get(workspace)) {
          workspace = `account:${user.id}`;
          if (!this.exists(workspace)) this.create(workspace);
        }
        this.db.prepare('INSERT INTO account_workspaces VALUES (?, ?)').run(user.id, workspace);
      }
      this.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(Date.now());
      this.db.prepare('INSERT INTO auth_sessions VALUES (?, ?, ?)').run(sessionHash, user.id, expiresAt);
      this.db.exec('COMMIT');
      return this.accountSession(sessionHash);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  logout(id) { this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(id); }
  logoutAll(userId) { this.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId); }
  read(id) {
    const row = this.db.prepare('SELECT state, revision FROM workspaces WHERE session_hash = ?').get(id);
    return { state: JSON.parse(row.state), revision: row.revision };
  }
  write(id, state, revision, execution) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('UPDATE workspaces SET state = ?, revision = revision + 1, updated_at = ? WHERE session_hash = ? AND revision = ?')
        .run(JSON.stringify(state), Date.now(), id, revision);
      if (result.changes !== 1) throw Object.assign(new Error('This workspace changed. Reload the app before trying again.'), { status: 409 });
      if (execution) this.db.prepare('INSERT INTO executions VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(execution.id, id, execution.agentId, execution.text, execution.reply, execution.status, Date.now());
      this.db.exec('COMMIT');
      return this.read(id);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); }
}
