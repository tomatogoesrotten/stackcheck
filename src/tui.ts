import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { loadCases } from './cases.js';
import {
  CASES_ROOT, LOCK_FILE, checkCommand, fixCommand, initCommand, lastAnalysis, lastRunDir, loadConfig, pluginsCommand,
  runCommand, workflowExport, workflowFork, workflowTest, type Opts,
} from './cli.js';
import { fileKey } from './build.js';
import { formatScan } from './scan.js';
import { discover, formatStack, inspect, loadStack, type Installed, type StackPlugin } from './stack.js';
import { readSkills } from './scan.js';
import { WORKFLOW_FILE, WORKFLOW_SKILLS, formatWorkflow, guideName, readWorkflow, resolveWorkflow, writeWorkflow, type Workflow } from './workflow.js';
import { SetupError, VERSION } from './types.js';
import type { Analysis, Config, FixDraft, ScanResult } from './types.js';

type Spin = ReturnType<typeof p.spinner>;
const cancelled = (v: unknown): v is symbol => p.isCancel(v);
const rel = (f: string) => path.relative(process.cwd(), f);

/**
 * Run one command and show what it printed in a box. A spinner label marks a step that calls the model.
 * ponytail: the commands print with console.log, so capture it here instead of passing a logger through each one.
 */
async function step(title: string, fn: (s?: Spin) => unknown, spin?: string): Promise<boolean> {
  const out: string[] = [];
  const { log, warn } = console;
  console.log = console.warn = (...a: unknown[]) => void out.push(a.join(' '));
  const s = spin ? p.spinner({ indicator: 'timer', onCancel: () => process.exit(130) }) : undefined;
  s?.start(spin);
  let error: unknown = null;
  try { await fn(s); } catch (e) { error = e ?? 'failed'; } finally { console.log = log; console.warn = warn; }
  if (error === null) {
    s?.stop(`${title}: done`);
    if (out.length) p.note(out.join('\n'), title, { format: (l) => l });
    return true;
  }
  s?.error(`${title}: failed`);
  p.log.error([...out, error instanceof SetupError ? error.message : String((error as Error).stack ?? error)].join('\n'));
  return false;
}

function openFile(file: string): void {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  p.log.info(`Opening ${rel(file)}`);
  const child = spawn(cmd, [file], { detached: true, stdio: 'ignore' });
  child.on('error', () => p.log.warn(`Could not open it. Open ${rel(file)} yourself.`));
  child.unref();
}

interface Ctx {
  cfg: Config; sr: ScanResult; where: string; plugins: StackPlugin[]; owners: string[]; hasCases: (n: string) => boolean;
  last: Analysis | null; report: string | null; fixable: Analysis['skills'];
}

function context(): Ctx {
  let cfg = loadConfig(process.cwd(), {});
  let st: ReturnType<typeof loadStack>;
  try { st = loadStack(cfg); } catch (e) {
    // a broken workflow must not lock you out of the builder that fixes it
    if (cfg.stack !== 'workflow' || !(e instanceof SetupError)) throw e;
    p.log.warn(`${e.message}\nShowing your installed setup instead; fix it under Build a workflow.`);
    cfg = { ...cfg, stack: 'installed' };
    st = loadStack(cfg);
  }
  const { sr, where, plugins } = st;
  const owners = sr.skills.filter((s) => !s.manualOnly).map((s) => s.name);
  if (!owners.length) throw new SetupError('Nothing to test: every skill is manual-only.');
  const withCases = new Set(owners.filter((n) => loadCases(path.resolve(CASES_ROOT), n).length));
  const dir = lastRunDir();
  const last = dir ? lastAnalysis() : null;
  const report = dir && fs.existsSync(path.join(dir, 'report.html')) ? path.join(dir, 'report.html') : null;
  return { cfg, sr, where, plugins, owners, hasCases: (n) => withCases.has(n), last, report, fixable: last?.skills.filter((s) => s.rival) ?? [] };
}

async function budget(cfg: Config): Promise<number | null> {
  const v = await p.text({
    message: 'Spend limit in USD (notional; on a subscription plan this is quota)',
    initialValue: String(cfg.maxCostUsd ?? 3),
    validate: (x) => (Number(x) > 0 ? undefined : 'Enter a positive number'),
  });
  return cancelled(v) ? null : Number(v);
}

