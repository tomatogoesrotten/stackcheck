#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { analyze, exitCode } from './analyze.js';
import { initSkill, loadCases } from './cases.js';
import { applyFix, draftFix, verifyFix } from './fix.js';
import { buildLock, checkLock, readSources, type InstructionsLock } from './lock.js';
import { formatDryRun, formatTable, renderHtml, renderReport } from './report.js';
import { runArms, type RunConfig } from './run.js';
import { codexVersion, execCodex } from './codex.js';
import { checkVersion, execClaude } from './runner.js';
import { fileKey } from './build.js';
import { formatPluginDryRun, formatPluginReport, pluginCost, pluginExitCode } from './plugins.js';
import { formatScan } from './scan.js';
import { claudeDir, discover, formatStack, inspect, loadStack, pluginVersions } from './stack.js';
import { DEFAULT_CONFIG, EST_GEN_USD, EST_RUN_USD_INSTALLED, SetupError, VERSION } from './types.js';
import {
  HANDOFFS_ROOT, WORKFLOW_FILE, WORKFLOW_SKILLS, applyExport, exportPlan, forkSkill, formatWorkflow, formatWorkflowResult,
  generateHandoff, loadHandoffs, pairs, readWorkflow, resolveWorkflow, testWorkflow, workflowStack, writeWorkflow, type Workflow,
} from './workflow.js';
import type { Analysis, Config, FixDraft, Lockfile, Skill } from './types.js';

export type Flags = Partial<Omit<Config, 'thresholds'>> & { thresholds?: Partial<Config['thresholds']> };

export function loadConfig(cwd: string, flags: Flags): Config {
  const file = path.join(cwd, 'stackcheck.config.json');
  const fromFile: Flags = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const defined = (f: Flags): Flags => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
  const cfg: Config = {
    ...DEFAULT_CONFIG, ...defined(fromFile), ...defined(flags),
    thresholds: { ...DEFAULT_CONFIG.thresholds, ...fromFile.thresholds, ...flags.thresholds },
  };
  // Naming a skills folder means "test this folder": a --skills flag always (flags beat the file), skillsDir in the
  // file unless the file also sets stack. Codex only tests folders, so it defaults to one.
  if (!flags.stack && (flags.skillsDir !== undefined
    || (!fromFile.stack && (fromFile.skillsDir !== undefined || cfg.harness === 'codex')))) cfg.stack = 'folder';
  if (cfg.harness !== 'claude' && cfg.harness !== 'codex') throw new SetupError(`Unknown harness "${cfg.harness}": use claude or codex.`);
  if (!['folder', 'installed', 'workflow'].includes(cfg.stack)) throw new SetupError(`Unknown stack "${cfg.stack}": use installed, workflow or folder.`);
  if (cfg.harness === 'codex' && cfg.stack !== 'folder') throw new SetupError('The Codex harness tests a skills folder only. Pass --skills <dir> or --stack folder.');
  return cfg;
}

export interface Opts {
  skills?: string; skill?: string[]; model?: string; judgeModel?: string; runs?: string; maxCostUsd?: string;
  concurrency?: string; allowTools?: string[]; dryRun?: boolean; force?: boolean; casesPerSkill?: string;
  harness?: string; instructions?: string; stack?: string; plugin?: string[];
  onArm?: (msg: string) => void; // TUI progress
}

function flagsOf(o: Opts): Flags {
  const n = (v?: string) => {
    if (v === undefined) return undefined;
    const x = Number(v);
    if (!Number.isFinite(x) || x <= 0) throw new SetupError(`Expected a positive number, got "${v}".`);
    return x;
  };
  return {
    skillsDir: o.skills, model: o.model, judgeModel: o.judgeModel, runs: n(o.runs), maxCostUsd: n(o.maxCostUsd),
    concurrency: n(o.concurrency), allowTools: o.allowTools, casesPerSkill: n(o.casesPerSkill),
    harness: o.harness as Config['harness'] | undefined, instructions: o.instructions,
    stack: o.stack as Config['stack'] | undefined,
  };
}

