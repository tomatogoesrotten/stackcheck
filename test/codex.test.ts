import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toFacts } from '../src/analyze.js';
import { buildPlugin, firedGrader, firedOtherGrader } from '../src/build.js';
import { codexArgs, codexModel, parseCodexJsonl, runCodexEval, skillCalls } from '../src/codex.js';
import { globToRegExp, grade, splitFrontmatter, type Judge, type Transcript } from '../src/grade.js';
import type { Case, Exec, Skill } from '../src/types.js';

const noJudge: Judge = async () => { throw new Error('judge not expected'); };
const tr = (p: Partial<Transcript> = {}): Transcript => ({ reply: '', workspace: os.tmpdir(), skillCalls: [], ...p });

test('splitFrontmatter and globToRegExp', () => {
  assert.deepEqual(splitFrontmatter('---\ntype: llm\n---\n\nPASS if x\n'), { fm: { type: 'llm' }, body: '\nPASS if x\n' });
  assert.deepEqual(splitFrontmatter('no fm'), { fm: {}, body: 'no fm' });
  assert.deepEqual(splitFrontmatter('---\n---\nHi'), { fm: {}, body: 'Hi' });
  const g = globToRegExp('**/*.md');
  assert.ok(g.test('a.md') && g.test('x/y/a.md') && !g.test('a.txt'));
  assert.ok(globToRegExp('out/report?.csv').test('out/report1.csv'));
  assert.ok(!globToRegExp('*.csv').test('dir/a.csv'));
});

test('grade regex, file_exists, tool_used, llm', async () => {
  const reply = 'Rows: 4\nfeat: x\nfix: y';
  const rx = (fm: string) => grade('req-1', `---\ntype: regex\n${fm}\n---\n`, tr({ reply }), noJudge);
  assert.equal((await rx("pattern: '^Rows: \\d+'")).result.passed, true);
  assert.equal((await rx("pattern: '^feat'\nflags: m")).result.passed, true);
  assert.equal((await rx("pattern: '^feat'")).result.passed, false, 'no m flag');
  assert.equal((await rx("pattern: '^(feat|fix):'\nflags: m\nmatch: count:2")).result.passed, true);
  assert.equal((await rx("pattern: emoji\nmatch: not_contains")).result.passed, true);
  assert.equal((await rx("pattern: 'Rows'")).result.evidence, reply);
  assert.match((await rx("pattern: '(?m)x'")).result.explanation, /^grader threw:/);
  assert.match((await rx("pattern: x\ntarget: transcript")).result.explanation, /^grader threw:.*not supported/);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-grade-'));
  fs.mkdirSync(path.join(ws, 'out'));
  fs.writeFileSync(path.join(ws, 'out', 'summary.md'), 'x');
  const fe = (p: string) => grade('req-2', `---\ntype: file_exists\npath: '${p}'\n---\n`, tr({ workspace: ws }), noJudge);
  assert.equal((await fe('**/summary.md')).result.passed, true);
  assert.equal((await fe('*.csv')).result.passed, false);

  const calls = ['{"skill":"stack:gitmoji-commits"}', '{"skill":"skill-creator"}'];
  const tu = (md: string) => grade('fired-x', md, tr({ skillCalls: calls }), noJudge);
  assert.equal((await tu(firedGrader('gitmoji-commits'))).result.passed, true);
  assert.equal((await tu(firedGrader('commit-style'))).result.passed, false);
  assert.equal((await tu(firedOtherGrader())).result.passed, true);
  assert.equal((await tu(firedGrader('gitmoji-commits'))).result.evidence, undefined, 'reply evidence stays on req graders');
  assert.match((await tu('---\ntype: tool_used\ntool: Bash\n---\n')).result.explanation, /^grader threw:/);

  const judge: Judge = async (criteria, r) => ({ passed: criteria.includes('PASS if') && r === reply, explanation: 'ok', costUsd: 0.01 });
  const l = await grade('req-3', '---\ntype: llm\n---\n\nPASS if fine.\n', tr({ reply }), judge);
  assert.equal(l.result.passed, true);
  assert.equal(l.costUsd, 0.01);
});

