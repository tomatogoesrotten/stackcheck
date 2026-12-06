import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { fileKey, guardFiles, isOwnGuard, orderGrader, setFrontmatterKey } from './build.js';
import { generate } from './runner.js';
import { runArm, type RunConfig } from './run.js';
import { hashSkill, readSkill, readSkills, scanSkills } from './scan.js';
import { claudeDir, discover, type Installed, type Stack, type StackPlugin } from './stack.js';
import { SetupError } from './types.js';
import type { Case, Exec, RunFacts, Skill } from './types.js';

export const WORKFLOW_FILE = 'stackcheck/workflow.json';
export const WORKFLOW_SKILLS = 'stackcheck/skills'; // the workflow's own skills, e.g. forks, until export
export const HANDOFFS_ROOT = 'stackcheck/handoffs';
const GUIDE_DIR = '.stackcheck/workflow';
const OFFICIAL = 'claude-plugins-official'; // built into Claude Code, never needs declaring

/** A role's stack (plugins and skills) and the skills it uses, in order. */
export interface Workflow {
  name: string; // kebab-case; the guide skill is `<name>-workflow`
  description: string;
  plugins: string[]; // plugin ids (name@marketplace) or names
  skills: string[]; // personal, project or workflow skills by name
  steps: string[]; // skill names in order; plugin skills as plugin:skill
  forks?: Record<string, string>; // workflow skill -> the plugin skill it replaces
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function readWorkflow(cwd = process.cwd()): Workflow {
  const file = path.resolve(cwd, WORKFLOW_FILE);
  if (!fs.existsSync(file)) throw new SetupError(`No ${WORKFLOW_FILE}. Create one with \`stackcheck workflow init\` or the interactive menu.`);
  let w: Workflow;
  try { w = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new SetupError(`${WORKFLOW_FILE}: ${(e as Error).message}`); }
  const bad = [
    typeof w?.name !== 'string' || !NAME.test(w.name) ? 'name must be kebab-case' : '',
    typeof w?.description !== 'string' ? 'description must be a string' : '',
    ...(['plugins', 'skills', 'steps'] as const).map((k) => (strings(w?.[k]) ? '' : `${k} must be a list of names`)),
    w?.forks !== undefined && (!w.forks || typeof w.forks !== 'object' || Array.isArray(w.forks)
      || !Object.values(w.forks).every((v) => typeof v === 'string')) ? 'forks must map skill to skill' : '',
  ].filter(Boolean);
  if (bad.length) throw new SetupError(`${WORKFLOW_FILE}: ${bad.join('; ')}.`);
  return w;
}

export function writeWorkflow(w: Workflow, cwd = process.cwd()): void {
  const file = path.resolve(cwd, WORKFLOW_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(w, null, 2) + '\n');
}

const firstSentence = (s: string) => (/^.*?[.!?](?=\s|$)/.exec(s.trim())?.[0] ?? s.trim()).slice(0, 200);
export const guideName = (w: Workflow) => `${w.name}-workflow`;

/** The guide skill that tells the agent the steps. It is tested with the workflow and exported with it. */
export function guideMd(w: Workflow, skills: Skill[]): string {
  const desc = `${w.description.trim().replace(/\.$/, '')}. Use at the start of any task of this kind: it says which skill to load at each step, in order.`;
  const steps = w.steps.map((n, i) => {
    const s = skills.find((x) => x.name === n);
    return `${i + 1}. \`${n}\`${s?.description ? `: ${firstSentence(s.description)}` : ''}`;
  });
  return [`---\n${stringify({ name: guideName(w), description: desc }, { lineWidth: 0 })}---`, '', `# ${w.name} workflow`, '',
    w.description.trim(), '',
    'Work through these steps in order. At each step, load the named skill with the Skill tool and follow it before going on to the next step. Skip a step only when it clearly does not apply, and say so.',
    '', ...steps, ''].join('\n');
}

export interface Resolved {
  plugins: StackPlugin[]; own: Skill[]; // own includes the guide skill
  pins: Record<string, string>; // forked plugin skills, blocked by the guard hook in favour of the fork
  problems: string[];
}

/** Find the workflow's plugins and skills in what is installed. The guide skill is written to .stackcheck/workflow/. */
export function resolveWorkflow(w: Workflow, installed: Installed, cwd = process.cwd()): Resolved {
  const problems: string[] = [];
  const plugins: StackPlugin[] = [];
  for (const id of w.plugins) {
    const p = installed.plugins.find((x) => x.id === id || x.name === id);
    if (p) plugins.push(p); else problems.push(`plugin ${id} is not installed`);
  }
  const local = readSkills(path.resolve(cwd, WORKFLOW_SKILLS));
  const own: Skill[] = [];
  for (const n of w.skills) {
    const s = [...local, ...installed.project, ...installed.personal].find((x) => x.name === n);
    if (s) own.push(s); else problems.push(`skill ${n} is not in ${WORKFLOW_SKILLS}, .claude/skills or your personal skills`);
  }
  const all = [...plugins.flatMap((p) => p.skills), ...own];
  for (const s of w.steps) if (!all.some((x) => x.name === s)) problems.push(`step ${s} is not a skill of the workflow's plugins or skills`);
  const forks = Object.entries(w.forks ?? {});
  for (const [fork, orig] of forks) {
    if (!w.skills.includes(fork)) problems.push(`fork ${fork} (of ${orig}) is not in the workflow's skills`);
    if (w.steps.includes(orig)) problems.push(`step ${orig} is replaced by the fork ${fork}; make ${fork} the step, or drop the fork`);
    const same = forks.filter(([, o]) => o === orig).map(([f]) => f);
    if (same.length > 1) problems.push(`${orig} is forked more than once (${same.join(', ')}); keep one`);
    if (fork === bare(orig)) problems.push(`fork ${fork} has the same short name as ${orig}, so the guard hook would block the fork too; fork it again under another name`);
  }
  if (w.skills.includes(guideName(w))) problems.push(`${guideName(w)} is the generated guide skill; remove it from skills`);
  const dir = path.resolve(cwd, GUIDE_DIR, guideName(w));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), guideMd(w, all));
  const pins = Object.fromEntries(Object.entries(w.forks ?? {}).map(([fork, orig]) =>
    [orig, `${FORK_PIN} Load the ${fork} skill instead.`]));
  return { plugins, own: [...own.filter((s) => s.name !== guideName(w)), readSkill(dir)], pins, problems: [...new Set(problems)] };
}

