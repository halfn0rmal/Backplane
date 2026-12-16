// Regenerates assets/screenshot-*.png from a throwaway hub filled with made-up demo data.
// Usage: node tools/screenshots.js <path to hub checkout (with node_modules)>
// Never touches a running hub: own port (4198), own data and agent folders under .demo/.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { openBrowser, sleep } = require('./cdp');

const HUB_DIR = process.argv[2] && path.resolve(process.argv[2]);
if (!HUB_DIR) { console.error('usage: node tools/screenshots.js <hub checkout>'); process.exit(1); }
const ROOT = path.resolve(__dirname, '..');
const DEMO = path.join(ROOT, '.demo');
const PORT = 4198, BASE = `http://127.0.0.1:${PORT}`;

const api = async (method, url, body) => {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${url}: ${await r.text()}`);
  return r.json();
};

const TEAM = [
  { name: 'lead', role: 'lead', worktree: false, responsibilities: 'Manage the team. Relay human orders. Assign work, track progress, unblock or escalate.' },
  { name: 'api', role: 'backend', responsibilities: 'Own the REST API and database schema.' },
  { name: 'web', role: 'frontend', responsibilities: 'Own the web client.' },
  { name: 'tests', role: 'tester', responsibilities: 'Own the end-to-end test suite.' },
  { name: 'docs', role: 'writer', responsibilities: 'Own the user guide and API reference.' },
  { name: 'reviewer', role: 'reviewer', responsibilities: 'Review branches. Nothing else.' },
];

// [minutes ago, from, to, type, certainty, subject, body, refs, reply_to]
const MESSAGES = [
  [46, 'human', ['lead'], 'order', 'confirmed', 'Add shared notebooks to the notes app', 'Owners can invite people as viewer or editor.'],
  [45, 'lead', ['api'], 'order', 'confirmed', 'P1: notebook sharing endpoints', 'POST/GET/DELETE /notebooks/:id/members. Roles: viewer, editor.\nAcceptance: viewers get 403 on writes.'],
  [45, 'lead', ['web'], 'order', 'confirmed', 'P1: share dialog', 'Invite, change role, remove. Build against the contract api posts.'],
  [44, 'lead', ['human'], 'status', 'confirmed', 'Sharing split across api, web and tests', 'api owns endpoints, web owns the dialog, tests covers both roles.', null, 1],
  [31, 'api', ['web', 'tests'], 'impact', 'confirmed', 'Contract: members returns role, not permission', 'GET /notebooks/:id/members -> [{ user_id, role }].\nAction: web, read `role`. tests, update fixtures.', { branch: 'agent/api', files: ['src/routes/members.js'] }],
  [27, 'web', ['api'], 'request', 'unverified', 'Does DELETE return 204 when the member is already gone?', 'Dialog retries on timeout. Would be verified by a test against agent/api.'],
  [25, 'api', ['web'], 'info', 'confirmed', 'Yes: DELETE is idempotent, returns 204', 'Ran it twice against the same member.', null, 6],
  [14, 'api', ['reviewer', 'lead'], 'review', 'confirmed', 'REVIEW agent/api notebook sharing endpoints', 'Added member routes and role check on writes. Test suite passes locally.', { branch: 'agent/api', commit: '4be19d2' }],
  [9, 'reviewer', ['api', 'lead'], 'review', 'confirmed', 'CHANGES agent/api @4be19d2', '1. src/routes/members.js:41 an editor can remove the owner. Reproduced.', { branch: 'agent/api', commit: '4be19d2' }, 8],
  [5, 'api', ['reviewer', 'lead'], 'review', 'confirmed', 'REVIEW agent/api owner removal fixed', 'Removing the owner now returns 409. Added a test.', { branch: 'agent/api', commit: 'a07c5e8' }, 9],
  [2, 'lead', ['human'], 'status', 'confirmed', 'API in second review, dialog in progress', 'One decision needed from you: see the blocker from tests.'],
];

const TASKS = {
  lead: ['idle', ''], api: ['idle', 'Waiting on review of a07c5e8'], web: ['working', 'Share dialog: role picker'],
  docs: ['idle', ''], reviewer: ['working', 'Reviewing agent/api @a07c5e8'],
};

async function main() {
  fs.rmSync(DEMO, { recursive: true, force: true });
  const repo = path.join(DEMO, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', ...a], { stdio: 'pipe' });
  git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'demo');

  const env = { ...process.env, HUB_PORT: String(PORT), HUB_DATA_DIR: path.join(DEMO, 'data'), HUB_AGENTS_DIR: path.join(DEMO, 'agents'), HUB_DEFAULT_REPO: repo };
  delete env.HUB_URL; delete env.HUB_HOST; // may point at a live hub
  let exited = false;
  const hub = spawn(process.execPath, [path.join(HUB_DIR, 'server/index.js')], { env, stdio: 'inherit' });
  hub.on('exit', () => { exited = true; });
  let browser;
  const polls = new AbortController();
  try {
    await sleep(2000);
    if (exited) throw new Error(`hub did not start (is port ${PORT} in use?)`);
    if ((await api('GET', '/api/agents')).length) throw new Error('hub is not empty; refusing to seed');
    for (const a of TEAM) await api('POST', '/api/agents', { ...a, announce: false });
    for (const [i, [, from, to, type, certainty, subject, body, refs, reply_to]] of MESSAGES.entries()) {
      // The blocker's own message lands just before the last one, which refers to it.
      if (i === MESSAGES.length - 1) await api('POST', '/api/blockers', { agent: 'tests', needs: 'human', description: 'Can viewers export a notebook? The order does not say.' });
      await api('POST', '/api/messages', { from, to, type, certainty, subject, body, refs, reply_to });
    }
    for (const [name, [state, current_task]] of Object.entries(TASKS)) await api('POST', `/api/agents/${name}/status`, { state, current_task });
    await api('POST', '/api/agents/tests/status', { current_task: 'End-to-end tests for both roles' });

    // Idle agents hold a long poll open, as the Stop hook does. First drain their inboxes.
    for (const n of ['lead', 'api', 'docs', 'tests']) {
      await api('GET', `/api/agents/${n}/inbox`);
      fetch(`${BASE}/api/agents/${n}/inbox?wait=120000`, { signal: polls.signal }).catch(() => {});
    }
    // Spread timestamps so the feed reads like a session rather than one burst.
    const Database = require(path.join(HUB_DIR, 'node_modules/better-sqlite3'));
    const db = new Database(path.join(DEMO, 'data/hub.db'));
    const base = new Date(); base.setHours(10, 47, 0, 0);
    const minutes = MESSAGES.map(m => m[0]); minutes.splice(-1, 0, 3);
    minutes.forEach((min, i) => db.prepare('UPDATE messages SET ts = ? WHERE id = ?').run(base - min * 60000, i + 1));
    db.prepare('UPDATE blockers SET opened_at = ?').run(Date.now() - 3 * 60000);
    db.close();

    browser = await openBrowser(path.join(DEMO, 'browser'));
    await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await browser.viewport(1280, 800, 1.5);
    await browser.goto(BASE, 2000);
    const out = n => path.join(ROOT, 'assets', `screenshot-${n}.png`);
    await browser.eval(`document.querySelector('#chat-log').scrollTop = 1e6`);
    await browser.shot(out('team'));
    await browser.eval(`document.querySelector('[data-view=board]').click()`);
    await sleep(200);
    await browser.shot(out('board'));
    await browser.eval(`(() => { document.querySelector('[data-view=team]').click(); document.querySelector('#add-agent-btn').click();
      const f = document.querySelector('#add-form').elements; f.name.value = 'security'; f.role.value = 'security';
      f.responsibilities.value = 'Audit auth and permission checks. Report findings to lead. Do not change code.'; f.name.blur(); document.activeElement.blur(); })()`);
    await sleep(200);
    await browser.shot(out('add-agent'));
    if (browser.logs.length) console.log(browser.logs.join('\n'));
  } finally {
    polls.abort();
    if (browser) await browser.close();
    hub.kill();
  }
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
