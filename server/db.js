const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { emit } = require('./sse');

const DATA_DIR = process.env.HUB_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'hub.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  responsibilities TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL,
  repo TEXT,
  worktree_branch TEXT,
  state TEXT NOT NULL DEFAULT 'offline',
  current_task TEXT NOT NULL DEFAULT '',
  last_seen INTEGER,
  created_at INTEGER NOT NULL,
  pid INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL,
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  certainty TEXT NOT NULL,
  refs TEXT,
  reply_to INTEGER
);
CREATE TABLE IF NOT EXISTS blockers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  description TEXT NOT NULL,
  needs TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT
);
CREATE TABLE IF NOT EXISTS cursors (
  agent TEXT PRIMARY KEY,
  last_id INTEGER NOT NULL DEFAULT 0
);
`);

const MESSAGE_TYPES = ['order', 'request', 'impact', 'info', 'blocker', 'review', 'decision', 'status'];
const CERTAINTY = ['confirmed', 'unverified'];
const STATES = ['offline', 'idle', 'working', 'blocked'];
const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;

function rowToMessage(r) {
  if (!r) return r;
  return {
    id: r.id, ts: r.ts, from: r.sender, to: JSON.parse(r.recipients), type: r.type,
    subject: r.subject, body: r.body, certainty: r.certainty,
    refs: r.refs ? JSON.parse(r.refs) : null, reply_to: r.reply_to,
  };
}

// ---------- agents ----------
// Agents whose Stop-hook watcher currently has a long-poll open (name -> open poll count).
const listening = new Map();
function setListening(name, on) {
  const n = (listening.get(name) || 0) + (on ? 1 : -1);
  if (n > 0) listening.set(name, n); else listening.delete(name);
  emit('agents', listAgents());
}
function listAgents() {
  const agents = db.prepare('SELECT * FROM agents ORDER BY created_at').all();
  const open = db.prepare('SELECT * FROM blockers WHERE resolved_at IS NULL ORDER BY opened_at').all();
  for (const a of agents) {
    a.blockers = open.filter(b => b.agent === a.name);
    a.listening = listening.has(a.name);
  }
  return agents;
}
function getAgent(name) {
  return db.prepare('SELECT * FROM agents WHERE name = ?').get(name);
}
function insertAgent(a) {
  db.prepare(`INSERT INTO agents (name, role, responsibilities, folder, repo, worktree_branch, created_at)
              VALUES (@name, @role, @responsibilities, @folder, @repo, @worktree_branch, @created_at)`)
    .run({ repo: null, worktree_branch: null, ...a, created_at: Date.now() });
  // New agents only see messages posted after they joined.
  const max = db.prepare('SELECT COALESCE(MAX(id),0) m FROM messages').get().m;
  db.prepare('INSERT OR REPLACE INTO cursors (agent, last_id) VALUES (?, ?)').run(a.name, max);
  emit('agents', listAgents());
}
function updateAgent(name, fields) {
  const allowed = ['state', 'current_task', 'last_seen', 'pid'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return getAgent(name);
  if (fields.state && !STATES.includes(fields.state)) throw new Error(`bad state: ${fields.state}`);
  db.prepare(`UPDATE agents SET ${keys.map(k => `${k} = @${k}`).join(', ')} WHERE name = @name`)
    .run({ ...fields, name });
  emit('agents', listAgents());
  return getAgent(name);
}
function deleteAgent(name) {
  db.prepare('DELETE FROM agents WHERE name = ?').run(name);
  db.prepare('DELETE FROM cursors WHERE agent = ?').run(name);
  emit('agents', listAgents());
}

// ---------- messages ----------
function validRecipient(r) {
  return r === 'all' || r === 'human' || !!getAgent(r);
}
function postMessage({ from, to, type, subject, body = '', certainty, refs = null, reply_to = null }) {
  if (!from) throw new Error('from required');
  if (!Array.isArray(to)) to = [to].filter(Boolean);
  if (!to.length) throw new Error('to required');
  const bad = to.filter(r => !validRecipient(r));
  if (bad.length) throw new Error(`unknown recipient(s): ${bad.join(', ')}`);
  if (!MESSAGE_TYPES.includes(type)) throw new Error(`type must be one of ${MESSAGE_TYPES.join('|')}`);
  if (!CERTAINTY.includes(certainty)) throw new Error(`certainty must be confirmed|unverified`);
  if (!subject) throw new Error('subject required');
  const info = db.prepare(`INSERT INTO messages (ts, sender, recipients, type, subject, body, certainty, refs, reply_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(Date.now(), from, JSON.stringify(to), type, subject, body, certainty, refs ? JSON.stringify(refs) : null, reply_to);
  const msg = getMessage(info.lastInsertRowid);
  emit('message', msg);
  notifyWaiters();
  return msg;
}
function getMessage(id) {
  return rowToMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
}
function listMessages({ since = 0, agent, type, limit = 200 } = {}) {
  let sql = 'SELECT * FROM messages WHERE id > ?';
  const args = [since];
  if (type) { sql += ' AND type = ?'; args.push(type); }
  sql += ' ORDER BY id DESC LIMIT ?';
  args.push(Math.min(limit, 1000));
  let rows = db.prepare(sql).all(...args).map(rowToMessage).reverse();
  if (agent) rows = rows.filter(m => m.from === agent || m.to.includes(agent) || m.to.includes('all'));
  return rows;
}
function isForAgent(m, name) {
  return m.from !== name && (m.to.includes(name) || m.to.includes('all'));
}
function pendingFor(name) {
  const cur = db.prepare('SELECT last_id FROM cursors WHERE agent = ?').get(name);
  const since = cur ? cur.last_id : 0;
  return db.prepare('SELECT * FROM messages WHERE id > ? ORDER BY id').all(since)
    .map(rowToMessage).filter(m => isForAgent(m, name));
}
function ackUpTo(name, id) {
  db.prepare(`INSERT INTO cursors (agent, last_id) VALUES (?, ?)
              ON CONFLICT(agent) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`).run(name, id);
}
// Returns undelivered messages for agent and advances its cursor.
function takeInbox(name) {
  const msgs = pendingFor(name);
  if (msgs.length) ackUpTo(name, msgs[msgs.length - 1].id);
  return msgs;
}

