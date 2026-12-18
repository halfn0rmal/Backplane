// Agents as tmux sessions (Linux): one detached session per agent, named after it. The sessions live on
// Backplane's own tmux server (tmux -L), so they never mix with the user's sessions of the same name.
const childProcess = require('child_process');
const cfg = require('./config');

// One tmux server per hub port, so a throwaway hub cannot touch the real team's sessions.
const SOCKET = cfg.PORT === 4100 ? 'backplane' : `backplane-${cfg.PORT}`;
// The hub's own session, made by start-team. Agent names start with a letter, so this can't clash.
const HUB_SESSION = '_hub';

const attachCommand = name => `tmux -L ${SOCKET} attach -t ${name}`;

function tmux(args, opts) {
  try {
    return childProcess.execFileSync('tmux', ['-L', SOCKET, ...args], { encoding: 'utf8', stdio: 'pipe', ...opts });
  } catch (e) {
    if (e.code === 'ENOENT') e.message = 'tmux not found. Agents run in tmux sessions: install it (e.g. sudo apt install tmux), then try again';
    throw e;
  }
}

// Arguments for a detached session running `sh -c script` with args as $1, $2, ...
// When the script ends, a shell keeps the session open so its output can be read.
// env is set on the command, because tmux gives new sessions the environment its server started with.
// The folder is not passed: tmux starts the session in the caller's working directory.
function sessionArgs({ name, script, args = [], env = {} }) {
  return ['new-session', '-d', '-P', '-F', '#{pane_pid}', '-s', name,
    'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    'sh', '-c', `${script}; exec "\${SHELL:-/bin/sh}"`, 'backplane', ...args,
  ].map(a => a.replace(/;$/, '\\;')); // tmux ends a command at an argument ending in ';'
}

// Returns the pid of the session's shell.
const startSession = ({ folder, ...opts }) => Number(tmux(sessionArgs(opts), { cwd: folder }).trim());

// Pids of the shells in the agent's session; empty if there is no session.
// '=' makes tmux match the whole name, and ':' marks it as a session: "docs" must not find "docs-2".
function sessionPids(name) {
  try {
    return tmux(['list-panes', '-s', '-t', `=${name}:`, '-F', '#{pane_pid}']).split('\n').filter(Boolean).map(Number);
  } catch (e) {
    if (e.status === 1 || e.code === 'ENOENT') return []; // no such session, no tmux server, or no tmux
    throw e;
  }
}

// All processes under roots, from `ps` rows of pid, ppid and session id. The session id also finds
// processes whose parent has exited.
function processTree(roots, psOutput) {
  const rows = psOutput.split('\n').map(l => l.trim().split(/\s+/).map(Number)).filter(r => r.length === 3);
  const found = new Set(roots);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const [pid, ppid, sid] of rows) if (found.has(ppid) || found.has(sid)) found.add(pid);
  }
  return [...found].filter(pid => pid > 1);
}

// Closes the agent's session and kills everything in it. tmux alone only sends a hang-up, which
// background processes can ignore.
function killSession(name) {
  const roots = sessionPids(name);
  if (!roots.length) return;
  let pids = roots;
  try {
    pids = processTree(roots, childProcess.execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'sid='], { encoding: 'utf8', stdio: 'pipe' }));
  } catch (e) {
    console.error(`ps failed, so background processes of ${name} may keep running: ${e.message}`);
  }
  try { tmux(['kill-session', '-t', `=${name}`]); } catch (e) { if (e.status !== 1) throw e; /* already gone */ }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

module.exports = { SOCKET, HUB_SESSION, attachCommand, sessionArgs, startSession, sessionPids, processTree, killSession };
