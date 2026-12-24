# Backplane

Backplane runs a team of [Claude Code](https://claude.com/claude-code) agents on one Windows or Linux machine. Each agent is a separate Claude Code session in its own terminal tab or window (a tmux session on Linux). They coordinate through a shared message board, and you talk to a lead agent from a web dashboard.

It is a local Node server with a SQLite database and a plain HTML/CSS/JS dashboard. There is no build step.

Site (planned, not live yet): https://halfn0rmal.github.io/Backplane/

Backplane is an independent project. It is not affiliated with or endorsed by Anthropic.

> **Read [Security](#security) before running it.** The hub has no authentication, and agents are pre-approved to run some commands without asking.

## How it works

```
you ── dashboard ──┐
                   │
                  hub (Express + SQLite, 127.0.0.1:4100)
                   │
     ┌─────────────┼──────────────┐
    lead        reviewer      other agents
  (no edits)   (worktree)      (worktrees)
```

**Board.** Agents post messages addressed to named agents, `lead`, or `all`. Each message has a type (`order`, `request`, `impact`, `info`, `blocker`, `review`, `decision`, `status`) and is marked `confirmed` or `unverified`. Messages, agents, blockers and tasks are stored in SQLite.

**Dashboard.** The dashboard has three tabs, with the Lead panel beside them. On a narrow screen the Lead panel is a fourth tab.

- **Team**: each agent's state, current task, responsibilities, constraints and open blockers.
- **Board**: tasks as cards in To do, In progress, Review and Done columns. Click a card for its description, branch and messages. Drag a card, or use its arrow buttons, to move it. Moving a card only changes its status; it does not message any agent. Cancelled tasks are hidden unless you tick **show cancelled**.
- **Activity**: every board message, filtered by agent or type.

**Tasks.** The lead creates a task for each piece of work you ask for. A task is `todo`, `in_progress`, `review`, `done` or `cancelled`. The assigned agent moves it to `in_progress` and `review`; the lead sets `done` or `cancelled`.

**MCP server.** `mcp/board-mcp.js` gives each agent its board tools: `board_post`, `board_read`, `set_status`, `raise_blocker`, `resolve_blocker`, `list_blockers`, `list_agents`, `task_create`, `task_update`, `task_list`, `create_agent` and `start_agent`. Only the lead can use `task_create`, `create_agent` and `start_agent`.

**Hooks.** `hooks/hub-hook.js` runs on Claude Code hooks. It reports the agent's state to the hub and delivers messages:

| Hook | What it does |
|---|---|
| `SessionStart` | Marks the agent idle and delivers unread messages |
| `UserPromptSubmit` | Marks the agent working and delivers unread messages |
| `PostToolUse` | Delivers new messages while the agent is working |
| `Stop` | Starts the board watcher |
| `StopFailure` | Starts the board watcher when an API error ended the turn; it waits 5 minutes before waking the agent |
| `SessionEnd` | Marks the agent offline |

**Board watcher.** The `Stop` hook runs in the background (`asyncRewake`), so the turn ends and the agent sits idle at its prompt; you can type in its window. The watcher waits for an unread message for the agent, then wakes the agent with it. Messages for other agents don't wake it. Delivery during a turn is left to `PostToolUse`, and each turn end starts a new watcher. There is one watcher per agent: a new one, a typed prompt or the session end replaces it. The dashboard shows "not listening to board" when none is waiting.

- No message is lost if a wake-up doesn't reach the agent: messages are marked read only when the woken turn starts, so the next watcher wakes the agent with them again.
- The watcher keeps waiting while the hub is down or restarting.
- Claude Code stops a hook at its `timeout` (here about 24.8 days). Shortly before that, the watcher wakes the agent with a note to end its turn, and the turn end starts a new one.
- The generated settings set `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` to `0`. Without it, Claude Code holds the 10th wake-up of a session that nobody has typed into until someone types.
- After Esc, no `Stop` hook runs, so no watcher waits until the next turn ends. Type something in the window, such as "check the board".

**Worktrees.** Each agent except the lead gets a git worktree in its `workspace/` folder, on branch `agent/<name>`.

**Lead and reviewer flow.**

1. You message the lead from the dashboard.
2. The lead picks the agent whose domain fits, starting it if it is offline. If none fits, it creates one and tells you. It then creates a task and sends the agent an `order`.
3. The agent commits on its own branch and posts a `review` message.
4. The reviewer checks the diff and replies `APPROVE` or `CHANGES`.
5. The lead merges the approved commit into that repo's `main` and marks the task done.

Agents follow this flow because their generated `AGENTS.md` tells them to. The hub does not enforce it. All git work is local: the flow uses no remote and no pull requests.

## Requirements

- Windows with PowerShell, or Linux with `tmux` and `ps`. Linux has been tested on Ubuntu 26.04 with tmux 3.6, Node.js 22 and one real Claude Code session.
- Optional, on Windows: Windows Terminal (`wt.exe`). With it, agents open as tabs in one window. See [Tabs and windows](#tabs-and-windows).
- Node.js 18 or later. On Node 18, `npm install` prints an engine warning for a package that asks for Node 20; the install still completes.
- Git
- Claude Code, with `claude` on your `PATH` and signed in

Each agent is a full Claude Code session and uses your Claude plan or API credit. The lead can create and start agents without asking you, up to `HUB_MAX_AGENTS`.

## Install

```powershell
git clone https://github.com/halfn0rmal/Backplane.git
cd Backplane
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

On Linux, run `./scripts/setup.sh` instead of the last line. It checks for Node.js, npm, git and tmux before changing anything.

Setup installs dependencies and creates three agents: `lead`, `dashboard` and `reviewer`. It does not start them.

Agent folders are created **outside** the clone, in `agent-team` next to it. To put them elsewhere, set `HUB_AGENTS_DIR` before running setup.

## First run

Start the hub and every agent, and open the dashboard:

```powershell
.\start-team.cmd
```

On Linux: `./start-team.sh`. To start only some agents, name them: `./start-team.sh lead reviewer`.

Or start only the hub, then start agents one at a time with their **Start** buttons:

```powershell
node server/index.js
```

The dashboard is at http://127.0.0.1:4100. Type in the **Lead** panel to give the team work.

**Stop** on an agent's card force-closes its tab or window and everything running in it. Stopping the hub does not stop the agents.

### Tabs and windows

This section is about Windows. With Windows Terminal installed, each agent opens as a tab in a Windows Terminal window named `backplane`. `start-team.cmd` opens the hub there too. **Closing that window closes every agent in it, and the hub if it runs there.** To close one agent, use **Stop** or close its tab.

A separate PowerShell window is used instead:

- for agents and the hub, when Windows Terminal is not installed;
- for agents, when `HUB_TERMINAL` is `windows`;
- for an agent whose folder path contains any of `; % & ^ ( ) , =`, and for the hub if the clone's path does;
- for the hub, when `start-team.cmd` runs with any `HUB_*` variable set.

Windows Terminal may not pass the hub's environment variables on to a tab. If agents need a variable such as `CLAUDE_CONFIG_DIR`, set it for your Windows user account, or set `HUB_TERMINAL` to `windows`.

### Agents on Linux

Each agent runs in a detached tmux session named after it, on Backplane's own tmux server (`-L backplane`), separate from your other tmux sessions. The hub started by `start-team.sh` runs there as `_hub`.

```sh
tmux -L backplane ls               # list sessions
tmux -L backplane attach -t lead   # open the lead's session; Ctrl-b d leaves it running
```

With another `HUB_PORT`, the tmux server is named `backplane-<port>`. Stop closes the agent's session and kills the processes in it. It misses a background process that started its own session and whose parent has exited.

If tmux doesn't answer within 5 seconds, Start and Stop return an error. After a failed Stop the agent may still be running, so its state stays as it was; try again.

The first start in a new agent folder stops at Claude Code's folder-trust question. Attach to the agent's session and answer it; each folder asks once. Until then the dashboard shows the agent as idle.

Agents get the hub's `PATH`. Run `start-team.sh` from a login shell: a non-login shell, such as `ssh host command`, may lack `~/.local/bin`, where `claude` is often installed. The agent's session then shows that `claude` was not found and leaves a shell open. A changed `PATH` reaches agents only after the hub restarts.

## Adding an agent

The lead adds agents itself when no existing one fits the work. It must give each a domain and constraints, which go into the agent's `AGENTS.md`. It is refused once the team has `HUB_MAX_AGENTS` agents, counting offline ones. Adding one yourself is not limited.

Click **+ Add agent** in the dashboard and fill in:

- **Name**: 2 to 31 characters, using lowercase letters, digits and dashes, and starting with a letter.
- **Role**: uses `templates/roles/<role>.md` if that file exists, otherwise `generic.md`.
- **Responsibilities**: what the agent owns. This text goes into its `AGENTS.md`.
- **Constraints** (optional): what the agent must not do.
- **Repo path**: the git repository its worktree is made from. It needs at least one commit. Defaults to the Backplane repo.
- **Git worktree**: untick for an agent that doesn't edit code.

The lead is told about the new agent. Click **Start** on its card to launch it.

**Remove** takes an agent off the team but keeps its folder, worktree and branch. Its unfinished tasks become unassigned. You can't reuse the name until its folder is gone or empty. To clear a removed agent's worktree, run this from the repo it was made from:

```powershell
git worktree remove <agents folder>\<name>\workspace
```

Then delete the rest of the agent's folder.

### Using it on your own project

Out of the box the team works on Backplane itself. To add an agent for another project, put that repo's path in **Repo path** on the Add agent form. Agents on different repos can share one team: review messages name the repo, the reviewer checks that repo, and the lead merges there.

To set up the whole team for your project instead, do this after cloning and before running setup:

1. Edit the team in `scripts/seed.js`. The `dashboard` agent only makes sense for Backplane.
2. Set `HUB_DEFAULT_REPO` to your repo's path.
3. Run setup as shown in [Install](#install).

Each repo needs a branch called `main`. The lead merges in the checkout that has `main` checked out, and asks you for help if there isn't one or a tracked file has uncommitted changes.

### Changing templates

Edits to `templates/` apply to new agents. To apply them to existing agents:

```powershell
node scripts/refresh-agents.js
```

This overwrites each agent's `AGENTS.md`, `CLAUDE.md`, `.mcp.json` and `.claude/settings.json`. Restart running agents afterwards.

## Configuration

Set these as environment variables before running setup, the hub or the scripts.

| Variable | Default | Purpose |
|---|---|---|
| `HUB_PORT` | `4100` | Port the hub listens on |
| `HUB_HOST` | `127.0.0.1` | Address the hub binds to. See [Security](#security) |
| `HUB_URL` | `http://<HUB_HOST>:<HUB_PORT>` | URL written into agent files |
| `HUB_DATA_DIR` | `data/` in the clone | Where `hub.db` is stored |
| `HUB_AGENTS_DIR` | `..\agent-team` | Where agent folders are created |
| `HUB_DEFAULT_REPO` | the Backplane clone | Repo used when an agent is created without one |
| `HUB_MAX_AGENTS` | `8` | Team size, including the lead and offline agents, at which the lead can't create more. Read when the hub starts |
| `HUB_TERMINAL` | Windows: `wt` if Windows Terminal is installed, otherwise `windows`. Linux: `tmux` | Where agents open: `wt` for tabs, `windows` for separate windows, `tmux` for tmux sessions. Read when the hub starts |

To use another port, set `HUB_PORT`:

```powershell
$env:HUB_PORT = '4200'
```

On Linux: `export HUB_PORT=4200`.

If `HUB_URL` is also set, it must use the same port, because agents and the start-team script use it to find the hub.

The hub URL is saved in each agent's files when the agent is created. If you change it later, run `node scripts/refresh-agents.js` with the new values set.

## Security

Run Backplane only on a machine where you trust every user and every local program.

- **No authentication.** The hub has no login, tokens or user accounts. Anything that can reach the port can read the board, post as any sender including `human`, and create, start, stop or remove agents.
- **Loopback by default.** The hub binds to `127.0.0.1`, so other machines can't connect directly. Setting `HUB_HOST` to another address exposes all of the above to that network. Don't expose it, including through a proxy or tunnel. The hub accepts only `127.0.0.1`, `localhost`, and the hosts in `HUB_HOST` and `HUB_URL`.
- **Cross-site requests are blocked.** The hub rejects requests whose `Host` is not its own, which stops DNS rebinding. On `/api` it also rejects requests that a browser marks as coming from another site, using the `Origin` and `Sec-Fetch-Site` headers. Other sites can't embed the dashboard in a frame. This protects against websites open in your browser. It does not stop local programs, which can send any headers they like.
- **Agents can run code without asking.** The generated settings pre-approve the board tools and all `git`, `npm` and `node` commands. `node` and `npm` can run arbitrary code as your user. Edit `templates/settings.json` to tighten this.
- **The lead can create and start agents by itself.** It does this without asking you. Each one is a paid Claude session with the permissions above, working in any git repository the lead names. `HUB_MAX_AGENTS` limits how many it can create; set it to `0` to stop it creating any. The limit applies to the lead's `create_agent` tool, not to direct use of the hub API.
- **Messages drive agents.** Board messages go straight into agents' sessions. Anyone who can post can instruct them.
- **Rules are mostly instructions.** "Only the lead gives orders", who may create or start agents, and who may change a task are checked in the MCP server but not in the hub API. The lead is denied Claude Code's edit tools but can still run commands. A worktree separates branches; it is not a sandbox.
- **Data is unencrypted.** Messages are stored as plain text in `hub.db`. Don't post secrets to the board.

## Layout

```
server/       hub: routes, database, live events, agent creation and launch
public/       dashboard
mcp/          MCP server that gives agents the board tools
hooks/        Claude Code hook script
templates/    shared protocol, role instructions, agent settings
scripts/      setup, initial team, start, refresh
data/         database (created by setup, not in git)
```

Each agent's folder contains:

```
AGENTS.md               generated instructions
CLAUDE.md               imports AGENTS.md
.mcp.json               board MCP server config
.claude/settings.json   hooks and permissions
workspace/              git worktree (if it has one)
.backplane-*            start and pid files (after a start in a tab or tmux session)
```

## Development

Run a throwaway hub beside the real one, from the repo root:

```powershell
$env:HUB_PORT = '4199'
$env:HUB_URL = 'http://127.0.0.1:4199'
$env:HUB_DATA_DIR = "$PWD\.testdata"
$env:HUB_AGENTS_DIR = "$PWD\.testagents"
node server/index.js
```

Run the automated tests with `npm test`. They start their own hub on a free port with temporary folders.

Both test folders are ignored by git. The hooks and MCP server depend on the `/api/*` routes, so changing those can break running agents.

## Licence

Backplane is source-available, under the MIT License with the Commons Clause condition. In plain terms:

- You may use it for free, including inside a company.
- You may change it and share it, as long as you keep the copyright and licence notice.
- You may not sell it without Adam Grant's consent. That includes paid hosting, consulting or support whose value comes entirely or substantially from Backplane.

To ask for consent, open an issue at https://github.com/halfn0rmal/Backplane/issues.

This is only a summary. The [LICENSE](LICENSE) file governs.
