const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

module.exports = {
  REPO_ROOT,
  PORT: Number(process.env.HUB_PORT || 4100),
  HOST: process.env.HUB_HOST || '127.0.0.1',
  // Agent folders live outside the repo so the repo's CLAUDE.md is not inherited by agents.
  AGENTS_DIR: process.env.HUB_AGENTS_DIR || path.resolve(REPO_ROOT, '..', 'agent-team'),
  // Default repo new agents get a worktree of.
  DEFAULT_REPO: process.env.HUB_DEFAULT_REPO || REPO_ROOT,
  get HUB_URL() { return process.env.HUB_URL || `http://${this.HOST}:${this.PORT}`; },
};