/**
 * The workflow as a stack to test. mine: your installed setup with the workflow on top, to see whether your own
 * plugins and skills get in the way of the team's.
 */
export function workflowStack(cwd = process.cwd(), mine = false, home = claudeDir(), projectSkills = '.claude/skills'): Stack & { pins: Record<string, string> } {
  const w = readWorkflow(cwd);
  const installed = discover(cwd, home, projectSkills);
  const r = resolveWorkflow(w, installed, cwd);
  if (r.problems.length) throw new SetupError(`${WORKFLOW_FILE} does not match what is installed:\n${r.problems.map((x) => `  ${x}`).join('\n')}`);
  let { plugins, own } = r;
  if (mine) {
    plugins = [...plugins, ...installed.plugins.filter((p) => p.enabled && !plugins.includes(p))];
    own = [...own, ...[...installed.project, ...installed.personal].filter((s) => !own.some((o) => o.name === s.name))];
  }
  const skills = [...own, ...plugins.flatMap((p) => p.skills)];
  return { skills, plugins, sr: scanSkills(skills), pins: r.pins,
    where: `the ${w.name} workflow${mine ? ' on top of your setup' : ''} (${plugins.length} plugins, ${own.length} own skills)` };
}

/** Neighbouring steps, each pair once even when steps repeat. */
export function pairs(w: Workflow): [string, string][] {
  const seen = new Set<string>();
  return w.steps.slice(1).map((b, i): [string, string] => [w.steps[i]!, b])
    .filter(([a, b]) => a !== b && !seen.has(`${a}\n${b}`) && Boolean(seen.add(`${a}\n${b}`)));
}
const pairDir = (root: string, a: string, b: string) => path.resolve(root, `${fileKey(a)}--${fileKey(b)}`);

/** A hand-off case: owner is the first skill, next the one that should follow it. */
export type HandoffCase = Case & { next: string };

