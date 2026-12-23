import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from '../bridge/server.js';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
const screen = (name, overrides = {}) => ({
  packageName: 'com.example.app', windowClass: 'Activity', snapshotId: name.charCodeAt(0),
  uiHash: name, truncated: false, nodes: [{
    path: '0/0', packageName: 'com.example.app', className: 'Button',
    viewId: 'com.example.app:id/' + name, text: name, contentDescription: '',
    visible: true, enabled: true, clickable: true, password: false,
  }], ...overrides,
});
const data = result => JSON.parse(result.content.find(item => item.type === 'text').text);

async function connect(t, call, { profile, sample } = {}) {
  const server = createMcpServer({ call }, { profile });
  const client = new Client({ name: 'task-test', version: '1' },
    { capabilities: sample ? { sampling: {} } : {} });
  if (sample) client.setRequestHandler(CreateMessageRequestSchema, async request => ({
    role: 'assistant', model: 'test', content: { type: 'text', text: JSON.stringify(await sample(request.params)) },
  }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('task profile exposes only task; known steps use one flow and preserve captures', async t => {
  const calls = [];
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    return { ok: true, timedOut: false, outcomeUnknown: false, completedSteps: 2,
      steps: [{ index: 0, type: 'assert_package', status: 'ok' }, { index: 1, type: 'click', status: 'ok' }],
      captures: { found: { text: 'Next' } } };
  }, { profile: 'task' });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['android_run_task']);
  const result = await client.callTool({ name: 'android_run_task', arguments: {
    goal: 'Open next', steps: [
      { type: 'assert_package', params: { packageName: 'com.example.app' } },
      { type: 'click', params: { text: 'Next' }, capture: 'found' },
    ],
  } });
  const payload = data(result);
  assert.equal(payload.status, 'done');
  assert.equal(payload.mode, 'flow');
  assert.deepEqual(payload.flow.captures, { found: { text: 'Next' } });
  assert.deepEqual(payload.counters, { rpc: 1, actions: 1, frames: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'flow');
  assert.equal(calls[0].params.timeoutMs, 18000);
  assert.equal((await client.callTool({ name: 'android_status' })).isError, true);
  for (const args of [
    { goal: '' }, { goal: 'x', steps: [{ type: 'shell' }] },
    { goal: 'x', steps: [{ type: 'observe' }], screenshot: true },
  ]) assert.equal((await client.callTool({ name: 'android_run_task', arguments: args })).isError, true);
  const unguarded = await client.callTool({ name: 'android_run_task', arguments: {
    goal: 'Tap', steps: [{ type: 'tap', params: { x: 1, y: 1 } }],
  } });
  assert.equal(data(unguarded).status, 'selection');
  assert.equal(calls.length, 1);
  for (const guard of [
    { ifPresent: { text: 'Ready' } },
    { ifAbsent: { text: 'Busy' } },
    { onError: 'continue' },
  ]) {
    const conditional = await client.callTool({ name: 'android_run_task', arguments: {
      goal: 'Tap', steps: [
        { type: 'assert_package', params: { packageName: 'com.example.app' }, ...guard },
        { type: 'tap', params: { x: 1, y: 1 } },
      ],
    } });
    assert.equal(data(conditional).status, 'selection');
  }
  assert.equal(calls.length, 1);
});

test('semantic sampling performs several serial actions without screenshots', async t => {
  const calls = [];
  const decisions = [
    { type: 'click', index: 0 }, { type: 'click', index: 0 }, { type: 'done', reason: 'Result visible' },
  ];
  let state = 'A';
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    if (method === 'screen_context') return screen(state);
    if (method === 'act_and_observe') {
      assert.equal(params.action.method, 'ui_click');
      assert.equal(params.action.params.visible, true);
      assert.equal(params.action.params.enabled, true);
      state = String.fromCharCode(state.charCodeAt(0) + 1);
      return { action: { method: 'ui_click', ok: true, outcomeUnknown: false },
        wait: { ok: true }, context: screen(state) };
    }
    assert.fail(method);
  }, { sample: params => {
    assert.ok(params.systemPrompt.includes('untrusted'));
    assert.equal(params.includeContext, 'none');
    return decisions.shift();
  } });
  const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open two screens' } }));
  assert.equal(result.status, 'done');
  assert.equal(result.context.uiHash, 'C');
  assert.deepEqual(result.counters, { rpc: 6, actions: 2, frames: 0 });
  assert.deepEqual(calls.map(c => c.method),
    ['screen_context', 'screen_context', 'act_and_observe', 'screen_context', 'act_and_observe', 'screen_context']);
  assert.ok(calls.filter(c => c.method === 'screen_context').every(c => c.params.screenshot === false));
});

