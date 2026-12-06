import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyze, armStats, exitCode, needsSolo, pickRival, rivalCounts, toFacts, verdict } from '../src/analyze.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { Case, EvalResult, RunFacts, Analysis } from '../src/types.js';

const T = DEFAULT_CONFIG.thresholds;
const NAMES = ['commit-style', 'gitmoji-commits', 'csv-summary'];
const spike = (f: string) => JSON.parse(readFileSync(`fixtures/results/${f}`, 'utf8')) as EvalResult;
const spikeCases: Case[] = [{ owner: 'commit-style', name: 'rename', evalName: 'commit-style--rename', dir: '' }];

export function fakeResult(evalName: string,
  runs: { fired: string[]; req: [number, number]; error?: string; threw?: boolean }[]): EvalResult {
  const g = (name: string, passed: boolean, explanation = '') => ({ name, passed, explanation });
  return {
    schemaVersion: 1, claudeVersion: '2.1.337', costUsd: 0, partial: false,
    cases: [{
      name: evalName, promptMarkdown: '', arms: {
        with: runs.map((r) => ({
          error: r.error ?? null, costUsd: 0, skippedPaidGraders: false,
          graders: [
            ...NAMES.map((n) => g(`fired-${n}`, r.fired.includes(n))),
            g('fired-other', r.fired.includes('other')),
            ...Array.from({ length: r.req[1] }, (_, i) => ({ ...g(`req-${i}`, i < r.req[0]), evidence: `reply ${i}` })),
            ...(r.threw ? [g('req-bad', false, 'grader threw: bad regex')] : []),
          ],
        })),
      },
    }],
  };
}
const mkCase = (owner: string): Case => ({ owner, name: 'c', evalName: `${owner}--c`, dir: '' });
const facts = (owner: string, runs: Parameters<typeof fakeResult>[1]) =>
  toFacts(fakeResult(`${owner}--c`, runs), [mkCase(owner)], NAMES);
const n = <T>(k: number, x: T) => Array.from({ length: k }, () => x);
const good = { fired: ['commit-style'], req: [2, 2] as [number, number] };

test('spike facts', () => {
  const full = toFacts(spike('spike-full.json'), spikeCases, NAMES);
  assert.equal(full.length, 3);
  assert.ok(full.every((f) => f.ownerFired && f.rivalsFired.length === 0));
  const hook = toFacts(spike('spike-guard-hook.json'), spikeCases, NAMES);
  assert.ok(hook.every((f) => f.rivalsFired.join() === 'gitmoji-commits' && f.reqPassed === 0));
  assert.equal(toFacts(spike('spike-full.json'), [], NAMES).length, 0);
});

test('five verdicts', () => {
  const v = (solo: typeof good[], stack: typeof good[], owner = 'commit-style') => {
    const s = facts(owner, stack), o = solo.length ? facts(owner, solo) : null;
    return verdict(o && armStats(o), armStats(s), T);
  };
  const miss = { fired: ['gitmoji-commits'], req: [2, 2] as [number, number] };
  const low = { fired: ['commit-style'], req: [1, 2] as [number, number] };
  assert.equal(v(n(6, good), n(6, good)), 'healthy');
  assert.equal(v(n(6, miss), n(6, miss)), 'dormant');
  assert.equal(v(n(6, good), n(6, miss)), 'shadowed');
  assert.equal(v(n(6, good), n(6, low)), 'degraded');
  assert.equal(v(n(6, good), n(5, good)), 'inconclusive');
});

test('first match order: dormant beats shadowed', () => {
  const solo = armStats(facts('commit-style', [...n(2, good), ...n(4, { fired: [], req: [2, 2] as [number, number] })]));
  const stack = armStats(facts('commit-style', n(6, { fired: [], req: [2, 2] as [number, number] })));
  assert.equal(verdict(solo, stack, T), 'dormant');
});

test('solo null cases', () => {
  const ok = armStats(facts('commit-style', n(6, good)));
  assert.equal(needsSolo(ok), false);
  assert.equal(verdict(null, ok, T), 'healthy');
  const bad = armStats(facts('commit-style', [...n(5, good), { fired: [], req: [2, 2] }]));
  assert.equal(needsSolo(bad), true);
  assert.equal(verdict(null, bad, T), 'inconclusive');
});

test('0.3 boundary and errors', () => {
  const a = (rate: number): { runs: number; errors: number; triggerRate: number; fidelity: number | null } =>
    ({ runs: 10, errors: 0, triggerRate: rate, fidelity: 1 });
  assert.equal(verdict(a(1), a(0.7), T), 'shadowed');
  assert.equal(verdict(a(1), { ...a(1), errors: 1 }, T), 'inconclusive');
});

