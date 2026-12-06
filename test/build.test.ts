import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { buildPlugin, firedGrader, firedOtherGrader, guardFiles, instructionsBlock, withInstructions } from '../src/build.js';
import type { Case, Skill } from '../src/types.js';

const fm = (md: string) => parse(/^---\n([\s\S]*?)\n---/.exec(md)![1]!) as { type: string; tool: string; input_match: string };
const skill = (name: string): Skill => {
  const dir = resolve('fixtures/skills', name);
  const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  return { name, dirName: name, dir, description: /description: (.*)/.exec(text)?.[1] ?? '', whenToUse: '',
    manualOnly: false, parsed: true, body: '', hash: 'sha256:x' };
};
const skills = ['commit-style', 'csv-summary', 'gitmoji-commits'].map(skill);
const cases: Case[] = ['commit-style/rename', 'csv-summary/sales'].map((p) => {
  const [owner, name] = p.split('/') as [string, string];
  return { owner, name, evalName: `${owner}--${name}`, dir: resolve('stackcheck/cases', owner, name) };
});
const tmp = () => mkdtempSync(join(tmpdir(), 'sc-build-'));

test('fired grader matches the spike pattern', () => {
  const g = fm(firedGrader('commit-style'));
  assert.equal(g.type, 'tool_used');
  assert.equal(g.tool, 'Skill');
  const spike = JSON.parse(readFileSync('fixtures/results/spike-full.json', 'utf8'));
  const want = spike.cases[0].graders.find((x: { name: string }) => x.name === 'fired-commit-style').config.input_match;
  assert.equal(g.input_match, want);
  const re = new RegExp(g.input_match);
  assert.ok(re.test('{"skill":"stack:commit-style"}'));
  assert.ok(re.test('{"skill": "commit-style"}'));
  assert.ok(!re.test('{"skill":"stack:gitmoji-commits"}'));
});

test('skill name is regex-escaped', () => {
  const re = new RegExp(fm(firedGrader('a.b')).input_match);
  assert.ok(re.test('"skill":"a.b"'));
  assert.ok(!re.test('"skill":"axb"'));
});

test('fired-other', () => {
  const re = new RegExp(fm(firedOtherGrader()).input_match);
  assert.ok(re.test('{"skill":"dataviz"}'));
  assert.ok(!re.test('{"skill":"stack:x"}'));
});

test('buildPlugin layout', () => {
  const dir = tmp();
  buildPlugin(dir, skills, cases);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.claude-plugin/plugin.json'), 'utf8')),
    { name: 'stack', version: '0.0.0', description: 'Stackcheck build' });
  for (const s of skills) assert.ok(existsSync(join(dir, 'skills', s.name, 'SKILL.md')));
  for (const c of cases) {
    const e = join(dir, 'evals', c.evalName);
    assert.ok(existsSync(join(e, 'prompt.md')));
    const g = readdirSync(join(e, 'graders')).sort();
    assert.ok(g.includes('req-1.md'));
    for (const s of skills) assert.ok(g.includes(`fired-${s.name}.md`));
    assert.ok(g.includes('fired-other.md'));
  }
  assert.ok(!existsSync(join(dir, 'hooks')));
});

test('buildPlugin descriptions keep body byte-identical', () => {
  const dir = tmp();
  const desc = 'New: description with "quotes" and a very long tail ' + 'x'.repeat(200);
  buildPlugin(dir, skills, cases, { descriptions: { 'commit-style': desc } });
  const orig = readFileSync(skills[0]!.dir + '/SKILL.md', 'utf8');
  const out = readFileSync(join(dir, 'skills/commit-style/SKILL.md'), 'utf8');
  const split = (t: string) => /^---\r?\n[\s\S]*?\r?\n---([\s\S]*)$/.exec(t)![1];
  assert.equal(split(out), split(orig));
  const data = parse(/^---\n([\s\S]*?)\n---/.exec(out)![1]!);
  assert.equal(data.description, desc);
  assert.equal(data.name, 'commit-style');
  assert.equal(readFileSync(join(dir, 'skills/csv-summary/SKILL.md'), 'utf8'), readFileSync(skills[1]!.dir + '/SKILL.md', 'utf8'));
});

test('guardFiles commands', () => {
  assert.match(guardFiles({}, 'plugin')[0]!.content, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/guard\.mjs/);
  assert.match(guardFiles({}, 'project')[0]!.content, /\$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\/guard\.mjs/);
});

test('guard.mjs denies pinned skill only', () => {
  const dir = tmp();
  buildPlugin(dir, skills, cases, { pins: { 'gitmoji-commits': 'Use commit-style instead.' } });
  assert.ok(existsSync(join(dir, 'hooks/hooks.json')));
  const run = (skill: string) => spawnSync('node', [join(dir, 'hooks/guard.mjs')],
    { input: JSON.stringify({ tool_input: { skill } }), encoding: 'utf8' });
  const hit = run('stack:gitmoji-commits');
  assert.equal(hit.status, 0);
  const out = JSON.parse(hit.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, 'Use commit-style instead.');
  assert.equal(run('gitmoji-commits').stdout.includes('deny'), true);
  const miss = run('stack:commit-style');
  assert.equal(miss.status, 0);
  assert.equal(miss.stdout, '');
});

