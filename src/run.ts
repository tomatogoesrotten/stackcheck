import fs from 'node:fs';
import path from 'node:path';
import { buildPlugin, fileKey, instructionsBlock } from './build.js';
import { claudeJudge, codexModel, execCodex, runCodexEval } from './codex.js';
import { runEval, validatePlugin } from './runner.js';
import { armStats, needsSolo, toFacts } from './analyze.js';
import type { StackPlugin } from './stack.js';
import type { Case, Config, Exec, RivalPair, RunFacts, Skill } from './types.js';

export type RunConfig = Config & { maxCostUsd: number };

export interface ArmResults {
  stack: RunFacts[]; solo: Record<string, RunFacts[]>; costUsd: number; partial: boolean; claudeVersion: string;
}

export interface ArmOutcome { facts: RunFacts[]; costUsd: number; partial: boolean; claudeVersion: string }

/** Owners that appear in rival pairs first (highest score first), then the rest in their given order. */
export function soloOrder(owners: string[], rivals: RivalPair[]): string[] {
  const order = new Set<string>();
  for (const r of rivals) for (const n of [r.a, r.b]) if (owners.includes(n)) order.add(n);
  for (const o of owners) order.add(o);
  return [...order];
}

/**
 * Build one plugin, validate it, run the eval with the given budget and return the run facts.
 * skills: the folder, personal and project skills to copy in; plugin skills arrive with opts.plugins.
 */
export async function runArm(
  exec: Exec, cfg: Config, label: string, pluginDir: string, skills: Skill[], cases: Case[], outDir: string,
  budgetUsd: number, opts?: Parameters<typeof buildPlugin>[3],
): Promise<ArmOutcome> {
  const instructions = cfg.instructions
    ? instructionsBlock(path.basename(cfg.instructions), fs.readFileSync(cfg.instructions, 'utf8')) : undefined;
  const own = skills.filter((s) => !s.plugin);
  const names = [...own, ...(opts?.plugins ?? []).flatMap((p) => p.skills)].map((s) => s.name);
  buildPlugin(pluginDir, own, cases, { ...opts, instructions });
  fs.mkdirSync(outDir, { recursive: true });
  if (cfg.harness === 'codex') {
    const { result, budgetHit } = await runCodexEval({
      exec: execCodex, judge: claudeJudge(exec, cfg.judgeModel), pluginDir, skills, cases, runs: cfg.runs,
      model: codexModel(cfg.model), concurrency: cfg.concurrency, maxCostUsd: budgetUsd,
      instructions: cfg.instructions ? fs.readFileSync(cfg.instructions, 'utf8') : undefined,
    });
    fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify(result, null, 2) + '\n');
    return { facts: toFacts(result, cases, names), costUsd: result.costUsd, partial: budgetHit, claudeVersion: result.claudeVersion };
  }
  await validatePlugin(exec, pluginDir);
  const { result, budgetHit } = await runEval(exec, {
    pluginDir, jsonPath: path.join(outDir, `${label}.json`), runs: cfg.runs, model: cfg.model,
    judgeModel: cfg.judgeModel, allowTools: cfg.allowTools, maxCostUsd: budgetUsd, concurrency: cfg.concurrency,
  });
  return {
    facts: toFacts(result, cases, names),
    costUsd: result.costUsd, partial: budgetHit || result.partial, claudeVersion: result.claudeVersion,
  };
}

/**
 * Stack arm on every skill, then a solo arm for each owner that lost anything, sharing one budget.
 * A plugin skill's solo arm is its own plugin, hooks included: that is how its author ships it.
 */
export async function runArms(
  exec: Exec, cfg: RunConfig, skills: Skill[], cases: Case[], outDir: string, buildDir: string,
  rivals: RivalPair[] = [], onArm?: (msg: string) => void, plugins: StackPlugin[] = [], pins?: Record<string, string>,
): Promise<ArmResults> {
  onArm?.(`Stack arm: ${cases.length * cfg.runs} runs with all ${skills.length} skills${plugins.length ? ` and ${plugins.length} plugins` : ''} loaded`);
  const full = await runArm(exec, cfg, 'full', path.join(buildDir, 'full'), skills, cases, outDir, cfg.maxCostUsd, { plugins, pins });
  const out: ArmResults = { stack: full.facts, solo: {}, costUsd: full.costUsd, partial: full.partial, claudeVersion: full.claudeVersion };
  const owners = [...new Set(cases.map((c) => c.owner))];
  for (const owner of soloOrder(owners, rivals)) {
    if (!needsSolo(armStats(out.stack.filter((f) => f.owner === owner)))) continue;
    const remaining = cfg.maxCostUsd - out.costUsd;
    if (out.partial || remaining < 0.01) { out.partial = true; break; }
    const skill = skills.find((s) => s.name === owner)!;
    const home = skill.plugin ? plugins.find((p) => p.name === skill.plugin) : undefined;
    onArm?.(`Solo arm: ${owner} ${home ? `with only the ${home.name} plugin` : 'alone'}, ${cases.filter((c) => c.owner === owner).length * cfg.runs} runs`);
    const arm = await runArm(exec, cfg, `solo-${fileKey(owner)}`, path.join(buildDir, 'solo', fileKey(owner)), home ? [] : [skill],
      cases.filter((c) => c.owner === owner), outDir, remaining, { plugins: home ? [home] : [] });
    out.solo[owner] = arm.facts;
    out.costUsd += arm.costUsd;
    out.partial ||= arm.partial;
  }
  return out;
}
