// Agents as tmux sessions (Linux): one detached session per agent, named after it. The sessions live on
// Backplane's own tmux server (tmux -L), so they never mix with the user's sessions of the same name.
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

// One tmux server per hub port, so a throwaway hub cannot touch the real team's sessions.
const SOCKET = cfg.PORT === 4100 ? 'backplane' : `backplane-${cfg.PORT}`;
// The hub's own session, made by start-team. Agent names start with a letter, so this can't clash.
const HUB_SESSION = '_hub';

// A tmux that hangs must not block the hub. The timeout ends only the tmux client: the tmux server may still
// carry out the command later.
const TIMEOUT_MS = 5000;
const LIMIT = { encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' };
const NO_ANSWER = `tmux did not answer within ${TIMEOUT_MS / 1000} s`;

// In the agent's folder. See startAgent.
const START_FILE = '.backplane-start';
const PID_FILE = '.backplane-tmux.pid';
const AGENT_SCRIPT = 'echo $$ >"$2" && rm "$1" 2>/dev/null || exit 0; claude "$3"';

const attachCommand = name => `tmux -L ${SOCKET} attach -t ${name}`;

function tmux(args, opts) {
  try {
    return childProcess.execFileSync('tmux', ['-L', SOCKET, ...args], { ...LIMIT, stdio: 'pipe', ...opts });
  } catch (e) {
    if (e.code === 'ETIMEDOUT') e.message = NO_ANSWER;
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

// Starts the agent's session and returns its shell's pid. If that fails or times out, no session is left
// running claude. A timed-out session can still appear later, so it must claim the start: it writes its pid,
// then removes the start file, and exits if the file is gone. Removing a file succeeds only once.
// The error has sessionKilled if claude may have run.
function startAgent({ name, folder, prompt }) {
  const startFile = path.join(folder, START_FILE);
  const pidFile = path.join(folder, PID_FILE);
  fs.rmSync(pidFile, { force: true });
  fs.writeFileSync(startFile, '');
  try {
    return startSession({ name, folder, script: AGENT_SCRIPT, args: [startFile, pidFile, prompt], env: { PATH: process.env.PATH } });
  } catch (e) {
    try { fs.unlinkSync(startFile); } catch (gone) {
      if (gone.code !== 'ENOENT') throw gone;
      const pid = Number(fs.readFileSync(pidFile, 'utf8')); // the session got there first
      if (pid > 1) killTree([pid], name);
      e.sessionKilled = true;
    }
    throw e;
  }
}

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

// Names of all sessions. Asynchronous, so the hub keeps answering while it waits.
const sessionNames = () => new Promise((resolve, reject) => {
  childProcess.execFile('tmux', ['-L', SOCKET, 'list-sessions', '-F', '#{session_name}'], LIMIT, (e, stdout) => {
    if (!e) return resolve(stdout.split('\n').filter(Boolean));
    if (e.code === 1 || e.code === 'ENOENT') return resolve([]); // no tmux server, or no tmux
    reject(e.killed ? new Error(NO_ANSWER) : e);
  });
});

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

function findTree(roots, name) {
  try {
    return processTree(roots, childProcess.execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'sid='], { ...LIMIT, stdio: 'pipe' }));
  } catch (e) {
    console.error(`ps failed, so background processes of ${name} may keep running: ${e.message}`);
    return roots;
  }
}

function killAll(pids) {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

const killTree = (roots, name) => killAll(findTree(roots, name));

// Closes the agent's session and kills everything in it. tmux alone only sends a hang-up, which
// background processes can ignore. Throws if tmux does not say what is in the session.
function killSession(name) {
  const roots = sessionPids(name);
  if (!roots.length) return;
  const pids = findTree(roots, name);
  try { tmux(['kill-session', '-t', `=${name}`]); } catch (e) {
    // Status 1: already gone. No answer: killing the processes below closes the session too.
    if (e.status !== 1 && e.code !== 'ETIMEDOUT') throw e;
  }
  killAll(pids);
}

module.exports = { SOCKET, HUB_SESSION, TIMEOUT_MS, START_FILE, PID_FILE, AGENT_SCRIPT, attachCommand, sessionArgs, startSession, startAgent, sessionPids, sessionNames, processTree, killSession };
