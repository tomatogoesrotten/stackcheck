import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBeforeAfter, formatDryRun, formatTable, renderReport } from '../src/report.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { Analysis, ArmStats, RunFacts, SkillResult } from '../src/types.js';

const arm = (runs: number, triggerRate: number, fidelity: number | null): ArmStats => ({ runs, errors: 0, triggerRate, fidelity });
const sk = (p: Partial<SkillResult> & Pick<SkillResult, 'name' | 'verdict' | 'stack'>): SkillResult =>
  ({ solo: null, rivals: [], rival: null, otherFiredWhenSilent: 0, builtinTookOver: false, takesWorkFrom: [], setupErrors: [], ...p });
const a: Analysis = {
  schemaVersion: 1, claudeVersion: '2.1.337', model: 'sonnet', judgeModel: 'haiku', runs: 3, partial: false, costUsd: 1.08,
  skills: [
    sk({ name: 'commit-style', verdict: 'shadowed', solo: arm(9, 1, 0.92), stack: arm(9, 0.33, 0.41), rival: 'gitmoji-commits' }),
    sk({ name: 'gitmoji-commits', verdict: 'healthy', stack: arm(9, 1, 0.89), takesWorkFrom: ['commit-style'] }),
    sk({ name: 'changelog', verdict: 'dormant', solo: arm(9, 0.22, null), stack: arm(9, 0.22, null) }),
  ],
};

test('formatTable', () => {
  assert.equal(formatTable(a), [
    'SKILL            SOLO  STACK  FIDELITY      VERDICT   RIVAL',
    'commit-style     1.00  0.33   0.92 -> 0.41  shadowed  gitmoji-commits',
    'gitmoji-commits  -     1.00   0.89          healthy',
    'changelog        0.22  0.22   -             dormant',
    '',
    '3 skills, 1 shadowed, 1 dormant, 45 runs',
  ].join('\n'));
});

test('renderReport', () => {
  const facts: RunFacts[] = [{ owner: 'commit-style', caseName: 'c', error: null, ownerFired: false, rivalsFired: ['gitmoji-commits'],
    otherFired: false, reqPassed: 0, reqTotal: 1, graderThrew: [], reply: 'SAMPLE-REPLY' }];
  const md = renderReport(a, facts, 'stackcheck/cases');
  for (const s of [formatTable(a), 'gitmoji-commits', '```\nSAMPLE-REPLY\n```', 'may be weak', 'stackcheck/cases/changelog/', '## Limits', 'stack:<name>', 'Takes work from: commit-style'])
    assert.ok(md.includes(s), s);
  const fenced = renderReport(a, [{ ...facts[0]!, reply: '```\nfix: x\n```' }], 'stackcheck/cases');
  assert.ok(fenced.includes('````\n```\nfix: x\n```\n````'), 'reply with its own fence gets a longer one');
});

test('formatDryRun', () => {
  const owners = ['a', 'b', 'c'].map((name) => ({ name, cases: ['x', 'y', 'z'] }));
  const t = formatDryRun(owners, { ...DEFAULT_CONFIG, runs: 3, concurrency: 4 });
  assert.ok(t.includes('Stack runs: 27'));
  assert.ok(t.includes('Solo runs: up to 27'));
  assert.ok(t.includes('$2.16'));
  assert.ok(t.includes('about 3 min')); // 54 * 9 / 4 = 121.5 s
});

test('formatBeforeAfter', () => {
  const t = formatBeforeAfter([{ label: 'commit-style', before: arm(9, 0.33, 0.41), after: arm(9, 1, 0.92), note: 'verified' }]);
  assert.equal(t, 'commit-style  trigger 0.33 -> 1.00  fidelity 0.41 -> 0.92  verified');
});