async function initFlow(c: Ctx): Promise<void> {
  // a folder is usually a handful of skills; a whole setup is dozens, so nothing is preselected there
  const missing = c.cfg.stack === 'folder' ? c.owners.filter((n) => !c.hasCases(n)) : [];
  const pick = await p.multiselect({
    message: 'Write test cases for which skills? (space to toggle, enter to confirm)',
    options: c.owners.map((n) => ({ value: n, label: n, hint: c.hasCases(n) ? 'has cases' : 'no cases yet' })),
    initialValues: missing, required: true,
  });
  if (cancelled(pick)) return;
  const existing = pick.filter(c.hasCases);
  let force = false;
  if (existing.length) {
    const ok = await p.confirm({ message: `Overwrite the existing cases for ${existing.join(', ')}?`, initialValue: false });
    if (cancelled(ok)) return;
    force = ok;
  }
  const done = await step('Test cases', () => initCommand({ skill: pick, force }),
    `Writing cases with ${c.cfg.model}, one call per skill`);
  if (done) p.log.info(`Read them in ${CASES_ROOT}/ before trusting a verdict. A case that does not need its skill makes the skill look dormant.`);
}

async function runFlow(c: Ctx): Promise<void> {
  const ready = c.owners.filter(c.hasCases);
  const pick = await p.multiselect({
    message: 'Test which skills? (space to toggle, enter to confirm)',
    options: c.owners.map((n) => c.hasCases(n) ? { value: n, label: n } : { value: n, label: n, hint: 'no cases yet', disabled: true }),
    initialValues: ready, required: true,
  });
  if (cancelled(pick)) return;
  // the lockfile is written only when everything testable was tested (in a whole setup: every skill with cases)
  const skill = pick.length === (c.cfg.stack === 'folder' ? c.owners : ready).length ? undefined : pick;
  let instructions = c.cfg.instructions;
  if (!instructions && fs.existsSync('CLAUDE.md')) {
    const ok = await p.confirm({ message: 'Give the agent your CLAUDE.md as project instructions in both arms? (saved in stackcheck.config.json)', initialValue: true });
    if (cancelled(ok)) return;
    if (ok) {
      // check and fix read the config, so the choice has to live there, not only in this run
      const file = 'stackcheck.config.json';
      const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      fs.writeFileSync(file, JSON.stringify({ ...cur, instructions: 'CLAUDE.md' }, null, 2) + '\n');
      instructions = 'CLAUDE.md';
    }
  }
  if (!(await step('Plan', () => runCommand({ skill, instructions, dryRun: true })))) return;
  const max = await budget(c.cfg);
  if (max === null) return;
  const go = await p.confirm({ message: `Start the run? It stops at $${max.toFixed(2)}.` });
  if (cancelled(go) || !go) return;
  const done = await step('Results', (s) => runCommand({ skill, instructions, maxCostUsd: String(max), onArm: (m) => s?.message(m) }), 'Starting');
  const report = lastRunDir() && path.join(lastRunDir()!, 'report.html');
  if (done && report && fs.existsSync(report)) {
    const open = await p.confirm({ message: 'Open report.html in your browser?' });
    if (!cancelled(open) && open) openFile(report);
  }
}

async function fixFlow(c: Ctx): Promise<void> {
  const name = await p.select({
    message: 'Fix which skill?',
    options: c.fixable.map((s) => ({ value: s.name, label: s.name, hint: `${s.verdict}, loses to ${s.rival}` })),
  });
  if (cancelled(name)) return;
  const saved = path.join('.stackcheck/fixes', fileKey(name), 'fix.json');
  const verified = fs.existsSync(saved) ? (JSON.parse(fs.readFileSync(saved, 'utf8')) as FixDraft).verified : null;
  const redraft = verified ? `, replaces the verified ${verified} fix` : '';
  const mode = await p.select({
    message: 'What should stackcheck do?',
    options: [
      ...(verified ? [{ value: 'saved', label: `Apply the ${verified} fix verified earlier`, hint: 'no model calls' }] : []),
      { value: 'verify', label: 'Draft fixes and test them', hint: `re-runs the affected cases, uses quota${redraft}` },
      { value: 'apply', label: 'Draft, test, and apply the first fix that works', hint: `changes your skills or settings${redraft}` },
      { value: 'draft', label: 'Draft fixes only', hint: `one model call, nothing tested${redraft}` },
    ],
  });
  if (cancelled(mode)) return;
  const o: Opts & { verify?: boolean; apply?: boolean } = { verify: mode === 'verify' || mode === 'apply', apply: mode === 'apply' || mode === 'saved' };
  if (o.verify) {
    const max = await budget(c.cfg);
    if (max === null) return;
    o.maxCostUsd = String(max);
  }
  if (o.apply) {
    const ok = await p.confirm({ message: 'Applying edits your installed skill files or project settings. Continue?', initialValue: false });
    if (cancelled(ok) || !ok) return;
  }
  await step('Fix', () => fixCommand(name, o), mode === 'saved' ? undefined : o.verify ? `Drafting and testing fixes for ${name}` : `Drafting fixes for ${name}`);
}

