// Start and Stop in Windows Terminal tabs and in separate windows. Nothing here opens a window or tab or
// calls wt.exe: the hub tests preload stub-launch.js, and the start script runs in a hidden PowerShell.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const tab = require('../server/tab');
const { withHub, addAgent } = require('./helper');

const notWindows = process.platform !== 'win32' && 'needs Windows';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-launch-'));
const rm = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

// Spaces, a single quote, $, brackets and a backtick: each breaks a naive PowerShell quote or -Path.
const AWKWARD = "agent dir 'quoted' $HOME [x] `n";

test('wt gets the .cmd path as the whole tab command, with no arguments after it', () => {
  const folder = 'C:\\agents\\my docs';
  assert.deepStrictEqual(tab.tabArgs({ name: 'docs', folder }), [
    '-w', 'backplane', 'new-tab', '--title', 'docs', '--suppressApplicationTitle', '-d', folder,
    path.join(folder, '.backplane-start.cmd'),
  ]);
});

test('canTab refuses folders that wt or cmd would break', () => {
  for (const c of ';%&^(),=') assert.strictEqual(tab.canTab(`C:\\a${c}b`), false, c);
  for (const f of ['C:\\agents\\my docs', "C:\\it's [x] $y!"]) assert.strictEqual(tab.canTab(f), true, f);
});

test('the start script quotes paths with spaces and quotes', { skip: notWindows }, () => {
  const s = tab.startScript({ name: "o'neil", folder: "C:\\x y\\it's", prompt: "say 'hi'" }).split('\r\n');
  assert.deepStrictEqual(s.slice(0, 3), [
    "$Host.UI.RawUI.WindowTitle = 'agent: o''neil'",
    "Set-Location -LiteralPath 'C:\\x y\\it''s'",
    "$pidFile = 'C:\\x y\\it''s\\.backplane-tab.pid'",
  ]);
  assert.deepStrictEqual(s.slice(-2), ["claude 'say ''hi'''", '']);
});

