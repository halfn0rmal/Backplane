// Linux paths, run on any system: tmux, ps and kill are stubbed (stub-launch.js). Tests that run the shell
// scripts need `sh` (Git Bash has one) and are skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const tmux = require('../server/tmux');
const { ROOT, withHub, addAgent } = require('./helper');

const STUB = path.join(__dirname, 'stub-launch.js');
const noSh = spawnSync('sh', ['-c', 'exit 0']).status !== 0 && 'no sh on PATH';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-linux-'));
const rm = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

function withTmux(env, fn) {
  const dir = tmpDir();
  const log = path.join(dir, 'launch.log');
  fs.writeFileSync(log, '');
  const stubEnv = { STUB_LAUNCH_LOG: log, STUB_LAUNCH_FAIL: '', STUB_NO_TMUX: '', HUB_TERMINAL: 'tmux', DISPLAY: '', WAYLAND_DISPLAY: '', ...env };
  const ctx = {
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)),
    sessions: () => { try { return JSON.parse(fs.readFileSync(log + '.tmux', 'utf8')); } catch { return {}; } },
    setSessions: s => fs.writeFileSync(log + '.tmux', JSON.stringify(s)),
    hang: what => fs.writeFileSync(log + '.hang', what),
    stubEnv,
  };
  return withHub({ nodeArgs: ['-r', STUB], env: stubEnv }, hub => fn(hub, ctx)).finally(() => rm(dir));
}

const node = (args, env) => new Promise(resolve => {
  execFile(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env } },
    (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
});

test('exact tmux arguments for a session', () => {
  assert.deepStrictEqual(tmux.sessionArgs({ name: 'docs', script: 'claude "$1"', args: ["it's; $HOME"], env: { PATH: '/a b:/c;' } }), [
    'new-session', '-d', '-P', '-F', '#{pane_pid}', '-s', 'docs', 'env', 'PATH=/a b:/c\\;',
    'sh', '-c', 'claude "$1"; exec "${SHELL:-/bin/sh}"', 'backplane', "it's; $HOME",
  ]);
});

test('processTree finds children, orphans in the session and nothing else', () => {
  const ps = ' 1 0 1\n 13 12 13\n 12 11 10\n 11 10 10\n 10 1 10\n 14 1 10\n 20 1 20\n 21 20 20\n';
  assert.deepStrictEqual(tmux.processTree([10], ps).sort(), [10, 11, 12, 13, 14]);
  assert.deepStrictEqual(tmux.processTree([10], ''), [10]);
});

test('Start, Stop and Start again', () => withTmux({}, async (hub, { calls, sessions }) => {
  const socket = `backplane-${new URL(hub.url).port}`;
  const a = await addAgent(hub, 'docs');
  await addAgent(hub, 'docs-2');
  await hub.api('POST', '/api/agents/docs-2/start');
  const r = await hub.api('POST', '/api/agents/docs/start');
  assert.strictEqual(r.pid, sessions().docs);
  assert.strictEqual(r.attach, `tmux -L ${socket} attach -t docs`);
  const made = calls().filter(c => c.args.includes('new-session')).pop();
  assert.deepStrictEqual(made.args.slice(0, 9), ['-L', socket, 'new-session', '-d', '-P', '-F', '#{pane_pid}', '-s', 'docs']);
  assert.match(made.args[made.args.length - 1], /^Startup\. Follow AGENTS\.md/);
  assert.strictEqual(made.cwd, a.folder);
  const row = await hub.api('GET', '/api/agents/docs');
  assert.deepStrictEqual([row.pid, row.state], [r.pid, 'idle']);

  assert.strictEqual((await hub.api('POST', '/api/agents/docs/start')).note, 'already running');
  assert.strictEqual(calls().filter(c => c.args.includes('new-session')).length, 2);

  await hub.api('POST', '/api/agents/docs/stop');
  assert.deepStrictEqual(Object.keys(sessions()), ['docs-2']);
  const kills = calls().filter(c => c.file === 'kill').map(c => c.args);
  assert.deepStrictEqual(kills.map(k => k[0]).sort(), [0, 1, 2, 3].map(i => r.pid + i));
  assert.ok(kills.every(k => k[1] === 'SIGKILL'));
  assert.strictEqual((await hub.api('GET', '/api/agents/docs')).state, 'offline');

  await hub.api('POST', '/api/agents/docs/start');
  assert.ok(sessions().docs);
}));