export function loadHandoffs(w: Workflow, root = HANDOFFS_ROOT): HandoffCase[] {
  return pairs(w).flatMap(([a, b]) => {
    const dir = pairDir(root, a, b);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'prompt.md')))
      .map((d) => ({ owner: a, next: b, name: d.name, evalName: `${fileKey(a)}--${fileKey(b)}--${d.name}`, dir: path.join(dir, d.name) }));
  });
}

const HANDOFF_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['cases'],
  properties: { cases: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['slug', 'prompt'],
    properties: { slug: { type: 'string' }, prompt: { type: 'string' } } } } },
};

const bare = (n: string) => n.slice(n.indexOf(':') + 1);

export function handoffPrompt(a: Skill, b: Skill, n: number, errors: string[]): string {
  const md = (s: Skill) => fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
  return [
    'Two agent skills are used one after the other in a workflow: first A, then B. Reply only through the JSON schema.',
    '', '<SKILL.md role="A">', md(a), '</SKILL.md>', '', '<SKILL.md role="B">', md(b), '</SKILL.md>', '',
    `"cases": exactly ${n} user requests. Each is one realistic message that needs A's job done first and B's job right after, in one session, with no further input from the user. It is self-contained (the run starts in an empty workspace, so paste any code or data inline) and asks for the final result in the reply or in a named file. Never write the text "${bare(a.name)}" or "${bare(b.name)}". If A normally stops to ask the user questions or for approval, the request gives the answers up front and says the user approves, so the work can go on to B's job. The agent can read and write files but has no shell, so never ask it to run, install or execute anything. "slug" is 1 to 4 lower-case words joined by hyphens, unique.`,
    ...(errors.length ? ['', 'Your previous attempt was rejected. Fix these errors:', ...errors.map((e) => `- ${e}`)] : []),
  ].join('\n');
}

export function validateHandoffs(g: { cases: { slug: string; prompt: string }[] }, a: string, b: string, n: number): string[] {
  const errs: string[] = [];
  if (g.cases.length !== n) errs.push(`expected ${n} cases, got ${g.cases.length}`);
  const seen = new Set<string>();
  for (const c of g.cases) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.slug)) errs.push(`bad slug "${c.slug}"`);
    if (seen.has(c.slug)) errs.push(`duplicate slug "${c.slug}"`);
    seen.add(c.slug);
    for (const x of [a, b]) if (c.prompt.toLowerCase().includes(bare(x).toLowerCase())) errs.push(`case "${c.slug}" names ${bare(x)}`);
  }
  return errs;
}

/** One generator call per attempt, up to 3. Writes prompt.md and an order grader per case. */
export async function generateHandoff(exec: Exec, a: Skill, b: Skill, n: number, model: string, root = HANDOFFS_ROOT): Promise<number> {
  let errors: string[] = [], cost = 0;
  for (let i = 0; i < 3; i++) {
    const r = await generate<{ cases: { slug: string; prompt: string }[] }>(exec, handoffPrompt(a, b, n, errors), HANDOFF_SCHEMA, model);
    cost += r.costUsd;
    errors = validateHandoffs(r.output, a.name, b.name, n);
    if (errors.length) continue;
    const dir = pairDir(root, a.name, b.name);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const c of r.output.cases) {
      fs.mkdirSync(path.join(dir, c.slug, 'graders'), { recursive: true });
      fs.writeFileSync(path.join(dir, c.slug, 'prompt.md'),
        `---\nmax_turns: 20\nallowed_tools: [Read, Glob, Grep, Skill, Write, Edit]\n---\n\n${c.prompt}\n`);
      fs.writeFileSync(path.join(dir, c.slug, 'graders', 'order.md'), orderGrader(a.name, b.name));
    }
    return cost;
  }
  throw new SetupError(`Could not write hand-off cases for ${a.name} -> ${b.name} in 3 attempts:\n${errors.map((e) => `  ${e}`).join('\n')}`);
}

export type HandoffVerdict = 'hands-off' | 'stops-after-first' | 'skips-first' | 'neither' | 'out-of-order' | 'inconclusive';
export interface HandoffStats { from: string; to: string; runs: number; errors: number; first: number; second: number; inOrder: number; verdict: HandoffVerdict }

