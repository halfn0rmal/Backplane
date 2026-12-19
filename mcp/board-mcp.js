#!/usr/bin/env node
// MCP stdio server exposing the hub board to one agent. Identity from HUB_AGENT.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');

const AGENT = process.env.HUB_AGENT;
const HUB = process.env.HUB_URL || 'http://127.0.0.1:4100';
if (!AGENT) { console.error('HUB_AGENT not set'); process.exit(1); }

async function api(method, path, body) {
  const res = await fetch(HUB + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error || text; } catch { /* raw */ }
    throw new Error(msg);
  }
  return JSON.parse(text);
}

const ok = data => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] });
const fail = e => ({ isError: true, content: [{ type: 'text', text: `error: ${e.message}` }] });
const tool = (name, config, fn) => server.registerTool(name, config, async args => {
  try { return ok(await fn(args || {})); } catch (e) { return fail(e); }
});

const server = new McpServer({ name: 'board', version: '0.1.0' });

const TASK_STATUSES = ['todo', 'in_progress', 'review', 'done', 'cancelled'];
const TYPES = ['order', 'request', 'impact', 'info', 'blocker', 'review', 'decision', 'status'];

tool('board_post', {
  description: 'Post to the shared board. Post whenever your work impacts or might impact another agent. Terse: subject + facts + required action. certainty=confirmed ONLY if verified beyond doubt; otherwise unverified and state what would verify it.',
  inputSchema: {
    to: z.array(z.string()).min(1).describe('Recipient agent names, "lead", "human" (lead only), or "all"'),
    type: z.enum(TYPES).describe('order (lead only) | request | impact | info | blocker | review | decision | status'),
    subject: z.string().min(1).max(140),
    body: z.string().default(''),
    certainty: z.enum(['confirmed', 'unverified']),
    refs: z.record(z.string(), z.any()).optional().describe('e.g. {"task_id":7,"branch":"agent/x","commit":"abc1234","files":["a.js"]}. task_id (a number) links the message to a task'),
    reply_to: z.number().int().optional().describe('Message id this answers'),
  },
}, async a => {
  if (a.type === 'order' && AGENT !== 'lead') throw new Error('only lead issues orders; use request');
  if (a.to.includes('human') && AGENT !== 'lead') throw new Error('only lead talks to human; post to lead, or raise_blocker(needs="human")');
  const m = await api('POST', '/api/messages', { ...a, from: AGENT });
  return `posted #${m.id}`;
});

tool('board_read', {
  description: 'Read board history (does not affect your inbox). Use to catch up on context or read messages truncated in a wake-up.',
  inputSchema: {
    since: z.number().int().optional().describe('Only messages with id > since'),
    mine: z.boolean().optional().describe('Only messages to/from you or to all'),
    type: z.enum(TYPES).optional(),
    limit: z.number().int().max(500).optional(),
  },
}, async a => {
  const q = new URLSearchParams();
  if (a.since) q.set('since', a.since);
  if (a.mine) q.set('agent', AGENT);
  if (a.type) q.set('type', a.type);
  q.set('limit', a.limit || 50);
  return api('GET', `/api/messages?${q}`);
});

tool('set_status', {
  description: 'Set your current task line on the dashboard. Keep it current; empty string when done.',
  inputSchema: { task: z.string().max(200) },
}, async a => {
  await api('POST', `/api/agents/${AGENT}/status`, { current_task: a.task });
  return 'ok';
});

tool('raise_blocker', {
  description: 'Declare you are blocked. Notifies `needs` and lead, shows on dashboard. Then end your turn; you are woken when resolved.',
  inputSchema: {
    description: z.string().min(1).describe('What blocks you and exactly what you need'),
    needs: z.string().describe('"human", "lead", or an agent name'),
  },
}, async a => {
  const b = await api('POST', '/api/blockers', { agent: AGENT, ...a });
  return `blocker #${b.id} open`;
});

tool('resolve_blocker', {
  description: 'Resolve a blocker (yours, or one you cleared for another agent).',
  inputSchema: { id: z.number().int(), resolution: z.string().min(1) },
}, async a => {
  await api('POST', `/api/blockers/${a.id}/resolve`, { resolution: a.resolution, by: AGENT });
  return `blocker #${a.id} resolved`;
});

tool('list_blockers', {
  description: 'List open blockers across the team.',
  inputSchema: {},
}, () => api('GET', '/api/blockers'));

tool('list_agents', {
  description: 'Team roster: name, role, domain, constraints, repo, state, current task, open blockers.',
  inputSchema: {},
}, async () => (await api('GET', '/api/agents')).map(a => ({
  name: a.name, role: a.role, domain: a.responsibilities, constraints: a.constraints, repo: a.repo, state: a.state,
  task: a.current_task, branch: a.worktree_branch, blockers: a.blockers.map(b => ({ id: b.id, needs: b.needs, description: b.description })),
})));