// Runs the start script in a hidden PowerShell with a stand-in claude that records its arguments and folder.
// Resolves with { code, pid, stderr, claude }; claude is null when it did not run.
async function runScript(root, folder) {
  const bin = path.join(root, 'bin');
  const out = path.join(root, 'claude-out.txt');
  fs.mkdirSync(bin, { recursive: true });
  fs.rmSync(out, { force: true });
  fs.writeFileSync(path.join(bin, 'claude.ps1'),
    '@($args.Count) + $args + (Get-Location).Path | Set-Content -LiteralPath $env:FAKE_CLAUDE_OUT -Encoding UTF8\r\n');
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tab.scriptPath(folder)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${bin};${process.env.PATH}`, FAKE_CLAUDE_OUT: out },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const code = await new Promise(resolve => child.on('exit', resolve));
  const claude = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean) : null;
  return { code, pid: child.pid, stderr, claude };
}

test('the start script runs in PowerShell from an awkward path: cd, pid file, claude args', { skip: notWindows }, async () => {
  const root = tmpDir();
  try {
    const folder = path.join(root, AWKWARD);
    fs.mkdirSync(folder);
    const prompt = "Startup. Don't stop; \"quoted\" $x.";
    tab.writeStartScript({ name: 'docs', folder, prompt });
    const r = await runScript(root, folder);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(await tab.waitForPid(folder, { timeoutMs: 1000 }), r.pid);
    assert.deepStrictEqual(r.claude, ['1', prompt, folder]);
    // The same tab run again, e.g. restored by Windows Terminal: the start is already taken.
    const again = await runScript(root, folder);
    assert.deepStrictEqual([again.code, again.claude], [0, null]);
    assert.strictEqual(await tab.waitForPid(folder, { timeoutMs: 1000 }), r.pid);
  } finally { rm(root); }
});

test('a tab that comes up after the start timed out does not run claude', { skip: notWindows }, async () => {
  const root = tmpDir();
  try {
    tab.writeStartScript({ name: 'docs', folder: root, prompt: 'p' });
    await assert.rejects(tab.waitForPid(root, { timeoutMs: 50, intervalMs: 20 }), /did not start within 0.05 s/);
    const r = await runScript(root, root);
    assert.deepStrictEqual([r.code, r.claude], [0, null], r.stderr);
    assert.ok(!fs.existsSync(tab.pidPath(root)));
  } finally { rm(root); }
});

test('cancelStart returns the pid when the tab got there first', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(tab.pidPath(dir), '4242');
    assert.strictEqual(await tab.cancelStart(dir), 4242);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
    assert.strictEqual(await tab.cancelStart(dir), 0);
  } finally { rm(dir); }
});

test('the .cmd runs the start script from an awkward path, and exits with 0 when Stop kills the shell', { skip: notWindows }, async () => {
  const root = tmpDir();
  let child;
  try {
    const folder = path.join(root, AWKWARD);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(folder);
    fs.mkdirSync(bin);
    const out = path.join(root, 'claude-out.txt');
    fs.writeFileSync(path.join(bin, 'claude.ps1'), "'ran' | Set-Content -LiteralPath $env:FAKE_CLAUDE_OUT\r\n");
    tab.writeStartScript({ name: 'docs', folder, prompt: 'p' });
    // stdin stays open: PowerShell with -NoExit ends at end of input.
    child = spawn('cmd.exe', ['/d', '/c', `"${tab.cmdPath(folder)}"`], {
      windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, PATH: `${bin};${process.env.PATH}`, FAKE_CLAUDE_OUT: out },
    });
    const exited = new Promise(resolve => child.on('exit', resolve));
    const pid = await tab.waitForPid(folder);
    assert.notStrictEqual(pid, child.pid); // PowerShell's pid, not cmd's
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(fs.existsSync(out), 'claude did not run');
    assert.strictEqual(child.exitCode, null);
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'pipe' });
    assert.strictEqual(await exited, 0);
  } finally {
    if (child && child.exitCode === null) {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'pipe' }); } catch { /* already gone */ }
    }
    rm(root);
  }
});

test('waitForPid reads the pid once the file appears', async () => {
  const dir = tmpDir();
  try {
    setTimeout(() => fs.writeFileSync(tab.pidPath(dir), '4242'), 100);
    assert.strictEqual(await tab.waitForPid(dir, { timeoutMs: 2000, intervalMs: 20 }), 4242);
  } finally { rm(dir); }
});

test('waitForPid fails with a clear error when no pid appears in time', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(tab.pidPath(dir), ''); // created but not yet written: still no pid
    const t = Date.now();
    await assert.rejects(tab.waitForPid(dir, { timeoutMs: 300, intervalMs: 20 }), /the tab did not start within 0.3 s/);
    assert.ok(Date.now() - t >= 300);
  } finally { rm(dir); }
});

test('writeStartScript clears the pid of an earlier start', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(tab.pidPath(dir), '999');
    tab.writeStartScript({ name: 'docs', folder: dir, prompt: 'p' });
    assert.strictEqual(fs.readFileSync(tab.pidPath(dir), 'utf8'), '');
    assert.ok(fs.readFileSync(tab.scriptPath(dir), 'utf8').startsWith('\uFEFF$Host'));
  } finally { rm(dir); }
});

function withTerminal(terminal, fn, { agentsDir, pidDelay = 0 } = {}) {
  const dir = tmpDir();
  const log = path.join(dir, 'launch.log');
  fs.writeFileSync(log, '');
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return withHub({
    nodeArgs: ['-r', path.join(__dirname, 'stub-launch.js')],
    env: { STUB_LAUNCH_LOG: log, STUB_LAUNCH_FAIL: '', HUB_TERMINAL: terminal, STUB_LAUNCH_PID_DELAY: String(pidDelay), ...(agentsDir && { HUB_AGENTS_DIR: path.join(dir, agentsDir) }) },
  }, hub => fn(hub, calls)).finally(() => rm(dir));
}

test('with Windows Terminal, Start runs the start script in a tab, takes the pid from its file, and Stop kills only that shell', () =>
  withTerminal('wt', async (hub, calls) => {
    const a = await addAgent(hub, 'docs');
    const r = await hub.api('POST', '/api/agents/docs/start');
    const [wt] = calls();
    assert.strictEqual(calls().length, 1);
    assert.strictEqual(wt.file, 'wt.exe');
    assert.deepStrictEqual(wt.args, tab.tabArgs({ name: 'docs', folder: a.folder }));
    assert.match(fs.readFileSync(tab.scriptPath(a.folder), 'utf8'), /agent: docs'.*\r\nclaude 'Startup/s);
    assert.strictEqual(r.pid, Number(fs.readFileSync(tab.pidPath(a.folder), 'utf8')));
    assert.strictEqual((await hub.api('GET', '/api/agents/docs')).pid, r.pid);
    await hub.api('POST', '/api/agents/docs/stop');
    const kill = calls()[1];
    assert.deepStrictEqual([kill.file, kill.command], ['taskkill', `/PID ${r.pid} /T /F`]);
    assert.strictEqual((await hub.api('GET', '/api/agents/docs')).state, 'offline');
  }));

// Waits until the hub has called wt.exe, so the start is in progress.
async function tabOpened(calls) {
  for (let i = 0; i < 200 && !calls().length; i++) await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(calls()[0].file, 'wt.exe');
}

test('a second Start while the tab is starting joins the first: one tab', () =>
  withTerminal('wt', async (hub, calls) => {
    await addAgent(hub, 'docs');
    const first = hub.api('POST', '/api/agents/docs/start');
    await tabOpened(calls);
    const second = await hub.api('POST', '/api/agents/docs/start');
    assert.strictEqual(second.pid, (await first).pid);
    assert.deepStrictEqual([second.joined, second.note], [true, undefined]);
    assert.strictEqual(calls().length, 1);
  }, { pidDelay: 800 }));

for (const [what, method, route] of [['Stop', 'POST', '/api/agents/docs/stop'], ['Remove', 'DELETE', '/api/agents/docs']]) {
  test(`${what} while the tab is starting cancels the start`, () =>
    withTerminal('wt', async (hub, calls) => {
      const a = await addAgent(hub, 'docs');
      const first = hub.request('POST', '/api/agents/docs/start');
      await tabOpened(calls);
      await hub.api(method, route);
      const r = await first;
      assert.strictEqual(r.status, 400);
      assert.match(r.json.error, /start cancelled/);
      await new Promise(resolve => setTimeout(resolve, 1000)); // past the moment the tab comes up
      assert.ok(!fs.existsSync(tab.pidPath(a.folder)));
      const left = await hub.request('GET', '/api/agents/docs');
      if (what === 'Remove') return assert.strictEqual(left.status, 404);
      assert.deepStrictEqual([left.json.state, left.json.pid], ['offline', null]);
      // A new start works.
      assert.ok((await hub.api('POST', '/api/agents/docs/start')).pid);
      assert.strictEqual(calls().length, 2);
    }, { pidDelay: 800 }));
}

test('with Windows Terminal, an agent folder that breaks a tab start gets a separate window', () =>
  withTerminal('wt', async (hub, calls) => {
    await addAgent(hub, 'docs');
    await hub.api('POST', '/api/agents/docs/start');
    assert.deepStrictEqual(calls().map(c => c.file), ['powershell']);
  }, { agentsDir: 'a&b' }));

test('without Windows Terminal, Start opens a separate window as before', () =>
  withTerminal('windows', async (hub, calls) => {
    await addAgent(hub, 'docs');
    await hub.api('POST', '/api/agents/docs/start');
    const [start] = calls();
    assert.strictEqual(calls().length, 1);
    assert.strictEqual(start.file, 'powershell');
    assert.match(start.command, /Start-Process powershell -PassThru .*agent: docs/);
  }));
