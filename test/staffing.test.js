// Lead creating and starting agents. Window launch is stubbed; see stub-launch.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { withHub, addAgent } = require('./helper');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-staffing-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

let n = 0;
function withStub(env, fn) {
  const log = path.join(dir, `launch-${n++}.log`);
  fs.writeFileSync(log, '');
  // Calls that open a window or tab, not taskkill.
  const launches = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(l => /agent: /.test(l.command));
  return withHub({
    nodeArgs: ['-r', path.join(__dirname, 'stub-launch.js')],
    env: { STUB_LAUNCH_LOG: log, STUB_LAUNCH_FAIL: '', HUB_TERMINAL: 'windows', HUB_MAX_AGENTS: '', ...env },
  }, hub => fn(hub, launches));
}

// Templates have CRLF line endings when git checks them out with core.autocrlf=true.
const agentsMd = a => fs.readFileSync(path.join(a.folder, 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n');
const names = async hub => (await hub.api('GET', '/api/agents')).map(a => a.name);
const spec = { role: 'docs', domain: 'Own the docs', constraints: 'Do not touch server/', worktree: false };

test('lead creates and starts an agent with a worktree', () => withStub({}, async (hub, launches) => {
  const repo = path.join(hub.tmp, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  fs.mkdirSync(repo);
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'x');
  await addAgent(hub, 'lead');
  const lead = await hub.mcp('lead');

  const r = await lead('create_agent', { ...spec, name: 'docs', repo, worktree: true });
  assert.ok(!r.error, r.text);
  assert.match(r.text, /created docs.*started/);
  const a = await hub.api('GET', '/api/agents/docs');
  assert.deepStrictEqual([a.responsibilities, a.constraints, a.repo, a.worktree_branch, a.state],
    [spec.domain, spec.constraints, repo, 'agent/docs', 'idle']);
  assert.ok(fs.existsSync(path.join(a.folder, 'workspace', '.git')));
  assert.match(agentsMd(a), /### Domain\n\nOwn the docs\n\n### Constraints\n\nDo not touch server\//);
  assert.strictEqual(launches().length, 1);
  assert.match(launches()[0].command, /agent: docs/);
  // The lead made it, so it is not told about it.
  assert.deepStrictEqual(await hub.api('GET', '/api/agents/lead/inbox?peek=1'), []);

  const row = JSON.parse((await lead('list_agents')).text).find(x => x.name === 'docs');
  assert.deepStrictEqual([row.domain, row.constraints, row.repo], [spec.domain, spec.constraints, repo]);
}));

test('start_agent starts an offline agent once', () => withStub({}, async (hub, launches) => {
  await addAgent(hub, 'lead');
  const lead = await hub.mcp('lead');
  const r = await lead('create_agent', { ...spec, name: 'docs', start: false });
  assert.match(r.text, /not started/);
  assert.strictEqual(launches().length, 0);
  assert.match((await lead('start_agent', { name: 'docs' })).text, /docs started/);
  assert.match((await lead('start_agent', { name: 'docs' })).text, /already running/);
  assert.strictEqual(launches().length, 1);
  assert.match((await lead('start_agent', { name: 'nobody' })).text, /no agent nobody/);

  // claude exited but its window is still open.
  await hub.api('POST', '/api/agents/docs/status', { state: 'offline', auto: true });
  const ended = await lead('start_agent', { name: 'docs' });
  assert.ok(ended.error);
  assert.match(ended.text, /session ended but its window is still open.*press Stop/);
  await hub.api('POST', '/api/agents/docs/stop');
  assert.match((await lead('start_agent', { name: 'docs' })).text, /docs started/);

  await addAgent(hub, 'byhand');
  await hub.api('POST', '/api/agents/byhand/status', { state: 'idle' });
  assert.match((await lead('start_agent', { name: 'byhand' })).text, /not started/);
  assert.strictEqual(launches().length, 2);
}));

test('start_agent during a start reports success, not an old open window', () =>
  withStub({ HUB_TERMINAL: 'wt', STUB_LAUNCH_PID_DELAY: '3000' }, async (hub, launches) => {
    for (const name of ['lead', 'docs']) await addAgent(hub, name);
    const lead = await hub.mcp('lead');
    const first = hub.api('POST', '/api/agents/docs/start');
    for (let i = 0; i < 200 && !launches().length; i++) await new Promise(r => setTimeout(r, 10));
    assert.strictEqual((await hub.api('GET', '/api/agents/docs')).state, 'offline'); // still starting
    const r = await lead('start_agent', { name: 'docs' });
    assert.ok(!r.error, r.text);
    assert.strictEqual(r.text, `docs started (pid ${(await first).pid})`);
    assert.strictEqual(launches().length, 1);
  }));

test('a failed start says the agent was still created', () => withStub({ STUB_LAUNCH_FAIL: 'docs' }, async hub => {
  await addAgent(hub, 'lead');
  const r = await (await hub.mcp('lead'))('create_agent', { ...spec, name: 'docs' });
  assert.match(r.text, /created docs.*START FAILED/);
  assert.deepStrictEqual(await names(hub), ['lead', 'docs']);
}));

test('refusals create and start nothing', () => withStub({}, async (hub, launches) => {
  for (const name of ['lead', 'worker']) await addAgent(hub, name);
  const lead = await hub.mcp('lead'), worker = await hub.mcp('worker');
  const refused = async (p, re) => { const r = await p; assert.ok(r.error, r.text); assert.match(r.text, re); };
  await refused(worker('create_agent', { ...spec, name: 'docs' }), /only lead/);
  await refused(worker('start_agent', { name: 'lead' }), /only lead/);
  for (const k of ['domain', 'constraints']) {
    for (const v of [undefined, '', '  ']) await refused(lead('create_agent', { ...spec, name: 'docs', [k]: v }), new RegExp(k));
  }
  for (const k of ['responsibilities', 'constraints']) {
    const body = { name: 'docs', role: 'x', worktree: false, by: 'lead', responsibilities: 'd', constraints: 'c', [k]: ' ' };
    assert.strictEqual((await hub.request('POST', '/api/agents', body)).status, 400);
  }
  assert.deepStrictEqual(await names(hub), ['lead', 'worker']);
  assert.strictEqual(launches().length, 0);
}));

test('HUB_MAX_AGENTS limits the lead but not the dashboard form', () => withStub({ HUB_MAX_AGENTS: '2' }, async (hub, launches) => {
  await addAgent(hub, 'lead');
  const lead = await hub.mcp('lead');
  assert.ok(!(await lead('create_agent', { ...spec, name: 'one' })).error);
  const r = await lead('create_agent', { ...spec, name: 'two' });
  assert.ok(r.error);
  assert.match(r.text, /agent limit reached: 2 .*HUB_MAX_AGENTS is 2/);
  assert.strictEqual(launches().length, 1);
  await addAgent(hub, 'form');
  assert.deepStrictEqual(await names(hub), ['lead', 'one', 'form']);
}));

test('the limit defaults to 8', async () => {
  for (const value of ['', 'lots']) {
    await withStub({ HUB_MAX_AGENTS: value }, async hub => {
      for (const name of ['lead', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']) await addAgent(hub, name);
      const lead = await hub.mcp('lead');
      assert.ok(!(await lead('create_agent', { ...spec, name: 'a7', start: false })).error);
      assert.match((await lead('create_agent', { ...spec, name: 'a8', start: false })).text, /HUB_MAX_AGENTS is 8/);
    });
  }
});

test('every role template has Domain and Constraints, also without constraints', () => withStub({}, async hub => {
  for (const role of ['lead', 'reviewer', 'dashboard', 'other']) {
    const a = await addAgent(hub, role, { responsibilities: `${role} work` });
    assert.strictEqual(a.constraints, '');
    const md = agentsMd(a);
    assert.ok(md.includes(`### Domain\n\n${role} work\n\n### Constraints\n\n(none beyond`), role);
    assert.doesNotMatch(md, /\{\{\w+\}\}/, role);
  }
}));
