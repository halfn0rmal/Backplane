// A hub.db written before tasks and agent constraints existed must open in place with its data kept.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const Database = require('better-sqlite3');
const { withHub } = require('./helper');

const OLD_DB = `
CREATE TABLE agents (
  name TEXT PRIMARY KEY, role TEXT NOT NULL, responsibilities TEXT NOT NULL DEFAULT '', folder TEXT NOT NULL,
  repo TEXT, worktree_branch TEXT, state TEXT NOT NULL DEFAULT 'offline', current_task TEXT NOT NULL DEFAULT '',
  last_seen INTEGER, created_at INTEGER NOT NULL, pid INTEGER
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, sender TEXT NOT NULL, recipients TEXT NOT NULL,
  type TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', certainty TEXT NOT NULL, refs TEXT, reply_to INTEGER
);
CREATE TABLE blockers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, description TEXT NOT NULL, needs TEXT NOT NULL,
  opened_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT
);
CREATE TABLE cursors (agent TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0);
INSERT INTO agents (name, role, responsibilities, folder, repo, created_at) VALUES ('lead', 'lead', 'old text', 'C:/none', 'C:/repo', 1);
INSERT INTO messages (ts, sender, recipients, type, subject, certainty) VALUES
  (1, 'human', '["lead"]', 'order', 'read', 'confirmed'), (2, 'human', '["lead"]', 'order', 'unread', 'confirmed');
INSERT INTO blockers (agent, description, needs, opened_at) VALUES ('lead', 'stuck', 'human', 1);
INSERT INTO cursors VALUES ('lead', 1);
`;

const before = dataDir => {
  const db = new Database(path.join(dataDir, 'hub.db'));
  db.exec(OLD_DB);
  db.close();
};

test('an existing hub.db is upgraded in place', () => withHub({ before }, async hub => {
  const [lead] = await hub.api('GET', '/api/agents');
  assert.strictEqual(lead.responsibilities, 'old text');
  assert.strictEqual(lead.constraints, '');
  assert.strictEqual(lead.repo, 'C:/repo');
  assert.strictEqual(lead.blockers[0].description, 'stuck');
  assert.deepStrictEqual((await hub.api('GET', '/api/messages')).map(m => m.subject), ['read', 'unread']);
  assert.deepStrictEqual((await hub.api('GET', '/api/agents/lead/inbox')).map(m => m.subject), ['unread']);
  assert.strictEqual((await hub.api('POST', '/api/tasks', { title: 'A', assignee: 'lead' })).id, 1);
  const added = await hub.api('POST', '/api/agents', { name: 'new', role: 'x', worktree: false, constraints: 'c' });
  assert.strictEqual(added.constraints, 'c');
}));
