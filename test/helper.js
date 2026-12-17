// Shared setup for tests that need a throwaway hub. Never touches data/, real agents or the live hub.
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '..');

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// before(dataDir) runs before the hub starts, e.g. to put an old database in place.
async function startHub({ before, env: extra = {}, nodeArgs = [] } = {}) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-test-'));
  const dataDir = path.join(tmp, 'data');
  const env = {
    ...process.env, HUB_PORT: String(port), HUB_HOST: '127.0.0.1', HUB_URL: url,
    HUB_DATA_DIR: dataDir, HUB_AGENTS_DIR: path.join(tmp, 'agents'), ...extra,
  };
  let proc;
  const clients = [];

  async function stop() {
    for (const c of clients) await c.close();
    if (proc && proc.exitCode === null) {
      const gone = new Promise(resolve => proc.once('exit', resolve));
      proc.kill();
      await gone;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }

  async function request(method, route, body) {
    const res = await fetch(url + route, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }
  // Asserts success and returns the JSON.
  async function api(method, route, body) {
    const r = await request(method, route, body);
    assert.strictEqual(r.status, 200, `${method} ${route}: ${JSON.stringify(r.json)}`);
    return r.json;
  }

  // Board tools as the given agent. Returns call(name, args) -> { error, text }.
  async function mcp(agent) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(ROOT, 'mcp', 'board-mcp.js')], env: { ...env, HUB_AGENT: agent },
    }));
    clients.push(client);
    return async (name, args = {}) => {
      try {
        const r = await client.callTool({ name, arguments: args });
        return { error: !!r.isError, text: r.content[0].text };
      } catch (e) { return { error: true, text: e.message }; }
    };
  }

  // Live events. next(event) resolves with the data of the next one not yet taken.
  async function events() {
    const ctl = new AbortController();
    const res = await fetch(`${url}/api/events`, { signal: ctl.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const queue = [];
    let buf = '';
    return {
      close: () => ctl.abort(),
      async next(event) {
        for (;;) {
          const i = queue.findIndex(e => e.event === event);
          if (i >= 0) return queue.splice(i, 1)[0].data;
          const { done, value } = await reader.read();
          assert.ok(!done, 'event stream ended');
          buf += dec.decode(value, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const p of parts) {
            const m = p.match(/^event: (.*)\ndata: (.*)$/);
            if (m) queue.push({ event: m[1], data: JSON.parse(m[2]) });
          }
        }
      },
    };
  }

  try {
    if (before) { fs.mkdirSync(dataDir, { recursive: true }); before(dataDir); }
    proc = spawn(process.execPath, [...nodeArgs, path.join(ROOT, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      proc.stdout.once('data', resolve);
      proc.once('exit', code => reject(new Error(`hub exited: ${code}`)));
    });
  } catch (e) { await stop(); throw e; }
  return { url, tmp, dataDir, request, api, mcp, events, stop };
}

// Runs fn(hub) against a fresh hub and always stops it.
async function withHub(options, fn) {
  const hub = await startHub(options);
  try { await fn(hub); } finally { await hub.stop(); }
}

const addAgent = (hub, name, extra = {}) =>
  hub.api('POST', '/api/agents', { name, role: name, worktree: false, ...extra });

module.exports = { ROOT, withHub, addAgent };
