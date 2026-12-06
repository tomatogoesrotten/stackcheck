import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { discover } from '../src/stack.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { EvalResult, Exec, RunFacts } from '../src/types.js';
import {
  HANDOFFS_ROOT, WORKFLOW_FILE, applyExport, exportPlan, forkSkill, guideMd, handoffStats, loadHandoffs, pairs, readWorkflow,
  resolveWorkflow, testWorkflow, validateHandoffs, workflowStack, writeWorkflow, type HandoffCase, type Workflow,
} from '../src/workflow.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-wf-'));
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const skill = (dir: string, name: string, desc = `Does ${name}. More text.`) => write(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\nbody\n`);

/** Config folder with plugin sp (official marketplace) and plugin cv (its own marketplace), and a personal skill. */
function world() {
  const home = tmp(), cwd = tmp();
  const sp = path.join(home, 'cache', 'sp'), cv = path.join(home, 'cache', 'cv');
  write(path.join(sp, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sp' }));
  skill(path.join(sp, 'skills'), 'plan');
  skill(path.join(sp, 'skills'), 'tdd');
  write(path.join(cv, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'cv', hooks: { SessionStart: [{ hooks: [] }] } }));
  skill(path.join(cv, 'skills'), 'terse');
  write(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'sp@claude-plugins-official': [{ scope: 'user', installPath: sp, version: '7.0.0' }],
    'cv@cvm': [{ scope: 'user', installPath: cv, version: '1.0.0' }],
  } }));
  write(path.join(home, 'plugins', 'known_marketplaces.json'), JSON.stringify({ cvm: { source: { source: 'github', repo: 'org/cv' } } }));
  write(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sp@claude-plugins-official': true, 'cv@cvm': true } }));
  skill(path.join(home, 'skills'), 'review');
  const w: Workflow = { name: 'swe', description: 'Software engineer: plan, test first, review.', plugins: ['sp@claude-plugins-official'],
    skills: ['review'], steps: ['sp:plan', 'sp:tdd', 'review'] };
  writeWorkflow(w, cwd);
  return { home, cwd, w };
}

test('readWorkflow validates the file', () => {
  const { cwd, w } = world();
  assert.deepEqual(readWorkflow(cwd), w);
  write(path.join(cwd, WORKFLOW_FILE), JSON.stringify({ ...w, name: 'Bad Name', steps: 'x' }));
  assert.throws(() => readWorkflow(cwd), /name must be kebab-case; steps must be a list/);
  assert.throws(() => readWorkflow(tmp()), /No stackcheck\/workflow\.json/);
});

test('resolveWorkflow: plugins, own skills, guide skill, problems', () => {
  const { home, cwd, w } = world();
  const r = resolveWorkflow(w, discover(cwd, home), cwd);
  assert.deepEqual(r.plugins.map((p) => p.name), ['sp']);
  assert.deepEqual(r.own.map((s) => s.name), ['review', 'swe-workflow']);
  assert.deepEqual(r.problems, []);
  const guide = fs.readFileSync(path.join(r.own[1]!.dir, 'SKILL.md'), 'utf8');
  assert.match(guide, /1\. `sp:plan`: Does plan\.\n2\. `sp:tdd`: Does tdd\.\n3\. `review`: Does review\./);
  const bad = resolveWorkflow({ ...w, plugins: ['nope'], skills: ['ghost'], steps: ['sp:plan'] }, discover(cwd, home), cwd);
  assert.deepEqual(bad.problems, ['plugin nope is not installed', 'skill ghost is not in stackcheck/skills, .claude/skills or your personal skills',
    'step sp:plan is not a skill of the workflow\'s plugins or skills']);
});

test('guideMd frontmatter parses and names the guide', () => {
  const fm = parse(/^---\n([\s\S]*?)\n---/.exec(guideMd({ name: 'x', description: 'Has: a colon', plugins: [], skills: [], steps: [] }, []))![1]!);
  assert.equal(fm.name, 'x-workflow');
  assert.match(fm.description, /^Has: a colon\. Use at the start/);
});

test('workflowStack: team vs mine', () => {
  const { home, cwd } = world();
  const team = workflowStack(cwd, false, home);
  assert.deepEqual(team.plugins.map((p) => p.name), ['sp']);
  assert.ok(team.skills.some((s) => s.name === 'swe-workflow'));
  const mine = workflowStack(cwd, true, home);
  assert.deepEqual(mine.plugins.map((p) => p.name).sort(), ['cv', 'sp']);
  assert.equal(mine.skills.filter((s) => s.name === 'review').length, 1);
});

test('forkSkill copies the plugin skill, renames it, swaps the step and pins the original', () => {
  const { home, cwd, w } = world();
  const tdd = discover(cwd, home).plugins.find((p) => p.name === 'sp')!.skills.find((s) => s.name === 'sp:tdd')!;
  const f = forkSkill(w, tdd, 'tdd-strict', cwd);
  assert.deepEqual(f.steps, ['sp:plan', 'tdd-strict', 'review']);
  assert.deepEqual(f.forks, { 'tdd-strict': 'sp:tdd' });
  assert.match(fs.readFileSync(path.join(cwd, 'stackcheck', 'skills', 'tdd-strict', 'SKILL.md'), 'utf8'), /name: tdd-strict/);
  const r = resolveWorkflow(f, discover(cwd, home), cwd);
  assert.deepEqual(r.problems, []);
  assert.match(r.pins['sp:tdd']!, /Load the tdd-strict skill instead/);
  assert.throws(() => forkSkill(w, tdd, 'tdd-strict', cwd), /already exists/);
});

test('exportPlan: plugins on, non-official marketplace declared, guard hook for forks, own skills copied', () => {
  const { home, cwd, w } = world();
  write(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] }, enabledPlugins: { 'x@y': false } }));
  const tdd = discover(cwd, home).plugins[1]!.skills.find((s) => s.name === 'sp:tdd')!;
  const f = { ...forkSkill(w, tdd, 'tdd-strict', cwd), plugins: ['sp@claude-plugins-official', 'cv@cvm'] };
  const r = resolveWorkflow(f, discover(cwd, home), cwd);
  const plan = exportPlan(f, r, cwd, home);
  const settings = JSON.parse(plan.writes.find((x) => x.file.endsWith('settings.json'))!.content);
  assert.deepEqual(settings.permissions, { allow: ['Read'] }, 'other settings kept');
  assert.deepEqual(settings.enabledPlugins, { 'x@y': false, 'sp@claude-plugins-official': true, 'cv@cvm': true });
  assert.deepEqual(settings.extraKnownMarketplaces, { cvm: { source: { source: 'github', repo: 'org/cv' } } });
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Skill');
  assert.deepEqual(plan.copies.map((c) => path.basename(c.to)).sort(), ['review', 'swe-workflow', 'tdd-strict']);
  applyExport(plan);
  assert.ok(fs.existsSync(path.join(cwd, '.claude', 'skills', 'swe-workflow', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(cwd, '.claude', 'hooks', 'guard.mjs')));
  const again = JSON.parse(exportPlan(f, resolveWorkflow(f, discover(cwd, home), cwd), cwd, home).writes.find((x) => x.file.endsWith('settings.json'))!.content);
  assert.equal(again.hooks.PreToolUse.length, 1, 'exporting twice adds the hook once');
});

test('validateHandoffs and loadHandoffs', () => {
  assert.deepEqual(validateHandoffs({ cases: [{ slug: 'a', prompt: 'use tdd here' }, { slug: 'a', prompt: 'x' }] }, 'sp:tdd', 'review', 3),
    ['expected 3 cases, got 2', 'case "a" names tdd', 'duplicate slug "a"']);
  const { cwd, w } = world();
  const root = path.join(cwd, HANDOFFS_ROOT);
  write(path.join(root, 'sp__plan--sp__tdd', 'one', 'prompt.md'), 'hi');
  write(path.join(root, 'sp__plan--sp__tdd', 'one', 'graders', 'order.md'), '---\ntype: tool_order\n---\n');
  const hc = loadHandoffs(w, root);
  assert.deepEqual(hc.map((c) => [c.owner, c.next, c.name, c.evalName]), [['sp:plan', 'sp:tdd', 'one', 'sp__plan--sp__tdd--one']]);
});

const fact = (o: Partial<RunFacts>): RunFacts => ({ owner: 'a', caseName: 'c', error: null, ownerFired: true, rivalsFired: ['b'], otherFired: false,
  reqPassed: 1, reqTotal: 1, graderThrew: [], evalName: 'a--b--c', ...o });
const hcase: HandoffCase = { owner: 'a', next: 'b', name: 'c', evalName: 'a--b--c', dir: '' };

test('handoffStats verdicts', () => {
  const v = (fs_: RunFacts[]) => handoffStats(fs_, [hcase])[0]!.verdict;
  assert.equal(v([fact({}), fact({}), fact({})]), 'hands-off');
  assert.equal(v([fact({ rivalsFired: [], reqPassed: 0 }), fact({ rivalsFired: [], reqPassed: 0 }), fact({})]), 'stops-after-first');
  assert.equal(v([fact({ ownerFired: false, reqPassed: 0 }), fact({ ownerFired: false, reqPassed: 0 }), fact({ ownerFired: false, reqPassed: 0 })]), 'skips-first');
  assert.equal(v(Array(3).fill(fact({ ownerFired: false, rivalsFired: [], reqPassed: 0 }))), 'neither');
  assert.equal(v(Array(3).fill(fact({ reqPassed: 0 }))), 'out-of-order');
  assert.equal(v([fact({}), fact({})]), 'inconclusive');
  assert.equal(v([fact({}), fact({}), fact({ error: 'x' })]), 'inconclusive', 'two clean runs');
  assert.equal(v([fact({}), fact({}), fact({}), fact({ error: 'x' })]), 'hands-off', 'one failed run does not void three clean ones');
  // same first step and case name in two pairs: each pair counts only its own runs
  const other: HandoffCase = { owner: 'a', next: 'z', name: 'c', evalName: 'a--z--c', dir: '' };
  const mixed = handoffStats([fact({}), fact({}), fact({}), ...Array(3).fill(fact({ evalName: 'a--z--c', rivalsFired: [], reqPassed: 0 }))], [hcase, other]);
  assert.deepEqual(mixed.map((s) => [s.to, s.runs, s.verdict]), [['b', 3, 'hands-off'], ['z', 3, 'stops-after-first']]);
});

test('testWorkflow: team arm, then mine with the remaining budget; hand-off from the order grader', async () => {
  const { home, cwd, w } = world();
  const root = path.join(cwd, HANDOFFS_ROOT);
  for (const n of ['one', 'two', 'three']) {
    write(path.join(root, 'sp__plan--sp__tdd', n, 'prompt.md'), '---\nmax_turns: 20\n---\nhi\n');
    write(path.join(root, 'sp__plan--sp__tdd', n, 'graders', 'order.md'), '---\ntype: tool_order\n---\n');
  }
  const cases = loadHandoffs(w, root);
  const budgets: string[] = [];
  const exec: Exec = async (args) => {
    if (args[1] === 'validate') return { code: 0, stdout: '', stderr: '' };
    const dir = args[2]!;
    budgets.push(args[args.indexOf('--max-cost-usd') + 1]!);
    const mine = fs.existsSync(path.join(dir, 'vendor', 'cv'));
    const result: EvalResult = { schemaVersion: 1, claudeVersion: '2.1.337', costUsd: 0.5, partial: false, cases: fs.readdirSync(path.join(dir, 'evals')).map((name) => ({
      name, promptMarkdown: '', arms: { with: [{ error: null, costUsd: 0.1, skippedPaidGraders: false, graders: [
        { name: 'fired-sp__plan', passed: true, explanation: '' }, { name: 'fired-sp__tdd', passed: !mine, explanation: '' },
        { name: 'order', passed: !mine, explanation: '' }] }] } })) };
    fs.writeFileSync(args[args.indexOf('--json') + 1]!, JSON.stringify(result));
    return { code: 0, stdout: '', stderr: '' };
  };
  const d = tmp();
  const r = await testWorkflow(exec, { ...DEFAULT_CONFIG, runs: 1, maxCostUsd: 2 }, workflowStack(cwd, false, home), cases,
    path.join(d, 'out'), path.join(d, 'build'), workflowStack(cwd, true, home));
  assert.deepEqual(budgets, ['2.00', '1.50']);
  assert.equal(r.team[0]!.verdict, 'hands-off');
  assert.equal(r.mine![0]!.verdict, 'stops-after-first');
  assert.equal(r.costUsd, 1);
  const order = fs.readFileSync(path.join(d, 'build', 'team', 'evals', 'sp__plan--sp__tdd--one', 'prompt.md'), 'utf8');
  assert.match(order, /plugins:\n {2}- \.\.\/\.\.\n {2}- \.\.\/\.\.\/vendor\/sp/);
});

test('review cases: fork names, fork consistency, repeated pairs, forks validation', () => {
  const { home, cwd, w } = world();
  const sp = discover(cwd, home).plugins.find((p) => p.name === 'sp')!;
  const tdd = sp.skills.find((s) => s.name === 'sp:tdd')!;
  assert.throws(() => forkSkill(w, tdd, 'tdd', cwd), /would block a skill called tdd/);
  const f = forkSkill(w, tdd, 'swe-tdd', cwd);
  assert.throws(() => forkSkill(f, tdd, 'other', cwd), /already forked as swe-tdd/);
  const back = resolveWorkflow({ ...f, steps: ['sp:plan', 'sp:tdd'] }, discover(cwd, home), cwd);
  assert.ok(back.problems.some((p) => /step sp:tdd is replaced by the fork swe-tdd/.test(p)));
  const twice = resolveWorkflow({ ...f, skills: [...f.skills, 'x'], forks: { ...f.forks, x: 'sp:tdd' } }, discover(cwd, home), cwd);
  assert.ok(twice.problems.some((p) => /forked more than once/.test(p)));
  assert.ok(resolveWorkflow({ ...w, skills: ['swe-workflow'] }, discover(cwd, home), cwd).problems.some((p) => /generated guide skill/.test(p)));
  assert.deepEqual(pairs({ ...w, steps: ['a', 'b', 'a', 'b', 'b'] }), [['a', 'b'], ['b', 'a']]);
  write(path.join(cwd, WORKFLOW_FILE), JSON.stringify({ ...w, forks: null }));
  assert.throws(() => readWorkflow(cwd), /forks must map skill to skill/);
});

test('export: refuses to replace a different project skill without force; drops pins of forks that are gone; CRLF guard is ours', () => {
  const { home, cwd, w } = world();
  skill(path.join(cwd, '.claude', 'skills'), 'review', 'Team review, edited by a teammate.');
  const tdd = discover(cwd, home).plugins.find((p) => p.name === 'sp')!.skills.find((s) => s.name === 'sp:tdd')!;
  const f = forkSkill({ ...w, skills: [] , steps: ['sp:plan', 'sp:tdd'] }, tdd, 'swe-tdd', cwd);
  const r = resolveWorkflow({ ...f, skills: [...f.skills] }, discover(cwd, home), cwd);
  const plan = exportPlan(f, r, cwd, home);
  applyExport(plan);
  // the exported guard file with CRLF line endings, as a Windows checkout would have it
  const g = path.join(cwd, '.claude', 'hooks', 'guard.mjs');
  fs.writeFileSync(g, fs.readFileSync(g, 'utf8').replace(/\n/g, '\r\n'));
  // the teammate's edit to the exported fork
  fs.appendFileSync(path.join(cwd, '.claude', 'skills', 'swe-tdd', 'SKILL.md'), 'local edit\n');
  const again = exportPlan(f, resolveWorkflow(f, discover(cwd, home), cwd), cwd, home);
  assert.deepEqual(again.copies.filter((c) => c.replace).map((c) => path.basename(c.to)), ['swe-tdd']);
  assert.throws(() => applyExport(again), /would be replaced/);
  applyExport(again, true);
  // drop the fork: its pin goes, a pin from fix --apply stays
  const guardJson = path.join(cwd, '.claude', 'hooks', 'guard.json');
  fs.writeFileSync(guardJson, JSON.stringify({ ...JSON.parse(fs.readFileSync(guardJson, 'utf8')), 'other:x': 'Use y.' }));
  const plain = { ...f, skills: [], steps: ['sp:plan', 'sp:tdd'], forks: {} };
  const last = exportPlan(plain, resolveWorkflow(plain, discover(cwd, home), cwd), cwd, home);
  const pins = JSON.parse(last.writes.find((x) => x.file.endsWith('guard.json'))!.content);
  assert.deepEqual(pins, { 'other:x': 'Use y.' });
});