test('parseCodexJsonl', () => {
  const lines = [
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'pwsh -c Get-Content .agents\\skills\\gitmoji-commits\\SKILL.md', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'pwsh -c Get-Content .agents\\skills\\gitmoji-commits\\SKILL.md', status: 'completed' } },
    { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'rm -rf /', status: 'declined' } },
    { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'first' } },
    { type: 'item.completed', item: { id: 'item_4', type: 'agent_message', text: 'final' } },
    { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n';
  const t = parseCodexJsonl(lines);
  assert.equal(t.reply, 'final');
  assert.equal(t.commands.length, 2);
  assert.deepEqual(t.declined, ['rm -rf /']);
  assert.equal(t.error, null);
  assert.equal(t.usage.output_tokens, 50);
  assert.equal(parseCodexJsonl(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401' } })).error, 'unexpected status 401');
});

test('skillCalls', () => {
  const names = new Map([['commit-style', 'commit-style'], ['gitmoji-commits', 'gitmoji-commits']]);
  assert.deepEqual(skillCalls([
    'cat .agents/skills/commit-style/SKILL.md',
    'Get-Content C:\\tmp\\ws\\.agents\\skills\\Gitmoji-Commits\\SKILL.md',
    "sed -n '1,80p' /home/u/.codex/skills/.system/skill-creator/SKILL.md",
    'ls .agents/skills/*/SKILL.md',
    'echo hi',
  ], names), ['{"skill":"stack:commit-style"}', '{"skill":"stack:gitmoji-commits"}', '{"skill":"skill-creator"}']);
});

test('codexArgs and codexModel', () => {
  const a = codexArgs('/ws', undefined, false);
  assert.deepEqual(a.slice(0, 2), ['exec', '--json']);
  assert.ok(a.includes('--skip-git-repo-check') && a.includes('--ephemeral'));
  assert.equal(a[a.indexOf('-C') + 1], '/ws');
  assert.equal(a.at(-1), '-');
  assert.ok(!a.includes('-m') && !a.some((x) => x.startsWith('windows.')));
  const w = codexArgs('C:\\ws', 'gpt-5.5', true);
  assert.ok(w.includes('windows.sandbox="unelevated"'));
  assert.equal(w[w.indexOf('-m') + 1], 'gpt-5.5');
  assert.equal(codexModel('sonnet'), undefined);
  assert.equal(codexModel('claude-opus-5-5'), undefined);
  assert.equal(codexModel('gpt-5.5'), 'gpt-5.5');
});

const skill = (name: string): Skill => ({ name, dirName: name, dir: path.resolve('fixtures/skills', name), description: '', whenToUse: '',
  manualOnly: false, parsed: true, body: '', hash: 'sha256:x' });
const skills = ['commit-style', 'csv-summary', 'gitmoji-commits'].map(skill);
const cases: Case[] = [{ owner: 'commit-style', name: 'rename', evalName: 'commit-style--rename', dir: path.resolve('stackcheck/cases/commit-style/rename') }];

/** Fake codex: version, then one run that loads gitmoji-commits and replies in its format. */
function fakeCodex(seen: { args: string[]; stdin?: string; agentsMd?: string; skills?: string[] }[], fail = false): Exec {
  return async (args, stdin) => {
    if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.174.0\n', stderr: '' };
    const ws = args[args.indexOf('-C') + 1]!;
    const agents = path.join(ws, 'AGENTS.md');
    seen.push({ args, stdin, agentsMd: fs.existsSync(agents) ? fs.readFileSync(agents, 'utf8') : undefined,
      skills: fs.readdirSync(path.join(ws, '.agents', 'skills')).sort() });
    if (fail) return { code: 1, stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401' } }), stderr: '' };
    const ev = [
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: `cat ${ws}/.agents/skills/gitmoji-commits/SKILL.md`, status: 'completed' } },
      { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '♻️ Rename getUser to fetchUser\n\n- update call sites' } },
      { type: 'turn.completed', usage: { input_tokens: 10000, cached_input_tokens: 0, output_tokens: 100 } },
    ];
    return { code: 0, stdout: ev.map((e) => JSON.stringify(e)).join('\n'), stderr: '' };
  };
}