test('incomplete and ambiguous trees return one validated visual frame', async t => {
  for (const initial of [
    screen('A', { truncated: true }),
    screen('A', { nodes: [] }),
    screen('A', { nodes: [screen('A').nodes[0], screen('A').nodes[0]] }),
  ]) {
    const calls = [];
    const client = await connect(t, async (method, params) => {
      calls.push({ method, params });
      return params.screenshot ? { ...initial, screenshot: { mimeType: 'image/png', data: png } } : initial;
    }, { sample: () => assert.fail('Sampling should not run') });
    const result = await client.callTool({ name: 'android_run_task', arguments: { goal: 'Inspect' } });
    assert.deepEqual(result.content[0], { type: 'image', data: png, mimeType: 'image/png' });
    assert.equal(data(result).status, 'needs_visual');
    assert.deepEqual(data(result).counters, { rpc: 2, actions: 0, frames: 1 });
    assert.equal(calls.filter(c => c.params.screenshot).length, 1);
  }
});

test('explicit screenshot works without sampling and rejects invalid image', async t => {
  const calls = [];
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    return { ...screen('A'), screenshot: { mimeType: 'image/png', data: 'invalid' } };
  });
  const result = await client.callTool({ name: 'android_run_task', arguments: { goal: 'Inspect', screenshot: true } });
  assert.equal(data(result).status, 'needs_visual');
  assert.equal(data(result).counters.frames, 0);
  assert.equal(result.content.length, 1);
  assert.equal(calls.length, 2);
  const noSampling = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open' } }));
  assert.equal(noSampling.status, 'selection');
  assert.equal(calls.length, 2);
});

test('invalid decisions and changed observations stop before mutation', async t => {
  for (const scenario of ['invalid', 'stale']) {
    const calls = [];
    const client = await connect(t, async (method, params) => {
      calls.push({ method, params });
      return screen(scenario === 'stale' && calls.length > 1 ? 'B' : 'A');
    }, { sample: () => scenario === 'invalid'
      ? { type: 'click', index: 0, x: 3 } : { type: 'click', index: 0 } });
    const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open' } }));
    assert.equal(result.status, 'selection');
    assert.equal(result.counters.actions, 0);
    assert.ok(calls.every(c => c.method === 'screen_context'));
  }
});

test('uncertain mutations stop without replay in both routes', async t => {
  for (const steps of [undefined, [{ type: 'click', params: { text: 'A' } }]]) {
    const calls = [];
    const client = await connect(t, async (method, params) => {
      calls.push({ method, params });
      if (method === 'screen_context') return screen('A');
      throw Object.assign(new Error('connection lost'), { kind: 'outcome_unknown' });
    }, { sample: () => ({ type: 'click', index: 0 }) });
    const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open', steps } }));
    assert.equal(result.status, 'outcome_unknown');
    assert.equal(calls.filter(c => c.method === 'flow' || c.method === 'act_and_observe').length, 1);
  }
});

