// Starts/stops agent PowerShell windows running `claude`.
const { execFileSync } = require('child_process');
const fs = require('fs');
const store = require('./db');

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function start(agent) {
  if (alive(agent.pid)) return { ok: true, pid: agent.pid, note: 'already running' };
  if (!fs.existsSync(agent.folder)) throw new Error(`folder missing: ${agent.folder}`);
  // Inner command runs in the new window: set title, cd to agent folder, run claude.
  const inner = `$Host.UI.RawUI.WindowTitle = ${psQuote('agent: ' + agent.name)}; Set-Location -LiteralPath ${psQuote(agent.folder)}; claude`;
  const outer = `(Start-Process powershell -PassThru -WorkingDirectory ${psQuote(agent.folder)} -ArgumentList '-NoExit','-Command',${psQuote(inner)}).Id`;
  const pid = Number(execFileSync('powershell', ['-NoProfile', '-Command', outer], { encoding: 'utf8' }).trim());
  store.updateAgent(agent.name, { pid, state: 'idle', last_seen: Date.now() });
  return { ok: true, pid };
}

function stop(agent) {
  if (alive(agent.pid)) {
    try { execFileSync('taskkill', ['/PID', String(agent.pid), '/T', '/F'], { stdio: 'pipe' }); } catch { /* already gone */ }
  }
  store.updateAgent(agent.name, { pid: null, state: 'offline' });
  return { ok: true };
}

// Mark agents whose launched window has gone as offline. Agents started by hand have no pid;
// their state comes from hooks only.
function reconcile() {
  for (const a of store.listAgents()) {
    if (a.pid && !alive(a.pid)) store.updateAgent(a.name, { pid: null, state: 'offline' });
  }
}

setInterval(reconcile, 30000).unref();

module.exports = { start, stop, reconcile, alive };
