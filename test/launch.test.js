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

test('the start script quotes paths with spaces and quotes', () => {
  const s = tab.startScript({ name: "o'neil", folder: "C:\\x y\\it's", token: 'abc', prompt: "say 'hi'" });
  assert.strictEqual(s, [
    "$env:BACKPLANE_TAB = 'abc'",
    "$Host.UI.RawUI.WindowTitle = 'agent: o''neil'",
    "Set-Location -LiteralPath 'C:\\x y\\it''s'",
    "[IO.File]::WriteAllText('C:\\x y\\it''s\\.backplane-tab.pid', [string]$PID)",
    "claude 'say ''hi'''",
    '',
  ].join('\r\n'));
});

test('the start script runs in PowerShell from an awkward path: cd, token, pid file, claude args', async () => {
  const root = tmpDir();
  try {
    const folder = path.join(root, AWKWARD);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(folder);
    fs.mkdirSync(bin);
    const out = path.join(root, 'claude-out.txt');
    // Stand-in for claude: records its arguments, the current folder and the tab token.
    fs.writeFileSync(path.join(bin, 'claude.ps1'),
      '@($args.Count) + $args + (Get-Location).Path + $env:BACKPLANE_TAB | Set-Content -LiteralPath $env:FAKE_CLAUDE_OUT -Encoding UTF8\r\n');
    const prompt = "Startup. Don't stop; \"quoted\" $x.";
    tab.writeStartScript({ name: 'docs', folder, token: 'tok123', prompt });
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tab.scriptPath(folder)], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${bin};${process.env.PATH}`, FAKE_CLAUDE_OUT: out },
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    const code = await new Promise(resolve => child.on('exit', resolve));
    assert.strictEqual(code, 0, stderr);
    assert.strictEqual(await tab.waitForPid(folder, { timeoutMs: 1000 }), child.pid);
    const lines = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    assert.deepStrictEqual(lines, ['1', prompt, folder, 'tok123']);
  } finally { rm(root); }
});

test('the .cmd runs the start script from an awkward path, and exits with 0 when Stop kills the shell', async () => {
  const root = tmpDir();
  let child;
  try {
    const folder = path.join(root, AWKWARD);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(folder);
    fs.mkdirSync(bin);
    const out = path.join(root, 'claude-out.txt');
    fs.writeFileSync(path.join(bin, 'claude.ps1'), "'ran' | Set-Content -LiteralPath $env:FAKE_CLAUDE_OUT\r\n");
    tab.writeStartScript({ name: 'docs', folder, token: 't', prompt: 'p' });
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
    await assert.rejects(tab.waitForPid(dir, { timeoutMs: 300, intervalMs: 20 }), /the tab did not start: no pid in .* within 0.3 s/);
    assert.ok(Date.now() - t >= 300);
  } finally { rm(dir); }
});

test('writeStartScript removes a pid file left by an earlier start', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(tab.pidPath(dir), '999');
    tab.writeStartScript({ name: 'docs', folder: dir, token: 't', prompt: 'p' });
    assert.ok(!fs.existsSync(tab.pidPath(dir)));
    assert.ok(fs.readFileSync(tab.scriptPath(dir), 'utf8').startsWith('\uFEFF$env:BACKPLANE_TAB'));
  } finally { rm(dir); }
});

function withTerminal(terminal, fn, agentsDir) {
  const dir = tmpDir();
  const log = path.join(dir, 'launch.log');
  fs.writeFileSync(log, '');
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return withHub({
    nodeArgs: ['-r', path.join(__dirname, 'stub-launch.js')],
    env: { STUB_LAUNCH_LOG: log, STUB_LAUNCH_FAIL: '', HUB_TERMINAL: terminal, ...(agentsDir && { HUB_AGENTS_DIR: path.join(dir, agentsDir) }) },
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
    assert.match(fs.readFileSync(tab.scriptPath(a.folder), 'utf8'), /agent: docs'.*\r\n.*\r\n.*\r\nclaude 'Startup/s);
    assert.strictEqual(r.pid, Number(fs.readFileSync(tab.pidPath(a.folder), 'utf8')));
    assert.strictEqual((await hub.api('GET', '/api/agents/docs')).pid, r.pid);
    await hub.api('POST', '/api/agents/docs/stop');
    const kill = calls()[1];
    assert.deepStrictEqual([kill.file, kill.command], ['taskkill', `/PID ${r.pid} /T /F`]);
    assert.strictEqual((await hub.api('GET', '/api/agents/docs')).state, 'offline');
  }));

test('with Windows Terminal, an agent folder that breaks a tab start gets a separate window', () =>
  withTerminal('wt', async (hub, calls) => {
    await addAgent(hub, 'docs');
    await hub.api('POST', '/api/agents/docs/start');
    assert.deepStrictEqual(calls().map(c => c.file), ['powershell']);
  }, 'a&b'));

test('without Windows Terminal, Start opens a separate window as before', () =>
  withTerminal('windows', async (hub, calls) => {
    await addAgent(hub, 'docs');
    await hub.api('POST', '/api/agents/docs/start');
    const [start] = calls();
    assert.strictEqual(calls().length, 1);
    assert.strictEqual(start.file, 'powershell');
    assert.match(start.command, /Start-Process powershell -PassThru .*agent: docs/);
  }));