// ---------- long-poll waiters ----------
const waiters = new Set();
function notifyWaiters() {
  for (const w of [...waiters]) w();
}
// Resolves with messages as soon as any arrive, or [] on timeout.
// Call the returned cancel() if the client disconnects so no messages are consumed unseen.
function waitForInbox(name, timeoutMs) {
  let cancel = () => {};
  const promise = new Promise(resolve => {
    const now = takeInbox(name);
    if (now.length) return resolve(now);
    let timer;
    const check = () => {
      const msgs = takeInbox(name);
      if (msgs.length) { cleanup(); resolve(msgs); }
    };
    const cleanup = () => { clearTimeout(timer); waiters.delete(check); };
    waiters.add(check);
    timer = setTimeout(() => { cleanup(); resolve([]); }, timeoutMs);
    cancel = () => { cleanup(); resolve([]); };
  });
  return { promise, cancel: () => cancel() };
}

// ---------- blockers ----------
function raiseBlocker({ agent, description, needs }) {
  if (!description) throw new Error('description required');
  if (!validRecipient(needs) || needs === 'all') throw new Error(`needs must be human, lead or an agent name`);
  const info = db.prepare('INSERT INTO blockers (agent, description, needs, opened_at) VALUES (?, ?, ?, ?)')
    .run(agent, description, needs, Date.now());
  updateAgent(agent, { state: 'blocked', last_seen: Date.now() });
  const to = [...new Set([needs, 'lead'])].filter(r => r !== agent);
  postMessage({ from: agent, to, type: 'blocker', subject: `BLOCKED #${info.lastInsertRowid}: ${description.slice(0, 80)}`,
    body: description, certainty: 'confirmed', refs: { blocker_id: info.lastInsertRowid } });
  return db.prepare('SELECT * FROM blockers WHERE id = ?').get(info.lastInsertRowid);
}
function resolveBlocker({ id, resolution = '', by }) {
  const b = db.prepare('SELECT * FROM blockers WHERE id = ?').get(id);
  if (!b) throw new Error(`no blocker ${id}`);
  if (b.resolved_at) return b;
  db.prepare('UPDATE blockers SET resolved_at = ?, resolution = ? WHERE id = ?').run(Date.now(), resolution, id);
  const stillOpen = db.prepare('SELECT COUNT(*) c FROM blockers WHERE agent = ? AND resolved_at IS NULL').get(b.agent).c;
  const agent = getAgent(b.agent);
  if (agent && !stillOpen && agent.state === 'blocked') updateAgent(b.agent, { state: 'working' });
  else emit('agents', listAgents());
  const to = [...new Set([b.agent, 'lead'])].filter(r => r !== by);
  if (to.length) postMessage({ from: by, to, type: 'decision', subject: `UNBLOCKED #${id}`,
    body: resolution || '(no detail)', certainty: 'confirmed', refs: { blocker_id: id } });
  return db.prepare('SELECT * FROM blockers WHERE id = ?').get(id);
}
function listBlockers({ open = true } = {}) {
  return db.prepare(`SELECT * FROM blockers ${open ? 'WHERE resolved_at IS NULL' : ''} ORDER BY opened_at DESC`).all();
}

module.exports = {
  db, MESSAGE_TYPES, CERTAINTY, STATES, NAME_RE,
  listAgents, setListening, getAgent, insertAgent, updateAgent, deleteAgent,
  postMessage, getMessage, listMessages, takeInbox, pendingFor, waitForInbox,
  raiseBlocker, resolveBlocker, listBlockers,
};
