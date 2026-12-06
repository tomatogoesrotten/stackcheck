import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { loadCases, readMeta, validateGenerated, renderCaseFiles, casePrompt, CASE_SCHEMA } from '../src/cases.js';
import type { GeneratedCases } from '../src/cases.js';
import type { Skill } from '../src/types.js';

const ROOT = 'stackcheck/cases';
const md = fs.readFileSync('fixtures/skills/commit-style/SKILL.md', 'utf8');
const skill = { name: 'commit-style', hash: 'sha256:abc' } as Skill;

const good = (): GeneratedCases => ({
  cases: [
    { slug: 'fix-login', prompt: 'I fixed a login crash. Write the commit message.' },
    { slug: 'add-dark-mode', prompt: 'I added dark mode. Write the commit message.' },
    { slug: 'rename', prompt: 'I renamed foo to bar. Write the commit message.' },
  ],
  requirements: [
    { quote: 'Start the subject line with a Conventional Commits type prefix such as `feat:`', graderType: 'regex', pattern: '^(feat|fix):', flags: 'm' },
    { quote: 'Keep the subject under 72 characters.', graderType: 'llm', rubric: 'PASS if the subject is under 72 chars.\nFAIL otherwise.' },
    { quote: 'End every commit message with a Refs: line', graderType: 'regex', pattern: 'Refs:', match: 'contains' },
  ],
});
const errs = (g: GeneratedCases) => validateGenerated(g, md, 'commit-style', 3);

test('loadCases loads every owner', () => {
  const cs = loadCases(ROOT, 'commit-style');
  assert.equal(cs.length, 3);
  assert.ok(cs.some((c) => c.evalName === 'commit-style--rename'));
  assert.equal(loadCases(ROOT, 'gitmoji-commits').length, 3);
  assert.equal(loadCases(ROOT, 'csv-summary').length, 3);
  assert.deepEqual(loadCases(ROOT, 'nope'), []);
  assert.equal(readMeta(ROOT, 'nope'), null);
});

test('loadCases rejects fired-* graders and missing pieces', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cases-'));
  const c = path.join(tmp, 'o', 'c1');
  fs.mkdirSync(path.join(c, 'graders'), { recursive: true });
  assert.throws(() => loadCases(tmp, 'o'), /prompt\.md/);
  fs.writeFileSync(path.join(c, 'prompt.md'), 'hi');
  assert.throws(() => loadCases(tmp, 'o'), /no grader/);
  fs.writeFileSync(path.join(c, 'graders', 'fired-x.md'), '---\ntype: regex\n---\n');
  assert.throws(() => loadCases(tmp, 'o'), /fired-x/);
  fs.rmSync(path.join(c, 'graders', 'fired-x.md'));
  fs.writeFileSync(path.join(c, 'graders', 'req-1.md'), '---\ntype: [oops\n---\n');
  assert.throws(() => loadCases(tmp, 'o'), /req-1\.md/);
});

test('validateGenerated accepts good input and rejects each defect', () => {
  assert.deepEqual(errs(good()), []);
  const bad = (f: (g: GeneratedCases) => void) => { const g = good(); f(g); assert.ok(errs(g).length >= 1); };
  bad((g) => { g.requirements[0]!.quote = 'Not in the skill at all.'; });
  bad((g) => { g.cases[0]!.prompt = 'Use Commit-Style please'; });
  bad((g) => { g.requirements[0]!.pattern = '(?m)^x'; delete g.requirements[0]!.flags; });
  bad((g) => { g.cases.pop(); });
  bad((g) => { g.cases[1]!.slug = g.cases[0]!.slug; });
  bad((g) => { g.cases[0]!.slug = 'Bad Slug'; });
  bad((g) => { g.requirements.length = 2; });
  bad((g) => { g.requirements.push(...g.requirements, ...g.requirements); });
  bad((g) => { delete g.requirements[1]!.rubric; });
});

test('quote wrapped across lines passes', () => {
  const wrapped = md.replace('Keep the subject under', 'Keep the subject\nunder');
  assert.deepEqual(validateGenerated(good(), wrapped, 'commit-style', 3), []);
});

test('casePrompt mentions count and previous errors', () => {
  const p = casePrompt(skill, md, 3, ['boom']);
  assert.match(p, /exactly 3/);
  assert.match(p, /- boom/);
  assert.equal(CASE_SCHEMA.required.length, 2);
});

test('renderCaseFiles round-trips', () => {
  const g = good();
  const files = renderCaseFiles(g, skill);
  assert.ok(files.every((f) => !f.path.includes('\\')));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-render-'));
  for (const f of files) {
    const p = path.join(tmp, 'commit-style', f.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content);
  }
  const cs = loadCases(tmp, 'commit-style');
  assert.deepEqual(cs.map((c) => c.name), ['add-dark-mode', 'fix-login', 'rename']);
  const meta = readMeta(tmp, 'commit-style')!;
  assert.equal(meta.skill, 'commit-style');
  assert.equal(meta.generatedBy, 'stackcheck 0.1.0');
  assert.deepEqual(meta.requirements.map((r) => r.id), ['req-1', 'req-2', 'req-3']);

  const fmKeys = (t: string) => Object.keys(parse(/^---\n([\s\S]*?)\n---/.exec(t)![1]!));
  const rendered = fs.readFileSync(path.join(tmp, 'commit-style', 'rename', 'graders', 'req-1.md'), 'utf8');
  const hand = fs.readFileSync(path.join(ROOT, 'commit-style', 'fix-empty-cart', 'graders', 'req-1.md'), 'utf8');
  assert.deepEqual(fmKeys(rendered), fmKeys(hand));
  const llm = files.find((f) => f.path === 'rename/graders/req-2.md')!.content;
  assert.match(llm, /^---\ntype: llm\n---\n\nPASS if/);
  const prompt = files.find((f) => f.path === 'rename/prompt.md')!.content;
  assert.match(prompt, /allowed_tools: \[Read, Glob, Grep, Skill\]/);
  assert.doesNotMatch(prompt, /allowed_tools:.*Write/);
});

test('validateGenerated rejects an unknown match mode', () => {
  const g = good();
  g.requirements[2]!.match = 'matches';
  assert.ok(errs(g).some((e) => e.includes('match must be')));
});

test('initSkill retries on invalid output, writes files, and skips existing cases without force', async () => {
  const { initSkill } = await import('../src/cases.js');
  const { DEFAULT_CONFIG } = await import('../src/types.js');
  const bad = { ...good(), cases: good().cases.slice(0, 1) };
  const replies = [bad, good()];
  const calls: string[] = [];
  const exec = async (args: string[], stdin?: string) => {
    calls.push(stdin ?? '');
    return { code: 0, stderr: '', stdout: JSON.stringify({ structured_output: replies.shift(), total_cost_usd: 0.01, is_error: false }) };
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-init-'));
  const s = { name: 'commit-style', dir: path.resolve('fixtures/skills/commit-style'), hash: 'sha256:abc' } as Skill;
  const r = await initSkill(exec, s, DEFAULT_CONFIG, root, false);
  assert.equal(r.status, 'written');
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.includes('expected 3 cases, got 1'), 'second prompt carries the errors');
  assert.equal(loadCases(root, 'commit-style').length, 3);
  assert.equal((await initSkill(exec, s, DEFAULT_CONFIG, root, false)).status, 'skipped');
  assert.equal(calls.length, 2);
});
