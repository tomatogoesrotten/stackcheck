import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkVersion, evalArgs, generate, parseVersion, runEval, validatePlugin, type EvalOptions } from '../src/runner.js';
import { SetupError, type Exec } from '../src/types.js';

const tmp = mkdtempSync(join(tmpdir(), 'sc-runner-'));
const base: EvalOptions = {
  pluginDir: '/p', jsonPath: join(tmp, 'out.json'), runs: 3, model: 'sonnet', judgeModel: 'haiku',
  allowTools: ['Write', 'Edit'], maxCostUsd: 3, concurrency: 4,
};

test('evalArgs exact order', () => {
  assert.deepEqual(evalArgs(base), [
    'plugin', 'eval', '/p', '--ablation', 'none', '--threshold', '0', '--runs', '3', '--model', 'sonnet',
    '--judge-model', 'haiku', '--allow-tools', 'Write', 'Edit', '--max-cost-usd', '3.00', '--concurrency', '4',
    '--trust-plugin', '--no-publish', '--json', base.jsonPath,
  ]);
});

test('evalArgs omits --allow-tools when empty', () => {
  const a = evalArgs({ ...base, allowTools: [], maxCostUsd: 0.456 });
  assert.ok(!a.includes('--allow-tools'));
  assert.equal(a[a.indexOf('--max-cost-usd') + 1], '0.46');
  assert.ok(!a.includes('--keep-temp'));
});

test('parseVersion', () => {
  assert.deepEqual(parseVersion('2.1.337 (Claude Code)'), [2, 1, 337]);
  assert.equal(parseVersion('nope'), null);
});

const ver = (s: string): Exec => async () => ({ code: 0, stdout: s, stderr: '' });
test('checkVersion', async () => {
  await assert.rejects(checkVersion(ver('2.1.268 (Claude Code)')), SetupError);
  await assert.rejects(checkVersion(ver('1.9.999')), SetupError);
  await assert.rejects(checkVersion(ver('garbage')), SetupError);
  assert.equal(await checkVersion(ver('2.1.269 (Claude Code)')), '2.1.269');
  assert.equal(await checkVersion(ver('2.2.0')), '2.2.0');
});

test('validatePlugin', async () => {
  await validatePlugin(async () => ({ code: 0, stdout: 'warn', stderr: '' }), '/p');
  await assert.rejects(validatePlugin(async () => ({ code: 1, stdout: 'bad manifest', stderr: 'oops' }), '/p'),
    (e: Error) => e instanceof SetupError && /bad manifest/.test(e.message) && /oops/.test(e.message));
});

const fake = (code: number, fixture: string | null, stdout = '', stderr = ''): Exec => async (args) => {
  if (fixture) copyFileSync(fixture, args[args.indexOf('--json') + 1]!);
  return { code, stdout, stderr };
};
const full = 'fixtures/results/spike-full.json';

test('runEval: exit 0 with JSON', async () => {
  const r = await runEval(fake(0, full), base);
  assert.equal(r.budgetHit, false);
  assert.equal(r.result.schemaVersion, 1);
});
test('runEval: exit 2 is budget hit', async () => {
  assert.equal((await runEval(fake(2, full), base)).budgetHit, true);
});
test('runEval: exit 1 with JSON still returns result', async () => {
  const r = await runEval(fake(1, 'fixtures/results/spike-guard-hook.json'), base);
  assert.equal(r.budgetHit, false);
  assert.ok(r.result.cases.length > 0);
});
test('runEval: missing JSON throws with runner output', async () => {
  const p = { ...base, jsonPath: join(tmp, 'missing.json') };
  await assert.rejects(runEval(fake(1, null, 'OUT-TEXT', 'ERR-TEXT'), p),
    (e: Error) => e instanceof SetupError && e.message.includes('OUT-TEXT') && e.message.includes('ERR-TEXT'));
});
test('runEval: unparseable and wrong schema throw', async () => {
  const p = { ...base, jsonPath: join(tmp, 'bad.json') };
  await assert.rejects(runEval(async () => { writeFileSync(p.jsonPath, '{nope'); return { code: 0, stdout: '', stderr: '' }; }, p), SetupError);
  await assert.rejects(runEval(async () => { writeFileSync(p.jsonPath, '{"schemaVersion":2,"cases":[]}'); return { code: 0, stdout: '', stderr: '' }; }, p), SetupError);
});

test('generate', async () => {
  let seen: { args: string[]; stdin?: string } | null = null;
  const ok: Exec = async (args, stdin) => {
    seen = { args, stdin };
    return { code: 0, stdout: JSON.stringify({ structured_output: { a: 1 }, total_cost_usd: 0.02, is_error: false }), stderr: '' };
  };
  const r = await generate<{ a: number }>(ok, 'PROMPT', { type: 'object' }, 'sonnet');
  assert.deepEqual(r, { output: { a: 1 }, costUsd: 0.02 });
  assert.deepEqual(seen!.args, ['-p', '--safe-mode', '--tools', '', '--output-format', 'json', '--model', 'sonnet',
    '--json-schema', '{"type":"object"}']);
  assert.equal(seen!.stdin, 'PROMPT');

  const bad = (code: number, out: string): Exec => async () => ({ code, stdout: out, stderr: 'e' });
  await assert.rejects(generate(bad(1, '{}'), 'p', {}, 'm'), SetupError);
  await assert.rejects(generate(bad(0, JSON.stringify({ is_error: true, result: 'boom' })), 'p', {}, 'm'), SetupError);
  await assert.rejects(generate(bad(0, JSON.stringify({ total_cost_usd: 1, is_error: false })), 'p', {}, 'm'), SetupError);
  await assert.rejects(generate(bad(0, 'not json'), 'p', {}, 'm'), SetupError);
});
