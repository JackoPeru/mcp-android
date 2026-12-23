import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AndroidClient, readConfig } from '../bridge/client.js';
import { createMcpServer } from '../bridge/server.js';

const settings = 'com.android.settings';
const home = { method: 'global_action', params: { action: 'home' } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const { values } = parseArgs({ options: {
  mock: { type: 'boolean' },
  scenario: { type: 'string' },
  samples: { type: 'string', default: '12' },
  'before-only': { type: 'boolean' },
} });
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1 || samples > 100) {
  throw new Error('--samples must be an integer from 1 to 100');
}

let scenarioInput;
if (values.scenario) {
  try { scenarioInput = JSON.parse(await readFile(values.scenario, 'utf8')); }
  catch { throw new Error('Cannot read scenario JSON'); }
}

const packageId = z.string().max(200).regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/);
const selectorFields = ['text', 'textContains', 'description', 'descriptionContains', 'viewId', 'className', 'packageName'];
const selectorShape = Object.fromEntries([
  ...selectorFields.map(key => [key, z.string().min(1).max(512).optional()]),
  ...['clickable', 'editable', 'enabled', 'visible', 'caseSensitive'].map(key => [key, z.boolean().optional()]),
]);
const selectorSchema = z.object(selectorShape).strict().refine(
  value => selectorFields.some(key => value[key]) && value.visible !== false, 'A visible selector is required');
const screenSchema = z.object({ ...selectorShape, packageName: packageId }).strict()
  .refine(value => value.visible !== false, 'A visible screen is required');
const captureFields = ['text', 'contentDescription', 'hintText', 'viewId', 'clickable', 'enabled', 'editable', 'scrollable'];
const scenarioSchema = z.object({
  title: z.string().trim().min(1).max(200),
  startSelector: screenSchema,
  actions: z.array(z.object({
    method: z.enum(['launch_app', 'ui_click', 'global_action', 'scroll']),
    params: z.record(z.string(), z.unknown()),
    waitSelector: screenSchema,
    waitTimeoutMs: z.number().int().min(0).max(12000).default(3000),
    settleAfter: z.boolean().default(false),
    captures: z.array(z.object({
      name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/),
      selector: selectorSchema,
      field: z.enum(captureFields).default('text'),
      expected: z.union([z.string(), z.boolean()]).optional(),
    }).strict()).default([]),
  }).strict()).min(1).max(10),
}).strict();

function compileScenario(input, launcher) {
  const parsed = input !== undefined ? scenarioSchema.safeParse(input) : { success: true, data: {
    title: 'Home → Settings → Home', startSelector: { packageName: launcher },
    actions: [
      { method: 'launch_app', params: { packageName: settings }, waitSelector: { packageName: settings }, captures: [] },
      { ...home, waitSelector: { packageName: launcher }, captures: [] },
    ],
  } };
  if (!parsed.success) throw new Error('Invalid scenario schema');
  const scenario = parsed.data;
  const names = new Set();
  const steps = [];
  const screen = value => ({ ...value, visible: true });
  const addScreen = selector => {
    steps.push({ type: 'assert_package', params: { packageName: selector.packageName } });
    if (Object.keys(selector).some(key => !['packageName', 'visible', 'caseSensitive'].includes(key))) {
      steps.push({ type: 'assert_selector', params: selector });
    }
  };
  scenario.startSelector = screen(scenario.startSelector);
  if (scenario.startSelector.packageName !== launcher) throw new Error('Scenario must start on the Home screen');
  addScreen(scenario.startSelector);
  let current = scenario.startSelector;
  const checks = [];
  for (const action of scenario.actions) {
    action.waitTimeoutMs ??= 3000;
    if (action.method === 'ui_click') {
      const parsed = selectorSchema.safeParse(action.params);
      if (!parsed.success || !['text', 'textContains', 'description', 'descriptionContains', 'viewId'].some(key => parsed.data[key]) ||
          (parsed.data.packageName && parsed.data.packageName !== current.packageName)) throw new Error('Invalid navigation selector');
      action.params = { ...parsed.data, packageName: current.packageName, visible: true, enabled: true };
      checks.push({ index: steps.length, kind: 'unique' });
      steps.push({ type: 'find', params: { ...action.params, limit: 2 } });
    } else {
      const p = action.params;
      const valid = action.method === 'launch_app' ? Object.keys(p).length === 1 && packageId.safeParse(p.packageName).success
        : action.method === 'global_action' ? Object.keys(p).length === 1 && ['home', 'back'].includes(p.action)
        : Object.keys(p).length === 1 && ['up', 'down', 'left', 'right'].includes(p.direction);
      if (!valid) throw new Error('Only navigation actions are allowed');
    }
    steps.push({ type: action.method === 'ui_click' ? 'click' : action.method, params: action.params });
    action.waitSelector = screen(action.waitSelector);
    steps.push({ type: 'wait_selector', params: { ...action.waitSelector, timeoutMs: action.waitTimeoutMs } });
    if (action.settleAfter) steps.push({ type: 'wait_idle', params: { quietMs: 400, timeoutMs: 2500 } });
    steps.push({ type: 'assert_package', params: { packageName: action.waitSelector.packageName } });
    for (const capture of action.captures) {
      if (names.has(capture.name) || (capture.selector.packageName && capture.selector.packageName !== action.waitSelector.packageName)) {
        throw new Error('Duplicate capture name or mismatched package');
      }
      names.add(capture.name);
      capture.selector = { ...capture.selector, packageName: action.waitSelector.packageName, visible: true };
      checks.push({ index: steps.length, kind: 'capture', capture });
      steps.push({ type: 'find', params: { ...capture.selector, limit: 2 }, capture: capture.name });
    }
    current = action.waitSelector;
  }
  if ((input !== undefined && !names.size) || steps.length > 40) throw new Error('Scenario needs captures and at most 40 flow steps');
  return { ...scenario, steps, checks, names: [...names] };
}