// Waits until the hub is inside new-session, which blocks it for STUB_TMUX_DELAY ms.
async function tmuxStarting(calls) {
  const started = () => calls().some(c => c.args.includes('new-session'));
  for (let i = 0; i < 200 && !started(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(started());
}

test('a second Start and start_agent during a start: one session', () => withTmux({ STUB_TMUX_DELAY: '800' }, async (hub, { calls, sessions }) => {
  for (const n of ['lead', 'docs']) await addAgent(hub, n);
  const lead = await hub.mcp('lead');
  const first = hub.api('POST', '/api/agents/docs/start');
  await tmuxStarting(calls);
  const [second, tool] = await Promise.all([hub.api('POST', '/api/agents/docs/start'), lead('start_agent', { name: 'docs' })]);
  const { pid } = await first;
  assert.strictEqual(second.pid, pid);
  assert.ok(!tool.error, tool.text);
  assert.match(tool.text, new RegExp(`^docs .*pid ${pid}`));
  assert.strictEqual(calls().filter(c => c.args.includes('new-session')).length, 1);
  assert.deepStrictEqual(sessions(), { docs: pid });
}));

for (const [what, method, route] of [['Stop', 'POST', '/api/agents/docs/stop'], ['Remove', 'DELETE', '/api/agents/docs']]) {
  test(`${what} during a start leaves no session`, () => withTmux({ STUB_TMUX_DELAY: '800' }, async (hub, { calls, sessions }) => {
    await addAgent(hub, 'docs');
    const first = hub.request('POST', '/api/agents/docs/start');
    await tmuxStarting(calls);
    assert.deepStrictEqual(sessions(), {}); // not made yet
    await hub.api(method, route);
    const { json } = await first;
    assert.deepStrictEqual(sessions(), {});
    const killed = calls().filter(c => c.file === 'kill').map(c => c.args[0]).sort();
    assert.deepStrictEqual(killed, [0, 1, 2, 3].map(i => json.pid + i));
    const left = await hub.request('GET', '/api/agents/docs');
    if (what === 'Remove') assert.strictEqual(left.status, 404);
    else assert.deepStrictEqual([left.json.state, left.json.pid], ['offline', null]);
  }));
}

const TIMED_OUT = /tmux did not answer within 5 s/;

test('a tmux that hangs in Start: error, agent offline, start withdrawn; the next Start works', () => withTmux({}, async (hub, { calls, sessions, hang }) => {
  const a = await addAgent(hub, 'docs');
  for (const command of ['list-panes', 'new-session']) {
    hang(command);
    const r = await hub.request('POST', '/api/agents/docs/start');
    assert.strictEqual(r.status, 400);
    assert.match(r.json.error, TIMED_OUT);
    const row = await hub.api('GET', '/api/agents/docs');
    assert.deepStrictEqual([row.state, row.pid], ['offline', null]);
    assert.ok(!fs.existsSync(path.join(a.folder, tmux.START_FILE)));
  }
  assert.ok(calls().filter(c => c.file === 'tmux').every(c => c.timeout === tmux.TIMEOUT_MS));
  hang('');
  assert.strictEqual((await hub.api('POST', '/api/agents/docs/start')).pid, sessions().docs);
}));

test('a Start that times out after its session came up kills that session', () => withTmux({}, async (hub, { calls, sessions, hang }) => {
  await addAgent(hub, 'docs');
  hang('new-session claimed');
  const r = await hub.request('POST', '/api/agents/docs/start');
  assert.strictEqual(r.status, 400);
  assert.match(r.json.error, TIMED_OUT);
  assert.strictEqual(calls().filter(c => c.file === 'kill').length, 4);
  assert.deepStrictEqual(sessions(), {});
  assert.strictEqual((await hub.api('GET', '/api/agents/docs')).pid, null);
}));

// The agent's last hook call can reach the hub while tmux blocks it. The hub then reads it after it has killed the agent.
for (const [what, command, route] of [['Start', 'new-session claimed', 'start'], ['Stop', 'kill-session', 'stop']]) {
  test(`a status the agent sent before a hanging ${what} killed it does not leave it idle`, () => withTmux({}, async (hub, { calls, hang }) => {
    await addAgent(hub, 'docs');
    if (what === 'Stop') await hub.api('POST', '/api/agents/docs/start');
    hang(command);
    const done = hub.request('POST', `/api/agents/docs/${route}`);
    const reached = () => calls().some(c => c.args.includes(command.split(' ')[0]));
    for (let i = 0; i < 500 && !reached(); i++) await new Promise(r => setTimeout(r, 2));
    const late = await hub.api('POST', '/api/agents/docs/status', { state: 'idle', auto: true });
    assert.deepStrictEqual([late.state, late.pid], ['idle', null]); // read after the kill
    assert.strictEqual((await done).status, what === 'Start' ? 400 : 200);
    await new Promise(r => setTimeout(r, 1000));
    const row = await hub.api('GET', '/api/agents/docs');
    assert.deepStrictEqual([row.state, row.pid], ['offline', null]);
  }));
}

test('a tmux that hangs in Stop or Remove: error, and the agent keeps its state and pid', () => withTmux({}, async (hub, { calls, sessions, hang }) => {
  await addAgent(hub, 'docs');
  const { pid } = await hub.api('POST', '/api/agents/docs/start');
  hang('list-panes');
  for (const [method, route] of [['POST', '/api/agents/docs/stop'], ['DELETE', '/api/agents/docs']]) {
    const r = await hub.request(method, route);
    assert.strictEqual(r.status, 400);
    assert.match(r.json.error, /^docs not stopped, its session may still be running: tmux did not answer/);
    const row = await hub.api('GET', '/api/agents/docs');
    assert.deepStrictEqual([row.state, row.pid], ['idle', pid]);
  }
  assert.ok(!calls().some(c => c.file === 'kill'));
  // Contents known, only closing the session hangs: the processes are killed, which closes it.
  hang('kill-session');
  await hub.api('POST', '/api/agents/docs/stop');
  assert.deepStrictEqual(sessions(), {});
  assert.strictEqual((await hub.api('GET', '/api/agents/docs')).state, 'offline');
}));

test('reconcile with a tmux that hangs: one call for all agents, not blocking, nothing marked offline', () => withTmux({}, async (hub, { calls, hang, stubEnv }) => {
  for (const n of ['docs', 'web']) { await addAgent(hub, n); await hub.api('POST', `/api/agents/${n}/start`); }
  hang('list-sessions');
  const before = calls().length;
  const r = await node(['-r', STUB, '-e',
    "setTimeout(() => console.log('timer'), 20); require('./server/launch').reconcile().then(() => console.log('done'))"],
  { ...stubEnv, HUB_DATA_DIR: hub.dataDir });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stdout, /^timer\s+done/);
  assert.match(r.stderr, TIMED_OUT);
  assert.deepStrictEqual(calls().slice(before).map(c => c.args[2]), ['list-sessions']);
  assert.deepStrictEqual((await hub.api('GET', '/api/agents')).map(a => a.state), ['idle', 'idle']);
}));

test('a running session the hub has no pid for is taken over, not started twice', () => withTmux({}, async (hub, { calls, setSessions }) => {
  await addAgent(hub, 'docs');
  setSessions({ docs: 90005000 });
  assert.strictEqual((await hub.api('POST', '/api/agents/docs/start')).note, 'already running');
  assert.strictEqual((await hub.api('GET', '/api/agents/docs')).pid, 90005000);
  assert.ok(!calls().some(c => c.args.includes('new-session')));
}));

test('reconcile marks only agents whose session is gone offline', () => withTmux({}, async (hub, { sessions, setSessions, stubEnv }) => {
  for (const n of ['docs', 'web']) { await addAgent(hub, n); await hub.api('POST', `/api/agents/${n}/start`); }
  setSessions({ web: sessions().web });
  const r = await node(['-r', STUB, '-e', "require('./server/launch').reconcile()"], { ...stubEnv, HUB_DATA_DIR: hub.dataDir });
  assert.strictEqual(r.code, 0, r.stderr);
  const states = (await hub.api('GET', '/api/agents')).map(a => [a.name, a.state, !!a.pid]);
  assert.deepStrictEqual(states, [['docs', 'offline', false], ['web', 'idle', true]]);
}));

test('without tmux, Start says so and the agent stays offline; Stop and Remove still work', () => withTmux({ STUB_NO_TMUX: '1' }, async hub => {
  await addAgent(hub, 'docs');
  const r = await hub.request('POST', '/api/agents/docs/start');
  assert.strictEqual(r.status, 400);
  assert.match(r.json.error, /^tmux not found.*install/);
  const a = await hub.api('GET', '/api/agents/docs');
  assert.deepStrictEqual([a.state, a.pid], ['offline', null]);
  await hub.api('POST', '/api/agents/docs/stop');
  await hub.api('DELETE', '/api/agents/docs');
}));

test('start-team starts all agents, or only the named ones, and reports failures', () => withTmux({}, async (hub, { sessions, stubEnv }) => {
  for (const n of ['docs', 'web']) await addAgent(hub, n);
  const env = { ...stubEnv, HUB_URL: hub.url, HUB_PORT: new URL(hub.url).port };
  const one = await node(['-r', STUB, 'scripts/start-team-linux.js', 'web'], env);
  assert.strictEqual(one.code, 0, one.stderr);
  assert.deepStrictEqual(Object.keys(sessions()), ['web']);
  const all = await node(['-r', STUB, 'scripts/start-team-linux.js'], env);
  assert.match(all.stdout, /docs: started \(pid \d+\)\. Attach: tmux -L \S+ attach -t docs\nweb: already running/);
  assert.deepStrictEqual(Object.keys(sessions()).sort(), ['docs', 'web']);

  await hub.api('POST', '/api/agents/docs/stop');
  fs.rmSync((await hub.api('GET', '/api/agents/docs')).folder, { recursive: true });
  const bad = await node(['-r', STUB, 'scripts/start-team-linux.js'], env);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.stderr, /docs: folder missing/);
  assert.match(bad.stdout, /web: already running/);
}));

