#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { analyze, exitCode } from './analyze.js';
import { initSkill, loadCases } from './cases.js';
import { buildLock, checkLock, readSources } from './lock.js';
import { formatDryRun, formatTable, renderReport } from './report.js';
import { runArms, type RunConfig } from './run.js';
import { checkVersion, execClaude } from './runner.js';
import { formatScan, scan } from './scan.js';
import { DEFAULT_CONFIG, SetupError, VERSION } from './types.js';
import type { Config, Lockfile } from './types.js';

export type Flags = Partial<Omit<Config, 'thresholds'>> & { thresholds?: Partial<Config['thresholds']> };

export function loadConfig(cwd: string, flags: Flags): Config {
  const file = path.join(cwd, 'stackcheck.config.json');
  const fromFile: Flags = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const defined = (f: Flags): Flags => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
  return {
    ...DEFAULT_CONFIG, ...defined(fromFile), ...defined(flags),
    thresholds: { ...DEFAULT_CONFIG.thresholds, ...fromFile.thresholds, ...flags.thresholds },
  };
}

interface Opts {
  skills?: string; skill?: string[]; model?: string; judgeModel?: string; runs?: string; maxCostUsd?: string;
  concurrency?: string; allowTools?: string[]; dryRun?: boolean; force?: boolean; casesPerSkill?: string;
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
  };
}

function shared(c: Command): Command {
  return c
    .option('--skills <dir>', 'skills folder')
    .option('--skill <name...>', 'limit to these skills')
    .option('--model <model>').option('--judge-model <model>')
    .option('--runs <n>').option('--max-cost-usd <usd>').option('--concurrency <n>')
    .option('--allow-tools <tools...>').option('--dry-run');
}

function stub(c: Command): Command {
  return c.action(() => { console.log('not implemented yet'); process.exitCode = 3; });
}

const CASES_ROOT = 'stackcheck/cases';
const LOCK_FILE = 'stackcheck.lock.json';

/** Version check, scan, and the owners to test (non-manual skills, filtered by --skill). */
async function setup(o: Opts) {
  const cfg = loadConfig(process.cwd(), flagsOf(o));
  await checkVersion(execClaude);
  const sr = scan(path.resolve(cfg.skillsDir));
  const clash = sr.findings.filter((f) => f.kind === 'duplicate-name' || f.kind === 'invalid-name');
  if (clash.length) throw new SetupError(`Fix these skill names first:\n${clash.map((f) => `  ${f.message}`).join('\n')}`);
  const unknown = (o.skill ?? []).filter((n) => !sr.skills.some((s) => s.name === n));
  if (unknown.length) throw new SetupError(`Unknown skill: ${unknown.join(', ')}`);
  const owners = sr.skills.filter((s) => !s.manualOnly && (!o.skill || o.skill.includes(s.name)));
  if (owners.length === 0) throw new SetupError('Nothing to test: every selected skill is manual-only.');
  return { cfg, sr, owners };
}

function requireBudget(cfg: Config): RunConfig {
  if (cfg.maxCostUsd === undefined) throw new SetupError('--max-cost-usd is required (or set maxCostUsd in stackcheck.config.json).');
  return { ...cfg, maxCostUsd: cfg.maxCostUsd };
}

const timestamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');

async function runCommand(o: Opts): Promise<void> {
  const { cfg, sr, owners } = await setup(o);
  const cases = owners.flatMap((s) => loadCases(path.resolve(CASES_ROOT), s.name));
  const missing = owners.filter((s) => !cases.some((c) => c.owner === s.name)).map((s) => s.name);
  if (missing.length) throw new SetupError(`No cases for: ${missing.join(', ')}. Run \`stackcheck init\` to generate them in ${CASES_ROOT}/.`);
  if (o.dryRun) {
    console.log(formatDryRun(owners.map((s) => ({ name: s.name, cases: cases.filter((c) => c.owner === s.name).map((c) => c.name) })), cfg));
    return;
  }
  const rc = requireBudget(cfg);
  const outDir = path.resolve('.stackcheck/results', timestamp());
  const arms = await runArms(execClaude, rc, sr.skills, cases, outDir, path.resolve('.stackcheck/build'), sr.rivals);
  const a = analyze({ stack: arms.stack, solo: arms.solo, owners: owners.map((s) => s.name), cfg,
    claudeVersion: arms.claudeVersion, costUsd: arms.costUsd, partial: arms.partial });
  fs.writeFileSync(path.join(outDir, 'analysis.json'), JSON.stringify(a, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.md'), renderReport(a, arms.stack, CASES_ROOT));
  // ponytail: a --skill run tests only part of the stack, so it leaves the lockfile alone
  if (!o.skill) fs.writeFileSync(LOCK_FILE, JSON.stringify(buildLock(a, sr.skills, readSources(process.cwd()), new Date()), null, 2) + '\n');
  console.log(formatTable(a));
  console.log(`Report: ${path.relative(process.cwd(), path.join(outDir, 'report.md'))}`);
  process.exitCode = exitCode(a);
}

async function initCommand(o: Opts): Promise<void> {
  const { cfg, owners } = await setup(o);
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
    console.log(r.status === 'written' ? `${s.name}: wrote ${cfg.casesPerSkill} cases to ${CASES_ROOT}/${s.name}/`
      : `${s.name}: has cases, skipped (--force regenerates)`);
  }
  console.log(`Notional cost: $${cost.toFixed(2)}`);
}

async function checkCommand(o: Opts): Promise<void> {
  if (!fs.existsSync(LOCK_FILE)) throw new SetupError(`No ${LOCK_FILE} here. Run \`stackcheck run\` first.`);
  const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')) as Lockfile;
  const cfg = loadConfig(process.cwd(), flagsOf(o));
  const reasons = checkLock(lock, scan(path.resolve(cfg.skillsDir)).skills, await checkVersion(execClaude));
  console.log(reasons.length ? `${LOCK_FILE} is stale:\n${reasons.map((r) => `  ${r}`).join('\n')}` : `${LOCK_FILE} is current.`);
  process.exitCode = reasons.length ? 1 : 0;
}

export function buildProgram(): Command {
  const program = new Command().name('stackcheck').version(VERSION);
  shared(program.command('scan')).action((o: Opts) => {
    console.log(formatScan(scan(path.resolve(loadConfig(process.cwd(), flagsOf(o)).skillsDir))));
  });
  shared(program.command('init')).option('--force').option('--cases-per-skill <n>').action(initCommand);
  shared(program.command('run')).action(runCommand);
  stub(shared(program.command('fix <skill>')).option('--verify').option('--apply'));
  shared(program.command('check')).action(checkCommand);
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
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
