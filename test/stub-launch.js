// Preloaded into a test hub (node -r) so that starting or stopping an agent never opens or kills a window
// or tab or tmux session, and never calls wt.exe or tmux.
// Records each call in STUB_LAUNCH_LOG, one JSON line per call. A wt.exe call is logged with the start
// script it would run appended, and the stub then claims the pid file as that script would, after
// STUB_LAUNCH_PID_DELAY ms.
// STUB_LAUNCH_FAIL names an agent that fails to start. STUB_NO_TMUX=1 acts as if tmux is not installed.
// STUB_TMUX_DELAY makes new-session block for that many ms, as a slow tmux would.
// A tmux command named in STUB_LAUNCH_LOG + '.hang' is replaced by a process that never ends, with the timeout
// cut to 300 ms. 'new-session claimed' first lets the session come up and claim the start.
// tmux sessions are kept as { name: pid } in STUB_LAUNCH_LOG + '.tmux', so a test can read or close them.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const tab = require('../server/tab');

const log = entry => fs.appendFileSync(process.env.STUB_LAUNCH_LOG, JSON.stringify(entry) + '\n');
const SESSIONS = process.env.STUB_LAUNCH_LOG + '.tmux';
const FAKE_PID = 90000000; // above any real pid

const readSessions = () => { try { return JSON.parse(fs.readFileSync(SESSIONS, 'utf8')); } catch { return {}; } };
const exit1 = text => Object.assign(new Error(`Command failed: tmux\n${text}`), { status: 1 });

const hanging = () => { try { return fs.readFileSync(process.env.STUB_LAUNCH_LOG + '.hang', 'utf8').split(' '); } catch { return []; } };
const HANG = ['-e', 'setInterval(() => {}, 1000)'];
const cut = options => ({ ...options, timeout: options.timeout && 300 });

function claimStart(args, pid) {
  const [startFile, pidFile] = args.slice(args.indexOf('backplane') + 1);
  fs.writeFileSync(pidFile, `${pid}\n`);
  fs.unlinkSync(startFile);
}

// Behaviour from the tmux manual; args are ['-L', socket, command, ...].
function fakeTmux(args) {
  if (process.env.STUB_NO_TMUX) throw Object.assign(new Error('spawnSync tmux ENOENT'), { code: 'ENOENT' });
  const sessions = readSessions();
  const command = args[2];
  const opt = flag => args[args.indexOf(flag) + 1];
  if (command === 'new-session') {
    const name = opt('-s');
    const delay = Number(process.env.STUB_TMUX_DELAY || 0);
    if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    if (sessions[name]) throw exit1(`duplicate session: ${name}`);
    sessions[name] = FAKE_PID + 1000 * (Object.keys(sessions).length + 1);
    fs.writeFileSync(SESSIONS, JSON.stringify(sessions));
    return `${sessions[name]}\n`;
  }
  if (command === 'list-sessions') {
    if (!Object.keys(sessions).length) throw exit1('no server running');
    return Object.keys(sessions).join('\n') + '\n';
  }
  const name = opt('-t').replace(/^=|:$/g, '');
  if (!sessions[name]) throw exit1(`can't find session: ${name}`);
  if (command === 'list-panes') return `${sessions[name]}\n`;
  if (command === 'kill-session') {
    delete sessions[name];
    fs.writeFileSync(SESSIONS, JSON.stringify(sessions));
    return '';
  }
  throw new Error(`stub: unexpected tmux command ${command}`);
}

// Per session: shell, child, grandchild, and an orphan that only the session id ties to it.
const fakePs = () => ['1 0 1', ...Object.values(readSessions()).flatMap(p =>
  [`${p + 2} ${p + 1} ${p + 2}`, `${p} 1 ${p}`, `${p + 1} ${p} ${p}`, `${p + 3} 1 ${p}`])]
  .map(l => `  ${l.replace(/ /g, '   ')}`).join('\n') + '\n';

const realKill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (pid < FAKE_PID) return realKill(pid, signal);
  log({ file: 'kill', args: [pid, signal], command: '' });
  // tmux closes a session when its shell ends.
  const sessions = readSessions();
  const name = Object.keys(sessions).find(n => sessions[n] === pid);
  if (name) { delete sessions[name]; fs.writeFileSync(SESSIONS, JSON.stringify(sessions)); }
  return true;
};

const real = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (!['powershell', 'taskkill', 'wt.exe', 'tmux', 'ps'].includes(file)) return real(file, args, options);
  let command = args.join(' ');
  const script = file === 'wt.exe' ? tab.scriptPath(path.dirname(args[args.length - 1])) : null;
  if (script) command += '\n' + fs.readFileSync(script, 'utf8');
  if (file === 'tmux' && args[2] === 'new-session') command = `agent: ${args[args.indexOf('-s') + 1]}'\n${command}`;
  log({ file, args, command, cwd: options && options.cwd, timeout: options && options.timeout });
  const fail = process.env.STUB_LAUNCH_FAIL;
  if (fail && command.includes(`agent: ${fail}'`)) throw new Error('stub launch failure');
  if (file === 'tmux') {
    const [hang, claimed] = hanging();
    if (hang !== args[2]) return fakeTmux(args);
    if (claimed) claimStart(args, Number(fakeTmux(args)));
    return real(process.execPath, HANG, cut(options)); // throws when the timeout ends it
  }
  if (file === 'ps') return fakePs();
  if (script) {
    const file = tab.pidPath(path.dirname(script));
    const claim = () => { if (fs.existsSync(file)) fs.writeFileSync(file, String(process.pid)); }; // a live pid
    const delay = Number(process.env.STUB_LAUNCH_PID_DELAY || 0);
    if (delay) setTimeout(claim, delay); else claim();
    return '';
  }
  return `${process.pid}\n`; // a live pid, so the hub treats the agent as running
};

const realAsync = childProcess.execFile;
childProcess.execFile = (file, args, options, done) => {
  if (file !== 'tmux') return realAsync(file, args, options, done);
  log({ file, args, command: args.join(' '), timeout: options.timeout });
  if (hanging()[0] === args[2]) return realAsync(process.execPath, HANG, cut(options), done);
  let out;
  try { out = fakeTmux(args); } catch (e) { return setImmediate(done, Object.assign(e, { code: e.code || e.status }), '', ''); }
  setImmediate(done, null, out, '');
};
