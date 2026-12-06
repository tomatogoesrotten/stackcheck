import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLock, checkLock, readSources } from '../src/lock.js';
import type { Analysis, ArmStats, Skill } from '../src/types.js';

const st: ArmStats = { runs: 3, errors: 0, triggerRate: 1, fidelity: 1 };
const skill = (name: string, hash: string, manualOnly = false): Skill =>
  ({ name, dirName: name, dir: '/x', description: '', whenToUse: '', manualOnly, parsed: true, body: '', hash });
const analysis: Analysis = {
  schemaVersion: 1, claudeVersion: '2.1.300', model: 'sonnet', judgeModel: 'haiku', runs: 3, partial: false, costUsd: 0,
  skills: [{ name: 'a', verdict: 'shadowed', solo: st, stack: st, rivals: [], rival: 'b', otherFiredWhenSilent: 0, builtinTookOver: false, takesWorkFrom: [], setupErrors: [] }],
};
const skills = [skill('a', 'sha256:1'), skill('m', 'sha256:2', true)];
const lock = () => buildLock(analysis, skills, { a: 'org/repo' }, new Date('2026-01-02T03:04:05Z'));

test('buildLock', () => {
  const l = lock();
  assert.equal(l.testedAt, '2026-01-02T03:04:05.000Z');
  assert.deepEqual(l.skills.a, { hash: 'sha256:1', source: 'org/repo', verdict: 'shadowed', rival: 'b' });
  assert.deepEqual(l.skills.m, { hash: 'sha256:2', verdict: 'manual-only' });
});

test('checkLock current', () => assert.deepEqual(checkLock(lock(), skills, '2.1.300'), []));

test('checkLock reasons', () => {
  const r = checkLock(lock(), [skill('a', 'sha256:9'), skill('n', 'sha256:3')], '2.1.337');
  assert.deepEqual(r, ['a changed', 'new skill: n', 'removed skill: m', 'Claude Code 2.1.300 -> 2.1.337']);
});

test('readSources', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-lock-'));
  assert.deepEqual(readSources(d), {});
  fs.writeFileSync(path.join(d, 'skills-lock.json'), JSON.stringify({ skills: { x: { source: 'o/r' }, y: {} } }));
  assert.deepEqual(readSources(d), { x: 'o/r' });
  fs.writeFileSync(path.join(d, 'skills-lock.json'), 'not json');
  assert.deepEqual(readSources(d), {});
});

test('lock records harness and instructions', () => {
  const ins = { path: 'CLAUDE.md', hash: 'sha256:i' };
  const l = buildLock({ ...analysis, harness: 'codex' }, skills, {}, new Date(), ins);
  assert.equal(l.harness, 'codex');
  assert.deepEqual(l.instructions, ins);
  assert.equal(lock().harness, undefined);
  assert.deepEqual(checkLock(l, skills, '2.1.300', ins), []);
  assert.deepEqual(checkLock(l, skills, '0.9.0', { ...ins, hash: 'sha256:j' }), ['Codex 2.1.300 -> 0.9.0', 'CLAUDE.md changed']);
  assert.deepEqual(checkLock(l, skills, '2.1.300'), ['instructions removed: CLAUDE.md']);
  assert.deepEqual(checkLock(lock(), skills, '2.1.300', ins), ['instructions added: CLAUDE.md']);
});

test('lock records plugin versions and untested skills; check reports plugin changes', () => {
  const l = buildLock(analysis, [...skills, skill('p:x', 'sha256:3')], {}, new Date(), undefined, { 'p@mk': '1.0.0', 'q@mk': '2' });
  assert.deepEqual(l.plugins, { 'p@mk': '1.0.0', 'q@mk': '2' });
  assert.equal(l.skills['p:x']!.verdict, 'untested');
  const now = { 'p@mk': '1.1.0', 'r@mk': '1' };
  assert.deepEqual(checkLock(l, [...skills, skill('p:x', 'sha256:3')], '2.1.300', undefined, now),
    ['plugin p@mk 1.0.0 -> 1.1.0', 'plugin added: r@mk', 'plugin removed: q@mk']);
});