// Match the Android accessibility selector against a compact visible node.
function matches(node, selector) {
  if (!node || node.password === true) return false;
  const equal = (actual, expected) => selector.caseSensitive ? actual === expected : String(actual).toLowerCase() === expected.toLowerCase();
  for (const [key, field] of [['text', 'text'], ['description', 'contentDescription'], ['viewId', 'viewId'],
    ['className', 'className'], ['packageName', 'packageName']]) {
    if (selector[key] !== undefined && !equal(node[field] ?? '', selector[key])) return false;
  }
  for (const [key, field] of [['textContains', 'text'], ['descriptionContains', 'contentDescription']]) {
    if (selector[key] === undefined) continue;
    const actual = String(node[field] ?? '');
    if (!(selector.caseSensitive ? actual.includes(selector[key]) : actual.toLowerCase().includes(selector[key].toLowerCase()))) return false;
  }
  for (const key of ['clickable', 'editable', 'enabled', 'visible']) {
    if (selector[key] === undefined) continue;
    const actual = key === 'visible' ? node.visible ?? node.visibleToUser : node[key];
    if (actual !== selector[key]) return false;
  }
  return true;
}

function screenMatches(context, selector) {
  if (context?.packageName !== selector.packageName) return false;
  if (Object.keys(selector).every(key => ['packageName', 'visible', 'caseSensitive'].includes(key))) return true;
  return Array.isArray(context.nodes) && context.nodes.some(node => matches(node, selector));
}

function uniqueNode(context, selector) {
  if (!Array.isArray(context?.nodes) || context.truncated !== false) throw new Error('Incomplete screen evidence');
  const found = context.nodes.filter(node => matches(node, selector));
  if (found.length !== 1) throw new Error('Expected one visible matching node');
  return found[0];
}

function captureValue(node, capture) {
  const value = node?.[capture.field];
  if ((typeof value !== 'string' || !value.trim() || value === '[REDACTED]') && typeof value !== 'boolean') {
    throw new Error(`Missing value for ${capture.name}`);
  }
  if (capture.expected !== undefined && value !== capture.expected) throw new Error(`Unexpected value for ${capture.name}`);
  return value;
}

// Never print screen text or raw device errors.
function phoneCode(value) {
  return typeof value === 'string' ? value.match(/\b(?:ACCESSIBILITY_DISABLED|ACTION_REJECTED|ASSERTION_FAILED|INTERNAL|INVALID_ARGUMENT|LOCKED_UI|NOT_FOUND|RESPONSE_TOO_LARGE|SCREENSHOT_UNAVAILABLE|TIMEOUT|UI_UNAVAILABLE|WAIT_TIMEOUT|UNKNOWN_METHOD|UNKNOWN_SNAPSHOT|SERVICE_STOPPED)\b/)?.[0] : undefined;
}