function shared(c: Command): Command {
  return c
    .option('--stack <kind>', 'installed (default: plugins, personal and project skills) or folder')
    .option('--skills <dir>', 'test only this skills folder (sets --stack folder)')
    .option('--skill <name...>', 'only these skills')
    .option('--model <model>', 'model that runs the cases (default sonnet)')
    .option('--judge-model <model>', 'model for llm graders (default haiku)')
    .option('--runs <n>', 'runs per case in each arm (default 3)')
    .option('--max-cost-usd <usd>', 'spend limit; required by run and fix --verify')
    .option('--concurrency <n>', 'runs in parallel, 1 to 8 (default 4)')
    .option('--allow-tools <tools...>', 'tools the agent may use (default Write Edit)')
    .option('--dry-run', 'show the plan and cost estimate; no model calls')
    .option('--harness <agent>', 'claude (default) or codex')
    .option('--instructions <file>', 'project instructions (e.g. CLAUDE.md) given to the agent in both arms');
}

export const CASES_ROOT = 'stackcheck/cases';
export const LOCK_FILE = 'stackcheck.lock.json';

const hasCases = (name: string) => loadCases(path.resolve(CASES_ROOT), name).length > 0;

/**
 * Version check, the stack, and the owners to test: non-manual skills, filtered by --skill. Without --skill a
 * folder stack tests every skill, and the installed stack (dozens of plugin skills) only the ones that have cases.
 */
async function setup(o: Opts, runsAgent: boolean) {
  const cfg = loadConfig(process.cwd(), flagsOf(o));
  await checkVersion(execClaude); // also needed with codex: generator and llm judge
  if (cfg.harness === 'codex' && runsAgent && !o.dryRun) await codexVersion(execCodex);
  const st = loadStack(cfg);
  const sr = st.sr;
  // in a whole setup, a bad name elsewhere (say in a personal skill) only matters when that skill is tested
  const clash = sr.findings.filter((f) => (f.kind === 'duplicate-name' || f.kind === 'invalid-name')
    && (cfg.stack === 'folder' || !o.skill || f.skills.some((n) => o.skill!.includes(n))));
  if (clash.length) throw new SetupError(`Fix these skill names first:\n${clash.map((f) => `  ${f.message}`).join('\n')}`);
  const unknown = (o.skill ?? []).filter((n) => !sr.skills.some((s) => s.name === n));
  if (unknown.length) throw new SetupError(`Unknown skill: ${unknown.join(', ')}${cfg.stack !== 'folder' ? '. Plugin skills are named <plugin>:<skill>; `stackcheck scan` lists them.' : ''}`);
  const testable = sr.skills.filter((s) => !s.manualOnly && (!o.skill || o.skill.includes(s.name)));
  if (testable.length === 0) throw new SetupError('Nothing to test: every selected skill is manual-only.');
  instructionsLock(cfg); // fails early when the file is missing
  return { cfg, sr, st, testable };
}

/** Owners for a run: --skill as given; else the whole folder, or the installed skills that have cases. */
function runOwners(o: Opts, cfg: Config, testable: Skill[]): Skill[] {
  if (o.skill || cfg.stack === 'folder') return testable;
  const ready = testable.filter((s) => hasCases(s.name));
  if (!ready.length) throw new SetupError('No skill in your setup has test cases yet. Pick a few: `stackcheck init --skill <name> ...` (`stackcheck scan` lists the names).');
  return ready;
}

function instructionsLock(cfg: Config): InstructionsLock {
  if (!cfg.instructions) return undefined;
  if (!fs.existsSync(cfg.instructions)) throw new SetupError(`Instructions file not found: ${cfg.instructions}`);
  const hash = createHash('sha256').update(fs.readFileSync(cfg.instructions)).digest('hex');
  return { path: cfg.instructions.split(path.sep).join('/'), hash: `sha256:${hash}` };
}

function requireBudget(cfg: Config): RunConfig {
  if (cfg.maxCostUsd === undefined) throw new SetupError('--max-cost-usd is required (or set maxCostUsd in stackcheck.config.json).');
  return { ...cfg, maxCostUsd: cfg.maxCostUsd };
}

const timestamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');

