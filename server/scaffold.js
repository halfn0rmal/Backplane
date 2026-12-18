// Creates an agent's folder, instruction files, hooks, MCP config and git worktree, then registers it.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const cfg = require('./config');
const store = require('./db');

const TPL = path.join(cfg.REPO_ROOT, 'templates');
const read = f => fs.readFileSync(path.join(TPL, f), 'utf8');
const fwd = p => p.replace(/\\/g, '/');

function render(text, vars) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? vars[k] : `{{${k}}}`));
}

function roleTemplate(role) {
  const f = path.join(TPL, 'roles', `${role}.md`);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : read('roles/generic.md');
}

function isGitRepo(dir) {
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--git-dir'], { stdio: 'pipe' });
    return true;
  } catch { return false; }
}

function addWorktree(repo, dest, branch) {
  if (!isGitRepo(repo)) throw new Error(`repo is not a git repository: ${repo}`);
  let hasCommit = true;
  try { execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { stdio: 'pipe' }); } catch { hasCommit = false; }
  if (!hasCommit) throw new Error(`repo has no commits yet: ${repo}`);
  let branchExists = true;
  try { execFileSync('git', ['-C', repo, 'rev-parse', '--verify', branch], { stdio: 'pipe' }); } catch { branchExists = false; }
  const args = branchExists ? ['worktree', 'add', dest, branch] : ['worktree', 'add', '-b', branch, dest];
  execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
}

// (Re)writes AGENTS.md, CLAUDE.md, .mcp.json and .claude/settings.json from templates.
// Does not touch workspace/.
function writeAgentFiles(a) {
  const vars = {
    NAME: a.name,
    ROLE: a.role,
    RESPONSIBILITIES: a.responsibilities || '(none given — ask lead)',
    CONSTRAINTS: a.constraints || '(none beyond the rules in this file)',
    HUB_URL: cfg.HUB_URL,
    HUB_ROOT: fwd(cfg.REPO_ROOT),
    FOLDER: fwd(a.folder),
    REPO: a.repo ? fwd(a.repo) : '(none)',
    WORKSPACE: a.worktree_branch ? `workspace/ (git worktree, branch ${a.worktree_branch})` : '(none — you do not edit code)',
  };
  fs.mkdirSync(path.join(a.folder, '.claude'), { recursive: true });
  const agentsMd = [render(read('protocol.md'), vars), render(roleTemplate(a.role), vars)].join('\n\n');
  fs.writeFileSync(path.join(a.folder, 'AGENTS.md'), agentsMd);
  fs.writeFileSync(path.join(a.folder, 'CLAUDE.md'), '@AGENTS.md\n');
  fs.writeFileSync(path.join(a.folder, '.mcp.json'), render(read('mcp.json'), vars));
  fs.writeFileSync(path.join(a.folder, '.claude', 'settings.json'), JSON.stringify(agentSettings(a, vars), null, 2));
}

function agentSettings(a, vars, platform = process.platform) {
  const settings = JSON.parse(render(read('settings.json'), vars));
  if (platform !== 'win32') {
    settings.permissions.allow = settings.permissions.allow.filter(p => !p.startsWith('PowerShell('));
  }
  if (a.role === 'lead') {
    // Lead coordinates; it does not edit code.
    settings.permissions.deny = [...(settings.permissions.deny || []), 'Edit', 'Write', 'NotebookEdit'];
  }
  return settings;
}

/**
 * @param {object} o
 * @param {string} o.name            lowercase id, e.g. "reviewer"
 * @param {string} o.role            role key; matches templates/roles/<role>.md or uses generic
 * @param {string} o.responsibilities the agent's domain; free text inserted into AGENTS.md
 * @param {string} [o.constraints]   limits on the agent; free text inserted into AGENTS.md
 * @param {string} [o.repo]          repo to create worktree from (default cfg.DEFAULT_REPO)
 * @param {boolean} [o.worktree]     create workspace/ worktree (default true, except lead)
 * @param {boolean} [o.announce]     post new-member message to lead (default true)
 * @param {string} [o.by]            agent creating it (create_agent tool). Subject to cfg.MAX_AGENTS,
 *                                   and responsibilities and constraints become required
 */
function createAgent(o) {
  const name = String(o.name || '').trim().toLowerCase();
  const role = String(o.role || '').trim().toLowerCase();
  const responsibilities = String(o.responsibilities || '').trim();
  const constraints = String(o.constraints || '').trim();
  if (o.by) {
    if (!responsibilities) throw new Error('domain required');
    if (!constraints) throw new Error('constraints required');
    const count = store.listAgents().length;
    if (count >= cfg.MAX_AGENTS) {
      throw new Error(`agent limit reached: ${count} on the team, HUB_MAX_AGENTS is ${cfg.MAX_AGENTS}. Use an existing agent, or ask the human to remove one or raise the limit`);
    }
  }
  if (!store.NAME_RE.test(name)) throw new Error('name: lowercase letters, digits, dashes; 2-31 chars; starts with a letter');
  if (['all', 'human'].includes(name)) throw new Error(`name "${name}" is reserved`);
  if (!role) throw new Error('role required');
  if (store.getAgent(name)) throw new Error(`agent ${name} already exists`);

  const folder = path.join(cfg.AGENTS_DIR, name);
  if (fs.existsSync(folder) && fs.readdirSync(folder).length) throw new Error(`folder not empty: ${folder}`);
  const wantWorktree = o.worktree === undefined ? role !== 'lead' : !!o.worktree;
  const repo = wantWorktree ? path.resolve(o.repo || cfg.DEFAULT_REPO) : null;
  const branch = wantWorktree ? `agent/${name}` : null;

  fs.mkdirSync(folder, { recursive: true });
  try {
    writeAgentFiles({ name, role, responsibilities, constraints, folder, repo, worktree_branch: branch });
    if (wantWorktree) addWorktree(repo, path.join(folder, 'workspace'), branch);
  } catch (e) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw e;
  }

  store.insertAgent({ name, role, responsibilities, constraints, folder, repo, worktree_branch: branch });
  if (o.announce !== false && name !== 'lead' && store.getAgent('lead')) {
    store.postMessage({
      from: 'hub', to: ['lead'], type: 'info', certainty: 'confirmed',
      subject: `New member: ${name} (${role})`,
      body: `Responsibilities: ${responsibilities || '(none)'}${constraints ? `\nConstraints: ${constraints}` : ''}\nFolder: ${folder}${branch ? `\nBranch: ${branch}` : ''}\nState: offline until started.`,
    });
  }
  return store.getAgent(name);
}

module.exports = { createAgent, writeAgentFiles, agentSettings };
