const test = require('node:test');
const assert = require('node:assert');
const { withHub, addAgent } = require('./helper');

const FIELDS = ['assignee', 'branch', 'created_at', 'created_by', 'description', 'id', 'repo',
  'source_message_id', 'status', 'title', 'updated_at'];

test('tasks API', () => withHub({}, async hub => {
  await addAgent(hub, 'worker');
  assert.deepStrictEqual(await hub.api('GET', '/api/tasks'), []);

  const t = await hub.api('POST', '/api/tasks', { title: 'A' });
  assert.deepStrictEqual(Object.keys(t).sort(), FIELDS);
  assert.strictEqual(t.status, 'todo');
  assert.strictEqual(t.assignee, null);
  const full = {
    title: 'B', description: 'd', status: 'review', assignee: 'worker', created_by: 'lead',
    source_message_id: 3, repo: 'r', branch: 'b',
  };
  const t2 = await hub.api('POST', '/api/tasks', full);
  for (const k of Object.keys(full)) assert.strictEqual(t2[k], full[k], k);

  const p = await hub.api('PATCH', `/api/tasks/${t.id}`, { status: 'in_progress', assignee: 'worker', id: 99, created_by: 'x' });
  assert.deepStrictEqual({ ...p, updated_at: 0 }, { ...t, status: 'in_progress', assignee: 'worker', updated_at: 0 });
  assert.strictEqual((await hub.api('PATCH', `/api/tasks/${t.id}`, { assignee: null })).assignee, null);

  const before = await hub.api('GET', '/api/tasks');
  const bad = [{ status: 'blocked' }, { status: null }, { assignee: 'nobody' }, { assignee: 5 }, { title: ' ' },
    { source_message_id: 'x' }, { repo: {} }];
  for (const b of bad) {
    assert.strictEqual((await hub.request('POST', '/api/tasks', { title: 'x', ...b })).status, 400, JSON.stringify(b));
    assert.strictEqual((await hub.request('PATCH', `/api/tasks/${t.id}`, b)).status, 400, JSON.stringify(b));
  }
  assert.strictEqual((await hub.request('POST', '/api/tasks', {})).status, 400);
  assert.strictEqual((await hub.request('PATCH', `/api/tasks/${t.id}`, {})).status, 400);
  for (const id of ['99', 'x']) {
    assert.strictEqual((await hub.request('PATCH', `/api/tasks/${id}`, { status: 'done' })).status, 404);
  }
  assert.deepStrictEqual(await hub.api('GET', '/api/tasks'), before);
}));

test('tasks survive removal of their assignee', () => withHub({}, async hub => {
  await addAgent(hub, 'worker');
  const open = await hub.api('POST', '/api/tasks', { title: 'open', status: 'in_progress', assignee: 'worker' });
  const done = await hub.api('POST', '/api/tasks', { title: 'done', status: 'done', assignee: 'worker' });
  await hub.api('DELETE', '/api/agents/worker');
  assert.deepStrictEqual((await hub.api('GET', '/api/tasks')).map(t => [t.title, t.status, t.assignee]),
    [['open', 'in_progress', null], ['done', 'done', 'worker']]);
  assert.strictEqual((await hub.request('PATCH', `/api/tasks/${open.id}`, { assignee: 'worker' })).status, 400);
  await hub.api('PATCH', `/api/tasks/${done.id}`, { title: 'renamed', assignee: 'worker' });
  // Reopening it must not leave it with, or pass it on to, an agent of that name.
  assert.strictEqual((await hub.api('PATCH', `/api/tasks/${done.id}`, { status: 'cancelled' })).assignee, 'worker');
  assert.strictEqual((await hub.api('PATCH', `/api/tasks/${done.id}`, { status: 'todo' })).assignee, null);
}));

test('tasks event carries the full list on connect and on every change', () => withHub({}, async hub => {
  await addAgent(hub, 'worker');
  const es = await hub.events();
  try {
    assert.deepStrictEqual(await es.next('tasks'), []);
    const t = await hub.api('POST', '/api/tasks', { title: 'A', assignee: 'worker' });
    assert.deepStrictEqual(await es.next('tasks'), [t]);
    const t2 = await hub.api('PATCH', `/api/tasks/${t.id}`, { status: 'review' });
    assert.deepStrictEqual(await es.next('tasks'), [t2]);
    await hub.api('DELETE', '/api/agents/worker');
    assert.strictEqual((await es.next('tasks'))[0].assignee, null);
  } finally { es.close(); }
}));

test('messages filter by task_id before the limit', () => withHub({}, async hub => {
  const post = (subject, refs) => hub.api('POST', '/api/messages',
    { from: 'x', to: ['human'], type: 'info', certainty: 'confirmed', subject, refs });
  await post('first', { task_id: 1 });
  await post('second', { task_id: 1, branch: 'b' });
  await post('other', { task_id: 2 });
  await post('text id', { task_id: '1' });
  for (let i = 0; i < 1050; i++) await post('later', i % 2 ? null : { branch: 'b' });
  const get = async q => (await hub.api('GET', `/api/messages${q}`)).map(m => m.subject);
  assert.deepStrictEqual(await get('?task_id=1'), ['first', 'second']);
  assert.deepStrictEqual(await get('?task_id=1&limit=1'), ['second']);
  assert.deepStrictEqual(await get('?task_id=9'), []);
  assert.deepStrictEqual(await get('?task_id=x'), []);
  assert.strictEqual((await get('')).length, 200);
}));

test('task tools enforce who may change what', () => withHub({}, async hub => {
  for (const n of ['lead', 'worker', 'other']) await addAgent(hub, n);
  const lead = await hub.mcp('lead'), worker = await hub.mcp('worker'), other = await hub.mcp('other');
  const ok = async p => { const r = await p; assert.ok(!r.error, r.text); return JSON.parse(r.text); };
  const refused = async (p, re) => { const r = await p; assert.ok(r.error, r.text); assert.match(r.text, re); };

  await refused(worker('task_create', { title: 'x' }), /only lead/);
  const t = await ok(lead('task_create', { title: 'A', assignee: 'worker', source_message_id: 1 }));
  assert.strictEqual(t.created_by, 'lead');
  const id = t.id;
  assert.strictEqual((await ok(worker('task_update', { id, status: 'in_progress' }))).status, 'in_progress');
  assert.strictEqual((await ok(worker('task_update', { id, status: 'review', branch: 'agent/worker' }))).branch, 'agent/worker');

  await refused(other('task_update', { id, status: 'in_progress' }), /not assigned to you/);
  await refused(other('task_update', { id, assignee: 'other' }), /not assigned to you/);
  await refused(worker('task_update', { id, status: 'done' }), /only lead/);
  await refused(worker('task_update', { id, status: 'cancelled' }), /only lead/);
  await refused(worker('task_update', { id, assignee: 'other' }), /only lead/);
  await refused(worker('task_update', { id, assignee: null }), /only lead/);
  await refused(worker('task_update', { id: 99, status: 'review' }), /no task 99/);
  assert.strictEqual((await hub.api('GET', '/api/tasks'))[0].status, 'review');

  assert.strictEqual((await ok(worker('task_list', { mine: true }))).length, 1);
  assert.strictEqual((await ok(other('task_list', { mine: true }))).length, 0);
  assert.strictEqual((await ok(lead('task_update', { id, status: 'done', assignee: 'other' }))).assignee, 'other');
  assert.strictEqual((await ok(lead('task_list'))).length, 0);
  assert.strictEqual((await ok(lead('task_list', { all: true }))).length, 1);
}));
