import fs from 'node:fs';
import path from 'node:path';
import { Document, parse, stringify } from 'yaml';
import { fileKey } from './build.js';
import { generate } from './runner.js';
import { SetupError, VERSION } from './types.js';
import type { Case, CaseMeta, Config, Exec, GraderType, Skill } from './types.js';

function frontmatter(file: string): Record<string, unknown> {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text) ?? /^---\r?\n()---/.exec(text);
  if (!m) return {};
  try {
    const data = parse(m[1]!);
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch (e) {
    throw new SetupError(`${file}: frontmatter does not parse: ${(e as Error).message}`);
  }
}

function subdirs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

export function loadCases(casesRoot: string, owner: string): Case[] {
  const ownerDir = path.resolve(casesRoot, fileKey(owner));
  if (!fs.existsSync(ownerDir)) return [];
  return subdirs(ownerDir).map((name) => {
    const dir = path.join(ownerDir, name);
    const prompt = path.join(dir, 'prompt.md');
    if (!fs.existsSync(prompt)) throw new SetupError(`${dir}: no prompt.md`);
    frontmatter(prompt);
    const gdir = path.join(dir, 'graders');
    const graders = fs.existsSync(gdir) ? fs.readdirSync(gdir).filter((f) => f.endsWith('.md')) : [];
    if (graders.length === 0) throw new SetupError(`${dir}: no grader files in graders/`);
    for (const g of graders) {
      if (g.startsWith('fired-')) throw new SetupError(`${dir}: grader ${g} is reserved, fired-* graders are generated`);
      frontmatter(path.join(gdir, g));
    }
    return { owner, name, evalName: `${fileKey(owner)}--${name}`, dir };
  });
}

export function readMeta(casesRoot: string, owner: string): CaseMeta | null {
  const file = path.join(casesRoot, fileKey(owner), 'meta.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as CaseMeta;
  } catch (e) {
    throw new SetupError(`${file}: ${(e as Error).message}`);
  }
}

export interface GeneratedCases {
  cases: { slug: string; prompt: string }[];
  requirements: { quote: string; graderType: GraderType; pattern?: string; flags?: string; match?: string; path?: string; rubric?: string }[];
}

export const CASE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['cases', 'requirements'],
  properties: {
    cases: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['slug', 'prompt'],
      properties: { slug: { type: 'string' }, prompt: { type: 'string' } } } },
    requirements: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['quote', 'graderType'],
      properties: {
        quote: { type: 'string' },
        graderType: { type: 'string', enum: ['regex', 'file_exists', 'llm'] },
        pattern: { type: 'string' }, flags: { type: 'string' }, match: { type: 'string' },
        path: { type: 'string' }, rubric: { type: 'string' } } } },
  },
};

/** The name a user could type: `brainstorming` for `superpowers:brainstorming`. */
const bareName = (name: string) => name.slice(name.indexOf(':') + 1);

export function casePrompt(skill: Skill, skillMd: string, n: number, previousErrors: string[]): string {
  const lines = [
    'You write test cases for one agent skill. Reply only through the JSON schema.',
    '',
    '<SKILL.md>',
    skillMd,
    '</SKILL.md>',
    '',
    `"cases": exactly ${n} user requests. Each reads like something a user would type, is self-contained (the run starts in an empty workspace, so paste any data inline), never contains the text "${bareName(skill.name)}", and asks for the answer in the reply or in a named file. "slug" is 1 to 4 lower-case words joined by hyphens, unique.`,
    '',
    '"requirements": 3 to 5 instructions copied word for word from the skill. Pick ones that are checkable in the output, that hold for every case, and that a different skill doing the same job would not follow by accident.',
    '',
    'Grader choice: prefer "regex", then "file_exists", then "llm".',
    '- regex: a JavaScript RegExp "pattern" tested against the final reply. No inline flags such as (?m); put flags in "flags". "match" is "contains" (default), "not_contains" or "count:N".',
    '- file_exists: "path" is a glob.',
    '- llm: a "rubric" with one "PASS if ..." line and one "FAIL if ..." line.',
  ];
  if (previousErrors.length) {
    lines.push('', 'Your previous attempt was rejected. Fix these errors:', ...previousErrors.map((e) => `- ${e}`));
  }
  return lines.join('\n');
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

export function validateGenerated(g: GeneratedCases, skillMd: string, skillName: string, n: number): string[] {
  const errs: string[] = [];
  if (g.cases.length !== n) errs.push(`expected ${n} cases, got ${g.cases.length}`);
  const seen = new Set<string>();
  for (const c of g.cases) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.slug)) errs.push(`bad slug "${c.slug}"`);
    if (seen.has(c.slug)) errs.push(`duplicate slug "${c.slug}"`);
    seen.add(c.slug);
    if (c.prompt.toLowerCase().includes(bareName(skillName).toLowerCase())) errs.push(`case "${c.slug}" prompt contains the skill name`);
  }
  if (g.requirements.length < 3 || g.requirements.length > 5) errs.push(`expected 3 to 5 requirements, got ${g.requirements.length}`);
  const md = collapse(skillMd);
  g.requirements.forEach((r, i) => {
    const id = `req-${i + 1}`;
    if (!md.includes(collapse(r.quote))) errs.push(`${id}: quote is not verbatim from SKILL.md`);
    if (r.graderType === 'regex') {
      if (!r.pattern) errs.push(`${id}: regex needs a pattern`);
      else try { new RegExp(r.pattern, r.flags); } catch (e) { errs.push(`${id}: invalid JavaScript RegExp: ${(e as Error).message}`); }
      if (r.match && !/^(contains|not_contains|count:\d+)$/.test(r.match)) errs.push(`${id}: match must be contains, not_contains or count:N`);
    } else if (r.graderType === 'file_exists') {
      if (!r.path) errs.push(`${id}: file_exists needs a path`);
    } else if (r.graderType === 'llm') {
      if (!r.rubric) errs.push(`${id}: llm needs a rubric`);
    } else errs.push(`${id}: unknown graderType`);
  });
  return errs;
}