export async function runCommand(o: Opts): Promise<void> {
  const { cfg, sr, st, testable } = await setup(o, true);
  const owners = runOwners(o, cfg, testable);
  const cases = owners.flatMap((s) => loadCases(path.resolve(CASES_ROOT), s.name));
  const missing = owners.filter((s) => !cases.some((c) => c.owner === s.name)).map((s) => s.name);
  if (missing.length) throw new SetupError(`No cases for: ${missing.join(', ')}. Run \`stackcheck init${cfg.stack === 'folder' ? '' : ` --skill ${missing.join(' ')}`}\` to generate them in ${CASES_ROOT}/.`);
  if (o.dryRun) {
    console.log(formatDryRun(owners.map((s) => ({ name: s.name, cases: cases.filter((c) => c.owner === s.name).map((c) => c.name) })), cfg));
    return;
  }
  const rc = requireBudget(cfg);
  const outDir = path.resolve('.stackcheck/results', timestamp());
  const arms = await runArms(execClaude, rc, sr.skills, cases, outDir, path.resolve('.stackcheck/build'), sr.rivals, o.onArm, st.plugins, st.pins);
  const a = analyze({ stack: arms.stack, solo: arms.solo, owners: owners.map((s) => s.name), cfg,
    claudeVersion: arms.claudeVersion, costUsd: arms.costUsd, partial: arms.partial });
  fs.writeFileSync(path.join(outDir, 'analysis.json'), JSON.stringify(a, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.md'), renderReport(a, arms.stack, CASES_ROOT));
  fs.writeFileSync(path.join(outDir, 'report.html'), renderHtml(a, arms.stack, CASES_ROOT));
  // ponytail: a --skill run tests only part of the stack, so it leaves the lockfile alone
  if (!o.skill) {
    const plugins = cfg.stack !== 'folder' ? pluginVersions(st.plugins) : undefined;
    fs.writeFileSync(LOCK_FILE, JSON.stringify(buildLock(a, sr.skills, readSources(process.cwd()), new Date(), instructionsLock(cfg), plugins, cfg.stack), null, 2) + '\n');
  }
  console.log(formatTable(a));
  console.log(`Report: ${path.relative(process.cwd(), path.join(outDir, 'report.md'))} (and report.html)`);
  process.exitCode = exitCode(a);
}

export async function initCommand(o: Opts): Promise<void> {
  const { cfg, testable: owners } = await setup(o, false);
  if (!o.skill && cfg.stack !== 'folder') {
    throw new SetupError(`Your setup has ${owners.length} skills; pick the ones to write cases for: \`stackcheck init --skill <name> ...\` (\`stackcheck scan\` lists them, one model call each).`);
  }
  if (o.dryRun) {
    console.log(`One generator call per skill without cases (${cfg.casesPerSkill} cases each, model ${cfg.model}):`);
    for (const s of owners) console.log(`  ${s.name}${loadCases(path.resolve(CASES_ROOT), s.name).length && !o.force ? ' (has cases, skipped)' : ''}`);
    return;
  }
  let cost = 0;
  // ponytail: one skill at a time; parallelise if init on large stacks gets slow
  for (const s of owners) {
    const r = await initSkill(execClaude, s, cfg, path.resolve(CASES_ROOT), Boolean(o.force));
    cost += r.costUsd;
    console.log(r.status === 'written' ? `${s.name}: wrote ${cfg.casesPerSkill} cases to ${CASES_ROOT}/${fileKey(s.name)}/`
      : `${s.name}: has cases, skipped (--force regenerates)`);
  }
  console.log(`Notional cost: $${cost.toFixed(2)}`);
}

/** The newest results folder that holds an analysis, if any. */
export function lastRunDir(): string | undefined {
  const root = path.resolve('.stackcheck/results');
  const runs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'analysis.json'))).sort() : [];
  return runs.length ? path.join(root, runs[runs.length - 1]!) : undefined;
}

export function lastAnalysis(): Analysis {
  const dir = lastRunDir();
  if (!dir) throw new SetupError('No earlier run found. Run `stackcheck run` first.');
  return JSON.parse(fs.readFileSync(path.join(dir, 'analysis.json'), 'utf8')) as Analysis;
}

