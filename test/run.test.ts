import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runArms, soloOrder } from '../src/run.js';
import { loadCases } from '../src/cases.js';
import { scan } from '../src/scan.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { Exec, EvalResult } from '../src/types.js';

test('soloOrder puts ranked rivals first', () => {
  assert.deepEqual(soloOrder(['x', 'b', 'a'], [{ a: 'a', b: 'b', score: 0.5 }]), ['a', 'b', 'x']);
});

/** Fake runner: in the full plugin commit-style loses to gitmoji-commits; everything else fires and passes. */
function fakeExec(evalExit = 0) {
  const budgets: string[] = [];
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = args[2]!;
    budgets.push(args[args.indexOf('--max-cost-usd') + 1]!);
    const full = path.basename(dir) === 'full';
    const result: EvalResult = {
      schemaVersion: 1, claudeVersion: '2.1.337', costUsd: 1, partial: evalExit === 2,
      cases: fs.readdirSync(path.join(dir, 'evals')).map((name) => {
        const owner = name.split('--')[0]!;
        const fired = full && owner === 'commit-style' ? 'gitmoji-commits' : owner;
        const run = { error: null, costUsd: 0.1, skippedPaidGraders: false, graders: [
          { name: `fired-${fired}`, passed: true, explanation: '' }, { name: 'req-1', passed: fired === owner, explanation: '' }] };
        return { name, promptMarkdown: '', arms: { with: [run, run, run] } };
      }),
    };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: evalExit, stdout: '', stderr: '' };
  };
  return { exec, budgets };
}

const sr = scan('fixtures/skills');
const cases = sr.skills.flatMap((s) => loadCases('stackcheck/cases', s.name));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-run-'));

test('runArms: solo arm only for the owner that lost, with the remaining budget', async () => {
  const { exec, budgets } = fakeExec();
  const d = tmp();
  const r = await runArms(exec, { ...DEFAULT_CONFIG, maxCostUsd: 5 }, sr.skills, cases, path.join(d, 'out'), path.join(d, 'build'), sr.rivals);
  assert.deepEqual(budgets, ['5.00', '4.00']);
  assert.deepEqual(Object.keys(r.solo), ['commit-style']);
  assert.equal(r.costUsd, 2);
  assert.equal(r.partial, false);
  assert.ok(fs.existsSync(path.join(d, 'out', 'solo-commit-style.json')));
});

test('runArms: a budget hit in the stack arm stops the solo arms', async () => {
  const { exec, budgets } = fakeExec(2);
  const d = tmp();
  const r = await runArms(exec, { ...DEFAULT_CONFIG, maxCostUsd: 5 }, sr.skills, cases, path.join(d, 'out'), path.join(d, 'build'));
  assert.equal(budgets.length, 1);
  assert.equal(r.partial, true);
  assert.deepEqual(r.solo, {});
});

test('runArms: a plugin skill gets its solo arm with only its own plugin', async () => {
  const seen: { dir: string; plugins: unknown }[] = [];
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = args[2]!;
    const names = fs.readdirSync(path.join(dir, 'evals'));
    seen.push({ dir: path.basename(dir), plugins: /plugins:\n((?: {2}- .*\n)+)/.exec(fs.readFileSync(path.join(dir, 'evals', names[0]!, 'prompt.md'), 'utf8'))?.[1]?.trim() });
    const full = path.basename(dir) === 'full';
    const result: EvalResult = { schemaVersion: 1, claudeVersion: '2.1.337', costUsd: 1, partial: false, cases: names.map((name) => ({
      name, promptMarkdown: '', arms: { with: [1, 2, 3].map(() => ({ error: null, costUsd: 0.1, skippedPaidGraders: false,
        graders: [{ name: 'fired-pp__commit-style', passed: !full, explanation: '' }] })) } })) };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: 0, stdout: '', stderr: '' };
  };
  const skillOf = sr.skills.find((s) => s.name === 'commit-style')!;
  const ps = { ...skillOf, name: 'pp:commit-style', plugin: 'pp' };
  const other = { id: 'qq@mk', name: 'qq', marketplace: 'mk', version: '1', dir: tmp(), enabled: true, skills: [], commands: [], agents: [], hooks: ['SessionStart'] };
  const pp = { ...other, id: 'pp@mk', name: 'pp', dir: tmp(), skills: [ps], hooks: [] };
  const pcases = cases.filter((c) => c.owner === 'commit-style').map((c) => ({ ...c, owner: 'pp:commit-style', evalName: `pp__commit-style--${c.name}` }));
  const d = tmp();
  const r = await runArms(exec, { ...DEFAULT_CONFIG, maxCostUsd: 5 }, [ps], pcases, path.join(d, 'out'), path.join(d, 'build'), [], undefined, [pp, other]);
  assert.deepEqual(seen.map((s) => s.dir), ['full', 'pp__commit-style']);
  assert.equal(seen[0]!.plugins, '- ../..\n  - ../../vendor/pp\n  - ../../vendor/qq');
  assert.equal(seen[1]!.plugins, '- ../..\n  - ../../vendor/pp');
  assert.deepEqual(Object.keys(r.solo), ['pp:commit-style']);
});