function flowFailure(result, scenario) {
  const traces = Array.isArray(result?.flow?.steps) ? result.flow.steps : [];
  const failed = traces.findIndex(step => step?.status !== 'ok');
  const index = failed >= 0 ? failed : traces.length;
  const type = scenario.steps[index]?.type;
  const code = phoneCode(traces[index]?.error);
  const status = ['blocked', 'timeout', 'cancelled', 'outcome_unknown', 'selection', 'needs_visual']
    .includes(result?.status) ? result.status : 'invalid';
  return `Local flow ${status}${type ? ` at step ${index + 1} (${type})` : ''}${code ? ` [${code}]` : ''}`;
}

class UncertainAction extends Error {}

// Independent, read-only Settings fixture for offline benchmark checks.
function simulatedPhone() {
  const launcher = 'com.example.launcher';
  const node = (text, viewId = '', clickable = false) => ({
    text, viewId, clickable, packageName: settings, className: 'android.widget.TextView',
    contentDescription: '', hintText: '', visible: true, enabled: true, editable: false,
    scrollable: false, password: false,
  });
  const screens = [
    { packageName: launcher, nodes: [{ ...node('Home'), packageName: launcher }] },
    { packageName: settings, nodes: [node('Settings'), node('About phone', '', true)] },
    { packageName: settings, nodes: [node('About phone'), node('Android version', '', true)] },
    { packageName: settings, nodes: [node('Android version'),
      node('14', settings + ':id/version'), node('2025-01-01', settings + ':id/security'),
      node('fixture-build', settings + ':id/build')] },
  ];
  let state = 0;
  const context = () => ({ ...screens[state], truncated: false });
  const find = (selector, limit) => {
    const found = context().nodes.filter(n => matches(n, selector));
    const encoded = found.slice(0, limit).map(({ visible, ...node }) => ({ ...node, visibleToUser: visible }));
    return { matches: encoded, count: encoded.length, truncated: found.length >= limit };
  };
  const screenshot = { mimeType: 'image/png', data: png };
  async function act(method, params) {
    await sleep(80);
    if (method === 'launch_app' && params.packageName === settings) state = 1;
    else if (method === 'global_action' && params.action === 'home') state = 0;
    else if (method === 'global_action' && params.action === 'back') state = Math.max(0, state - 1);
    else if (method === 'ui_click' && find(params, 2).count === 1) {
      const target = find(params, 2).matches[0].text;
      if (state === 1 && target === 'About phone') state = 2;
      else if (state === 2 && target === 'Android version') state = 3;
      else throw new Error('No simulated navigation for selector');
    } else throw new Error('No simulated navigation for action');
  }
  return { async call(method, params) {
    await sleep(35);
    switch (method) {
      case 'global_action':
        state = 0; // Benchmark reset.
        return { ok: true };
      case 'screen_context':
        if (params.screenshot) await sleep(70);
        return { ...context(), ...(params.screenshot && { screenshot }) };
      case 'act_and_observe':
        await act(params.action.method, params.action.params);
        if (params.observe.screenshot) await sleep(70);
        return {
          action: { ok: true, outcomeUnknown: false },
          wait: { ok: params.wait.mode === 'idle' || screenMatches(context(), params.wait.selector) },
          context: context(),
          ...(params.observe.screenshot && { screenshot }),
        };
      case 'flow': {
        const captures = {};
        const steps = [];
        for (const step of params.steps) {
          const p = step.params;
          let result;
          if (step.type === 'assert_package' && context().packageName !== p.packageName) {
            throw new Error('Simulated foreground package mismatch');
          }
          if (step.type === 'wait_selector' || step.type === 'assert_selector') {
            const { timeoutMs, ...selector } = p;
            if (!screenMatches(context(), selector)) throw new Error('Simulated selector not found');
          }
          if (step.type === 'find') {
            const { limit, ...selector } = p;
            result = find(selector, limit);
          }
          if (step.type === 'click' && !find(p, 1).count) {
            steps.push({ index: steps.length, type: step.type, status: 'error', error: 'NOT_FOUND' });
            return { ok: false, timedOut: false, outcomeUnknown: false, steps, captures, completedSteps: steps.length };
          }
          if (['click', 'launch_app', 'global_action', 'scroll'].includes(step.type)) {
            await act(step.type === 'click' ? 'ui_click' : step.type, p);
          }
          if (step.capture) captures[step.capture] = result?.matches[0] ?? null;
          steps.push({ index: steps.length, type: step.type, status: 'ok', ...(result && { result }) });
        }
        return { ok: true, timedOut: false, outcomeUnknown: false, steps, captures, completedSteps: steps.length };
      }
      default:
        throw new Error(`Unexpected benchmark RPC: ${method}`);
    }
  } };
}