export async function fixCommand(name: string, o: Opts & { verify?: boolean; apply?: boolean }): Promise<void> {
  const { cfg, sr, st } = await setup(o, Boolean(o.verify));
  const prev = lastAnalysis().skills.find((s) => s.name === name);
  if (!prev?.rival) throw new SetupError(`${name} has no named rival in the last run (verdict: ${prev?.verdict ?? 'not tested'}). Nothing to fix.`);
  const owner = sr.skills.find((s) => s.name === name), rival = sr.skills.find((s) => s.name === prev.rival);
  if (!owner || !rival) throw new SetupError(`${name} or ${prev.rival} is no longer in ${cfg.skillsDir}.`);
  const fixDir = path.resolve('.stackcheck/fixes', fileKey(name));
  let draft: FixDraft;
  if (o.apply && !o.verify) {
    const f = path.join(fixDir, 'fix.json');
    if (!fs.existsSync(f)) throw new SetupError(`No drafted fix for ${name}. Run \`stackcheck fix ${name} --verify\` first.`);
    draft = JSON.parse(fs.readFileSync(f, 'utf8')) as FixDraft;
  } else {
    const d = await draftFix(execClaude, owner, rival, cfg.model, fixDir);
    draft = d.draft;
    console.log([`Drafts for ${name} (rival ${rival.name}) in ${path.relative(process.cwd(), fixDir)}/  (notional $${d.costUsd.toFixed(2)})`,
      `  ${name} description: ${draft.ownerDescription}`, `  ${rival.name} description: ${draft.rivalDescription}`,
      `  Guard hook deny reason: ${draft.denyReason}`, `  Option: remove ${rival.name} if one skill is enough (not tested).`, ''].join('\n'));
    if (o.verify) {
      const cases = [owner, rival].flatMap((s) => loadCases(path.resolve(CASES_ROOT), s.name));
      const v = await verifyFix(execClaude, draft, lastAnalysis(), requireBudget(cfg), sr.skills, cases,
        path.resolve('.stackcheck/results', timestamp()), path.resolve('.stackcheck/build'), st.plugins, st.pins);
      console.log(v.text);
      draft.verified = v.verified;
      fs.writeFileSync(path.join(fixDir, 'fix.json'), JSON.stringify(draft, null, 2) + '\n');
      process.exitCode = v.verified ? 0 : v.partial ? 2 : 1;
    }
  }
  if (o.apply && o.verify && !draft.verified) console.log("Nothing applied: no fix verified.");
  else if (o.apply) {
    const changed = applyFix(draft, sr.skills, process.cwd());
    console.log(`Applied the ${draft.verified} fix:\n${changed.map((c) => `  ${c}`).join('\n') || '  (already in place)'}`);
    if (draft.verified === 'hook') console.log(`Lighter pin for personal or project skills: set "${rival.name}": "user-invocable-only" under skillOverrides in settings (not testable in an eval run).`);
  }
}

export async function checkCommand(o: Opts): Promise<void> {
  if (!fs.existsSync(LOCK_FILE)) throw new SetupError(`No ${LOCK_FILE} here. Run \`stackcheck run\` first.`);
  const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')) as Lockfile;
  // check the stack the lockfile was written for (no stack field: a folder, as before 0.2)
  const cfg = loadConfig(process.cwd(), { ...flagsOf(o), stack: (o.stack as Config['stack'] | undefined) ?? lock.stack ?? 'folder' });
  const version = lock.harness === 'codex' ? await codexVersion(execCodex) : await checkVersion(execClaude);
  const st = loadStack(cfg);
  const reasons = checkLock(lock, st.skills, version, instructionsLock(cfg), cfg.stack === 'folder' ? undefined : pluginVersions(st.plugins));
  console.log(reasons.length ? `${LOCK_FILE} is stale:\n${reasons.map((r) => `  ${r}`).join('\n')}` : `${LOCK_FILE} is current.`);
  if (reasons.length && cfg.stack === 'installed') console.log('This lockfile describes the setup on the machine that wrote it (plugins and personal skills). For CI, test a folder or a workflow.');
  process.exitCode = reasons.length ? 1 : 0;
}

