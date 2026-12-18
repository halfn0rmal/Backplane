// Cross-site and DNS-rebinding protection. Starts a throwaway hub; never touches data/ or real agents.
const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '..');
const EVIL = 'http://evil.example';
let port, hub, tmp, own, env;

// Cases run as subtests of one test that starts the hub first. Node 18 does not wait for a top-level
// before() hook, and a hook or board-mcp started without HUB_URL would talk to the live hub on 4100.
const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const childEnv = extra => {
  assert.ok(env && env.HUB_URL === own && own, 'throwaway hub not set up');
  return { ...env, ...extra };
};

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// http.request, because fetch does not allow setting Host. Resolves at headers for event streams.
function request(method, url, { headers = {}, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? raw : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: url, agent: false,
      headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, res => {
      if (String(res.headers['content-type']).includes('event-stream')) {
        res.destroy();
        return resolve({ status: res.statusCode, headers: res.headers });
      }
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const order = subject => ({ from: 'human', to: ['lead'], type: 'order', certainty: 'confirmed', subject });
const post = subject => request('POST', '/api/messages', { body: order(subject) });
const inbox = (headers, q = '') => request('GET', `/api/agents/lead/inbox${q}`, { headers });
const unread = async () => (await inbox({}, '?peek=1')).json.map(m => m.subject);

function runHook(mode, input = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'hooks', 'hub-hook.js'), 'lead', mode], { env: childEnv() });
    let out = '', err = '';
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', () => resolve({ out, err }));
    p.stdin.end(JSON.stringify(input));
  });
}

async function setup() {
  port = await freePort();
  own = `http://127.0.0.1:${port}`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-test-'));
  env = {
    ...process.env, HUB_PORT: String(port), HUB_HOST: '127.0.0.1', HUB_URL: own,
    HUB_DATA_DIR: path.join(tmp, 'data'), HUB_AGENTS_DIR: path.join(tmp, 'agents'),
  };
  hub = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    hub.stdout.once('data', resolve);
    hub.once('exit', code => reject(new Error(`hub exited: ${code}`)));
  });
  const r = await request('POST', '/api/agents', { body: { name: 'lead', role: 'lead' } });
  assert.strictEqual(r.status, 200, r.text);
}

async function teardown() {
  if (hub && hub.exitCode === null) {
    const gone = new Promise(resolve => hub.once('exit', resolve));
    hub.kill();
    await gone;
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}

test('foreign Host is rejected on every kind of route', async () => {
  for (const url of ['/', '/app.js', '/api/health', '/api/agents', '/api/events']) {
    for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1:1', 'localhost']) {
      assert.strictEqual((await request('GET', url, { headers: { Host: host } })).status, 403, `${host} ${url}`);
    }
  }
  assert.strictEqual((await request('POST', '/api/agents/lead/stop', { headers: { Host: 'evil.example' } })).status, 403);
});

