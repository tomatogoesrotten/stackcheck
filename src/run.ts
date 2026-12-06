import fs from 'node:fs';
import path from 'node:path';
import { buildPlugin } from './build.js';
import { runEval, validatePlugin } from './runner.js';
import { armStats, needsSolo, toFacts } from './analyze.js';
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

/** Build one plugin, validate it, run the eval with the given budget and return the run facts. */
export async function runArm(
  exec: Exec, cfg: Config, label: string, pluginDir: string, skills: Skill[], cases: Case[], outDir: string,
  budgetUsd: number, opts?: Parameters<typeof buildPlugin>[3],
): Promise<ArmOutcome> {
  buildPlugin(pluginDir, skills, cases, opts);
  await validatePlugin(exec, pluginDir);
  fs.mkdirSync(outDir, { recursive: true });
  const { result, budgetHit } = await runEval(exec, {
    pluginDir, jsonPath: path.join(outDir, `${label}.json`), runs: cfg.runs, model: cfg.model,
    judgeModel: cfg.judgeModel, allowTools: cfg.allowTools, maxCostUsd: budgetUsd, concurrency: cfg.concurrency,
  });
  return {
    facts: toFacts(result, cases, skills.map((s) => s.name)),
    costUsd: result.costUsd, partial: budgetHit || result.partial, claudeVersion: result.claudeVersion,
  };
}

/** Stack arm on every skill, then a solo arm for each owner that lost anything, sharing one budget. */
export async function runArms(
  exec: Exec, cfg: RunConfig, skills: Skill[], cases: Case[], outDir: string, buildDir: string,
  rivals: RivalPair[] = [],
): Promise<ArmResults> {
  const full = await runArm(exec, cfg, 'full', path.join(buildDir, 'full'), skills, cases, outDir, cfg.maxCostUsd);
  const out: ArmResults = { stack: full.facts, solo: {}, costUsd: full.costUsd, partial: full.partial, claudeVersion: full.claudeVersion };
  const owners = [...new Set(cases.map((c) => c.owner))];
  for (const owner of soloOrder(owners, rivals)) {
    if (!needsSolo(armStats(out.stack.filter((f) => f.owner === owner)))) continue;
    const remaining = cfg.maxCostUsd - out.costUsd;
    if (out.partial || remaining < 0.01) { out.partial = true; break; }
    const skill = skills.find((s) => s.name === owner)!;
    const arm = await runArm(exec, cfg, `solo-${owner}`, path.join(buildDir, 'solo', owner), [skill],
      cases.filter((c) => c.owner === owner), outDir, remaining);
    out.solo[owner] = arm.facts;
    out.costUsd += arm.costUsd;
    out.partial ||= arm.partial;
  }
  return out;
}
