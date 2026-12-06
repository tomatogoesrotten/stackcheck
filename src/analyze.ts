import { fileKey } from './build.js';
import { codexModel } from './codex.js';
import { MIN_RUNS } from './types.js';
import type {
  Analysis, ArmStats, Case, Config, EvalResult, RivalCount, RunFacts, SkillResult, Thresholds, Verdict,
} from './types.js';

const EPS = 1e-9;
const ge = (a: number, b: number) => a - b >= -EPS;

export function toFacts(result: EvalResult, cases: Case[], skillNames: string[]): RunFacts[] {
  const out: RunFacts[] = [];
  for (const rc of result.cases) {
    const c = cases.find((x) => x.evalName === rc.name);
    if (!c) continue;
    for (const run of rc.arms.with) {
      const passed = new Set<string>();
      let reqPassed = 0, reqTotal = 0, otherFired = false, reply: string | undefined;
      const graderThrew: string[] = [];
      for (const g of run.graders) {
        if (reply === undefined && g.evidence) reply = g.evidence;
        if (g.explanation.startsWith('grader threw:')) { graderThrew.push(`${g.name}: ${g.explanation}`); continue; }
        if (g.name === 'fired-other') otherFired = g.passed;
        else if (g.name.startsWith('fired-')) {
          const s = skillNames.find((n) => fileKey(n) === g.name.slice(6)); // fired-<fileKey>
          if (g.passed && s !== undefined) passed.add(s);
        } else { reqTotal++; if (g.passed) reqPassed++; }
      }
      out.push({
        owner: c.owner, caseName: c.name, evalName: c.evalName,
        error: run.error ?? (run.skippedPaidGraders ? 'paid graders skipped' : null),
        ownerFired: passed.has(c.owner),
        rivalsFired: skillNames.filter((s) => s !== c.owner && passed.has(s)),
        otherFired, reqPassed, reqTotal, graderThrew, ...(reply !== undefined && { reply }),
        costUsd: run.costUsd, ...(run.turns !== undefined && { turns: run.turns }),
        ...(run.durationSeconds !== undefined && { seconds: run.durationSeconds }),
      });
    }
  }
  return out;
}

export function armStats(facts: RunFacts[]): ArmStats {
  const ok = facts.filter((f) => f.error === null);
  const total = ok.reduce((n, f) => n + f.reqTotal, 0);
  const passed = ok.reduce((n, f) => n + f.reqPassed, 0);
  return {
    runs: facts.length, errors: facts.length - ok.length,
    triggerRate: ok.length ? ok.filter((f) => f.ownerFired).length / ok.length : 0,
    fidelity: total > 0 ? passed / total : null,
  };
}

export function needsSolo(s: ArmStats): boolean {
  return s.errors > 0 || s.triggerRate < 1 - EPS || (s.fidelity !== null && s.fidelity < 1 - EPS);
}

export function verdict(solo: ArmStats | null, stack: ArmStats, t: Thresholds): Verdict {
  const weak = (a: ArmStats) => a.errors > 0 || a.runs < MIN_RUNS;
  if (weak(stack) || (solo && weak(solo)) || (solo === null && needsSolo(stack))) return 'inconclusive';
  if (solo === null) return 'healthy';
  if (solo.triggerRate < t.dormantSolo - EPS) return 'dormant';
  if (ge(solo.triggerRate - stack.triggerRate, t.triggerDrop)) return 'shadowed';
  if (solo.fidelity !== null && stack.fidelity !== null && ge(solo.fidelity - stack.fidelity, t.fidelityDrop)) return 'degraded';
  return 'healthy';
}

export function rivalCounts(ownerFacts: RunFacts[]): RivalCount[] {
  const m = new Map<string, RivalCount>();
  for (const f of ownerFacts) {
    if (f.error !== null) continue;
    for (const r of f.rivalsFired) {
      const c = m.get(r) ?? { name: r, firedInOwnerRuns: 0, firedWhenOwnerSilent: 0 };
      c.firedInOwnerRuns++;
      if (!f.ownerFired) c.firedWhenOwnerSilent++;
      m.set(r, c);
    }
  }
  return [...m.values()].sort((a, b) =>
    b.firedWhenOwnerSilent - a.firedWhenOwnerSilent || b.firedInOwnerRuns - a.firedInOwnerRuns);
}

export function pickRival(v: Verdict, ownerFacts: RunFacts[], share: number): string | null {
  const ok = ownerFacts.filter((f) => f.error === null);
  const counts = rivalCounts(ownerFacts);
  if (v === 'shadowed') {
    const top = counts[0];
    const silent = ok.filter((f) => !f.ownerFired).length;
    return top && top.firedWhenOwnerSilent > 0 && ge(top.firedWhenOwnerSilent, share * silent) ? top.name : null;
  }
  if (v === 'degraded') {
    const top = [...counts].sort((a, b) => b.firedInOwnerRuns - a.firedInOwnerRuns)[0];
    return top && ge(top.firedInOwnerRuns, share * ok.length) ? top.name : null;
  }
  return null;
}

export function analyze(i: {
  stack: RunFacts[]; solo: Record<string, RunFacts[]>; owners: string[]; cfg: Config;
  claudeVersion: string; costUsd: number; partial: boolean;
}): Analysis {
  const t = i.cfg.thresholds;
  const skills: SkillResult[] = i.owners.map((name) => {
    const sf = i.stack.filter((f) => f.owner === name);
    const of = i.solo[name];
    const stack = armStats(sf);
    const solo = of ? armStats(of) : null;
    const v = verdict(solo, stack, t);
    const rival = pickRival(v, sf, t.rivalShare);
    const silent = sf.filter((f) => f.error === null && !f.ownerFired);
    const otherFiredWhenSilent = silent.filter((f) => f.otherFired).length;
    return {
      name, verdict: v, solo, stack, rivals: rivalCounts(sf), rival, otherFiredWhenSilent,
      builtinTookOver: v === 'shadowed' && !rival && otherFiredWhenSilent > 0 && ge(otherFiredWhenSilent, t.rivalShare * silent.length),
      takesWorkFrom: [],
      setupErrors: [...new Set([...sf, ...(of ?? [])].flatMap((f) => f.graderThrew))],
    };
  });
  for (const s of skills) s.takesWorkFrom = skills.filter((o) => o.rival === s.name).map((o) => o.name);
  return {
    schemaVersion: 1, claudeVersion: i.claudeVersion,
    model: i.cfg.harness === 'codex' ? codexModel(i.cfg.model) ?? 'Codex default' : i.cfg.model, judgeModel: i.cfg.judgeModel,
    runs: i.cfg.runs, partial: i.partial, costUsd: i.costUsd, skills,
    harness: i.cfg.harness, instructions: i.cfg.instructions ?? null, stack: i.cfg.stack,
  };
}

export function exitCode(a: Analysis): 0 | 1 | 2 | 3 {
  if (a.skills.some((s) => s.setupErrors.length)) return 3;
  if (a.skills.some((s) => ['shadowed', 'degraded', 'dormant'].includes(s.verdict))) return 1;
  if (a.partial || a.skills.some((s) => s.verdict === 'inconclusive')) return 2;
  return 0;
}