test('own Host names are accepted', async () => {
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`]) {
    for (const url of ['/', '/api/agents', '/api/events']) {
      assert.strictEqual((await request('GET', url, { headers: { Host: host } })).status, 200, `${host} ${url}`);
    }
  }
});

test('cross-site writes are rejected and change nothing', async () => {
  const sources = [
    { Origin: EVIL }, { Origin: 'null' }, { Origin: 'http://localhost:1' },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
  ];
  const before = await unread();
  for (const headers of sources) {
    const calls = [
      ['POST', '/api/agents/nobody/start'], // unknown agent, so a broken guard can't launch Claude
      ['POST', '/api/agents/lead/stop'],
      ['POST', '/api/agents/lead/status'],
      ['POST', '/api/messages', order('forged')],
      ['POST', '/api/agents', { name: 'intruder', role: 'x', worktree: false }],
      ['DELETE', '/api/agents/lead'],
      ['POST', '/API/agents/lead/stop'],
    ];
    for (const [method, url, body] of calls) {
      const r = await request(method, url, { headers, body });
      assert.strictEqual(r.status, 403, `${JSON.stringify(headers)} ${method} ${url}`);
    }
  }
  assert.deepStrictEqual(await unread(), before);
  assert.deepStrictEqual((await request('GET', '/api/agents')).json.map(a => a.name), ['lead']);
});

test('cross-site inbox reads are rejected and leave the message unread', async () => {
  await inbox({});
  await post('keep me');
  for (const headers of [{ Origin: EVIL }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.strictEqual((await inbox(headers)).status, 403);
    assert.strictEqual((await request('HEAD', '/api/agents/lead/inbox', { headers })).status, 403);
    assert.strictEqual((await request('GET', '/API/Agents/lead/INBOX/', { headers })).status, 403);
    assert.deepStrictEqual(await unread(), ['keep me']);
  }
  assert.deepStrictEqual((await inbox({})).json.map(m => m.subject), ['keep me']);
});

test('every response forbids framing', async () => {
  const checks = [
    ['GET', '/', 200], ['GET', '/app.js', 200], ['GET', '/api/agents', 200], ['GET', '/api/events', 200],
    ['GET', '/missing', 404], ['GET', '/api/agents/nobody', 404],
    ['GET', '/', 403, { Host: 'evil.example' }], ['POST', '/api/agents/lead/stop', 403, { Origin: EVIL }],
  ];
  checks.push(['POST', '/api/messages', 400, { 'Content-Type': 'application/json', 'Content-Length': 1 }, '{']);
  for (const [method, url, status, headers, raw] of checks) {
    const r = await request(method, url, { headers, raw });
    assert.strictEqual(r.status, status, url);
    assert.strictEqual(r.headers['x-frame-options'], 'DENY', url);
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/, url);
  }
});

test('dashboard requests are accepted', async () => {
  for (const origin of [own, `http://localhost:${port}`]) {
    const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-origin' };
    const r = await request('POST', '/api/messages', { headers, body: order('from dashboard') });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await request('POST', '/api/agents/lead/stop', { headers })).status, 200);
  }
  assert.strictEqual((await request('GET', '/api/events', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  // Address bar, and a link from another site to the dashboard page.
  assert.strictEqual((await request('GET', '/api/health', { headers: { 'Sec-Fetch-Site': 'none' } })).status, 200);
  assert.strictEqual((await request('GET', '/', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
});

test('hub-hook.js still delivers messages', async () => {
  await inbox({});
  await post('for session-start');
  let r = await runHook('session-start');
  assert.strictEqual(r.err, '');
  assert.match(r.out, /for session-start/);
  await post('for post-tool');
  r = await runHook('post-tool');
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /for post-tool/);
  await post('for stop');
  r = await runHook('stop');
  assert.strictEqual(JSON.parse(r.out).decision, 'block');
});

test('a subagent tool call leaves messages for the main session', async () => {
  await inbox({});
  await post('for main');
  const r = await runHook('post-tool', { hook_event_name: 'PostToolUse', agent_id: 'a1', agent_type: 'Explore' });
  assert.deepStrictEqual(r, { out: '', err: '' });
  assert.deepStrictEqual(await unread(), ['for main']);
  assert.match((await runHook('post-tool', { hook_event_name: 'PostToolUse' })).out, /for main/);
  assert.deepStrictEqual(await unread(), []);
});

test('board-mcp tools still work', async () => {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(ROOT, 'mcp', 'board-mcp.js')], env: childEnv({ HUB_AGENT: 'lead' }),
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
    return r.content[0].text;
  };
  try {
    const { tools } = await client.listTools();
    assert.deepStrictEqual(tools.map(t => t.name).sort(),
      ['board_post', 'board_read', 'create_agent', 'list_agents', 'list_blockers', 'raise_blocker', 'resolve_blocker',
        'set_status', 'start_agent', 'task_create', 'task_list', 'task_update']);
    const refs = { branch: 'agent/x', files: ['a.js'], n: 1 };
    await call('board_post', { to: ['human'], type: 'info', subject: 'via mcp', certainty: 'confirmed', refs });
    const sent = JSON.parse(await call('board_read', { limit: 1 }))[0];
    assert.strictEqual(sent.subject, 'via mcp');
    assert.strictEqual(sent.body, '');
    assert.deepStrictEqual(sent.refs, refs);
    await call('set_status', { task: 'testing' });
    assert.match(await call('list_agents'), /testing/);
    const id = Number((await call('raise_blocker', { description: 'b', needs: 'human' })).match(/#(\d+)/)[1]);
    assert.match(await call('list_blockers'), /"description": "b"/);
    await call('resolve_blocker', { id, resolution: 'ok' });
    const bad = await client.callTool({ name: 'board_post', arguments: { to: [], type: 'info', subject: 's', certainty: 'confirmed' } })
      .catch(e => ({ isError: true, e }));
    assert.ok(bad.isError);
  } finally { await client.close(); }
});

nodeTest('hub request guard', async t => {
  try {
    await setup();
    for (const [name, fn] of cases) await t.test(name, fn);
  } finally { await teardown(); }
});
