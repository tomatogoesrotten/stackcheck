import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setDescription, singleHunkPatch, fixPrompt, FIX_SCHEMA } from '../src/fix.js';
import type { Skill } from '../src/types.js';

test('setDescription changes only the description line', () => {
  for (const n of ['commit-style', 'csv-summary', 'gitmoji-commits']) {
    const src = fs.readFileSync(`fixtures/skills/${n}/SKILL.md`, 'utf8');
    const out = setDescription(src, 'Brand new: use it, when needed.');
    const a = src.split('\n'), b = out.split('\n');
    assert.equal(a.length, b.length);
    const diff = a.map((l, i) => i).filter((i) => a[i] !== b[i]);
    assert.equal(diff.length, 1);
    assert.match(a[diff[0]!]!, /^description:/);
    assert.match(b[diff[0]!]!, /^description: /);
    assert.ok(out.endsWith(src.slice(src.indexOf('\n---', 4))));
  }
});

test('singleHunkPatch header and counts', () => {
  const before = 'a\nb\nc\nd\ne\nf\ng\nh\n';
  const after = 'a\nb\nc\nD\ne\nf\ng\nh\n';
  const p = singleHunkPatch('x/y.md', before, after);
  assert.equal(p, '--- a/x/y.md\n+++ b/x/y.md\n@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n');
  assert.equal(singleHunkPatch('f', before, before), '');
});

test('singleHunkPatch applies with git apply --check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-patch-'));
  const env = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
  git('init', '-q');
  const src = fs.readFileSync('fixtures/skills/commit-style/SKILL.md', 'utf8');
  const rel = 'skills/commit-style/SKILL.md';
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), src);
  const patch = singleHunkPatch(rel, src, setDescription(src, 'Changed description.'));
  fs.writeFileSync(path.join(dir, 'p.patch'), patch);
  git('apply', '--check', 'p.patch');
  // first-line and last-line edits, too
  for (const after of ['X\n' + src, src + 'tail\n']) {
    fs.writeFileSync(path.join(dir, 'q.patch'), singleHunkPatch(rel, src, after));
    git('apply', '--check', 'q.patch');
  }
});

test('fix prompt and schema', () => {
  const o = { name: 'owner' } as Skill, r = { name: 'rival' } as Skill;
  const p = fixPrompt(o, r, 'OWNER-MD', 'RIVAL-MD');
  assert.match(p, /OWNER-MD/);
  assert.match(p, /RIVAL-MD/);
  assert.match(p, /use the owner skill/);
  assert.deepEqual(FIX_SCHEMA.required, ['ownerDescription', 'rivalDescription', 'denyReason']);
});

// --- verify and apply ---
import { applyFix, isVerified, verifyFix } from '../src/fix.js';
import { scan } from '../src/scan.js';
import { loadCases } from '../src/cases.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { Analysis, ArmStats, EvalResult, Exec, FixDraft } from '../src/types.js';

const st = (triggerRate: number, fidelity: number | null = 1, runs = 9): ArmStats => ({ runs, errors: 0, triggerRate, fidelity });
const T = DEFAULT_CONFIG.thresholds;

test('isVerified', () => {
  assert.equal(isVerified('description', st(1), st(1), st(1), st(0.89), T), true);
  assert.equal(isVerified('description', st(1), st(0.56), st(1), st(1), T), false, 'owner still shadowed');
  assert.equal(isVerified('description', st(1), st(1), st(1), st(0.67), T), false, 'rival lost 0.33');
  assert.equal(isVerified('description', st(1), st(1), null, null, T), true, 'rival without cases is not checked');
  assert.equal(isVerified('hook', st(1), st(1, 0.9), null, null, T), true);
  assert.equal(isVerified('hook', st(1), st(1, 0.5), null, null, T), false, 'degraded');
});

const sr = scan('fixtures/skills');
const cases = ['commit-style', 'gitmoji-commits'].flatMap((n) => loadCases('stackcheck/cases', n));
const draft = (): FixDraft => ({ owner: 'commit-style', rival: 'gitmoji-commits', ownerDescription: 'Owner desc.', rivalDescription: 'Rival desc.',
  denyReason: 'For commit messages use the commit-style skill.', verified: null,
  hashes: Object.fromEntries(sr.skills.map((s) => [s.name, s.hash])) });
const prev: Analysis = { schemaVersion: 1, claudeVersion: 'x', model: 'sonnet', judgeModel: 'haiku', runs: 3, partial: false, costUsd: 0,
  skills: [
    { name: 'commit-style', verdict: 'shadowed', solo: st(1), stack: st(0.33, 0.4), rivals: [], rival: 'gitmoji-commits', otherFiredWhenSilent: 0, builtinTookOver: false, takesWorkFrom: [], setupErrors: [] },
    { name: 'gitmoji-commits', verdict: 'healthy', solo: null, stack: st(1), rivals: [], rival: null, otherFiredWhenSilent: 0, builtinTookOver: false, takesWorkFrom: ['commit-style'], setupErrors: [] },
  ] };