async function pluginsFlow(c: Ctx): Promise<void> {
  const ready = c.owners.filter(c.hasCases);
  const skill = await p.multiselect({
    message: "Measure with which skills' cases? Each plugin is judged by what it does to these. (space to toggle)",
    options: ready.map((n) => ({ value: n, label: n })), required: true,
  });
  if (cancelled(skill)) return;
  const plugin = await p.multiselect({
    message: 'Leave out which plugins, one at a time? Each one is an extra arm of runs.',
    options: c.plugins.map((x) => ({ value: x.name, label: x.name, hint: [`${x.skills.length} skills`, ...x.hooks].join(', ') })),
    initialValues: c.plugins.map((x) => x.name), required: true,
  });
  if (cancelled(plugin)) return;
  if (!(await step('Plan', () => pluginsCommand({ skill, plugin, dryRun: true })))) return;
  const max = await budget(c.cfg);
  if (max === null) return;
  const go = await p.confirm({ message: `Start? It stops at $${max.toFixed(2)}.` });
  if (cancelled(go) || !go) return;
  await step('Plugin cost', (s) => pluginsCommand({ skill, plugin, maxCostUsd: String(max), onArm: (m) => s?.message(m) }), 'Starting');
}

/** Steps one at a time: clack has no reorder widget, so the order is the order you pick them in. */
async function pickSteps(names: string[]): Promise<string[] | null> {
  if (names.length < 2) { p.log.warn('Pick plugins or skills with at least two skills between them first.'); return null; }
  const steps: string[] = [];
  for (;;) {
    const left = names.filter((n) => !steps.includes(n));
    const v = await p.select({
      message: `Step ${steps.length + 1}${steps.length ? ` (so far: ${steps.join(' -> ')})` : ''}`,
      options: [...(steps.length >= 2 ? [{ value: '', label: 'Done' }] : []), ...left.map((n) => ({ value: n, label: n }))],
      maxItems: 12,
    });
    if (cancelled(v)) return null;
    if (v === '') return steps;
    steps.push(v);
    if (!left.length) return steps;
  }
}

/** Which plugins and own skills make up the workflow's stack. */
async function pickStack(i: Installed, w?: Workflow): Promise<{ plugins: string[]; skills: string[] } | null> {
  const plugins = await p.multiselect({
    message: 'Plugins in this workflow (the team gets these turned on)',
    options: i.plugins.map((x) => ({ value: x.id, label: x.name, hint: [`${x.skills.length} skills`, ...x.hooks, x.enabled ? '' : 'off for you'].filter(Boolean).join(', ') })),
    // a workflow may name a plugin by name or by id
    initialValues: w ? i.plugins.filter((x) => w.plugins.includes(x.id) || w.plugins.includes(x.name)).map((x) => x.id)
      : i.plugins.filter((x) => x.enabled).map((x) => x.id), required: false,
  });
  if (cancelled(plugins)) return null;
  const forks = Object.keys(w?.forks ?? {});
  const guide = w ? guideName(w) : '';
  const local = readSkills(path.resolve(WORKFLOW_SKILLS));
  const own = [...local, ...i.project, ...i.personal]
    .filter((s, k, all) => !forks.includes(s.name) && s.name !== guide && all.findIndex((x) => x.name === s.name) === k);
  if (!own.length) return { plugins, skills: w?.skills ?? [] };
  const skills = await p.multiselect({
    message: 'Your own skills in this workflow (personal ones are copied into the project on export)',
    options: own.map((s) => ({ value: s.name, label: s.name, hint: local.includes(s) ? 'workflow' : i.personal.includes(s) ? 'personal' : 'project' })),
    initialValues: w?.skills.filter((n) => own.some((s) => s.name === n)) ?? [], required: false,
  });
  if (cancelled(skills)) return null;
  return { plugins, skills: [...skills, ...forks] };
}