tool('task_list', {
  description: 'List tasks on the board. Open tasks only, unless all=true.',
  inputSchema: {
    mine: z.boolean().optional().describe('Only tasks assigned to you'),
    all: z.boolean().optional().describe('Include done and cancelled tasks'),
  },
}, async a => (await api('GET', '/api/tasks')).filter(t =>
  (a.all || !['done', 'cancelled'].includes(t.status)) && (!a.mine || t.assignee === AGENT)));

tool('task_create', {
  description: 'Create a task (lead only). Then put its id in refs.task_id of the order.',
  inputSchema: {
    title: z.string().min(1),
    description: z.string().optional(),
    assignee: z.string().optional().describe('Agent name; omit to leave unassigned'),
    source_message_id: z.number().int().optional().describe('Id of the human message this came from'),
    repo: z.string().optional(),
    branch: z.string().optional(),
  },
}, async a => {
  if (AGENT !== 'lead') throw new Error('only lead creates tasks; send lead a request');
  return api('POST', '/api/tasks', { ...a, created_by: AGENT });
});

tool('task_update', {
  description: 'Update a task. Only lead may update tasks not assigned to it, change the assignee, or set done or cancelled.',
  inputSchema: {
    id: z.number().int(),
    status: z.enum(TASK_STATUSES).optional(),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    assignee: z.string().nullable().optional().describe('Lead only. Agent name, or null to unassign'),
    repo: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
  },
}, async ({ id, ...fields }) => {
  if (AGENT !== 'lead') {
    if (['done', 'cancelled'].includes(fields.status)) throw new Error(`only lead sets ${fields.status}`);
    if (fields.assignee !== undefined && fields.assignee !== AGENT) throw new Error('only lead changes the assignee');
    const task = (await api('GET', '/api/tasks')).find(t => t.id === id);
    if (!task) throw new Error(`no task ${id}`);
    if (task.assignee !== AGENT) throw new Error(`task ${id} is not assigned to you`);
  }
  return api('PATCH', `/api/tasks/${id}`, fields);
});

// Starts an agent unless it is already running, and returns a line saying which. Throws if it stays offline.
async function startAgent(name) {
  const a = await api('GET', `/api/agents/${encodeURIComponent(name)}`);
  // An agent started by hand has no pid, so the hub would open a second window for it.
  if (!a.pid && a.state !== 'offline') {
    return `${a.name} not started: it is already ${a.state}, in a window the hub did not open. If that window is gone, ask the human to press Stop on its card, then retry`;
  }
  const r = await api('POST', `/api/agents/${encodeURIComponent(name)}/start`);
  // Windows stay open after claude exits, and the hub only checks the window.
  if (a.state === 'offline' && r.note) {
    throw new Error(`${a.name} not started: its session ended but its window is still open (pid ${r.pid}). Ask the human to press Stop on its card, then retry`);
  }
  return `${a.name} ${r.note || 'started'} (pid ${r.pid})`;
}

tool('create_agent', {
  description: 'Create an agent and start it (lead only). Each agent is a paid Claude session: check list_agents first and create one only if no existing domain fits. Refused at the HUB_MAX_AGENTS limit.',
  inputSchema: {
    name: z.string().describe('2-31 chars: lowercase letters, digits, dashes; starts with a letter'),
    role: z.string().min(1).describe('Role template name, e.g. "reviewer". Any other role uses the generic template'),
    domain: z.string().trim().min(1).describe('What the agent owns. Keep it narrow'),
    constraints: z.string().trim().min(1).describe('What it must not touch, repo, how to test, approval limits'),
    repo: z.string().optional().describe('Absolute path of the git repo its worktree is made from. Defaults to the hub\'s default repo, so always give it for other projects'),
    worktree: z.boolean().default(true).describe('false for an agent that does not edit code; repo is then ignored'),
    start: z.boolean().default(true).describe('Start it now'),
  },
}, async ({ domain, start, ...a }) => {
  if (AGENT !== 'lead') throw new Error('only lead creates agents; send lead a request');
  const made = await api('POST', '/api/agents', { ...a, responsibilities: domain, by: AGENT, announce: false });
  const created = `created ${made.name} (${made.role})${made.repo ? `, repo ${made.repo}, branch ${made.worktree_branch}` : ''}`;
  if (!start) return `${created}; not started`;
  try { return `${created}; ${await startAgent(made.name)}`; } catch (e) {
    return `${created}; START FAILED: ${e.message}. The agent exists: retry with start_agent, don't create it again`;
  }
});

tool('start_agent', {
  description: 'Start an offline agent in its own tab or window (lead only). Does nothing if it is already running.',
  inputSchema: { name: z.string().min(1) },
}, async a => {
  if (AGENT !== 'lead') throw new Error('only lead starts agents; send lead a request');
  return startAgent(a.name);
});

server.connect(new StdioServerTransport());