/** One arm with every plugin, then one per plugin left out: what each plugin costs and does to the other skills. */
export async function pluginsCommand(o: Opts): Promise<void> {
  const { cfg, st, testable } = await setup(o, true);
  if (cfg.stack === 'folder') throw new SetupError('`plugins` measures plugins: use your installed setup or a workflow. Drop --skills (or skillsDir in the config), or pass --stack installed.');
  const unknown = (o.plugin ?? []).filter((n) => !st.plugins.some((p) => p.name === n || p.id === n));
  if (unknown.length) throw new SetupError(`Not an enabled plugin: ${unknown.join(', ')}. \`stackcheck stack\` lists them.`);
  if (!st.plugins.length) throw new SetupError('No enabled plugins to measure.');
  const owners = runOwners(o, cfg, testable);
  const cases = owners.flatMap((s) => loadCases(path.resolve(CASES_ROOT), s.name));
  const missing = owners.filter((s) => !cases.some((c) => c.owner === s.name)).map((s) => s.name);
  if (missing.length) throw new SetupError(`No cases for: ${missing.join(', ')}. Run \`stackcheck init --skill ${missing.join(' ')}\` first.`);
  if (o.dryRun) { console.log(formatPluginDryRun(st, cases, cfg.runs, cfg.concurrency, o.plugin)); return; }
  const outDir = path.resolve('.stackcheck/results', timestamp());
  const r = await pluginCost(execClaude, requireBudget(cfg), st, cases, outDir, path.resolve('.stackcheck/build'), o.plugin, o.onArm);
  const text = formatPluginReport(r);
  fs.writeFileSync(path.join(outDir, 'plugins.json'), JSON.stringify(r, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'plugins.md'), `# Plugin cost\n\nSkills tested: ${owners.map((s) => s.name).join(', ')}\n\n\`\`\`\n${text}\n\`\`\`\n`);
  console.log(text);
  console.log(`Report: ${path.relative(process.cwd(), path.join(outDir, 'plugins.md'))}`);
  process.exitCode = pluginExitCode(r);
}

export function workflowShow(): void {
  const w = readWorkflow();
  const r = resolveWorkflow(w, discover());
  console.log(formatWorkflow(w, r));
  process.exitCode = r.problems.length ? 1 : 0;
}

export interface WorkflowInit { name: string; description?: string; plugin?: string[]; skill?: string[]; step: string[]; force?: boolean }

/** Start a workflow from its steps. The plugins that own a step and the steps without a plugin are always in; --plugin and --skill add more. */
export function workflowInit(o: WorkflowInit): void {
  if (fs.existsSync(WORKFLOW_FILE) && !o.force) throw new SetupError(`${WORKFLOW_FILE} exists; pass --force to replace it.`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.name)) throw new SetupError(`"${o.name}" is not a valid workflow name (kebab-case).`);
  const installed = discover();
  const owner = (s: string) => installed.plugins.find((p) => p.skills.some((x) => x.name === s));
  const plugins = [...new Set([...o.step.map(owner).filter((p) => p !== undefined).map((p) => p.id), ...(o.plugin ?? [])])];
  const w: Workflow = { name: o.name, description: o.description ?? `The ${o.name} workflow.`, plugins,
    skills: [...new Set([...o.step.filter((s) => !owner(s)), ...(o.skill ?? [])])], steps: o.step };
  const r = resolveWorkflow(w, installed);
  writeWorkflow(w);
  console.log(`Wrote ${WORKFLOW_FILE}.\n\n${formatWorkflow(w, r)}`);
  process.exitCode = r.problems.length ? 1 : 0;
}

/** Copy a plugin skill into stackcheck/skills so it can be changed; the workflow uses the copy from then on. */
export function workflowFork(skill: string, o: { as?: string }): void {
  const w = readWorkflow();
  const original = discover().plugins.flatMap((p) => p.skills).find((s) => s.name === skill);
  if (!original) throw new SetupError(`${skill} is not an installed plugin skill (names look like <plugin>:<skill>).`);
  // not the bare name: the hook that blocks the original matches its short name too
  const as = o.as ?? `${w.name}-${skill.slice(skill.indexOf(':') + 1)}`;
  writeWorkflow(forkSkill(w, original, as));
  console.log([`Copied ${skill} to ${WORKFLOW_SKILLS}/${as}/. Change its SKILL.md as you like.`,
    `The workflow now uses ${as}. In tests and after export, a hook blocks ${skill} so the agent loads ${as} instead.`].join('\n'));
}