/** Fake runner: the owner fires in a plugin whose basename is in `ownerWins`, otherwise the rival takes over. */
function fakeExec(ownerWins: string[]) {
  const labels: string[] = [];
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = args[2]!;
    labels.push(path.basename(dir));
    const result: EvalResult = { schemaVersion: 1, claudeVersion: 'x', costUsd: 0.5, partial: false,
      cases: fs.readdirSync(path.join(dir, 'evals')).map((name) => {
        const owner = name.split('--')[0]!;
        const fired = owner === 'commit-style' && !ownerWins.includes(path.basename(dir)) ? 'gitmoji-commits' : owner;
        const run = { error: null, costUsd: 0.1, skippedPaidGraders: false, graders: [
          { name: `fired-${fired}`, passed: true, explanation: '' }, { name: 'req-1', passed: fired === owner, explanation: '' }] };
        return { name, promptMarkdown: '', arms: { with: [run, run, run] } };
      }) };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { exec, labels };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-fix-'));
const cfg = { ...DEFAULT_CONFIG, maxCostUsd: 5 };

test('verifyFix: a working description fix stops before the hook', async () => {
  const { exec, labels } = fakeExec(['verify-desc']);
  const d = tmp();
  const v = await verifyFix(exec, draft(), prev, cfg, sr.skills, cases, path.join(d, 'out'), path.join(d, 'build'));
  assert.equal(v.verified, 'description');
  assert.deepEqual(labels, ['verify-desc']);
  const md = fs.readFileSync(path.join(d, 'build', 'verify-desc', 'skills', 'commit-style', 'SKILL.md'), 'utf8');
  assert.ok(md.includes('description: Owner desc.'), 'build copy patched');
  assert.ok(v.text.includes('0.33 -> 1.00'));
});

test('verifyFix: falls back to the guard hook', async () => {
  const { exec, labels } = fakeExec(['verify-hook']);
  const d = tmp();
  const v = await verifyFix(exec, draft(), prev, cfg, sr.skills, cases, path.join(d, 'out'), path.join(d, 'build'));
  assert.equal(v.verified, 'hook');
  assert.deepEqual(labels, ['verify-desc', 'verify-hook']);
  assert.ok(fs.existsSync(path.join(d, 'build', 'verify-hook', 'hooks', 'guard.json')));
});

test('applyFix: hook merges pins without duplicating settings; refuses on hash change; description edits skills', () => {
  const proj = tmp();
  fs.cpSync('fixtures/skills', path.join(proj, 'skills'), { recursive: true });
  const skills = scan(path.join(proj, 'skills')).skills;
  const dr = { ...draft(), hashes: Object.fromEntries(skills.map((s) => [s.name, s.hash])) };
  assert.throws(() => applyFix(dr, skills, proj), /No verified fix/);
  const settings = path.join(proj, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ model: 'opus' }));
  fs.mkdirSync(path.join(proj, '.claude', 'hooks'));
  fs.writeFileSync(path.join(proj, '.claude', 'hooks', 'guard.json'), JSON.stringify({ other: 'keep me' }));
  applyFix({ ...dr, verified: 'hook' }, skills, proj);
  applyFix({ ...dr, verified: 'hook' }, skills, proj);
  const s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(s.model, 'opus');
  assert.equal(s.hooks.PreToolUse.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'hooks', 'guard.json'), 'utf8'))).sort(), ['gitmoji-commits', 'other']);
  applyFix({ ...dr, verified: 'description' }, skills, proj);
  assert.ok(fs.readFileSync(path.join(proj, 'skills', 'commit-style', 'SKILL.md'), 'utf8').includes('description: Owner desc.'));
  assert.throws(() => applyFix({ ...dr, verified: 'description' }, scan(path.join(proj, 'skills')).skills, proj), /changed since/);
});

test('setDescription keeps CRLF files CRLF', () => {
  const crlf = fs.readFileSync('fixtures/skills/csv-summary/SKILL.md', 'utf8').replace(/\n/g, '\r\n');
  const out = setDescription(crlf, 'New one.');
  assert.ok(out.includes('description: New one.\r\n'));
  assert.equal(out.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF');
});

test('applyFix refuses foreign hook files and bad settings before writing anything', () => {
  const proj = tmp();
  fs.cpSync('fixtures/skills', path.join(proj, 'skills'), { recursive: true });
  const skills = scan(path.join(proj, 'skills')).skills;
  const dr: FixDraft = { ...draft(), verified: 'hook', hashes: Object.fromEntries(skills.map((s) => [s.name, s.hash])) };
  const hooks = path.join(proj, '.claude', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), '{ // comment\n}');
  assert.throws(() => applyFix(dr, skills, proj), /not plain JSON/);
  assert.equal(fs.existsSync(path.join(hooks, 'guard.mjs')), false, 'nothing written');
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(hooks, 'guard.mjs'), '// mine');
  assert.throws(() => applyFix(dr, skills, proj), /not written by stackcheck/);
  assert.equal(fs.readFileSync(path.join(hooks, 'guard.mjs'), 'utf8'), '// mine');
});

test('verifyFix needs the rival baseline when the rival has cases', async () => {
  const { exec, labels } = fakeExec([]);
  const d = tmp();
  const noRival = { ...prev, skills: prev.skills.slice(0, 1) };
  await assert.rejects(verifyFix(exec, draft(), noRival, cfg, sr.skills, cases, path.join(d, 'out'), path.join(d, 'build')), /no stack numbers for gitmoji-commits/);
  assert.equal(labels.length, 0, 'no eval spent');
});