export function handoffStats(facts: RunFacts[], cases: HandoffCase[]): HandoffStats[] {
  const out: HandoffStats[] = [];
  for (const [from, to] of [...new Map(cases.map((c) => [`${c.owner}\n${c.next}`, [c.owner, c.next] as const])).values()]) {
    // by eval name: the same first step and case name can appear in two pairs
    const mine = facts.filter((f) => cases.some((c) => c.owner === from && c.next === to && c.evalName === f.evalName));
    const ok = mine.filter((f) => f.error === null);
    const rate = (p: (f: RunFacts) => boolean) => (ok.length ? ok.filter(p).length / ok.length : 0);
    const first = rate((f) => f.ownerFired), second = rate((f) => f.rivalsFired.includes(to)), inOrder = rate((f) => f.reqPassed > 0);
    const verdict: HandoffVerdict = ok.length < 3 ? 'inconclusive'
      : inOrder >= 0.5 ? 'hands-off'
      : first >= 0.5 && second < 0.5 ? 'stops-after-first'
      : first < 0.5 && second >= 0.5 ? 'skips-first'
      : first < 0.5 ? 'neither' : 'out-of-order';
    out.push({ from, to, runs: mine.length, errors: mine.length - ok.length, first, second, inOrder, verdict });
  }
  return out;
}

export interface WorkflowResult { team: HandoffStats[]; mine: HandoffStats[] | null; costUsd: number; partial: boolean; claudeVersion: string }

/** Hand-off cases on the workflow's stack, and with mine, again on your setup with the workflow on top. */
export async function testWorkflow(exec: Exec, cfg: RunConfig, team: Stack & { pins: Record<string, string> }, cases: HandoffCase[],
  outDir: string, buildDir: string, mine?: Stack & { pins: Record<string, string> }, onArm?: (m: string) => void): Promise<WorkflowResult> {
  const arm = (label: string, st: Stack & { pins: Record<string, string> }, budget: number) =>
    runArm(exec, cfg, label, path.join(buildDir, label), st.skills, cases, outDir, budget, { plugins: st.plugins, pins: st.pins });
  onArm?.(`Workflow stack: ${cases.length * cfg.runs} runs`);
  const t = await arm('team', team, cfg.maxCostUsd);
  const out: WorkflowResult = { team: handoffStats(t.facts, cases), mine: null, costUsd: t.costUsd, partial: t.partial, claudeVersion: t.claudeVersion };
  if (mine) {
    if (out.partial || cfg.maxCostUsd - out.costUsd < 0.01) return { ...out, partial: true };
    onArm?.(`Your setup with the workflow: ${cases.length * cfg.runs} runs`);
    const m = await arm('mine', mine, cfg.maxCostUsd - out.costUsd);
    out.mine = handoffStats(m.facts, cases);
    out.costUsd += m.costUsd;
    out.partial ||= m.partial;
  }
  return out;
}

const SAY: Record<HandoffVerdict, string> = {
  'hands-off': 'the second skill follows the first',
  'stops-after-first': 'the first skill runs, the second rarely follows',
  'skips-first': 'the agent goes straight to the second skill',
  neither: 'neither skill fires',
  'out-of-order': 'both fire, but not first-then-second',
  inconclusive: 'fewer than 3 clean runs',
};

export function formatWorkflowResult(r: WorkflowResult): string {
  const n2 = (x: number) => x.toFixed(2);
  const head = ['HAND-OFF', 'FIRST', 'SECOND', 'IN ORDER', 'VERDICT', ...(r.mine ? ['ON YOUR SETUP'] : [])];
  const rows = [head, ...r.team.map((s, i) => [`${s.from} -> ${s.to}`, n2(s.first), n2(s.second), n2(s.inOrder), s.verdict,
    ...(r.mine ? [r.mine[i] ? `${n2(r.mine[i]!.inOrder)} ${r.mine[i]!.verdict}` : '-'] : [])])];
  const w = head.map((_, i) => Math.max(...rows.map((x) => x[i]!.length)));
  const lines = rows.map((x) => x.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd());
  // on your setup, a step that fires or hands off clearly less often than on the workflow's own stack
  const worse = r.mine ? r.team.flatMap((s, i) => {
    const m = r.mine![i];
    if (!m) return [];
    const lost = ([['first', s.first, m.first], ['second', s.second, m.second], ['in order', s.inOrder, m.inOrder]] as const)
      .filter(([, t, x]) => t - x >= 0.3).map(([k, t, x]) => `${k} ${n2(t)} -> ${n2(x)}`);
    return lost.length ? [`${s.from} -> ${s.to} (${lost.join(', ')})`] : [];
  }) : [];
  return [...lines, '', ...r.team.map((s) => `  ${s.from} -> ${s.to}: ${SAY[s.verdict]}`),
    ...(worse.length ? ['', 'On your setup these do worse, so your own plugins or skills get in the way (`stackcheck plugins` shows which):', ...worse.map((x) => `  ${x}`)] : []),
    '', `${r.costUsd.toFixed(2)} USD notional${r.partial ? ', partial: the budget ran out' : ''}`].join('\n');
}

