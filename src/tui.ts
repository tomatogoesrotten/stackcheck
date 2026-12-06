import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { loadCases } from './cases.js';
import {
  CASES_ROOT, LOCK_FILE, checkCommand, fixCommand, initCommand, lastAnalysis, lastRunDir, loadConfig, pluginsCommand,
  runCommand, type Opts,
} from './cli.js';
import { fileKey } from './build.js';
import { formatScan } from './scan.js';
import { formatStack, inspect, loadStack, type StackPlugin } from './stack.js';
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
  const cfg = loadConfig(process.cwd(), {});
  const { sr, where, plugins } = loadStack(cfg);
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
      c.cfg.stack !== 'installed' ? { value: 'plugins', label: 'Measure plugin cost', hint: 'needs the installed stack; this project tests one folder', disabled: true }
        : !c.plugins.length ? { value: 'plugins', label: 'Measure plugin cost', hint: 'no enabled plugins', disabled: true }
        : missing === c.owners.length ? { value: 'plugins', label: 'Measure plugin cost', hint: 'write test cases first', disabled: true }
        : { value: 'plugins', label: 'Measure plugin cost', hint: `${c.plugins.length} plugins, one arm each; uses quota` },
      fs.existsSync(LOCK_FILE)
        ? { value: 'check', label: 'Check lockfile', hint: 'free: did a skill or Claude Code change since the last run?' }
        : { value: 'check', label: 'Check lockfile', hint: 'no lockfile yet', disabled: true },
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
