// Starts/stops agents: a PowerShell running `claude`, as a tab in one Windows Terminal window, or in
// its own window when Windows Terminal is missing.
const { execFileSync } = require('child_process');
const fs = require('fs');
const store = require('./db');
const tab = require('./tab');

const STARTUP_PROMPT = 'Startup. Follow AGENTS.md. Act on any board messages shown above; if there are none and you have no task, end your turn.';

const { psQuote } = tab;

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 'wt' or 'windows'. HUB_TERMINAL forces one.
let terminal;
function getTerminal() {
  if (terminal) return terminal;
  if (['wt', 'windows'].includes(process.env.HUB_TERMINAL)) return (terminal = process.env.HUB_TERMINAL);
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

// Starts in progress, by agent name. The hub answers other requests while a tab starts, so a second start
// joins the first one, and stop cancels it.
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
  if (alive(agent.pid)) return { ok: true, pid: agent.pid, note: 'already running' };
  if (!fs.existsSync(agent.folder)) throw new Error(`folder missing: ${agent.folder}`);
  const useTab = getTerminal() === 'wt' && tab.canTab(agent.folder);
  if (getTerminal() === 'wt' && !useTab) console.log(`${agent.name}: folder has a character that breaks a tab start, using a separate window: ${agent.folder}`);
  const pid = useTab ? await startTab(agent, signal) : startWindow(agent);
  store.updateAgent(agent.name, { pid, state: 'idle', last_seen: Date.now() });
  return { ok: true, pid };
}

// Kills the agent's shell and everything under it. In Windows Terminal that closes only its tab.
async function stop({ name }) {
  const current = starting.get(name);
  if (current) {
    current.abort.abort();
    await current.promise.catch(() => {}); // it may still have got a pid, which is then in the database
  }
  const agent = store.getAgent(name);
  if (!agent) return { ok: true }; // removed meanwhile
  if (alive(agent.pid)) {
    try { execFileSync('taskkill', ['/PID', String(agent.pid), '/T', '/F'], { stdio: 'pipe' }); } catch { /* already gone */ }
  }
  store.updateAgent(agent.name, { pid: null, state: 'offline' });
  return { ok: true };
}

// Mark agents whose shell has gone (window or tab closed) as offline. Agents started by hand have no
// pid; their state comes from hooks only.
function reconcile() {
  for (const a of store.listAgents()) {
    if (a.pid && !alive(a.pid)) store.updateAgent(a.name, { pid: null, state: 'offline' });
  }
}

setInterval(reconcile, 30000).unref();

module.exports = { start, stop, reconcile, alive, getTerminal, WT_WINDOW: tab.WT_WINDOW };