export function formatWorkflow(w: Workflow, r: Resolved): string {
  return [
    `${w.name}: ${w.description}`, '',
    `Plugins: ${r.plugins.map((p) => `${p.id} ${p.version}`).join(', ') || 'none'}`,
    `Skills: ${w.skills.join(', ') || 'none'}${w.forks && Object.keys(w.forks).length ? `  (forks: ${Object.entries(w.forks).map(([f, o]) => `${f} replaces ${o}`).join(', ')})` : ''}`,
    `Guide skill: ${guideName(w)} (written from the steps, tested and exported with them)`, '',
    'Steps:', ...w.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...(r.problems.length ? ['', 'Problems:', ...r.problems.map((p) => `  ${p}`)] : []),
  ].join('\n');
}

/** Copy a plugin skill into the workflow's own skills so it can be changed; the workflow then uses the copy. */
export function forkSkill(w: Workflow, original: Skill, as: string, cwd = process.cwd()): Workflow {
  if (!original.plugin) throw new SetupError(`${original.name} is not a plugin skill; edit it where it is.`);
  if (!NAME.test(as)) throw new SetupError(`"${as}" is not a valid skill name (kebab-case).`);
  // a fork named like the original's short name would be blocked by its own guard hook
  if (as === bare(original.name)) throw new SetupError(`Name the copy something other than ${as}: the hook that blocks ${original.name} would block a skill called ${as} too.`);
  const already = Object.entries(w.forks ?? {}).find(([, o]) => o === original.name);
  if (already) throw new SetupError(`${original.name} is already forked as ${already[0]}; change ${WORKFLOW_SKILLS}/${already[0]}/ instead.`);
  const dest = path.resolve(cwd, WORKFLOW_SKILLS, as);
  if (fs.existsSync(dest)) throw new SetupError(`${path.relative(cwd, dest)} already exists.`);
  if (fs.existsSync(path.resolve(cwd, '.claude', 'skills', as))) throw new SetupError(`The project already has a skill called ${as} in .claude/skills; pick another name.`);
  fs.cpSync(original.dir, dest, { recursive: true, dereference: true });
  const md = path.join(dest, 'SKILL.md');
  fs.writeFileSync(md, setFrontmatterKey(fs.readFileSync(md, 'utf8'), 'name', as));
  return {
    ...w, skills: [...w.skills.filter((s) => s !== as), as],
    steps: w.steps.map((s) => (s === original.name ? as : s)),
    forks: { ...w.forks, [as]: original.name },
  };
}

export interface ExportPlan {
  writes: { file: string; content: string }[];
  copies: { from: string; to: string; replace: boolean }[]; // replace: the project already has different content there
  notes: string[];
}

/** Deny reasons written for forks start with this, so a later export can drop pins for forks that are gone. */
const FORK_PIN = 'This project uses its own version of this skill.';

