import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatPluginDryRun, formatPluginReport, pluginCost, pluginExitCode, pluginVerdict, totals, type ArmTotals } from '../src/plugins.js';
import { loadCases } from '../src/cases.js';
import { scan } from '../src/scan.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { Stack, StackPlugin } from '../src/stack.js';
import type { EvalResult, Exec, RunFacts } from '../src/types.js';

const T = DEFAULT_CONFIG.thresholds;
const arm = (o: Partial<ArmTotals>): ArmTotals => ({ runs: 6, errors: 0, threw: 0, usd: 0.05, seconds: 10, turns: 3, fire: 1, fidelity: 1, ...o });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-plugins-'));

test('totals: averages over clean runs only', () => {
  const f = (o: Partial<RunFacts>): RunFacts => ({ owner: 'a', caseName: 'c', error: null, ownerFired: true, rivalsFired: [], otherFired: false,
    reqPassed: 1, reqTotal: 1, graderThrew: [], costUsd: 0.1, turns: 2, seconds: 10, ...o });
  const t = totals([f({}), f({ costUsd: 0.3, turns: 4, seconds: 30, ownerFired: false }), f({ error: 'boom', costUsd: 9 })]);
  assert.deepEqual([t.runs, t.errors, t.usd, t.seconds, t.turns, t.fire], [3, 1, 0.2, 20, 3, 0.5]);
  assert.equal(totals([f({ costUsd: undefined, turns: undefined, seconds: undefined })]).usd, null);
});

test('pluginVerdict: hurts, helps, overhead, neutral, inconclusive', () => {
  assert.equal(pluginVerdict(arm({ fire: 0.5 }), arm({}), T), 'hurts');
  assert.equal(pluginVerdict(arm({ fidelity: 0.8 }), arm({}), T), 'hurts');
  assert.equal(pluginVerdict(arm({}), arm({ fire: 0.5 }), T), 'helps');
  assert.equal(pluginVerdict(arm({ usd: 0.06 }), arm({}), T), 'overhead');
  assert.equal(pluginVerdict(arm({ seconds: 30 }), arm({}), T), 'neutral', 'time alone is too noisy for overhead');
  assert.equal(pluginVerdict(arm({ usd: 0.051 }), arm({}), T), 'neutral');
  assert.equal(pluginVerdict(arm({ runs: 2 }), arm({}), T), 'inconclusive');
  assert.equal(pluginVerdict(arm({}), arm({ errors: 1 }), T), 'inconclusive');
});

const sr = scan('fixtures/skills');
const cases = ['commit-style', 'gitmoji-commits'].flatMap((n) => loadCases('stackcheck/cases', n));
const plugin = (name: string, skills: string[] = [], hooks: string[] = []): StackPlugin => ({
  id: `${name}@mk`, name, marketplace: 'mk', version: '1', dir: tmp(), enabled: true, commands: [], agents: [], hooks,
  skills: skills.map((s) => ({ ...sr.skills.find((x) => x.name === s)!, name: `${name}:${s}`, plugin: name })),
});