/** Hand-off cases for each pair of steps (written when missing), run on the workflow's stack and optionally on yours. */
export async function workflowTest(o: Opts & { mine?: boolean }): Promise<void> {
  const cfg = loadConfig(process.cwd(), { ...flagsOf(o), stack: 'workflow' });
  await checkVersion(execClaude);
  const w = readWorkflow();
  if (w.steps.length < 2) throw new SetupError('A workflow needs at least two steps to test hand-offs between them.');
  const team = workflowStack(process.cwd(), false, claudeDir());
  const have = loadHandoffs(w);
  const missing = pairs(w).filter(([a, b]) => !have.some((c) => c.owner === a && c.next === b));
  const arms = o.mine ? 2 : 1;
  if (o.dryRun) {
    const n = have.length + missing.length * cfg.casesPerSkill;
    const usd = n * cfg.runs * arms * EST_RUN_USD_INSTALLED + missing.length * EST_GEN_USD;
    console.log([...pairs(w).map(([a, b]) => `${a} -> ${b}: ${missing.some(([x, y]) => x === a && y === b) ? `no cases yet, ${cfg.casesPerSkill} to write (one model call)` : `${have.filter((c) => c.owner === a && c.next === b).length} cases`}`),
      '', `Runs: ${n * cfg.runs * arms} (${n} cases x ${cfg.runs} runs${o.mine ? ' x 2 stacks' : ''})`,
      `Estimated notional cost: up to $${usd.toFixed(2)}${missing.length ? ` (including ${missing.length} case-writing calls)` : ''}`].join('\n'));
    return;
  }
  const rc = requireBudget(cfg);
  let spent = 0;
  for (const [a, b] of missing) {
    if (rc.maxCostUsd - spent < EST_GEN_USD) throw new SetupError('The budget ran out while writing hand-off cases (the ones written so far are kept). Run again with a higher --max-cost-usd.');
    const find = (n: string) => team.skills.find((s) => s.name === n)!;
    spent += await generateHandoff(execClaude, find(a), find(b), cfg.casesPerSkill, cfg.model);
    console.log(`${a} -> ${b}: wrote ${cfg.casesPerSkill} hand-off cases to ${HANDOFFS_ROOT}/. Read them before trusting a verdict.`);
  }
  if (rc.maxCostUsd - spent < EST_RUN_USD_INSTALLED) throw new SetupError(`The cases are written ($${spent.toFixed(2)}), but too little budget is left for any run. Run again to test them.`);
  const outDir = path.resolve('.stackcheck/results', timestamp());
  const r = await testWorkflow(execClaude, { ...rc, maxCostUsd: rc.maxCostUsd - spent }, team, loadHandoffs(w), outDir,
    path.resolve('.stackcheck/build'), o.mine ? workflowStack(process.cwd(), true, claudeDir()) : undefined, o.onArm);
  r.costUsd += spent;
  const text = formatWorkflowResult(r);
  fs.writeFileSync(path.join(outDir, 'workflow.json'), JSON.stringify(r, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'workflow.md'), `# ${w.name} workflow hand-offs\n\n\`\`\`\n${text}\n\`\`\`\n`);
  console.log(text);
  console.log(`Report: ${path.relative(process.cwd(), path.join(outDir, 'workflow.md'))}`);
  process.exitCode = r.team.some((s) => s.verdict !== 'hands-off' && s.verdict !== 'inconclusive') ? 1 : r.partial || r.team.some((s) => s.verdict === 'inconclusive') ? 2 : 0;
}

/** What export writes into the project; with apply, write it. */
export function workflowExport(o: { apply?: boolean; force?: boolean }): void {
  const w = readWorkflow();
  const r = resolveWorkflow(w, discover());
  if (r.problems.length) throw new SetupError(`Fix the workflow first:\n${r.problems.map((x) => `  ${x}`).join('\n')}`);
  const plan = exportPlan(w, r);
  const rel = (f: string) => path.relative(process.cwd(), f);
  console.log([`Export of the ${w.name} workflow:`,
    ...plan.writes.map((x) => `  write ${rel(x.file)}`), ...plan.copies.map((c) => `  ${c.replace ? 'REPLACE (the project copy differs)' : 'copy'} ${rel(c.from)} -> ${rel(c.to)}`),
    `  .claude/settings.json turns on: ${r.plugins.map((p) => p.id).join(', ') || 'no plugins'}`,
    ...plan.notes.map((n) => `  note: ${n}`)].join('\n'));
  if (!o.apply) { console.log('\nNothing written. Run `stackcheck workflow export --apply` to write it.'); return; }
  applyExport(plan, o.force);
  console.log('\nWritten. Commit .claude/ so the team gets it: Claude Code asks each teammate to install the listed plugins when they trust the project.');
}

