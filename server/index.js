const path = require('path');
const express = require('express');
const cfg = require('./config');
const sse = require('./sse');
const store = require('./db');
const { createAgent } = require('./scaffold');
const launch = require('./launch');
const { denyFraming, checkHost, checkOrigin } = require('./guard');

const app = express();
app.use(denyFraming);
app.use(checkHost);
app.use('/api', checkOrigin);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(cfg.REPO_ROOT, 'public')));

const wrap = fn => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 400).json({ error: e.message });
  }
};
const need = (name) => {
  const a = store.getAgent(name);
  if (!a) { const e = new Error(`no agent ${name}`); e.status = 404; throw e; }
  return a;
};

// ---------- live events ----------
app.get('/api/events', (req, res) => {
  sse.attach(req, res);
  res.write(`event: agents\ndata: ${JSON.stringify(store.listAgents())}\n\n`);
  res.write(`event: tasks\ndata: ${JSON.stringify(store.listTasks())}\n\n`);
});

// ---------- agents ----------
app.get('/api/agents', wrap(() => store.listAgents()));
app.get('/api/agents/:name', wrap(req => need(req.params.name)));

app.post('/api/agents', wrap(req => createAgent(req.body || {})));

app.delete('/api/agents/:name', wrap(async req => {
  const a = need(req.params.name);
  await launch.stop(a);
  store.deleteAgent(a.name);
  return { ok: true, note: `registry entry removed; folder kept at ${a.folder}` };
}));

app.post('/api/agents/:name/status', wrap(req => {
  const agent = need(req.params.name);
  const { state, current_task, auto } = req.body || {};
  const fields = { last_seen: Date.now() };
  // Hook-driven (auto) idle/working updates must not hide an open blocker.
  const hasOpenBlocker = agent.state === 'blocked' &&
    store.listBlockers().some(b => b.agent === agent.name);
  if (state && !(auto && hasOpenBlocker && state !== 'offline')) fields.state = state;
  if (typeof current_task === 'string') fields.current_task = current_task;
  return store.updateAgent(req.params.name, fields);
}));

// Inbox: undelivered messages for the agent. ?wait=ms long-polls. ?peek=1 does not advance cursor.
// Both together: wait until there are unread messages, and leave them unread (the board watcher).
app.get('/api/agents/:name/inbox', wrap(async (req, res) => {
  const name = need(req.params.name).name;
  const peek = !!req.query.peek;
  const wait = Math.min(Number(req.query.wait || 0), 10 * 60 * 1000);
  if (!wait) return peek ? store.pendingFor(name) : store.takeInbox(name);
  const { promise, cancel } = store.waitForInbox(name, wait, { peek });
  store.setListening(name, true);
  res.on('close', () => { if (!res.writableEnded) cancel(); });
  let msgs;
  try { msgs = await promise; } finally { store.setListening(name, false); }
  if (res.destroyed) return;   // client gone; cancel() ran before any messages were taken
  return msgs;
}));

app.post('/api/agents/:name/start', wrap(req => launch.start(need(req.params.name))));
app.post('/api/agents/:name/stop', wrap(req => launch.stop(need(req.params.name))));

// ---------- messages ----------
app.get('/api/messages', wrap(req => store.listMessages({
  since: Number(req.query.since || 0),
  agent: req.query.agent,
  type: req.query.type,
  task_id: req.query.task_id === undefined ? undefined : Number(req.query.task_id),
  limit: Number(req.query.limit || 200),
})));
app.post('/api/messages', wrap(req => store.postMessage(req.body || {})));

// ---------- blockers ----------
app.get('/api/blockers', wrap(req => store.listBlockers({ open: req.query.all ? false : true })));
app.post('/api/blockers', wrap(req => {
  need((req.body || {}).agent);
  return store.raiseBlocker(req.body);
}));
app.post('/api/blockers/:id/resolve', wrap(req => store.resolveBlocker({
  id: Number(req.params.id), resolution: (req.body || {}).resolution, by: (req.body || {}).by || 'human',
})));

// ---------- tasks ----------
app.get('/api/tasks', wrap(() => store.listTasks()));
app.post('/api/tasks', wrap(req => store.createTask(req.body || {})));
app.patch('/api/tasks/:id', wrap(req => {
  const task = store.getTask(Number(req.params.id));
  if (!task) { const e = new Error(`no task ${req.params.id}`); e.status = 404; throw e; }
  return store.updateTask(task.id, req.body || {});
}));

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Express's own error pages replace the Content-Security-Policy header, so errors are answered here.
app.use((req, res) => res.status(404).json({ error: 'not found' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message });
});

if (require.main === module) {
  launch.reconcile();
  app.listen(cfg.PORT, cfg.HOST, () => console.log(`backplane on ${cfg.HUB_URL}`));
}

module.exports = app;
