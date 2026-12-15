// Re-renders every registered agent's AGENTS.md, CLAUDE.md, .mcp.json and settings from templates/.
// Running agents pick up AGENTS.md changes on their next session start (or /clear).
// Usage: node scripts/refresh-agents.js [name ...]
const store = require('../server/db');
const { writeAgentFiles } = require('../server/scaffold');

const only = process.argv.slice(2);
for (const a of store.listAgents()) {
  if (only.length && !only.includes(a.name)) continue;
  writeAgentFiles(a);
  console.log(`refreshed ${a.name}`);
}
