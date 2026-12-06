#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { formatScan, scan } from './scan.js';
import { DEFAULT_CONFIG, SetupError, VERSION } from './types.js';
import type { Config } from './types.js';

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
  const n = (v?: string) => (v === undefined ? undefined : Number(v));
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

export function buildProgram(): Command {
  const program = new Command().name('stackcheck').version(VERSION);
  shared(program.command('scan')).action((o: Opts) => {
    console.log(formatScan(scan(path.resolve(loadConfig(process.cwd(), flagsOf(o)).skillsDir))));
  });
  stub(shared(program.command('init')).option('--force').option('--cases-per-skill <n>'));
  stub(shared(program.command('run')));
  stub(shared(program.command('fix <skill>')).option('--verify').option('--apply'));
  stub(shared(program.command('check')));
  return program;
}

async function main(): Promise<void> {
  try {
    await buildProgram().parseAsync(process.argv);
  } catch (e) {
    if (e instanceof SetupError) { console.error(e.message); process.exit(3); }
    throw e;
  }
}

// realpath: npx runs the bin through a symlink in node_modules/.bin
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