test('start-team starts the hub in its own session with its settings, and fails clearly', () => withTmux({}, async (hub, { calls, stubEnv }) => {
  const run = extra => node(['-r', STUB, '-e',
    "require('./scripts/start-team-linux').main([], { waitMs: 300 }).catch(e => { console.error(e.message); process.exit(1); })"],
  { ...stubEnv, HUB_PORT: '1', HUB_URL: 'http://127.0.0.1:1', HUB_DATA_DIR: '/some where', ...extra });
  assert.match((await run({ STUB_NO_TMUX: '1' })).stderr, /^tmux not found/);
  fs.writeFileSync(stubEnv.STUB_LAUNCH_LOG, '');
  const r = await run();
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /hub did not start.*tmux -L backplane-1 attach -t _hub/);
  const made = calls().find(c => c.args.includes('new-session'));
  assert.ok(made.args.includes('_hub'));
  assert.ok(made.args.includes('HUB_DATA_DIR=/some where'));
  assert.ok(made.args.includes('node server/index.js; exec "${SHELL:-/bin/sh}"'));
  assert.strictEqual(made.cwd, ROOT);
  assert.match((await run()).stderr, /not answering.*its session is open/);
}));

test('Windows windows are still started with Start-Process and stopped with taskkill', () => withTmux({ HUB_TERMINAL: 'windows' }, async (hub, { calls }) => {
  await addAgent(hub, 'docs');
  const r = await hub.api('POST', '/api/agents/docs/start');
  assert.deepStrictEqual(Object.keys(r), ['ok', 'pid']);
  await hub.api('POST', '/api/agents/docs/stop');
  assert.deepStrictEqual(calls().map(c => c.file), ['powershell', 'taskkill']);
  assert.match(calls()[0].command, /Start-Process powershell -PassThru .*agent: docs/);
  assert.strictEqual(calls()[1].command, `/PID ${r.pid} /T /F`);
}));