function percentile(values, percentile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * percentile) - 1].toFixed(1));
}

function summarize(runs) {
  const successful = runs.filter(run => run.ok);
  return {
    total: runs.length,
    successful: successful.length,
    p50Ms: percentile(successful.map(run => run.elapsedMs), 0.5),
    p95Ms: percentile(successful.map(run => run.elapsedMs), 0.95),
    errors: [...new Set(runs.filter(run => !run.ok).map(run => run.error))],
    ...(successful.length && {
      mcpCallsPerSuccess: successful[0].mcpCalls,
      rpcCallsPerSuccess: successful[0].rpcCalls,
      screenshotsPerSuccess: successful[0].screenshots,
      actionsPerSuccess: successful[0].actions,
      framesPerSuccess: successful[0].screenshots,
    }),
  };
}

async function benchmark() {
  // Validate local input before touching the device.
  if (scenarioInput !== undefined) compileScenario(scenarioInput, scenarioInput?.startSelector?.packageName);
  const phone = values.mock ? simulatedPhone() : new AndroidClient(readConfig());
  const transport = values.mock
    ? 'simulated RPC (35 ms), transition (80 ms), PNG (70 ms)'
    : ((await phone.resolver?.resolve())?.transport ?? 'configured direct endpoint');
  let rpcCalls = 0;
  const server = createMcpServer({ call(method, params) {
    rpcCalls++;
    return phone.call(method, params);
  } }, { profile: 'all' });
  const mcp = new Client({ name: 'android-ui-benchmark', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await mcp.connect(clientTransport);
    const tools = (await mcp.listTools()).tools;
    if (!values['before-only'] && !tools.some(({ name }) => name === 'android_run_task')) {
      throw new Error('android_run_task missing. Use --before-only on the baseline checkout.');
    }
    let mcpCalls = 0;
    let screenshots = 0;
    async function call(name, args) {
      mcpCalls++;
      const mutating = ['android_global_action', 'android_act_and_observe', 'android_run_task'].includes(name);
      const failure = message => new (mutating ? UncertainAction : Error)(message);
      let response;
      try { response = await mcp.callTool({ name, arguments: args }); }
      catch { throw failure(`MCP call failed: ${name}`); }
      const { content, isError } = response;
      const result = content.find(item => item.type === 'text')?.text;
      if (isError) throw failure(`MCP call failed: ${name}${phoneCode(result) ? ` [${phoneCode(result)}]` : ''}`);
      screenshots += content.filter(item => item.type === 'image').length;
      try { return result ? JSON.parse(result) : null; }
      catch { throw failure(`Invalid MCP response: ${name}`); }
    }

    await call('android_global_action', home.params);
    // Let Home finish before recording the launcher package on a physical phone.
    if (!values.mock) await sleep(800);
    const { packageName: launcher } = await call('android_screen_context', {});
    if (!launcher || launcher === settings) throw new Error('Cannot identify the foreground launcher');
    const scenario = compileScenario(scenarioInput, launcher);

    async function run(treatment) {
      // Reset before every sample, outside measurement and independent of the last result.
      await call('android_global_action', home.params);
      if (!values.mock) await sleep(800);
      mcpCalls = rpcCalls = screenshots = 0;
      const started = performance.now();
      const readouts = {};
      try {
        if (treatment) {
          const result = await call('android_run_task', {
            goal: scenario.title,
            steps: scenario.steps,
            timeoutMs: 20000,
          });
          if (result?.status === 'outcome_unknown' || result?.flow?.outcomeUnknown === true) {
            throw new UncertainAction(flowFailure(result, scenario));
          }
          if (result?.status !== 'done' || result.flow?.ok !== true ||
              result.flow.steps?.length !== scenario.steps.length || result.flow.steps.some(step => step.status !== 'ok')) {
            throw new Error(flowFailure(result, scenario));
          }
          for (const check of scenario.checks) {
            const found = result.flow.steps[check.index]?.result;
            if (found?.count !== 1 || found.truncated !== false || found.matches?.length !== 1 ||
                !matches(found.matches[0], scenario.steps[check.index].params)) {
              throw new Error('Expected one matching flow node');
            }
            if (check.kind === 'capture') {
              const captured = result.flow.captures?.[check.capture.name];
              readouts[check.capture.name] = captureValue(captured, check.capture);
              if (readouts[check.capture.name] !== captureValue(found.matches[0], check.capture)) {
                throw new Error('Flow capture does not match its evidence');
              }
            }
          }
        } else {
          let context = await call('android_screen_context', { screenshot: true });
          if (!screenMatches(context, scenario.startSelector)) throw new Error('Starting screen verification failed');
          for (const [index, { method, params, waitSelector, waitTimeoutMs, settleAfter, captures }] of scenario.actions.entries()) {
            try {
              if (method === 'ui_click') uniqueNode(context, params);
              const result = await call('android_act_and_observe', {
                action: { method, params },
                wait: settleAfter ? { mode: 'idle', quietMs: 400, timeoutMs: 2500 }
                  : { mode: 'selector', selector: waitSelector, timeoutMs: waitTimeoutMs },
                observe: { mode: 'context', screenshot: true },
              });
              if (!result?.action || result.action.outcomeUnknown) {
                throw new UncertainAction('Android action outcome is unknown');
              }
              if (!result?.action?.ok || result.action.outcomeUnknown || !result.wait?.ok) {
                const code = phoneCode(result?.action?.error) ?? phoneCode(result?.wait?.error);
                throw new Error(`Android action or wait failed${code ? ` [${code}]` : ''}`);
              }
              context = result.context;
              if (!screenMatches(context, waitSelector)) throw new Error('Screen verification failed');
              for (const capture of captures) {
                readouts[capture.name] = captureValue(uniqueNode(context, capture.selector), capture);
              }
            } catch (error) {
              throw new (error instanceof UncertainAction ? UncertainAction : Error)(`Action ${index + 1} (${method}): ${error.message}`);
            }
          }
          if (screenshots !== scenario.actions.length + 1) throw new Error('Legacy run is missing screenshot evidence');
        }
        if (Object.keys(readouts).length !== scenario.names.length) throw new Error('Missing capture evidence');
        return { ok: true, elapsedMs: performance.now() - started, mcpCalls, rpcCalls, screenshots,
          actions: scenario.actions.length, readouts };
      } catch (error) {
        if (error instanceof UncertainAction) throw new Error(`${error.message}. Inspect the device before restarting.`);
        return { ok: false, error: error.message };
      }
    }

    const before = [];
    const after = [];
    const pairs = [];
    for (let i = 0; i <= samples; i++) {
      // First pair warms up both paths. Alternate first path to reduce order effects.
      const order = values['before-only'] ? [false] : (i % 2 ? [true, false] : [false, true]);
      const pair = {};
      for (const treatment of order) pair[treatment ? 'after' : 'before'] = await run(treatment);
      if (pair.before?.ok && pair.after?.ok &&
          scenario.names.some(name => pair.before.readouts[name] !== pair.after.readouts[name])) {
        pair.before = pair.after = { ok: false, error: 'Baseline and flow capture values differ' };
      }
      if (i > 0) {
        before.push(pair.before);
        if (pair.after) after.push(pair.after);
        if (pair.before?.ok && pair.after?.ok) pairs.push(pair);
      }
    }
    const legacy = summarize(before);
    const localFlow = after.length ? summarize(after) : null;
    const beforeP50 = percentile(pairs.map(pair => pair.before.elapsedMs), 0.5);
    const afterP50 = percentile(pairs.map(pair => pair.after.elapsedMs), 0.5);
    console.log(JSON.stringify({
      environment: values.mock ? transport : `physical phone via ${transport}`,
      scenario: scenario.title,
      verifiedCaptures: scenario.names,
      before: legacy,
      after: localFlow,
      validPairs: pairs.length,
      pairedP50Ms: pairs.length ? { before: beforeP50, after: afterP50 } : null,
      p50Speedup: beforeP50 && afterP50 ? Number((beforeP50 / afterP50).toFixed(2)) : null,
    }, null, 2));
    if (legacy.successful !== before.length || (localFlow && localFlow.successful !== after.length)) process.exitCode = 1;
  } finally {
    await mcp.close();
    await server.close();
  }
}

benchmark().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