export function renderCaseFiles(g: GeneratedCases, skill: Skill): { path: string; content: string }[] {
  const meta: CaseMeta = {
    skill: skill.name, skillHash: skill.hash, generatedBy: `stackcheck ${VERSION}`,
    requirements: g.requirements.map((r, i) => ({ id: `req-${i + 1}`, quote: r.quote, graderType: r.graderType })),
  };
  const tools = ['Read', 'Glob', 'Grep', 'Skill'];
  if (g.requirements.some((r) => r.graderType === 'file_exists')) tools.push('Write');
  const doc = new Document({ max_turns: 10, allowed_tools: tools });
  (doc.get('allowed_tools', true) as { flow: boolean }).flow = true;
  const head = `---\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false })}---\n\n`;

  const graders = g.requirements.map((r, i) => {
    let fm: Record<string, unknown>;
    let body = '';
    if (r.graderType === 'regex') {
      fm = { type: 'regex', pattern: r.pattern };
      if (r.flags) fm.flags = r.flags;
      if (r.match) fm.match = r.match;
    } else if (r.graderType === 'file_exists') fm = { type: 'file_exists', path: r.path };
    else { fm = { type: 'llm' }; body = `\n${r.rubric}\n`; }
    return { path: `graders/req-${i + 1}.md`, content: `---\n${stringify(fm, { lineWidth: 0 })}---\n${body}` };
  });

  const files = [{ path: 'meta.json', content: JSON.stringify(meta, null, 2) + '\n' }];
  for (const c of g.cases) {
    files.push({ path: `${c.slug}/prompt.md`, content: `${head}${c.prompt}\n` });
    for (const gr of graders) files.push({ path: `${c.slug}/${gr.path}`, content: gr.content });
  }
  return files;
}

const hasCases = (ownerDir: string) =>
  fs.existsSync(ownerDir) && fs.readdirSync(ownerDir, { withFileTypes: true }).some((d) => d.isDirectory());

/** One generator call per attempt, up to 3, feeding validation errors back. Skips owners that have cases unless force. */
export async function initSkill(exec: Exec, skill: Skill, cfg: Config, casesRoot: string, force: boolean):
  Promise<{ status: 'written' | 'skipped'; costUsd: number }> {
  const ownerDir = path.join(casesRoot, fileKey(skill.name));
  const meta = readMeta(casesRoot, skill.name);
  if (meta && meta.skillHash !== skill.hash) console.warn(`warning: ${skill.name} changed since its cases were generated (meta.json skillHash differs)`);
  if (hasCases(ownerDir) && !force) return { status: 'skipped', costUsd: 0 };
  const skillMd = fs.readFileSync(path.join(skill.dir, 'SKILL.md'), 'utf8');
  let errors: string[] = [];
  let costUsd = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await generate<GeneratedCases>(exec, casePrompt(skill, skillMd, cfg.casesPerSkill, errors), CASE_SCHEMA, cfg.model);
    costUsd += r.costUsd;
    errors = validateGenerated(r.output, skillMd, skill.name, cfg.casesPerSkill);
    if (errors.length) continue;
    fs.rmSync(ownerDir, { recursive: true, force: true }); // only reached with no cases yet, or with --force
    for (const f of renderCaseFiles(r.output, skill)) {
      const p = path.join(ownerDir, f.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, f.content);
    }
    return { status: 'written', costUsd };
  }
  throw new SetupError(`Could not generate valid cases for ${skill.name} in 3 attempts:\n${errors.map((e) => `  ${e}`).join('\n')}`);
}
