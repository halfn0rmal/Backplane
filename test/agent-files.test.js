// Files generated for an agent. Uses temporary folders, never data/ or real agents.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('every role gets the Stop hook cap setting and the writing rules', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backplane-test-'));
  process.env.HUB_DATA_DIR = path.join(tmp, 'data');
  const store = require('../server/db');
  try {
    const { writeAgentFiles } = require('../server/scaffold');
    for (const role of ['lead', 'reviewer', 'dashboard', 'other']) {
      const folder = path.join(tmp, role);
      writeAgentFiles({ name: role, role, folder });
      const { env } = JSON.parse(fs.readFileSync(path.join(folder, '.claude', 'settings.json'), 'utf8'));
      const md = fs.readFileSync(path.join(folder, 'AGENTS.md'), 'utf8');
      assert.match(md, /^## Writing\r?$/m, role);
      assert.match(md, /Cut words, not facts/, role);
      assert.strictEqual(env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, '0', role);
    }
  } finally {
    store.db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});