async function startTui(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SetupError('The interactive menu needs a terminal. See stackcheck --help for the commands.');
  await (await import('./tui.js')).tui();
}

export function buildProgram(): Command {
  const program = new Command().name('stackcheck').version(VERSION)
    .description('Run with no command in a terminal for the interactive menu.')
    .helpCommand(true) // a root action would otherwise drop `stackcheck help <command>`
    .allowExcessArguments()
    .action(async () => {
      if (program.args.length) program.error(`error: unknown command '${program.args[0]}'`);
      if (!process.stdin.isTTY || !process.stdout.isTTY) return program.help();
      await startTui();
    });
  program.command('tui').description('interactive menu (same as stackcheck with no command)').action(startTui);
  shared(program.command('scan').description('static checks and likely rivals; no model calls')).action((o: Opts) => {
    console.log(formatScan(loadStack(loadConfig(process.cwd(), flagsOf(o))).sr));
  });
  program.command('stack').description('your real Claude Code setup: plugins, hooks, personal and project skills; no model calls')
    .action(() => { const cfg = loadConfig(process.cwd(), {}); const { installed, sr } = inspect(process.cwd(), claudeDir(), cfg.stack === 'folder' ? '.claude/skills' : cfg.skillsDir); console.log(formatStack(installed, sr)); });
  shared(program.command('init').description('write test cases for skills that have none; one model call per skill'))
    .option('--force', 'regenerate cases that already exist')
    .option('--cases-per-skill <n>', 'cases per skill (default 3)').action((o: Opts) => initCommand(o));
  shared(program.command('run').description('test the stack; writes the report and the lockfile')).action((o: Opts) => runCommand(o));
  shared(program.command('fix <skill>').description('draft fixes for a shadowed or degraded skill'))
    .option('--verify', 're-run the affected cases with each fix')
    .option('--apply', 'write the verified fix into your skills or settings').action(fixCommand);
  shared(program.command('check').description('is stackcheck.lock.json still current? no model calls')).action((o: Opts) => checkCommand(o));
  shared(program.command('plugins').description('what each enabled plugin costs and does to your other skills; one arm per plugin left out'))
    .option('--plugin <name...>', 'only leave out these plugins').action((o: Opts) => pluginsCommand(o));
  const wf = program.command('workflow').description(`a role's workflow: its plugins, skills and steps, in ${WORKFLOW_FILE}`);
  wf.command('show', { isDefault: true }).description('show the workflow and whether it matches what is installed; no model calls').action(workflowShow);
  wf.command('init').description('start a workflow from its steps')
    .requiredOption('--name <name>', 'kebab-case name, e.g. swe')
    .requiredOption('--step <skill...>', 'skills in order; plugin skills as <plugin>:<skill>')
    .option('--description <text>', 'what the workflow is for')
    .option('--plugin <id...>', 'plugins in the stack (default: the ones that own a step)')
    .option('--skill <name...>', 'personal or project skills in the stack (default: the steps without a plugin)')
    .option('--force', 'replace an existing workflow').action(workflowInit);
  wf.command('fork <skill>').description('copy a plugin skill into stackcheck/skills to change it; the workflow uses the copy')
    .option('--as <name>', 'name of the copy (default: the skill name without the plugin)').action(workflowFork);
  shared(wf.command('test').description("hand-off tests: does each step's skill follow the one before? writes missing cases first"))
    .option('--mine', 'also run on your own setup with the workflow on top').action((o: Opts & { mine?: boolean }) => workflowTest(o));
  wf.command('export').description('write the workflow into the project (.claude/settings.json and .claude/skills) for the team')
    .option('--apply', 'write it; without this, only show what would change')
    .option('--force', "with --apply: replace project skills that differ from the workflow's copy").action(workflowExport);
  return program;
}

async function main(): Promise<void> {
  try {
    await buildProgram().parseAsync(process.argv);
  } catch (e) {
    // every failure is exit 3, so CI never mistakes a crash for exit 1 (a finding)
    console.error(e instanceof SetupError ? e.message : e);
    process.exit(3);
  }
}

// realpath: npx runs the bin through a symlink in node_modules/.bin
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  // not awaited: tui.js imports this module, and a pending top-level await here would deadlock its import
  void main();
}
