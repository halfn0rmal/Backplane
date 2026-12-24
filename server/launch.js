// Starts/stops agents running `claude`. Windows: a PowerShell in a tab of one Windows Terminal window, or in
// its own window when Windows Terminal is missing (tab.js). Elsewhere: a tmux session (tmux.js).
const { execFileSync } = require('child_process');
const fs = require('fs');
const store = require('./db');
const tab = require('./tab');
const tmux = require('./tmux');

// HUB_TERMINAL=wt|windows|tmux overrides the platform, so tests can run any path on any system.
const FORCED = ['wt', 'windows', 'tmux'].includes(process.env.HUB_TERMINAL) ? process.env.HUB_TERMINAL : null;
const USE_TMUX = FORCED ? FORCED === 'tmux' : process.platform !== 'win32';

const STARTUP_PROMPT = 'Startup. Follow AGENTS.md. Act on any board messages shown above; if there are none and you have no task, end your turn.';

const { psQuote } = tab;

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 'wt' or 'windows'; not used with tmux.
let terminal;
function getTerminal() {
  if (terminal) return terminal;
  if (FORCED) return (terminal = FORCED);
  try {
    execFileSync('where', ['wt.exe'], { stdio: 'pipe' });
    terminal = 'wt';
  } catch {
    terminal = 'windows';
    console.log('Windows Terminal (wt.exe) not found: agents start in separate PowerShell windows');
  }
  return terminal;
}

// Command run in the agent's PowerShell: set title, cd to agent folder, run claude with a startup prompt.
// The prompt matters: the board watcher starts when a turn ends.
const innerCommand = agent =>
  `$Host.UI.RawUI.WindowTitle = ${psQuote('agent: ' + agent.name)}; Set-Location -LiteralPath ${psQuote(agent.folder)}; claude ${psQuote(STARTUP_PROMPT)}`;

function startWindow(agent) {
  const outer = `(Start-Process powershell -PassThru -WorkingDirectory ${psQuote(agent.folder)} -ArgumentList '-NoExit','-Command',${psQuote(innerCommand(agent))}).Id`;
  return Number(execFileSync('powershell', ['-NoProfile', '-Command', outer], { encoding: 'utf8' }).trim());
}

// wt returns before the tab's shell exists. The tab runs a start script that writes its own pid to a
// file in the agent folder; see tab.js.
async function startTab(agent, signal) {
  tab.writeStartScript({ name: agent.name, folder: agent.folder, prompt: STARTUP_PROMPT });
  try { execFileSync('wt.exe', tab.tabArgs(agent), { stdio: 'pipe' }); } catch (e) {
    await tab.cancelStart(agent.folder);
    throw e;
  }
  return tab.waitForPid(agent.folder, { signal });
}

// For an agent the hub has just killed. Its last hook call may still wait in the hub's queue, because killing
// blocks the hub, and would set it back to idle. So check again once the queue has been read.
function markKilled(name) {
  store.updateAgent(name, { pid: null, state: 'offline' });
  setTimeout(() => {
    const now = store.getAgent(name);
    if (now && !now.pid && now.state !== 'offline' && !starting.has(name)) store.updateAgent(name, { state: 'offline' });
  }, 500).unref();
}

function startTmux(agent) {
  const attach = tmux.attachCommand(agent.name);
  const [running] = tmux.sessionPids(agent.name);
  if (running) {
    // The hub can lack the pid, e.g. after its database was replaced.
    if (agent.pid !== running) store.updateAgent(agent.name, { pid: running });
    return { ok: true, pid: running, note: 'already running', attach };
  }
  if (!fs.existsSync(agent.folder)) throw new Error(`folder missing: ${agent.folder}`);
  let pid;
  try { pid = tmux.startAgent({ name: agent.name, folder: agent.folder, prompt: STARTUP_PROMPT }); } catch (e) {
    if (e.sessionKilled) markKilled(agent.name);
    throw e;
  }
  store.updateAgent(agent.name, { pid, state: 'idle', last_seen: Date.now() });
  return { ok: true, pid, attach };
}

// Starts in progress, by agent name. The hub answers other requests while a tab starts, so a second start
// joins the first one, and stop cancels it. Window and tmux starts are synchronous: other requests wait.
const starting = new Map();

async function start(agent) {
  const current = starting.get(agent.name);
  // No note: start_agent takes a note on an offline agent to mean an old window is still open.
  if (current) return { ...await current.promise, joined: true };
  const abort = new AbortController();
  const promise = launchAgent(agent, abort.signal);
  starting.set(agent.name, { promise, abort });
  try { return await promise; } finally { starting.delete(agent.name); }
}

async function launchAgent(agent, signal) {
  if (USE_TMUX) return startTmux(agent);
  if (alive(agent.pid)) return { ok: true, pid: agent.pid, note: 'already running' };
  if (!fs.existsSync(agent.folder)) throw new Error(`folder missing: ${agent.folder}`);
  const useTab = getTerminal() === 'wt' && tab.canTab(agent.folder);
  if (getTerminal() === 'wt' && !useTab) console.log(`${agent.name}: folder has a character that breaks a tab start, using a separate window: ${agent.folder}`);
  const pid = useTab ? await startTab(agent, signal) : startWindow(agent);
  store.updateAgent(agent.name, { pid, state: 'idle', last_seen: Date.now() });
  return { ok: true, pid };
}

// Kills the agent's shell and everything under it. In Windows Terminal that closes only its tab.
// With tmux, closes the agent's session and kills what runs in it.
async function stop({ name }) {
  const current = starting.get(name);
  if (current) {
    current.abort.abort();
    await current.promise.catch(() => {}); // it may still have got a pid, which is then in the database
  }
  const agent = store.getAgent(name);
  if (!agent) return { ok: true }; // removed meanwhile
  if (USE_TMUX) {
    try { tmux.killSession(name); } catch (e) {
      throw new Error(`${name} not stopped, its session may still be running: ${e.message}`);
    }
  } else if (alive(agent.pid)) {
    try { execFileSync('taskkill', ['/PID', String(agent.pid), '/T', '/F'], { stdio: 'pipe' }); } catch { /* already gone */ }
  }
  markKilled(agent.name);
  return { ok: true };
}

// Mark agents whose shell has gone (window, tab or tmux session closed) as offline. Agents started by hand
// have no pid; their state comes from hooks only.
function reconcile() {
  if (USE_TMUX) return reconcileTmux();
  for (const a of store.listAgents()) {
    if (a.pid && !alive(a.pid)) store.updateAgent(a.name, { pid: null, state: 'offline' });
  }
}

async function reconcileTmux() {
  const before = store.listAgents().filter(a => a.pid);
  if (!before.length) return;
  try {
    const open = new Set(await tmux.sessionNames());
    for (const { name, pid } of before) {
      const now = store.getAgent(name);
      // A different pid: started or stopped while tmux was answering.
      if (now && now.pid === pid && !open.has(name)) store.updateAgent(name, { pid: null, state: 'offline' });
    }
  } catch (e) {
    console.error(`could not check the agents' sessions: ${e.message}`);
  }
}

setInterval(reconcile, 30000).unref();

module.exports = { start, stop, reconcile, alive, getTerminal, WT_WINDOW: tab.WT_WINDOW };
