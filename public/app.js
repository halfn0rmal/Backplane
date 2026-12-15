// Agent Hub dashboard. Plain JS, no build.
const state = { agents: [], messages: [], lastId: 0 };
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
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${t.dataset.view}`));
}));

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
  const focused = document.activeElement?.closest?.('form[data-blocker]');
  const focusKey = focused ? `${focused.parentElement.parentElement.id}:${focused.dataset.blocker}` : null;
  renderAgentsInner();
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
      <details><summary class="meta">responsibilities</summary><div class="resp">${esc(a.responsibilities)}</div><div class="meta">${esc(a.folder)}</div></details>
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
      ${m.reply_to ? `<span>re #${m.reply_to}</span>` : ''}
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
  es.addEventListener('open', () => { $('#conn').className = 'conn on'; $('#conn').textContent = 'live'; loadMessages(); });
  es.addEventListener('error', () => { $('#conn').className = 'conn off'; $('#conn').textContent = 'reconnecting'; });
  es.addEventListener('agents', e => { state.agents = JSON.parse(e.data); renderAgents(); });
  es.addEventListener('message', e => addMessage(JSON.parse(e.data)));
}

connect();
setInterval(renderAgents, 30000); // refresh "seen x ago"