test('withInstructions adds append_system_prompt and keeps the body', () => {
  const block = instructionsBlock('CLAUDE.md', 'Use tabs.\n');
  assert.equal(block, 'Contents of CLAUDE.md (project instructions, checked into the codebase):\n\nUse tabs.');
  const md = '---\nmax_turns: 10\n---\n\nWrite a commit message.\n';
  const out = withInstructions(md, block);
  assert.ok(out.endsWith('\n\nWrite a commit message.\n'));
  assert.deepEqual(parse(/^---\n([\s\S]*?)\n---/.exec(out)![1]!), { max_turns: 10, append_system_prompt: block });
  const both = withInstructions('---\nappend_system_prompt: Be brief.\n---\nHi\n', 'X');
  assert.equal(parse(/^---\n([\s\S]*?)\n---/.exec(both)![1]!).append_system_prompt, 'Be brief.\n\nX');
  const none = withInstructions('Hi\n', 'X');
  assert.equal(none, '---\nappend_system_prompt: X\n---\n\nHi\n');
  assert.ok(withInstructions('---\n---\nHi\n', 'X').startsWith('---\nappend_system_prompt: X\n---'));
});

test('buildPlugin instructions go into every case prompt', () => {
  const dir = tmp();
  buildPlugin(dir, skills, cases, { instructions: 'Contents of CLAUDE.md: rules' });
  for (const c of cases) {
    const p = readFileSync(join(dir, 'evals', c.evalName, 'prompt.md'), 'utf8');
    assert.match(p, /append_system_prompt: "?Contents of CLAUDE.md: rules/);
  }
  assert.ok(!readFileSync(join(cases[0]!.dir, 'prompt.md'), 'utf8').includes('append_system_prompt'), 'source case untouched');
});

test('plugin skills: fired grader keeps the plugin prefix optional, fired-other skips loaded plugins', () => {
  const re = new RegExp(fm(firedGrader('superpowers:brainstorming')).input_match);
  assert.ok(re.test('{"skill":"superpowers:brainstorming"}'));
  assert.ok(re.test('{"skill":"brainstorming"}'));
  assert.ok(!re.test('{"skill":"caveman:brainstorming"}'));
  const other = new RegExp(fm(firedOtherGrader(['superpowers'])).input_match);
  assert.ok(other.test('{"skill":"dataviz"}'));
  assert.ok(!other.test('{"skill":"superpowers:x"}'));
  assert.ok(!other.test('{"skill":"stack:x"}'));
  assert.equal(fm(firedOtherGrader()).input_match, String.raw`"skill"\s*:\s*"(?!stack:)[^"]+"`, 'folder mode unchanged');
});

test('buildPlugin with plugins: vendor copies, plugins list per case, graders for plugin skills', () => {
  const dir = tmp();
  const pdir = tmp();
  const plugin = { id: 'pp@mk', name: 'pp', marketplace: 'mk', version: '1', dir: pdir, enabled: true,
    skills: [{ ...skill('csv-summary'), name: 'pp:csv-summary', plugin: 'pp' }], commands: [], agents: [], hooks: [] };
  buildPlugin(dir, [skill('commit-style')], cases, { plugins: [plugin], instructions: 'X' });
  assert.ok(existsSync(join(dir, 'vendor', 'pp')));
  const e = join(dir, 'evals', cases[0]!.evalName);
  const head = parse(/^---\n([\s\S]*?)\n---/.exec(readFileSync(join(e, 'prompt.md'), 'utf8'))![1]!);
  assert.deepEqual(head.plugins, ['../..', '../../vendor/pp']);
  assert.equal(head.append_system_prompt, 'X');
  const g = readdirSync(join(e, 'graders'));
  assert.ok(g.includes('fired-pp__csv-summary.md') && g.includes('fired-commit-style.md'));
  assert.ok(!existsSync(join(dir, 'skills', 'csv-summary')), 'plugin skills are not copied into skills/');
});

test('with plugins loaded, a folder skill grader only takes stack:, so a same-named plugin skill is not counted', () => {
  const strict = new RegExp(fm(firedGrader('review', true)).input_match);
  assert.ok(strict.test('{"skill":"stack:review"}') && strict.test('{"skill":"review"}'));
  assert.ok(!strict.test('{"skill":"cv:review"}'));
  assert.ok(new RegExp(fm(firedGrader('review')).input_match).test('{"skill":"cv:review"}'), 'folder mode unchanged');
});

test('guard.mjs: bare call to a pinned plugin skill is denied; a pin on x does not deny other:x', () => {
  const dir = tmp();
  buildPlugin(dir, skills, cases, { pins: { 'sp:brainstorming': 'no', 'foo': 'no foo' } });
  const run = (skill: string) => spawnSync('node', [join(dir, 'hooks/guard.mjs')], { input: JSON.stringify({ tool_input: { skill } }), encoding: 'utf8' }).stdout;
  assert.match(run('brainstorming'), /deny/);
  assert.match(run('sp:brainstorming'), /deny/);
  assert.match(run('stack:foo'), /no foo/);
  assert.match(run('foo'), /no foo/);
  assert.equal(run('cv:foo'), '');
  assert.equal(run('cv:brainstorming'), '');
});