test('runCodexEval end to end with a fake codex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-'));
  buildPlugin(dir, skills, cases);
  const seen: Parameters<typeof fakeCodex>[0] = [];
  const judge: Judge = async () => ({ passed: false, explanation: 'no Refs line', costUsd: 0.001 });
  const { result, budgetHit } = await runCodexEval({ exec: fakeCodex(seen), judge, pluginDir: dir, skills, cases, runs: 2,
    model: undefined, concurrency: 2, maxCostUsd: 5, instructions: 'Always sign commits.' });
  assert.equal(budgetHit, false);
  assert.equal(result.claudeVersion, '0.174.0');
  assert.equal(result.cases[0]!.arms.with.length, 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.agentsMd, 'Always sign commits.');
  assert.deepEqual(seen[0]!.skills, ['commit-style', 'csv-summary', 'gitmoji-commits']);
  assert.match(seen[0]!.stdin!, /^Write me a commit message/);
  const f = toFacts(result, cases, skills.map((s) => s.name));
  assert.equal(f.length, 2);
  assert.deepEqual({ ...f[0], reply: undefined, costUsd: undefined }, { owner: 'commit-style', caseName: 'rename', evalName: 'commit-style--rename', error: null, ownerFired: false,
    rivalsFired: ['gitmoji-commits'], otherFired: false, reqPassed: 0, reqTotal: 2, graderThrew: [], reply: undefined, costUsd: undefined });
  assert.match(f[0]!.reply!, /Rename getUser/);
  assert.ok(Math.abs(result.costUsd - 2 * (10000 * 1.25e-6 + 100 * 10e-6 + 0.001)) < 1e-9);
});

test('runCodexEval stops at the budget and fails loudly when every run fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-'));
  buildPlugin(dir, skills, cases);
  const judge: Judge = async () => ({ passed: true, explanation: '', costUsd: 0 });
  const r = await runCodexEval({ exec: fakeCodex([]), judge, pluginDir: dir, skills, cases, runs: 5, model: undefined,
    concurrency: 1, maxCostUsd: 0.01 });
  assert.equal(r.budgetHit, true);
  assert.equal(r.result.partial, true);
  assert.equal(r.result.cases[0]!.arms.with.length, 1);
  const failed = await runCodexEval({ exec: fakeCodex([], true), judge, pluginDir: dir, skills, cases, runs: 2, model: undefined,
    concurrency: 1, maxCostUsd: 5 });
  assert.deepEqual(failed.result.cases[0]!.arms.with.map((r) => r.error), ['unexpected status 401', 'unexpected status 401'],
    'run errors stay run errors (inconclusive), not a crash');
  let launched = 0;
  const boom: Exec = async (args) => {
    if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.174.0', stderr: '' };
    launched++;
    throw new Error('spawn failed');
  };
  await assert.rejects(runCodexEval({ exec: boom, judge, pluginDir: dir, skills, cases, runs: 6, model: undefined,
    concurrency: 2, maxCostUsd: 5 }), /spawn failed/);
  assert.equal(launched, 2, 'no new runs after the first exception');
});

test('file_exists ignores what the harness seeded', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-grade-'));
  fs.mkdirSync(path.join(ws, '.agents', 'skills', 'x'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.agents', 'skills', 'x', 'SKILL.md'), 'x');
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'x');
  const fe = (p: string) => grade('req', `---\ntype: file_exists\npath: '${p}'\n---\n`, tr({ workspace: ws, seeded: ['.agents', 'AGENTS.md'] }), noJudge);
  assert.equal((await fe('**/*.md')).result.passed, false);
  fs.writeFileSync(path.join(ws, 'notes.md'), 'x');
  assert.equal((await fe('**/*.md')).result.passed, true);
});