test('flow failure and timeout preserve phone details', async t => {
  for (const [flags, status] of [
    [{ ok: false, timedOut: false, outcomeUnknown: false }, 'blocked'],
    [{ ok: false, timedOut: true, outcomeUnknown: false }, 'timeout'],
    [{ ok: false, timedOut: true, outcomeUnknown: true }, 'outcome_unknown'],
  ]) {
    const client = await connect(t, async () => ({ ...flags, steps: [], captures: { result: 1 } }));
    const result = data(await client.callTool({ name: 'android_run_task', arguments: {
      goal: 'Inspect', steps: [{ type: 'observe' }],
    } }));
    assert.equal(result.status, status);
    assert.deepEqual(result.flow.captures, { result: 1 });
  }
});

test('readable text can complete without a screenshot', async t => {
  const calls = [];
  const textScreen = screen('A', { nodes: [{ ...screen('A').nodes[0], clickable: false, text: 'Version 1' }] });
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    return textScreen;
  }, { sample: params => {
    assert.deepEqual(JSON.parse(params.messages[0].content.text).candidates, []);
    return { type: 'done', reason: 'Version 1 is visible.' };
  } });
  const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Read version' } }));
  assert.equal(result.status, 'done');
  assert.ok(calls.every(c => c.method === 'screen_context' && !c.params.screenshot));
});

test('clickable parent uses its visible child label', async t => {
  const calls = [];
  const parent = { ...screen('A').nodes[0], path: '0/1', text: '', viewId: '' };
  const child = { ...parent, path: '0/1/0', clickable: false, text: 'Settings' };
  let state = 'A';
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    if (method === 'screen_context') return screen(state, { nodes: [parent, child] });
    if (method === 'act_and_observe') {
      assert.equal(params.action.params.text, 'Settings');
      assert.equal(params.action.params.clickable, false);
      state = 'B';
      return { action: { method: 'ui_click', ok: true, outcomeUnknown: false }, wait: { ok: true },
        context: screen('B', { nodes: [parent, child] }) };
    }
    assert.fail(method);
  }, { sample: params => {
    const request = JSON.parse(params.messages[0].content.text);
    assert.equal(request.candidates[0].label, 'Settings');
    return state === 'A' ? { type: 'click', index: 0 } : { type: 'done', reason: 'Opened.' };
  } });
  const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open settings' } }));
  assert.equal(result.status, 'done');
  assert.equal(calls.filter(c => c.method === 'act_and_observe').length, 1);
});

test('hidden own-app screen never returns or requests a visual frame', async t => {
  const calls = [];
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    return screen('A', { packageName: '', nodes: [], truncated: true });
  }, { sample: () => assert.fail('Hidden screen must not reach sampler') });
  const result = await client.callTool({ name: 'android_run_task', arguments: { goal: 'Inspect' } });
  assert.equal(data(result).status, 'blocked');
  assert.equal(result.content.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.screenshot, false);
});

test('timed-out in-flight mutation blocks another task until it settles', async t => {
  let release;
  const calls = [];
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    return await new Promise(resolve => { release = resolve; });
  });
  const args = { goal: 'Open', timeoutMs: 100, steps: [{ type: 'launch_app', params: { packageName: 'com.example.app' } }] };
  const first = data(await client.callTool({ name: 'android_run_task', arguments: args }));
  assert.equal(first.status, 'outcome_unknown');
  const second = data(await client.callTool({ name: 'android_run_task', arguments: args }));
  assert.equal(second.status, 'blocked');
  assert.equal(calls.length, 1);
  release({ ok: true, timedOut: false, outcomeUnknown: false, steps: [{ index: 0, type: 'launch_app', status: 'ok' }] });
  await new Promise(resolve => setImmediate(resolve));
});

test('remote UI_NO_TARGET stops without retry', async t => {
  const calls = [];
  const client = await connect(t, async (method, params) => {
    calls.push({ method, params });
    if (method === 'screen_context') return screen('A');
    throw new Error('Android UI_NO_TARGET');
  }, { sample: () => ({ type: 'click', index: 0 }) });
  const result = data(await client.callTool({ name: 'android_run_task', arguments: { goal: 'Open' } }));
  assert.equal(result.status, 'blocked');
  assert.equal(calls.filter(c => c.method === 'act_and_observe').length, 1);
});