test('pluginCost: all arm, then one arm per plugin without its own skills\' cases; costs and fire compared', async () => {
  // cases owned by p:gitmoji-commits; commit-style is a folder skill. Loading "loud" makes commit-style stop firing and costs more.
  const pcases = cases.map((c) => c.owner === 'gitmoji-commits' ? { ...c, owner: 'p:gitmoji-commits', evalName: `p__gitmoji-commits--${c.name}` } : c);
  const st: Stack = { skills: [sr.skills[0]!], plugins: [plugin('p', ['gitmoji-commits']), plugin('loud', [], ['SessionStart']), plugin('quiet')],
    sr, where: '' };
  const arms: string[] = [];
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = args[2]!;
    arms.push(path.basename(dir));
    const loud = fs.existsSync(path.join(dir, 'vendor', 'loud'));
    const names = fs.readdirSync(path.join(dir, 'evals'));
    const result: EvalResult = { schemaVersion: 1, claudeVersion: '2.1.337', costUsd: 0.5, partial: false, cases: names.map((name) => {
      const own = name.startsWith('commit-style') ? 'fired-commit-style' : 'fired-p__gitmoji-commits';
      const run = { error: null, costUsd: loud ? 0.08 : 0.05, turns: 3, durationSeconds: 10, skippedPaidGraders: false,
        graders: [{ name: own, passed: !(loud && own === 'fired-commit-style'), explanation: '' }, { name: 'req-1', passed: true, explanation: '' }] };
      return { name, promptMarkdown: '', arms: { with: [run, run] } };
    }) };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: 0, stdout: '', stderr: '' };
  };
  const d = tmp();
  const r = await pluginCost(exec, { ...DEFAULT_CONFIG, runs: 2, maxCostUsd: 5 }, st, pcases, path.join(d, 'out'), path.join(d, 'build'));
  assert.deepEqual(arms, ['all', 'p', 'loud', 'quiet']);
  const by = Object.fromEntries(r.effects.map((e) => [e.name, e]));
  assert.equal(by.p!.without!.runs, 6, 'p arm skips the cases of p\'s own skill');
  assert.equal(by.loud!.verdict, 'hurts');
  assert.equal(by.quiet!.verdict, 'neutral');
  assert.equal(r.costUsd, 2);
  const out = formatPluginReport(r);
  assert.match(out, /loud\s+0\s+SessionStart\s+\+\$0\.030\s+\+0 s\s+\+0\.0\s+-0\.50\s+\+0\.00\s+hurts/);
  assert.match(out, /loud: the tested skills do better without it/);

  assert.equal(pluginExitCode(r), 1);

  await assert.rejects(pluginCost(exec, { ...DEFAULT_CONFIG, runs: 2, maxCostUsd: 5 }, st, pcases.filter((c) => c.owner === 'p:gitmoji-commits'),
    path.join(d, 'out2'), path.join(d, 'build2'), ['p']), /nothing to compare/, 'no all-plugins arm paid for when nothing can be compared');

  arms.length = 0;
  const onlyP = await pluginCost(exec, { ...DEFAULT_CONFIG, runs: 2, maxCostUsd: 5 }, st, pcases, path.join(d, 'out4'), path.join(d, 'build4'), ['p']);
  assert.deepEqual(arms, ['all', 'p']);
  assert.equal(onlyP.all.runs, 6, 'the all arm runs only the cases a chosen plugin compares against');

  const broke = await pluginCost(exec, { ...DEFAULT_CONFIG, runs: 2, maxCostUsd: 0.5 }, st, pcases, path.join(d, 'out3'), path.join(d, 'build3'));
  assert.equal(broke.partial, true);
  assert.ok(broke.effects.every((e) => e.verdict === 'not-run'));
  assert.equal(pluginExitCode(broke), 2);

  assert.match(formatPluginDryRun(st, pcases, 2, 4), /All plugins: 12 runs[\s\S]*Without p: 6 runs[\s\S]*up to \$2\.94 \(42 runs/);
  assert.match(formatPluginDryRun(st, pcases, 2, 4, ['p']), /All plugins: 6 runs[\s\S]*Without p: 6 runs[\s\S]*\(12 runs/);
});

test('pluginCost: a failing arm keeps the others; a cut-short arm compares only the cases it reached', async () => {
  const st: Stack = { skills: [sr.skills[0]!], plugins: [plugin('a'), plugin('b')], sr, where: '' };
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = path.basename(args[2]!);
    if (dir === 'a') return { code: 1, stdout: '', stderr: 'boom' }; // no result file: runEval throws
    const names = fs.readdirSync(path.join(args[2]!, 'evals')).slice(0, dir === 'b' ? 1 : undefined);
    const result: EvalResult = { schemaVersion: 1, claudeVersion: 'x', costUsd: 0.1, partial: dir === 'b', cases: names.map((name) => ({
      name, promptMarkdown: '', arms: { with: [1, 2].map(() => ({ error: null, costUsd: 0.05, skippedPaidGraders: false,
        graders: [{ name: 'fired-commit-style', passed: dir !== 'b', explanation: '' }] })) } })) };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: dir === 'b' ? 2 : 0, stdout: '', stderr: '' };
  };
  const d = tmp();
  const r = await pluginCost(exec, { ...DEFAULT_CONFIG, runs: 2, maxCostUsd: 5 }, st, cases.filter((c) => c.owner === 'commit-style'), path.join(d, 'o'), path.join(d, 'b'));
  const [a, b] = r.effects;
  assert.equal(a!.verdict, 'not-run');
  assert.match(a!.error!, /no usable result/);
  assert.equal(b!.verdict, 'cut-short');
  assert.equal(b!.with!.runs, 2, 'compared on the one case the cut-short arm reached');
  assert.equal(pluginExitCode(r), 2);
});

test('pluginVerdict: a grader that threw, or fidelity in one arm only, is inconclusive', () => {
  assert.equal(pluginVerdict(arm({ threw: 1 }), arm({}), T), 'inconclusive');
  assert.equal(pluginVerdict(arm({ fidelity: null }), arm({}), T), 'inconclusive');
  assert.equal(pluginVerdict(arm({ fidelity: null }), arm({ fidelity: null }), T), 'neutral');
});
