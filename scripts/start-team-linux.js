// Linux: starts the hub (if not running) and every registered agent, each in its own tmux session.
// Usage: ./start-team.sh [agent ...]
const childProcess = require('child_process');
const cfg = require('../server/config');
const tmux = require('../server/tmux');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, route) {
  const res = await fetch(cfg.HUB_URL + route, { method });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `${method} ${route} -> ${res.status}`);
  return body;
}
const hubUp = () => api('GET', '/api/health').then(() => true, () => false);

// tmux gives new sessions the environment its server started with, so the hub's settings are passed along.
const hubEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'PATH' || k.startsWith('HUB_')));

async function startHub(waitMs) {
  if (tmux.sessionPids(tmux.HUB_SESSION).length) {
    throw new Error(`the hub is not answering at ${cfg.HUB_URL}, but its session is open. Look at it: ${tmux.attachCommand(tmux.HUB_SESSION)}`);
  }
  tmux.startSession({ name: tmux.HUB_SESSION, folder: cfg.REPO_ROOT, script: 'node server/index.js', env: hubEnv() });
  const deadline = Date.now() + waitMs;
  while (!await hubUp()) {
    if (Date.now() >= deadline) throw new Error(`hub did not start. Look at it: ${tmux.attachCommand(tmux.HUB_SESSION)}`);
    await sleep(250);
  }
  console.log(`hub: started. Attach: ${tmux.attachCommand(tmux.HUB_SESSION)}`);
}

async function main(only, { waitMs = 10000 } = {}) {
  if (!await hubUp()) await startHub(waitMs);
  for (const a of await api('GET', '/api/agents')) {
    if (only.length && !only.includes(a.name)) continue;
    try {
      const r = await api('POST', `/api/agents/${a.name}/start`);
      console.log(`${a.name}: ${r.note || 'started'} (pid ${r.pid}). Attach: ${r.attach}`);
    } catch (e) {
      console.error(`${a.name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`Dashboard: ${cfg.HUB_URL}`);
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    childProcess.spawn('xdg-open', [cfg.HUB_URL], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { main };
