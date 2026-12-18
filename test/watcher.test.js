// Board watcher (hub-hook.js watch mode) and hook delivery, against a throwaway hub.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');
const { ROOT, withHub, addAgent } = require('./helper');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = new Set();

// Starts a hook process for agent "wa". done resolves with { code, out, err }.
function hook(url, mode, input = {}, args = [], env = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, 'hooks', 'hub-hook.js'), 'wa', mode, ...args], {
    env: { ...process.env, HUB_URL: url, ...env },
  });
  let out = '', err = '';
  p.stdout.on('data', c => { out += c; });
  p.stderr.on('data', c => { err += c; });
  procs.add(p);
  const done = new Promise(resolve => p.on('close', code => { procs.delete(p); resolve({ code, out, err }); }));
  p.stdin.end(JSON.stringify(input));
  return { p, done };
}
const finishedWithin = (h, ms) => Promise.race([h.done.then(() => true), sleep(ms).then(() => false)]);
// The wake-up as Claude Code passes it to the UserPromptSubmit hook.
const wakePrompt = err => `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${err}</system-reminder>`;

function setup(fn) {
  return withHub({}, async hub => {
    try {
      await addAgent(hub, 'wa');
      const h = {
        hub,
        hook: (mode, input, args, env) => hook(hub.url, mode, input, args, env),
        run: (mode, input, args) => hook(hub.url, mode, input, args).done,
        post: (subject, extra = {}) => hub.api('POST', '/api/messages', { from: 'human', to: ['wa'], type: 'order', certainty: 'confirmed', subject, ...extra }),
        unread: async () => (await hub.api('GET', '/api/agents/wa/inbox?peek=1')).map(m => m.subject),
        agent: async () => (await hub.api('GET', '/api/agents')).find(a => a.name === 'wa'),
        async listening() {
          for (let i = 0; i < 100; i++) { if ((await h.agent()).listening) return true; await sleep(50); }
          return false;
        },
      };
      await fn(h);
    } finally {
      for (const p of procs) p.kill();
    }
  });
}
const T = { timeout: 30000 };

test('the watcher wakes an idle session; the woken turn marks the messages read without repeating them', T, () => setup(async h => {
  const w = h.hook('watch');
  assert.ok(await h.listening());
  assert.strictEqual((await h.agent()).state, 'idle');
  // Messages for other agents, and its own posts, don't wake it.
  await addAgent(h.hub, 'other');
  await h.post('for other', { to: ['other'] });
  await h.post('own post', { from: 'wa', to: ['all'], type: 'info' });
  assert.strictEqual(await finishedWithin(w, 800), false);
  await h.post('first');
  const r = await w.done;
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /first/);
  assert.doesNotMatch(r.err, /for other|own post/);
  assert.deepStrictEqual(await h.unread(), ['first']);
  // A message arriving between the wake-up and the woken turn is added to that turn; 'first' is not repeated.
  await h.post('second');
  const p = await h.run('prompt', { prompt: wakePrompt(r.err) });
  const ctx = JSON.parse(p.out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /second/);
  assert.doesNotMatch(ctx, /first/);
  assert.deepStrictEqual(await h.unread(), []);
  assert.strictEqual((await h.agent()).state, 'working');
}));

test('a wake-up that never reached the session is repeated by the next watcher', T, () => setup(async h => {
  await h.post('held');
  assert.strictEqual((await h.run('watch')).code, 2);
  // No prompt hook ran (the wake-up was held or lost), so the message is still unread.
  const r = await h.run('watch');
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /held/);
}));

test('one watcher: a newer one, a prompt or the session end retires the old one', T, () => setup(async h => {
  const a = h.hook('watch');
  assert.ok(await h.listening());
  const b = h.hook('watch');
  assert.deepStrictEqual(await a.done, { code: 0, out: '', err: '' });
  assert.strictEqual(await finishedWithin(b, 500), false);
  // A typed prompt retires it; during the turn, tool calls deliver.
  await h.run('prompt', { prompt: 'typed' });
  assert.strictEqual((await b.done).code, 0);
  await h.post('during turn');
  const t = await h.run('post-tool');
  assert.match(JSON.parse(t.out).hookSpecificOutput.additionalContext, /during turn/);
  // A subagent's tool call takes nothing.
  await h.post('later');
  assert.strictEqual((await h.run('post-tool', { agent_id: 'a1' })).out, '');
  assert.deepStrictEqual(await h.unread(), ['later']);
  // The turn ends: its watcher wakes the session at once with what arrived after the last tool call.
  const c = await h.run('watch');
  assert.strictEqual(c.code, 2);
  assert.match(c.err, /later/);
  await h.run('prompt', { prompt: wakePrompt(c.err) });
  const d = h.hook('watch');
  assert.ok(await h.listening());
  await h.run('session-end');
  assert.strictEqual((await d.done).code, 0);
  const after = await h.agent();
  assert.strictEqual(after.state, 'offline');
  assert.strictEqual(after.listening, false);
}));

test('listening is true only while a watcher is connected', T, () => setup(async h => {
  assert.strictEqual((await h.agent()).listening, false);
  const w = h.hook('watch');
  assert.ok(await h.listening());
  await h.post('wake');
  const r = await w.done;
  assert.strictEqual((await h.agent()).listening, false);
  await h.run('prompt', { prompt: wakePrompt(r.err) });
  const x = h.hook('watch');
  assert.ok(await h.listening());
  x.p.kill();
  await x.done;
  for (let i = 0; i < 40 && (await h.agent()).listening; i++) await sleep(50);
  assert.strictEqual((await h.agent()).listening, false);
}));

test('after an API error the watcher waits before waking the agent', T, () => setup(async h => {
  await h.post('pending');
  const t0 = Date.now();
  const r = await h.hook('watch', { hook_event_name: 'StopFailure' }, [], { HUB_WATCH_AFTER_FAILURE_MS: '1500' }).done;
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /pending/);
  assert.ok(Date.now() - t0 >= 1500);
}));

test('a watcher near its time limit wakes the session so the turn end starts a new one', T, () => setup(async h => {
  const r = await h.run('watch', {}, ['61']);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /^Board watcher restarting/);
}));

test('a watcher keeps waiting while the hub is unreachable', T, async () => {
  const w = hook('http://127.0.0.1:9', 'watch');
  const exited = await finishedWithin(w, 4000);
  w.p.kill();
  assert.strictEqual(exited, false);
});
