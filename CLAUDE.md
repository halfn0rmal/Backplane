# Backplane

Blackboard-based manager for a team of Claude Code CLI agents. Node 18, Express, better-sqlite3, plain HTML/JS dashboard (no build).

## Layout
- `server/` — hub: `index.js` (routes), `db.js` (SQLite schema + board/blocker/inbox logic), `sse.js` (live events), `scaffold.js` (create agent folder + worktree), `launch.js` (spawn/stop PowerShell windows), `config.js`.
- `mcp/board-mcp.js` — MCP stdio server agents load (`mcp__board__*` tools). Identity from `HUB_AGENT`.
- `hooks/hub-hook.js` — Claude Code hooks for each agent: status + message delivery. `stop` mode long-polls the inbox and wakes the agent with `decision: block`.
- `templates/` — `protocol.md` (shared rules) + `roles/<role>.md` → generated `AGENTS.md`; `settings.json`, `mcp.json` → agent `.claude/settings.json`, `.mcp.json`. `{{VAR}}` placeholders rendered by `scaffold.js`.
- `public/` — dashboard.
- `scripts/` — `setup.ps1`, `seed.js` (initial team), `start-team.ps1`, `refresh-agents.js` (re-render existing agents' files after changing `templates/`).

## Runtime
- Start everything: `start-team.cmd` or `npm run team` (bypasses execution policy for that run only). Hub alone: `npm start` → http://127.0.0.1:4100. Data in `data/hub.db` (gitignored).
- Agent folders: `..\agent-team\<name>\` (outside repo, override `HUB_AGENTS_DIR`). Each has `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`), `.mcp.json`, `.claude/settings.json`, `workspace/` (git worktree on `agent/<name>`).
- Changing `templates/` affects new agents; run `node scripts/refresh-agents.js` to apply to existing ones.
- Git is local only: no remote, no PRs. Agents commit on `agent/<name>`, post a `review` message, reviewer diffs `main...<commit>`, lead merges the approved commit into `main` of that repo. Review messages carry `repo` in refs, since agents can work on different repos. For this repo, the `main` checkout is the live hub.

## API contract
Hooks and board-mcp depend on: `POST /api/agents/:name/status`, `GET /api/agents/:name/inbox[?wait=ms|peek=1]`, `GET|POST /api/messages`, `GET|POST /api/blockers`, `POST /api/blockers/:id/resolve`, `GET /api/agents`. Changing these breaks running agents.

## Testing
Run a throwaway hub: `$env:HUB_PORT=4199; $env:HUB_DATA_DIR="$PWD/.testdata"; $env:HUB_AGENTS_DIR="$PWD/.testagents"; node server/index.js`.
