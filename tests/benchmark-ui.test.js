import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execute = promisify(execFile);
const settings = 'com.android.settings';
const launcher = 'com.example.launcher';
const screen = text => ({ packageName: settings, text });
const scenario = {
  title: 'Synthetic device report',
  startSelector: { packageName: launcher, text: 'Home' },
  actions: [
    { method: 'launch_app', params: { packageName: settings }, waitSelector: screen('Settings') },
    { method: 'ui_click', params: { text: 'About phone' }, waitSelector: screen('About phone'), settleAfter: true },
    { method: 'ui_click', params: { text: 'Android version' }, waitSelector: screen('Android version'),
      captures: [
        { name: 'version', selector: { viewId: settings + ':id/version' }, expected: '14' },
        { name: 'patch', selector: { viewId: settings + ':id/security' } },
        { name: 'build', selector: { viewId: settings + ':id/build' } },
      ] },
    { method: 'global_action', params: { action: 'home' }, waitSelector: { packageName: launcher, text: 'Home' } },
  ],
};

test('multi-screen benchmark checks captures against an independent simulated UI', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'android-benchmark-'));
  const path = join(directory, 'scenario.json');
  t.after(async () => { await unlink(path); await rmdir(directory); });
  const run = async input => {
    await writeFile(path, JSON.stringify(input));
    try {
      const { stdout } = await execute(process.execPath, ['scripts/benchmark-ui.mjs', '--mock', '--samples', '1', '--scenario', path]);
      return { code: 0, report: JSON.parse(stdout) };
    } catch (error) {
      return { code: error.code, report: JSON.parse(error.stdout) };
    }
  };
  const valid = await run(scenario);
  assert.equal(valid.code, 0);
  assert.deepEqual(valid.report.verifiedCaptures, ['version', 'patch', 'build']);
  assert.equal(valid.report.before.successful, 1);
  assert.equal(valid.report.after.successful, 1);
  assert.equal(valid.report.before.screenshotsPerSuccess, 5);
  assert.equal(valid.report.after.rpcCallsPerSuccess, 1);
  assert.equal(valid.report.after.actionsPerSuccess, 4);
  assert.equal(valid.report.validPairs, 1);
  assert.ok(valid.report.pairedP50Ms.before > 0);
  assert.ok(!JSON.stringify(valid.report).includes('fixture-build'));

  const wrongValue = structuredClone(scenario);
  wrongValue.actions[2].captures[0].expected = 'wrong';
  const invalid = await run(wrongValue);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.report.before.successful, 0);
  assert.equal(invalid.report.after.successful, 0);
  assert.equal(invalid.report.validPairs, 0);
  assert.equal(invalid.report.p50Speedup, null);

  const wrongAction = structuredClone(scenario);
  wrongAction.actions[1].params.text = 'Missing button';
  const missing = await run(wrongAction);
  assert.equal(missing.code, 1);
  assert.equal(missing.report.before.successful, 0);
  assert.equal(missing.report.after.successful, 0);
});
