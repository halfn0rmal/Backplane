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
  constraints TEXT NOT NULL DEFAULT '',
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
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',
  assignee TEXT,
  created_by TEXT NOT NULL,
  source_message_id INTEGER,
  repo TEXT,
  branch TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

const MESSAGE_TYPES = ['order', 'request', 'impact', 'info', 'blocker', 'review', 'decision', 'status'];
const CERTAINTY = ['confirmed', 'unverified'];
const STATES = ['offline', 'idle', 'working', 'blocked'];
// Databases created before agents had constraints.
if (!db.pragma('table_info(agents)').some(c => c.name === 'constraints')) {
  db.exec("ALTER TABLE agents ADD COLUMN constraints TEXT NOT NULL DEFAULT ''");
}

const TASK_STATUSES = ['todo', 'in_progress', 'review', 'done', 'cancelled'];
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
  db.prepare(`INSERT INTO agents (name, role, responsibilities, constraints, folder, repo, worktree_branch, created_at)
              VALUES (@name, @role, @responsibilities, @constraints, @folder, @repo, @worktree_branch, @created_at)`)
    .run({ constraints: '', repo: null, worktree_branch: null, ...a, created_at: Date.now() });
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
// Keeps the agent's tasks. Unfinished ones become unassigned; finished ones keep its name as history.
function deleteAgent(name) {
  const freed = db.transaction(() => {
    db.prepare('DELETE FROM agents WHERE name = ?').run(name);
    db.prepare('DELETE FROM cursors WHERE agent = ?').run(name);
    return db.prepare(`UPDATE tasks SET assignee = NULL, updated_at = ?
      WHERE assignee = ? AND status NOT IN ('done', 'cancelled')`).run(Date.now(), name).changes;
  })();
  emit('agents', listAgents());
  if (freed) emit('tasks', listTasks());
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
function listMessages({ since = 0, agent, type, task_id, limit = 200 } = {}) {
  let sql = 'SELECT * FROM messages WHERE id > ?';
  const args = [since];
  if (type) { sql += ' AND type = ?'; args.push(type); }
  if (task_id !== undefined) { sql += " AND json_extract(refs, '$.task_id') = ?"; args.push(task_id); }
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
// Resolves with messages as soon as any arrive, or [] on timeout. peek: leave them unread.
// Call the returned cancel() if the client disconnects so no messages are consumed unseen.
function waitForInbox(name, timeoutMs, { peek = false } = {}) {
  const get = () => (peek ? pendingFor(name) : takeInbox(name));
  let cancel = () => {};
  const promise = new Promise(resolve => {
    const now = get();
    if (now.length) return resolve(now);
    let timer;
    const check = () => {
      const msgs = get();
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

// ---------- tasks ----------
function listTasks() {
  return db.prepare('SELECT * FROM tasks ORDER BY id').all();
}
function getTask(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}
// Throws unless every field present in f is valid. undefined means "not given".
function checkTaskFields(f, current = {}) {
  if (f.title !== undefined && (typeof f.title !== 'string' || !f.title.trim())) throw new Error('title required');
  if (f.description !== undefined && typeof f.description !== 'string') throw new Error('description must be a string');
  if (f.status !== undefined && !TASK_STATUSES.includes(f.status)) throw new Error(`status must be one of ${TASK_STATUSES.join('|')}`);
  for (const k of ['repo', 'branch']) {
    if (f[k] !== undefined && f[k] !== null && typeof f[k] !== 'string') throw new Error(`${k} must be a string or null`);
  }
  if (f.source_message_id !== undefined && f.source_message_id !== null && !Number.isSafeInteger(f.source_message_id)) {
    throw new Error('source_message_id must be an integer or null');
  }
  // A finished task may still name a removed agent; sending that name back unchanged is fine.
  if (f.assignee !== undefined && f.assignee !== null && f.assignee !== current.assignee &&
      (typeof f.assignee !== 'string' || !getAgent(f.assignee))) throw new Error(`unknown assignee: ${f.assignee}`);
}
function createTask(f) {
  if (f.title === undefined) throw new Error('title required');
  if (f.created_by !== undefined && typeof f.created_by !== 'string') throw new Error('created_by must be a string');
  checkTaskFields(f);
  const t = { title: f.title, description: '', status: 'todo', assignee: null, created_by: 'human', source_message_id: null, repo: null, branch: null };
  for (const k of Object.keys(t)) if (f[k] !== undefined) t[k] = f[k];
  const info = db.prepare(`INSERT INTO tasks
    (title, description, status, assignee, created_by, source_message_id, repo, branch, created_at, updated_at)
    VALUES (@title, @description, @status, @assignee, @created_by, @source_message_id, @repo, @branch, @now, @now)`)
    .run({ ...t, now: Date.now() });
  emit('tasks', listTasks());
  return getTask(info.lastInsertRowid);
}
function updateTask(id, f) {
  const current = getTask(id);
  checkTaskFields(f, current);
  const allowed = ['title', 'description', 'status', 'assignee', 'source_message_id', 'repo', 'branch'];
  const keys = allowed.filter(k => f[k] !== undefined);
  if (!keys.length) throw new Error(`nothing to update; fields: ${allowed.join(', ')}`);
  const next = { ...current, ...Object.fromEntries(keys.map(k => [k, f[k]])) };
  // Reopening a finished task whose assignee was removed leaves it unassigned.
  if (!['done', 'cancelled'].includes(next.status) && next.assignee && !getAgent(next.assignee)) next.assignee = null;
  db.prepare(`UPDATE tasks SET ${allowed.map(k => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = @id`)
    .run({ ...next, now: Date.now() });
  emit('tasks', listTasks());
  return getTask(id);
}

module.exports = {
  db, MESSAGE_TYPES, CERTAINTY, STATES, TASK_STATUSES, NAME_RE,
  listAgents, setListening, getAgent, insertAgent, updateAgent, deleteAgent,
  postMessage, getMessage, listMessages, takeInbox, pendingFor, waitForInbox,
  raiseBlocker, resolveBlocker, listBlockers,
  listTasks, getTask, createTask, updateTask,
};