/** What `workflow export --apply` writes into the project, so the team gets the workflow from git. */
export function exportPlan(w: Workflow, r: Resolved, cwd = process.cwd(), home = claudeDir()): ExportPlan {
  const readJson = (f: string): Record<string, unknown> => {
    if (!fs.existsSync(f)) return {};
    let j: unknown;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new SetupError(`${f} is not plain JSON (${(e as Error).message}).`); }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new SetupError(`${f} is not a JSON object.`);
    return j as Record<string, unknown>;
  };
  const notes: string[] = [];
  const settingsFile = path.resolve(cwd, '.claude', 'settings.json');
  const settings = readJson(settingsFile);
  const known = readJson(path.join(home, 'plugins', 'known_marketplaces.json')) as Record<string, { source?: unknown }>;
  const enabled = { ...(settings.enabledPlugins as object) } as Record<string, boolean>;
  const markets = { ...(settings.extraKnownMarketplaces as object) } as Record<string, unknown>;
  for (const p of r.plugins) {
    enabled[p.id] = true;
    if (p.marketplace && p.marketplace !== OFFICIAL && !markets[p.marketplace]) {
      if (known[p.marketplace]?.source) markets[p.marketplace] = { source: known[p.marketplace]!.source };
      else notes.push(`Marketplace ${p.marketplace} is not in your known marketplaces; teammates add it by hand.`);
    }
  }
  settings.enabledPlugins = enabled;
  if (Object.keys(markets).length) settings.extraKnownMarketplaces = markets;
  const writes: ExportPlan['writes'] = [];
  const hooksDir = path.resolve(cwd, '.claude', 'hooks');
  const oldPins = readJson(path.join(hooksDir, 'guard.json')) as Record<string, string>;
  // pins from fix --apply stay; pins this export wrote for forks that are gone are dropped
  const kept = Object.fromEntries(Object.entries(oldPins).filter(([k, v]) => !(typeof v === 'string' && v.startsWith(FORK_PIN) && !(k in r.pins))));
  if (Object.keys(r.pins).length || Object.keys(kept).length !== Object.keys(oldPins).length) {
    const pins = { ...kept, ...r.pins };
    const files = guardFiles(pins, 'project');
    const script = files.find((x) => x.path === 'hooks/guard.mjs')!;
    const scriptFile = path.join(hooksDir, 'guard.mjs');
    if (fs.existsSync(scriptFile) && !isOwnGuard(fs.readFileSync(scriptFile, 'utf8'))) throw new SetupError(`${scriptFile} exists and was not written by stackcheck; not overwriting it.`);
    writes.push({ file: scriptFile, content: script.content }, { file: path.join(hooksDir, 'guard.json'), content: files.find((x) => x.path === 'hooks/guard.json')!.content });
    const hooks = (settings.hooks ?? {}) as { PreToolUse?: unknown[] };
    const pre = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
    const entry = JSON.parse(files.find((x) => x.path === 'hooks/hooks.json')!.content).hooks.PreToolUse[0];
    if (!pre.some((e) => (e as { hooks?: { command?: string }[] })?.hooks?.some((h) => h.command === entry.hooks[0].command))) {
      settings.hooks = { ...hooks, PreToolUse: [...pre, entry] };
    }
  }
  writes.push({ file: settingsFile, content: JSON.stringify(settings, null, 2) + '\n' });
  const skillsDir = path.resolve(cwd, '.claude', 'skills');
  const copies: ExportPlan['copies'] = [];
  for (const s of r.own) {
    const to = path.join(skillsDir, s.name === guideName(w) ? s.name : s.dirName);
    if (path.resolve(s.dir) === to) continue; // already a project skill
    if (fs.existsSync(to) && hashSkill(to) === hashSkill(s.dir)) continue; // already exported, unchanged
    copies.push({ from: s.dir, to, replace: fs.existsSync(to) });
  }
  return { writes, copies, notes };
}

/** Writes the plan. A copy over a different project skill needs force: it may be someone's edits. */
export function applyExport(plan: ExportPlan, force = false): string[] {
  const clash = plan.copies.filter((c) => c.replace);
  if (clash.length && !force) throw new SetupError(`These project skills differ from what the workflow would write, and would be replaced:\n${clash.map((c) => `  ${c.to}`).join('\n')}\nCompare them first; pass --force to replace them.`);
  for (const w of plan.writes) { fs.mkdirSync(path.dirname(w.file), { recursive: true }); fs.writeFileSync(w.file, w.content); }
  for (const c of plan.copies) { fs.rmSync(c.to, { recursive: true, force: true }); fs.cpSync(c.from, c.to, { recursive: true, dereference: true }); }
  return [...plan.writes.map((w) => w.file), ...plan.copies.map((c) => c.to)];
}