/** Skills a step can be: the plugins' (minus forked originals) and the workflow's own. */
const stackNames = (i: Installed, w: Pick<Workflow, 'plugins' | 'skills' | 'forks'>) => {
  const replaced = Object.values(w.forks ?? {});
  return [...i.plugins.filter((x) => w.plugins.includes(x.id) || w.plugins.includes(x.name))
    .flatMap((x) => x.skills.filter((s) => !s.manualOnly && !replaced.includes(s.name)).map((s) => s.name)), ...w.skills];
};

async function newWorkflow(i: Installed): Promise<Workflow | null> {
  const name = await p.text({ message: 'Workflow name (kebab-case, e.g. swe, frontend, data)', validate: (x) => (/^[a-z0-9][a-z0-9-]*$/.test(x ?? '') ? undefined : 'Use lower-case letters, digits and hyphens') });
  if (cancelled(name)) return null;
  const description = await p.text({ message: 'What is it for? One sentence; the agent reads it.', placeholder: 'Software engineer: plan, build test-first, verify, review' });
  if (cancelled(description)) return null;
  const st = await pickStack(i);
  if (!st) return null;
  const steps = await pickSteps(stackNames(i, st));
  if (!steps) return null;
  return { name, description: description || `The ${name} workflow.`, ...st, steps };
}

