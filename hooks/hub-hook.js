#!/usr/bin/env node
// Claude Code hook bridge between an agent session and the hub.
// Usage: node hub-hook.js <agent> <mode> [timeoutSeconds]
// Modes: session-start | prompt | post-tool | watch | session-end | stop (settings from before the watcher)
//
// watch is the board watcher: a background hook (asyncRewake) started at every turn end, by the Stop
// hook, or by StopFailure when an API error ended the turn. It waits until the board has unread messages for this agent, then exits with code 2, which
// wakes the idle session with them. It leaves them unread; the woken turn's prompt hook marks them
// read, so a wake-up that never reaches the session is repeated by the next watcher.
const fs = require('fs');
const os = require('os');
const path = require('path');
const [agent, mode, timeoutArg] = process.argv.slice(2);
const HUB = process.env.HUB_URL || 'http://127.0.0.1:4100';
const POLL_MS = 5 * 60 * 1000;
// After an API error ends a turn, wait this long before waking the agent, so an outage or usage limit
// doesn't turn into a fast loop of failing turns.
const AFTER_FAILURE_MS = Number(process.env.HUB_WATCH_AFTER_FAILURE_MS || 5 * 60 * 1000);
const MAX_CONTEXT = 9000;
// Holds the pid of the agent's current watcher. A watcher exits once the file names another.
// On Linux all users share the temp folder, so the name includes the user id.
const USER = process.getuid ? `${process.getuid()}-` : '';
const LOCK = path.join(os.tmpdir(), `backplane-watcher-${USER}${agent}-${HUB.replace(/\W+/g, '_')}.pid`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, path, body) {
  const res = await fetch(HUB + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

// state 'auto-working' / 'auto-idle': server keeps 'blocked' if agent has open blockers.
const setStatus = (state) => api('POST', `/api/agents/${agent}/status`, state ? { state, auto: true } : { auto: true });

function fmt(msgs) {
  let out = '';
  for (const m of msgs) {
    const refs = m.refs ? `\nrefs: ${JSON.stringify(m.refs)}` : '';
    const re = m.reply_to ? ` re #${m.reply_to}` : '';
    const block = `#${m.id} [${m.type}] ${m.from} -> ${m.to.join(',')} (${m.certainty})${re}\n${m.subject}\n${m.body}${refs}\n---\n`;
    if (out.length + block.length > MAX_CONTEXT) {
      out += `[truncated: ${msgs.length} messages total; read the rest with board_read]\n`;
      break;
    }
    out += block;
  }
  return out;
}

const header = n => `HUB BOARD: ${n} new message(s) for ${agent}. Decide per message: act or ignore. Reply on the board only if it changes something.\n\n`;
const shown = (m, text) => typeof text === 'string' && text.includes(`#${m.id} [${m.type}] ${m.from} ->`);

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  try { return JSON.parse(data || '{}'); } catch { return {}; }
}

const readLock = () => { try { return fs.readFileSync(LOCK, 'utf8').trim(); } catch { return ''; } };
const retireWatcher = () => { try { fs.writeFileSync(LOCK, 'none'); } catch { /* no watcher to retire */ } };

// Runs until the agent has unread messages, a newer watcher replaces it, or its hook timeout nears.
// Near the timeout it wakes the session with a note to end the turn, so the turn end starts a new one.
async function watch(input) {
  const me = String(process.pid);
  const retired = () => readLock() !== me;
  // Exit code 2 wakes the session with the text.
  const wake = text => process.stderr.write(text, () => process.exit(2));
  fs.writeFileSync(LOCK, me);
  fs.watchFile(LOCK, { interval: 1000 }, () => { if (retired()) process.exit(0); });
  const deadline = Date.now() + (Number(timeoutArg) || 600) * 1000 - 60000;
  await setStatus('idle').catch(() => {});
  if (input.hook_event_name === 'StopFailure') await sleep(AFTER_FAILURE_MS);
  while (Date.now() < deadline) {
    let msgs;
    try {
      const wait = Math.max(1000, Math.min(POLL_MS, deadline - Date.now()));
      msgs = await api('GET', `/api/agents/${agent}/inbox?peek=1&wait=${wait}`);
    } catch {
      await sleep(3000); // hub down or restarting; keep waiting
      continue;
    }
    if (retired()) process.exit(0);
    if (msgs.length) return wake(header(msgs.length) + fmt(msgs));
  }
  if (retired()) process.exit(0);
  wake('Board watcher restarting after its time limit. No new board messages. End your turn.\n');
}

// Stop hook of agents whose settings predate the watcher, until refresh-agents.js and a restart.
async function legacyStop() {
  const deadline = Date.now() + (Number(timeoutArg) || 28800) * 1000 - 60000;
  while (Date.now() < deadline) {
    try {
      await setStatus('idle');
      const msgs = await api('GET', `/api/agents/${agent}/inbox?wait=${Math.min(POLL_MS, deadline - Date.now())}`);
      if (msgs.length) {
        await setStatus('working').catch(() => {});
        process.stdout.write(JSON.stringify({ decision: 'block', reason: header(msgs.length) + fmt(msgs) }));
        return;
      }
    } catch {
      await sleep(10000);
    }
  }
}

async function main() {
  if (!agent || !mode) { console.error('usage: hub-hook.js <agent> <mode>'); process.exit(0); }
  const input = await readStdin();

  switch (mode) {
    case 'session-start': {
      await setStatus('idle');
      const msgs = await api('GET', `/api/agents/${agent}/inbox`);
      let ctx = `You are agent "${agent}" on the hub (${HUB}). Board tools: mcp__board__*. Follow AGENTS.md.\n`;
      if (msgs.length) ctx += '\n' + header(msgs.length) + fmt(msgs);
      else ctx += 'No unread board messages. If you have no task, end your turn; you will be woken when a message arrives.\n';
      process.stdout.write(ctx);
      break;
    }
    case 'prompt':
    case 'post-tool': {
      // PostToolUse also fires for a subagent's tool calls. Messages delivered there never reach the main session.
      if (input.agent_id) break;
      await setStatus('working');
      if (mode === 'prompt') retireWatcher(); // during the turn, tool calls deliver; the turn end starts a new watcher
      // Marks everything unread as read. What the prompt already shows (a watcher's wake-up) is not repeated.
      const msgs = (await api('GET', `/api/agents/${agent}/inbox`)).filter(m => !shown(m, input.prompt));
      if (msgs.length) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: mode === 'prompt' ? 'UserPromptSubmit' : 'PostToolUse',
            additionalContext: header(msgs.length) + fmt(msgs),
          },
        }));
      }
      break;
    }
    case 'watch':
      await watch(input);
      break;
    case 'stop':
      await legacyStop();
      break;
    case 'session-end':
      retireWatcher();
      await setStatus('offline');
      break;
    default:
      console.error(`unknown mode ${mode}`);
  }
}

main().catch(e => { console.error(`[hub-hook] ${e.message}`); process.exit(0); });
