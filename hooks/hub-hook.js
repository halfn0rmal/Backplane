#!/usr/bin/env node
// Claude Code hook bridge between an agent session and the hub.
// Usage: node hub-hook.js <agent> <mode> [stopBudgetSeconds]
// Modes: session-start | prompt | post-tool | stop | session-end
const [agent, mode, budgetArg] = process.argv.slice(2);
const HUB = process.env.HUB_URL || 'http://127.0.0.1:4100';
const POLL_MS = 5 * 60 * 1000;
const MAX_CONTEXT = 9000;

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

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  try { return JSON.parse(data || '{}'); } catch { return {}; }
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
      await setStatus('working');
      break;
    case 'post-tool': {
      await setStatus('working');
      // Also fires for a subagent's tool calls. Messages delivered there never reach the main session.
      if (input.agent_id) break;
      const msgs = await api('GET', `/api/agents/${agent}/inbox`);
      if (msgs.length) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: header(msgs.length) + fmt(msgs) },
        }));
      }
      break;
    }
    case 'stop': {
      // Wait (zero tokens) until a message for this agent arrives, then wake the agent with it.
      const budgetMs = (Number(budgetArg) || 28800) * 1000 - 60000;
      const deadline = Date.now() + budgetMs;
      let marked = false;
      while (Date.now() < deadline) {
        try {
          if (!marked) { await setStatus('idle'); marked = true; } else { await setStatus(null); }
          const wait = Math.min(POLL_MS, deadline - Date.now());
          if (wait <= 0) break;
          const msgs = await api('GET', `/api/agents/${agent}/inbox?wait=${wait}`);
          if (msgs.length) {
            await setStatus('working').catch(() => {});
            process.stdout.write(JSON.stringify({ decision: 'block', reason: header(msgs.length) + fmt(msgs) }));
            return;
          }
        } catch {
          await sleep(10000); // hub down or restarting; keep waiting
        }
      }
      // Budget used up: let the session go idle. A human prompt in the window resumes it.
      break;
    }
    case 'session-end':
      await setStatus('offline');
      break;
    default:
      console.error(`unknown mode ${mode}`);
  }
}

main().catch(e => { console.error(`[hub-hook] ${e.message}`); process.exit(0); });