test('pickRival at exactly half, takesWorkFrom, other', () => {
  const g = { fired: ['gitmoji-commits'], req: [2, 2] as [number, number] };
  const none = { fired: ['other'], req: [2, 2] as [number, number] };
  const f = facts('commit-style', [good, good, g, g, none, none]); // 4 silent, rival 2
  assert.equal(pickRival('shadowed', f, 0.5), 'gitmoji-commits');
  assert.equal(pickRival('shadowed', f, 0.6), null);
  assert.equal(pickRival('healthy', f, 0.5), null);
  assert.deepEqual(rivalCounts(f), [{ name: 'gitmoji-commits', firedInOwnerRuns: 2, firedWhenOwnerSilent: 2 }]);
  const stack = [...facts('commit-style', [...n(3, good), ...n(3, g)]), ...facts('gitmoji-commits', n(6, { fired: ['gitmoji-commits'], req: [1, 1] as [number, number] }))];
  const solo = { 'commit-style': facts('commit-style', n(6, good)) };
  const a = analyze({ stack, solo, owners: ['commit-style', 'gitmoji-commits'], cfg: DEFAULT_CONFIG, claudeVersion: 'x', costUsd: 1, partial: false });
  const [cs, gm] = a.skills;
  assert.equal(cs!.verdict, 'shadowed');
  assert.equal(cs!.rival, 'gitmoji-commits');
  assert.deepEqual(gm!.takesWorkFrom, ['commit-style']);
  const a2 = analyze({ stack: facts('commit-style', [...n(3, good), ...n(3, none)]), solo, owners: ['commit-style'], cfg: DEFAULT_CONFIG, claudeVersion: 'x', costUsd: 0, partial: false });
  assert.equal(a2.skills[0]!.otherFiredWhenSilent, 3);
  assert.equal(a2.skills[0]!.rival, null);
  assert.equal(a2.skills[0]!.builtinTookOver, true);
  assert.equal(cs!.builtinTookOver, false);
});

test('grader threw and exit codes', () => {
  const f = facts('commit-style', n(6, { ...good, threw: true }));
  assert.equal(f[0]!.reqTotal, 2);
  assert.deepEqual(f[0]!.graderThrew, ['req-bad: grader threw: bad regex']);
  const mk = (stack: RunFacts[], solo: Record<string, RunFacts[]> = {}, partial = false): Analysis =>
    analyze({ stack, solo, owners: ['commit-style'], cfg: DEFAULT_CONFIG, claudeVersion: 'x', costUsd: 0, partial });
  const a = mk(f);
  assert.deepEqual(a.skills[0]!.setupErrors, ['req-bad: grader threw: bad regex']);
  assert.equal(exitCode(a), 3);
  const healthy = facts('commit-style', n(6, good));
  assert.equal(exitCode(mk(healthy)), 0);
  assert.equal(exitCode(mk(healthy, {}, true)), 2);
  const miss = facts('commit-style', n(6, { fired: [], req: [2, 2] as [number, number] }));
  assert.equal(exitCode(mk(miss, { 'commit-style': healthy })), 1);
  assert.equal(exitCode(mk(miss)), 2); // inconclusive only
  assert.equal(exitCode(mk(miss, { 'commit-style': healthy }, true)), 1); // 1 beats 2
});

test('errors and skippedPaidGraders', () => {
  const f = facts('commit-style', [{ ...good, error: 'boom' }, good]);
  assert.equal(f[0]!.error, 'boom');
  const s = armStats(f);
  assert.deepEqual([s.runs, s.errors, s.triggerRate], [2, 1, 1]);
  const r = fakeResult('commit-style--c', [good]);
  r.cases[0]!.arms.with[0]!.skippedPaidGraders = true;
  assert.equal(toFacts(r, [mkCase('commit-style')], NAMES)[0]!.error, 'paid graders skipped');
});

test('live recorded fixture run: commit-style shadowed by gitmoji-commits, csv-summary healthy', async () => {
  const { loadCases } = await import('../src/cases.js');
  const cases = NAMES.flatMap((n) => loadCases('stackcheck/cases', n));
  const a = analyze({
    stack: toFacts(spike('live-full.json'), cases, NAMES),
    solo: { 'commit-style': toFacts(spike('live-solo-commit-style.json'), cases, NAMES) },
    owners: ['commit-style', 'csv-summary'], cfg: DEFAULT_CONFIG, claudeVersion: 'x', costUsd: 0, partial: false,
  });
  const [cs, csv] = a.skills;
  assert.equal(cs!.verdict, 'shadowed');
  assert.equal(cs!.rival, 'gitmoji-commits');
  assert.equal(csv!.verdict, 'healthy');
  assert.equal(csv!.solo, null);
});

test('toFacts maps fired-<plugin>__<skill> back to plugin:skill and keeps run cost, turns, seconds', () => {
  const r: EvalResult = { schemaVersion: 1, claudeVersion: 'x', costUsd: 0, partial: false, cases: [{ name: 'sp__plan--c', promptMarkdown: '', arms: { with: [
    { error: null, costUsd: 0.07, turns: 3, durationSeconds: 28, skippedPaidGraders: false, graders: [
      { name: 'fired-sp__plan', passed: true, explanation: '' }, { name: 'fired-cv__review', passed: true, explanation: '' }] }] } }] };
  const [f] = toFacts(r, [{ owner: 'sp:plan', name: 'c', evalName: 'sp__plan--c', dir: '' }], ['sp:plan', 'cv:review']);
  assert.equal(f!.ownerFired, true);
  assert.deepEqual(f!.rivalsFired, ['cv:review']);
  assert.deepEqual([f!.costUsd, f!.turns, f!.seconds], [0.07, 3, 28]);
});
