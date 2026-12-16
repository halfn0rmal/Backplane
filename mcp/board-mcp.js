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

const TYPES = ['order', 'request', 'impact', 'info', 'blocker', 'review', 'decision', 'status'];

tool('board_post', {
  description: 'Post to the shared board. Post whenever your work impacts or might impact another agent. Terse: subject + facts + required action. certainty=confirmed ONLY if verified beyond doubt; otherwise unverified and state what would verify it.',
  inputSchema: {
    to: z.array(z.string()).min(1).describe('Recipient agent names, "lead", "human" (lead only), or "all"'),
    type: z.enum(TYPES).describe('order (lead only) | request | impact | info | blocker | review | decision | status'),
    subject: z.string().min(1).max(140),
    body: z.string().default(''),
    certainty: z.enum(['confirmed', 'unverified']),
    refs: z.record(z.string(), z.any()).optional().describe('e.g. {"branch":"agent/x","commit":"abc1234","files":["a.js"]}'),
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
  description: 'Team roster: name, role, responsibilities, state, current task, open blockers.',
  inputSchema: {},
}, async () => (await api('GET', '/api/agents')).map(a => ({
  name: a.name, role: a.role, responsibilities: a.responsibilities, state: a.state,
  task: a.current_task, branch: a.worktree_branch, blockers: a.blockers.map(b => ({ id: b.id, needs: b.needs, description: b.description })),
})));

server.connect(new StdioServerTransport());