// In a child process: scaffold.js opens the database.
test('PowerShell permissions are only for Windows', async () => {
  const dir = tmpDir();
  try {
    const r = await node(['-e', `const { agentSettings } = require('./server/scaffold');
      console.log(JSON.stringify(['win32', 'linux'].map(p => agentSettings({ role: 'docs' }, {}, p).permissions.allow)))`], { HUB_DATA_DIR: dir });
    const [win, linux] = JSON.parse(r.stdout);
    assert.ok(win.includes('PowerShell(git *)'));
    assert.deepStrictEqual(linux, win.filter(p => !p.startsWith('PowerShell')));
    assert.ok(linux.includes('Bash(git *)'));
  } finally { rm(dir); }
});

// Puts fake programs in a folder. Each appends its name and arguments to calls.txt beside it.
function fakeBin(dir, names) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const n of names) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} $*" >> "\${0%/*}/calls.txt"\n`, { mode: 0o755 });
  return { bin, calls: () => { try { return fs.readFileSync(path.join(bin, 'calls.txt'), 'utf8').trim().split('\n'); } catch { return []; } } };
}

test('the session command passes the prompt whole and leaves a shell open', { skip: noSh }, () => {
  const dir = tmpDir();
  try {
    const { bin, calls } = fakeBin(dir, ['claude', 'myshell']);
    const prompt = 'Don\'t stop; "quoted" $HOME `x`';
    const args = tmux.sessionArgs({ name: 'docs', script: 'claude "$1"', args: [prompt] });
    const script = args[args.indexOf('-c') + 1];
    const r = spawnSync('sh', ['-c', `PATH="$(cd "$0" && pwd):$PATH"; SHELL=myshell; ${script}`, bin, prompt], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(calls().map(c => c.trim()), [`claude ${prompt}`, 'myshell']);
  } finally { rm(dir); }
});

test('the session runs claude only if it can claim the start', { skip: noSh }, () => {
  const dir = tmpDir();
  try {
    const { bin, calls } = fakeBin(dir, ['claude', 'myshell']);
    const startFile = path.join(dir, 'start me'), pidFile = path.join(dir, 'pid file');
    const prompt = 'Don\'t stop; "quoted" $HOME';
    const args = tmux.sessionArgs({ name: 'docs', script: tmux.AGENT_SCRIPT, args: [] });
    const script = args[args.indexOf('-c') + 1];
    const run = () => spawnSync('sh', ['-c', `PATH="$(cd "$0" && pwd):$PATH"; SHELL=myshell; ${script}`, bin, startFile, pidFile, prompt], { encoding: 'utf8' });
    // Withdrawn: a session that tmux creates after the timeout.
    assert.strictEqual(run().status, 0);
    assert.deepStrictEqual(calls(), []);
    fs.writeFileSync(startFile, '');
    assert.strictEqual(run().status, 0);
    assert.deepStrictEqual(calls().map(c => c.trim()), [`claude ${prompt}`, 'myshell']);
    assert.match(fs.readFileSync(pidFile, 'utf8'), /^\d+\s*$/);
    assert.ok(!fs.existsSync(startFile));
  } finally { rm(dir); }
});

test('setup.sh stops before changing anything when tmux is missing, and runs setup when it is there', { skip: noSh }, () => {
  const dir = tmpDir();
  try {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', 'setup.sh'), path.join(proj, 'scripts', 'setup.sh'));
    const { bin, calls } = fakeBin(dir, ['node', 'npm', 'git']);
    // Only the fake programs are on PATH. It is set inside sh, in sh's own path format.
    const run = () => spawnSync('sh', ['-c', 'PATH=$(cd "$1" && pwd); . "$0"', 'scripts/setup.sh', bin], { cwd: proj, encoding: 'utf8' });
    const r = run();
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stderr, /not installed: tmux\..*Nothing was changed/);
    assert.deepStrictEqual(calls(), []);
    fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
    const ok = run();
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /warning: claude is not on your PATH/);
    assert.deepStrictEqual(calls(), ['npm install', 'git init -b main', 'git add -A', 'git commit -m Initial Backplane', 'node scripts/seed.js']);
  } finally { rm(dir); }
});

test('shell scripts have LF line endings', () => {
  for (const f of ['start-team.sh', 'scripts/setup.sh']) assert.ok(!fs.readFileSync(path.join(ROOT, f), 'utf8').includes('\r'), f);
});
