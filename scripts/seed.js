// Creates the initial team (lead, dashboard, reviewer) if missing. Requires the repo to have a commit.
const store = require('../server/db');
const { createAgent } = require('../server/scaffold');

const TEAM = [
  { name: 'lead', role: 'lead', worktree: false,
    responsibilities: 'Manage the team. Relay human orders. Assign work, track progress, unblock or escalate, merge approved PRs, report to human.' },
  { name: 'dashboard', role: 'dashboard',
    responsibilities: 'Add to and improve the Backplane dashboard. Nothing else.' },
  { name: 'reviewer', role: 'reviewer',
    responsibilities: 'Review PRs. Nothing else.' },
];

for (const a of TEAM) {
  if (store.getAgent(a.name)) { console.log(`skip ${a.name} (exists)`); continue; }
  try {
    const r = createAgent({ ...a, announce: false });
    console.log(`created ${r.name} -> ${r.folder}`);
  } catch (e) {
    console.error(`failed ${a.name}: ${e.message}`);
    process.exitCode = 1;
  }
}