async function workflowFlow(): Promise<void> {
  const i = discover();
  let w = fs.existsSync(WORKFLOW_FILE) ? readWorkflow() : await newWorkflow(i);
  if (!w) return;
  writeWorkflow(w);
  for (;;) {
    const r = resolveWorkflow(w, i);
    p.note(formatWorkflow(w, r), `Workflow (${WORKFLOW_FILE})`, { format: (l) => l });
    const forkable = w.steps.filter((s) => s.includes(':'));
    const a = await p.select({
      message: 'What next?',
      options: [
        { value: 'steps', label: 'Change the steps' },
        { value: 'stack', label: 'Change plugins and skills' },
        forkable.length ? { value: 'fork', label: "Customize a step's skill", hint: 'copy a plugin skill into the project to change it' }
          : { value: 'fork', label: "Customize a step's skill", hint: 'no plugin skill among the steps', disabled: true },
        { value: 'test', label: 'Test the hand-offs', hint: 'does each step follow the one before? uses quota' },
        r.problems.length ? { value: 'export', label: 'Export to this project', hint: 'fix the problems first', disabled: true }
          : { value: 'export', label: 'Export to this project', hint: 'for the team: .claude/settings.json and .claude/skills' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (cancelled(a) || a === 'back') return;
    if (a === 'steps') {
      const steps = await pickSteps(stackNames(i, w));
      if (steps) writeWorkflow(w = { ...w, steps });
    } else if (a === 'stack') {
      const st = await pickStack(i, w);
      if (st) writeWorkflow(w = { ...w, ...st });
    } else if (a === 'fork') {
      const skill = await p.select({ message: 'Customize which skill?', options: forkable.map((s) => ({ value: s, label: s })) });
      if (cancelled(skill)) continue;
      const as = await p.text({ message: 'Name for your copy', initialValue: `${w.name}-${skill.slice(skill.indexOf(':') + 1)}`,
        validate: (x) => (/^[a-z0-9][a-z0-9-]*$/.test(x ?? '') ? undefined : 'kebab-case') });
      if (cancelled(as)) continue;
      if (await step('Customize', () => workflowFork(skill, { as }))) {
        w = readWorkflow();
        const open = await p.confirm({ message: `Open ${WORKFLOW_SKILLS}/${as}/SKILL.md to edit it?` });
        if (!cancelled(open) && open) openFile(path.resolve(WORKFLOW_SKILLS, as, 'SKILL.md'));
      }
    } else if (a === 'test') {
      const mine = await p.confirm({ message: 'Also run on your own setup with the workflow on top? (doubles the runs; shows whether your plugins get in the way)', initialValue: false });
      if (cancelled(mine)) continue;
      if (!(await step('Plan', () => workflowTest({ mine, dryRun: true })))) continue;
      const max = await budget(loadConfig(process.cwd(), {}));
      if (max === null) continue;
      await step('Hand-offs', (s) => workflowTest({ mine, maxCostUsd: String(max), onArm: (m) => s?.message(m) }), 'Writing missing cases, then running');
    } else if (a === 'export') {
      if (!(await step('Export plan', () => workflowExport({})))) continue;
      const ok = await p.confirm({ message: 'Write these into the project?', initialValue: false });
      if (!cancelled(ok) && ok) await step('Export', () => workflowExport({ apply: true }));
    }
  }
}

function menu(c: Ctx) {
  const missing = c.owners.filter((n) => !c.hasCases(n)).length;
  const suggested = missing === c.owners.length ? (c.cfg.stack === 'folder' ? 'init' : 'stack') : !c.last ? 'run' : c.fixable.length ? 'fix' : 'run';
  return p.select({
    message: 'What do you want to do?',
    initialValue: suggested,
    options: [
      { value: 'stack', label: 'Show my Claude Code setup', hint: 'free: plugins, hooks and skills that load here' },
      { value: 'scan', label: 'Scan skills', hint: 'free: static checks and likely rivals' },
      { value: 'init', label: 'Write test cases', hint: missing ? `${missing} skill(s) without cases, one model call each` : 'every skill has cases' },
      missing === c.owners.length
        ? { value: 'run', label: 'Run tests', hint: 'write test cases first', disabled: true }
        : { value: 'run', label: 'Run tests', hint: 'stack arm, then solo arm where needed; uses quota' },
      c.report
        ? { value: 'report', label: 'Open last report', hint: rel(c.report) }
        : { value: 'report', label: 'Open last report', hint: 'no run yet', disabled: true },
      c.fixable.length
        ? { value: 'fix', label: 'Fix a skill', hint: c.fixable.map((s) => s.name).join(', ') }
        : { value: 'fix', label: 'Fix a skill', hint: c.last ? 'nothing to fix in the last run' : 'no run yet', disabled: true },
      c.cfg.stack === 'folder' ? { value: 'plugins', label: 'Measure plugin cost', hint: 'needs the installed stack; this project tests one folder', disabled: true }
        : !c.plugins.length ? { value: 'plugins', label: 'Measure plugin cost', hint: 'no enabled plugins', disabled: true }
        : missing === c.owners.length ? { value: 'plugins', label: 'Measure plugin cost', hint: 'write test cases first', disabled: true }
        : { value: 'plugins', label: 'Measure plugin cost', hint: `${c.plugins.length} plugins, one arm each; uses quota` },
      fs.existsSync(LOCK_FILE)
        ? { value: 'check', label: 'Check lockfile', hint: 'free: did a skill or Claude Code change since the last run?' }
        : { value: 'check', label: 'Check lockfile', hint: 'no lockfile yet', disabled: true },
      { value: 'workflow', label: 'Build a workflow', hint: fs.existsSync(WORKFLOW_FILE) ? `edit, test or export ${WORKFLOW_FILE}` : 'pick plugins, skills and steps for a role, test them, share them' },
      { value: 'quit', label: 'Quit' },
    ],
  });
}

export async function tui(): Promise<void> {
  p.intro(`stackcheck ${VERSION}`);
  let c: Ctx;
  try { c = context(); } catch (e) {
    p.log.error(e instanceof SetupError ? e.message : String(e));
    p.outro('Run stackcheck from your project root. `stackcheck stack` shows what it finds; set "skillsDir" in stackcheck.config.json to test one folder.');
    process.exitCode = 3;
    return;
  }
  const bad = c.last?.skills.filter((s) => s.verdict !== 'healthy').map((s) => `${s.name} ${s.verdict}`) ?? [];
  const last = !c.last ? ', no run yet' : bad.length ? `. Last run: ${bad.join(', ')}` : `. Last run: ${c.last.skills.length} tested, all healthy`;
  p.log.info(`${c.sr.skills.length} skills in ${c.where}, model ${c.cfg.model}${last}`);
  for (;;) {
    const choice = await menu(c);
    if (cancelled(choice) || choice === 'quit') break;
    try {
      if (choice === 'stack') { const s = inspect(); p.note(formatStack(s.installed, s.sr), 'Your setup', { format: (l) => l }); }
      else if (choice === 'scan') p.note(formatScan(c.sr), 'Scan', { format: (l) => l });
      else if (choice === 'init') await initFlow(c);
      else if (choice === 'plugins') await pluginsFlow(c);
      else if (choice === 'workflow') await workflowFlow();
      else if (choice === 'run') await runFlow(c);
      else if (choice === 'report') openFile(c.report!);
      else if (choice === 'fix') await fixFlow(c);
      else if (choice === 'check') await step('Lockfile', () => checkCommand({}));
    } catch (e) {
      p.log.error(e instanceof SetupError ? e.message : String((e as Error).stack ?? e));
    }
    try { c = context(); } catch (e) { // cases, results and the lockfile may have changed
      p.log.error(e instanceof SetupError ? e.message : String(e));
      break;
    }
  }
  process.exitCode = 0;
  p.outro('Done. Every menu item is also a command: stackcheck --help');
}
