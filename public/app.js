// Backplane dashboard. Plain JS, no build.
const state = { agents: [], messages: [], lastId: 0, tasks: null };
const TYPES = ['order', 'request', 'impact', 'info', 'blocker', 'review', 'decision', 'status'];

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(method, path, body) {
  const res = await fetch(path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// ---------- tabs ----------
function showView(view) {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
  $('#chat').classList.toggle('active', view === 'lead');
  if (view === 'lead') $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => showView(t.dataset.view)));
// The Lead tab exists only on narrow screens; wide screens always show the Lead panel. Matches style.css.
matchMedia('(max-width: 900px)').addEventListener('change', e => {
  if (!e.matches && $('#chat').classList.contains('active')) showView('team');
});

// ---------- team ----------
function blockerHtml(b) {
  return `<div class="blocker">
    <div class="bh">#${b.id} ${esc(b.agent)} needs ${esc(b.needs)} · ${ago(b.opened_at)}</div>
    <div class="bd">${esc(b.description)}</div>
    <form data-blocker="${b.id}"><input placeholder="Resolution / answer" required><button class="primary">Resolve</button></form>
  </div>`;
}

function renderAgents() {
  // Live updates re-render cards; keep any half-typed blocker answers and focus.
  const drafts = {};
  document.querySelectorAll('form[data-blocker] input').forEach(i => { if (i.value) drafts[i.closest('form').dataset.blocker] = i.value; });
  const openDetails = new Set([...document.querySelectorAll('#cards details[open]')].map(d => d.dataset.agent));
  const focused = document.activeElement?.closest?.('form[data-blocker]');
  const focusKey = focused ? `${focused.parentElement.parentElement.id}:${focused.dataset.blocker}` : null;
  renderAgentsInner();
  document.querySelectorAll('#cards details').forEach(d => { d.open = openDetails.has(d.dataset.agent); });
  document.querySelectorAll('form[data-blocker]').forEach(f => {
    const i = f.querySelector('input');
    if (drafts[f.dataset.blocker]) i.value = drafts[f.dataset.blocker];
    if (focusKey === `${f.parentElement.parentElement.id}:${f.dataset.blocker}`) i.focus();
  });
}

function renderAgentsInner() {
  const counts = {};
  for (const a of state.agents) counts[a.state] = (counts[a.state] || 0) + 1;
  const nBlockers = state.agents.reduce((n, a) => n + a.blockers.length, 0);
  $('#summary').innerHTML = `<span><b>${state.agents.length}</b> agents</span>` +
    ['working', 'idle', 'blocked', 'offline'].map(s => `<span><b>${counts[s] || 0}</b> ${s}</span>`).join('') +
    `<span><b>${nBlockers}</b> open blockers</span>`;

  $('#cards').innerHTML = state.agents.length ? state.agents.map(a => {
    const running = !!a.pid;
    return `<article class="card ${esc(a.state)}">
      <div class="card-head"><span class="name">${esc(a.name)}</span><span class="role">${esc(a.role)}</span><span class="badge ${esc(a.state)}">${esc(a.state)}</span></div>
      <div class="task ${a.current_task ? '' : 'empty'}">${esc(a.current_task || 'no task')}</div>
      ${a.state !== 'offline' && !a.listening ? `<div class="warn" title="Board messages reach this agent only after its current turn ends, or via tool calls while working.">not listening to board${a.state === 'idle' ? ' — idle at its prompt; type in its window or restart it' : ''}</div>` : ''}
      <div class="meta">${a.listening ? '<span class="ok">listening</span> · ' : ''}seen ${ago(a.last_seen)}${a.worktree_branch ? ` · ${esc(a.worktree_branch)}` : ''}${a.pid ? ` · pid ${a.pid}` : ''}</div>
      <details data-agent="${esc(a.name)}"><summary class="meta">responsibilities${a.constraints ? ' and constraints' : ''}</summary>
        <div class="resp">${esc(a.responsibilities)}</div>
        ${a.constraints ? `<div class="resp"><b>Constraints</b>\n${esc(a.constraints)}</div>` : ''}<div class="meta">${esc(a.folder)}</div></details>
      ${a.blockers.map(blockerHtml).join('')}
      <div class="card-actions">
        <button data-act="start" data-name="${esc(a.name)}" ${running ? 'disabled' : ''}>Start</button>
        <button data-act="stop" data-name="${esc(a.name)}" ${running || a.state !== 'offline' ? '' : 'disabled'}>Stop</button>
        <button data-act="remove" data-name="${esc(a.name)}" class="danger">Remove</button>
      </div>
    </article>`;
  }).join('') : '<p class="empty-note">No agents. Run <code>npm run seed</code> or add one.</p>';

  const humanBlockers = state.agents.flatMap(a => a.blockers).filter(b => b.needs === 'human');
  $('#human-blockers').innerHTML = humanBlockers.map(blockerHtml).join('');
  $('#lead-count').textContent = humanBlockers.length ? ` (${humanBlockers.length} blocked)` : '';

  const sel = $('#f-agent'), cur = sel.value;
  sel.innerHTML = '<option value="">All agents</option><option value="human">human</option>' +
    state.agents.map(a => `<option ${a.name === cur ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  sel.value = cur;
}

document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const { act, name } = b.dataset;
  if (act === 'remove' && !confirm(`Remove ${name} from the team? Its folder is kept.`)) return;
  b.disabled = true;
  try {
    if (act === 'remove') await api('DELETE', `/api/agents/${name}`);
    else await api('POST', `/api/agents/${name}/${act}`);
  } catch (err) { alert(`${act} ${name}: ${err.message}`); }
  finally { b.disabled = false; }
});

document.addEventListener('submit', async e => {
  const f = e.target.closest('form[data-blocker]');
  if (!f) return;
  e.preventDefault();
  const input = f.querySelector('input');
  try {
    await api('POST', `/api/blockers/${f.dataset.blocker}/resolve`, { resolution: input.value, by: 'human' });
  } catch (err) { alert(err.message); }
});

// ---------- messages ----------
function msgHtml(m, { compact = false } = {}) {
  const refs = m.refs ? `<div class="mr">${esc(Object.entries(m.refs).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · '))}</div>` : '';
  return `<li class="msg ${m.from === 'human' ? 'mine' : ''}">
    <div class="mh"><span>#${m.id}</span><b>${esc(m.from)}</b>${compact ? '' : `→ ${esc(m.to.join(', '))}`}
      <span class="mt ${esc(m.type)}">${esc(m.type)}</span>
      ${m.certainty === 'unverified' ? '<span class="unv">unverified</span>' : ''}
      ${m.reply_to ? `<span>re #${esc(m.reply_to)}</span>` : ''}
      <span>${time(m.ts)}</span></div>
    <div class="ms">${esc(m.subject)}</div>
    ${m.body ? `<div class="mb">${esc(m.body)}</div>` : ''}${refs}
  </li>`;
}

const isChat = m => (m.from === 'human' && m.to.includes('lead')) || m.to.includes('human');

function renderFeed() {
  const fa = $('#f-agent').value, ft = $('#f-type').value, hideHub = $('#f-hub').checked;
  const rows = state.messages.filter(m =>
    (!fa || m.from === fa || m.to.includes(fa) || m.to.includes('all')) &&
    (!ft || m.type === ft) && !(hideHub && m.from === 'hub'));
  $('#feed').innerHTML = rows.slice().reverse().map(m => msgHtml(m)).join('') || '<p class="empty-note">No messages.</p>';
}

function renderChat() {
  const log = $('#chat-log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = state.messages.filter(isChat).map(m => msgHtml(m, { compact: true })).join('') ||
    '<p class="empty-note">No messages with lead yet.</p>';
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function addMessage(m) {
  if (m.id <= state.lastId) return;
  state.messages.push(m);
  state.lastId = m.id;
  if (state.messages.length > 2000) state.messages.splice(0, state.messages.length - 2000);
  renderFeed(); renderChat();
  if (openTaskId !== null && taskOf(m) === openTaskId) renderTaskMessages();
}

$('#f-type').innerHTML += TYPES.map(t => `<option>${t}</option>`).join('');
['#f-agent', '#f-type', '#f-hub'].forEach(s => $(s).addEventListener('change', renderFeed));

$('#chat-form').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('#chat-input').value.trim();
  if (!text) return;
  const [subject, ...rest] = text.split('\n');
  try {
    await api('POST', '/api/messages', {
      from: 'human', to: ['lead'], type: 'order', certainty: 'confirmed',
      subject: subject.slice(0, 140), body: (subject.length > 140 ? subject.slice(140) + '\n' : '') + rest.join('\n'),
    });
    $('#chat-input').value = '';
    const log = $('#chat-log'); log.scrollTop = log.scrollHeight;
  } catch (err) { alert(err.message); }
});
$('#chat-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chat-form').requestSubmit(); }
});

// ---------- tasks ----------
const STATUSES = [['todo', 'To do'], ['in_progress', 'In progress'], ['review', 'Review'], ['done', 'Done'], ['cancelled', 'Cancelled']];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const FLOW = ['todo', 'in_progress', 'review', 'done']; // the arrows on a card step through these
const DONE_LIMIT = 20;
const UNASSIGNED = ' '; // not a valid agent name
let showAllDone = false, dragId = null, openTaskId = null, taskMessages = [];

const findTask = id => (state.tasks || []).find(t => t.id === id);
const taskOf = m => m.refs?.task_id == null ? null : Number(m.refs.task_id);
const repoName = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
const isBlocked = t => t.status === 'in_progress' &&
  !!state.agents.find(a => a.name === t.assignee)?.blockers.length;

function taskCardHtml(t) {
  const step = FLOW.indexOf(t.status);
  const arrow = (dir, label) => {
    const to = step < 0 ? null : FLOW[step + dir];
    const name = to ? `Move #${t.id} to ${STATUS_LABEL[to]}` : `#${t.id} cannot move ${dir < 0 ? 'left' : 'right'}`;
    return `<button data-task="${t.id}" data-ctl="${dir}" ${to ? `data-to="${to}"` : 'disabled'} aria-label="${name}" title="${name}">${label}</button>`;
  };
  const repo = repoName(t.repo);
  return `<li class="tcard ${isBlocked(t) ? 'is-blocked' : ''}" draggable="true" data-id="${t.id}">
    <button class="ttitle" data-task="${t.id}" data-ctl="open">${esc(t.title)}</button>
    <div class="tmeta"><span>#${t.id}</span><span>${esc(t.assignee || 'unassigned')}</span>
      ${repo ? `<span title="${esc(t.repo)}">${esc(repo)}</span>` : ''}</div>
    <div class="tfoot"><span class="meta" title="Created ${esc(new Date(t.created_at).toLocaleString())}">${ago(t.created_at)}</span>
      ${isBlocked(t) ? '<span class="badge blocked">Blocked</span>' : ''}
      <span class="tarrows">${arrow(-1, '←')}${arrow(1, '→')}</span></div>
  </li>`;
}

function renderAssignees() {
  const sel = $('#t-assignee'), cur = sel.value;
  const names = new Set(state.agents.map(a => a.name));
  for (const t of state.tasks || []) if (t.assignee) names.add(t.assignee);
  if (cur && cur !== UNASSIGNED) names.add(cur);
  const html = `<option value="">All assignees</option><option value="${UNASSIGNED}">Unassigned</option>` +
    [...names].sort().map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  if (sel.dataset.html === html) return; // rebuilding would close an open dropdown
  sel.dataset.html = html;
  sel.innerHTML = html;
  sel.value = cur;
}

function renderBoard() {
  if (dragId !== null) return; // replacing the cards would cancel the drag; dragend renders
  renderAssignees();
  const board = $('#kanban');
  if (!state.tasks) { board.innerHTML = '<p class="empty-note">Loading tasks…</p>'; return; }
  const who = $('#t-assignee').value;
  const shown = state.tasks.filter(t => !who || (who === UNASSIGNED ? !t.assignee : t.assignee === who));
  const cols = STATUSES.filter(([s]) => s !== 'cancelled' || $('#t-cancelled').checked);

  const active = document.activeElement;
  const focus = board.contains(active) ? { ...active.dataset } : null;
  board.style.setProperty('--cols', cols.length);
  board.innerHTML = (state.tasks.length ? '' : '<p class="empty-note board-empty">No tasks yet. Tasks appear here when they are created.</p>') +
    cols.map(([s, label]) => {
      const finished = s === 'done' || s === 'cancelled';
      const all = shown.filter(t => t.status === s)
        .sort((a, b) => finished ? b.updated_at - a.updated_at || b.id - a.id : a.created_at - b.created_at || a.id - b.id);
      const rows = s === 'done' && !showAllDone ? all.slice(0, DONE_LIMIT) : all;
      const more = s === 'done' && all.length > DONE_LIMIT
        ? `<button data-ctl="done-more">${showAllDone ? `Show latest ${DONE_LIMIT}` : `Show all ${all.length}`}</button>` : '';
      return `<section class="col" data-status="${s}" aria-label="${label}">
        <h2>${label} <span class="count">${all.length}</span></h2>
        <ul>${rows.map(taskCardHtml).join('') || '<li class="empty-note">No tasks</li>'}</ul>${more}
      </section>`;
    }).join('');
  if (focus?.ctl) {
    const own = focus.task ? `[data-task="${focus.task}"]` : '';
    const same = board.querySelector(`${own}[data-ctl="${focus.ctl}"]:not(:disabled)`);
    (same || (own && board.querySelector(`${own}[data-ctl="open"]`)))?.focus();
  }
}

async function moveTask(id, status, errorEl = $('#board-error')) {
  const t = findTask(id);
  if (!t || t.status === status) return;
  errorEl.textContent = '';
  try {
    const saved = await api('PATCH', `/api/tasks/${id}`, { status });
    const i = state.tasks.findIndex(x => x.id === id);
    // The live event may already have delivered this change, or a later one.
    if (i >= 0 && saved.updated_at >= state.tasks[i].updated_at) state.tasks[i] = saved;
    $('#board-live').textContent = `#${id} moved to ${STATUS_LABEL[status]}`;
    renderBoard(); renderTask();
  } catch (err) { errorEl.textContent = `Could not move #${id}: ${err.message}`; }
}

const kanban = $('#kanban');
kanban.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (b?.dataset.ctl === 'done-more') { showAllDone = !showAllDone; renderBoard(); return; }
  if (b?.dataset.to) { moveTask(Number(b.dataset.task), b.dataset.to); return; }
  const card = e.target.closest('.tcard');
  if (card && !e.target.closest('.tarrows')) openTask(Number(card.dataset.id));
});
kanban.addEventListener('dragstart', e => {
  const card = e.target.closest?.('.tcard');
  if (!card) return;
  dragId = Number(card.dataset.id);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', `#${dragId}`);
  card.classList.add('dragging');
});
const markDrop = col => document.querySelectorAll('.col').forEach(c => c.classList.toggle('drop', c === col));
kanban.addEventListener('dragover', e => {
  if (dragId === null) return;
  const col = e.target.closest('.col');
  markDrop(col);
  if (col) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
});
kanban.addEventListener('dragleave', e => { if (!kanban.contains(e.relatedTarget)) markDrop(null); });
kanban.addEventListener('drop', e => {
  const col = e.target.closest('.col');
  if (dragId === null || !col) return;
  e.preventDefault();
  moveTask(dragId, col.dataset.status);
});
kanban.addEventListener('dragend', () => { dragId = null; renderBoard(); });
$('#t-assignee').addEventListener('change', renderBoard);
$('#t-cancelled').addEventListener('change', renderBoard);

// ---------- task detail ----------
const taskDlg = $('#task-dialog');
$('#task-status').innerHTML = STATUSES.map(([s, label]) => `<option value="${s}">${label}</option>`).join('');

async function openTask(id) {
  const t = findTask(id);
  if (!t) return;
  openTaskId = id;
  taskMessages = [];
  $('#task-error').textContent = '';
  $('#task-status').dataset.for = '';
  renderTask(); renderTaskMessages();
  taskDlg.showModal();
  taskDlg.scrollTop = 0;
  try {
    const msgs = await api('GET', `/api/messages?task_id=${id}&limit=1000`);
    if (openTaskId !== id) return;
    taskMessages = msgs;
    renderTaskMessages();
  } catch (err) { if (openTaskId === id) $('#task-error').textContent = `Could not load messages: ${err.message}`; }
}

function renderTask() {
  const t = findTask(openTaskId);
  if (!t) return;
  $('#task-title').textContent = `#${t.id} ${t.title}`;
  const rows = [
    ['Assignee', t.assignee || 'unassigned'], ['Repo', t.repo], ['Branch', t.branch], ['Created by', t.created_by],
    ['From message', t.source_message_id ? `#${t.source_message_id}` : ''],
    ['Created', new Date(t.created_at).toLocaleString()], ['Updated', new Date(t.updated_at).toLocaleString()],
  ];
  $('#task-meta').innerHTML = `${isBlocked(t) ? '<span class="badge blocked">Blocked</span>' : ''}
    <dl>${rows.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  $('#task-desc').textContent = t.description || 'No description.';
  // Follow the task's real status, but keep a choice the user has not submitted yet.
  const sel = $('#task-status'), key = `${t.id}:${t.status}`;
  if (sel.dataset.for !== key) { sel.value = t.status; sel.dataset.for = key; }
}

function renderTaskMessages() {
  const byId = new Map([...taskMessages, ...state.messages].filter(m => taskOf(m) === openTaskId).map(m => [m.id, m]));
  $('#task-messages').innerHTML = [...byId.values()].sort((a, b) => a.id - b.id).map(m => msgHtml(m)).join('') ||
    '<li class="empty-note">No messages for this task.</li>';
}

$('#task-move').addEventListener('submit', e => {
  e.preventDefault();
  moveTask(openTaskId, $('#task-status').value, $('#task-error'));
});
$('#task-close').addEventListener('click', () => taskDlg.close());
taskDlg.addEventListener('click', e => { if (e.target === taskDlg) taskDlg.close(); }); // backdrop
taskDlg.addEventListener('close', () => {
  const id = openTaskId;
  openTaskId = null;
  kanban.querySelector(`[data-task="${id}"][data-ctl="open"]`)?.focus();
});

// Live events deliver tasks; this only covers a hub that does not send them.
async function loadTasks() {
  try {
    const tasks = await api('GET', '/api/tasks');
    if (!state.tasks) { state.tasks = tasks; renderBoard(); }
  } catch (err) {
    if (!state.tasks) $('#board-error').textContent = `Could not load tasks: ${err.message}. If the hub was just updated, restart it.`;
  }
}

// ---------- add agent ----------
const dlg = $('#add-dialog');
$('#add-agent-btn').addEventListener('click', () => { $('#add-error').textContent = ''; dlg.showModal(); });
$('#add-cancel').addEventListener('click', () => dlg.close());
$('#add-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#add-submit').disabled = true;
  try {
    await api('POST', '/api/agents', {
      name: f.get('name').trim(), role: f.get('role').trim(), responsibilities: f.get('responsibilities').trim(),
      constraints: f.get('constraints').trim(),
      repo: f.get('repo').trim() || undefined, worktree: f.get('worktree') === 'on',
    });
    e.target.reset();
    dlg.close();
  } catch (err) { $('#add-error').textContent = err.message; }
  finally { $('#add-submit').disabled = false; }
});

// ---------- live ----------
async function loadMessages() {
  const msgs = await api('GET', `/api/messages?since=${state.lastId}&limit=1000`);
  msgs.forEach(addMessage);
  renderFeed(); renderChat();
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('open', () => { $('#conn').className = 'conn on'; $('#conn').textContent = 'live'; loadMessages(); loadTasks(); });
  es.addEventListener('error', () => { $('#conn').className = 'conn off'; $('#conn').textContent = 'reconnecting'; });
  es.addEventListener('agents', e => { state.agents = JSON.parse(e.data); renderAgents(); renderBoard(); });
  es.addEventListener('tasks', e => { state.tasks = JSON.parse(e.data); $('#board-error').textContent = ''; renderBoard(); renderTask(); });
  es.addEventListener('message', e => addMessage(JSON.parse(e.data)));
}

connect();
setInterval(() => { renderAgents(); renderBoard(); }, 30000); // refresh "x ago"
