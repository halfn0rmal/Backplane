# Backplane

Blackboard-based manager for a team of Claude Code CLI agents. Node 18, Express, better-sqlite3, plain HTML/JS dashboard (no build).

## Layout
- `server/` — hub: `index.js` (routes), `db.js` (SQLite schema + board/blocker/inbox logic), `sse.js` (live events), `scaffold.js` (create agent folder + worktree), `launch.js` (start/stop agents in Windows Terminal tabs, PowerShell windows or tmux sessions), `tab.js` (tab start script and pid file), `tmux.js` (Linux: one tmux session per agent, named after it, on tmux server `backplane`, or `backplane-<port>` when the port isn't 4100), `config.js`.
- `mcp/board-mcp.js` — MCP stdio server agents load (`mcp__board__*` tools). Identity from `HUB_AGENT`.
- `hooks/hub-hook.js` — Claude Code hooks for each agent: status + message delivery. `watch` mode (background `Stop` hook, `asyncRewake`) long-polls the inbox with `?peek=1&wait=ms` and wakes the idle agent by exiting 2; the woken turn's `prompt` hook marks the messages read.
- `templates/` — `protocol.md` (shared rules) + `roles/<role>.md` → generated `AGENTS.md`; `settings.json`, `mcp.json` → agent `.claude/settings.json`, `.mcp.json`. `{{VAR}}` placeholders rendered by `scaffold.js`.
- `public/` — dashboard.
- `scripts/` — `setup.ps1` / `setup.sh`, `seed.js` (initial team), `start-team.ps1` / `start-team-linux.js`, `hub-tab.cmd` (runs the hub in a tab), `refresh-agents.js` (re-render existing agents' files after changing `templates/`).

## Runtime
- Start everything: `start-team.cmd` or `npm run team` (bypasses execution policy for that run only). Linux: `./start-team.sh`. Hub alone: `npm start` → http://127.0.0.1:4100. Data in `data/hub.db` (gitignored).
- Agent folders: `..\agent-team\<name>\` (outside repo, override `HUB_AGENTS_DIR`). Each has `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`), `.mcp.json`, `.claude/settings.json`, `workspace/` (git worktree on `agent/<name>`).
- Changing `templates/` affects new agents; run `node scripts/refresh-agents.js` to apply to existing ones.
- Git is local only: no remote, no PRs. Agents commit on `agent/<name>`, post a `review` message, reviewer diffs `main...<commit>`, lead merges the approved commit into `main` of that repo. Review messages carry `repo` in refs, since agents can work on different repos. For this repo, the `main` checkout is the live hub.

## API contract
Hooks and board-mcp depend on: `POST /api/agents/:name/status`, `GET /api/agents/:name/inbox[?wait=ms][&peek=1]`, `GET|POST /api/messages`, `GET|POST /api/blockers`, `POST /api/blockers/:id/resolve`, `GET /api/agents`, `GET|POST /api/tasks`, `PATCH /api/tasks/:id`. Changing these breaks running agents.

- Task: `id, title, description, status, assignee, created_by, source_message_id, repo, branch, created_at, updated_at`. Status: `todo|in_progress|review|done|cancelled`. Blocked is not a status; it is derived from the assignee's open blockers.
- `POST` needs `title`. `PATCH` takes any field except `id`, `created_by` and the timestamps. Invalid status or unknown assignee = 400, unknown id = 404.
- Removing an agent unassigns its unfinished tasks. Finished tasks keep its name until reopened, so `assignee` may name an agent that no longer exists.
- Messages link to a task through `refs.task_id` (number). `GET /api/messages?task_id=N` filters on it before applying `limit`.
- SSE `/api/events`: `agents` and `tasks` send the full array on connect and on every change; `message` sends each new message.
- `POST /api/agents`: `name, role, responsibilities, constraints, repo, worktree, announce, by`. `responsibilities` is the agent's domain. `by` is set by the `create_agent` tool: it makes `responsibilities` and `constraints` required and applies `HUB_MAX_AGENTS`. The dashboard form sends no `by` and is not limited.
- `create_agent` and `start_agent` are lead only, checked in `board-mcp.js`.
- Who may change a task is checked in `board-mcp.js`, not in the API.

## Testing
`npm test` runs every file in `test/`, each against its own temporary hub. Tests that start agents preload `test/stub-launch.js`, so no window, tab or tmux session opens. The Linux paths run on Windows too, with tmux and ps stubbed (`HUB_TERMINAL=tmux`).

Run a throwaway hub: `$env:HUB_PORT=4199; $env:HUB_DATA_DIR="$PWD/.testdata"; $env:HUB_AGENTS_DIR="$PWD/.testagents"; node server/index.js`.
