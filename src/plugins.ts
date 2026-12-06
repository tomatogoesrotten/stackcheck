import path from 'node:path';
import { armStats } from './analyze.js';
import { runArm, type RunConfig } from './run.js';
import { CONTEXT_EVENTS, type Stack, type StackPlugin } from './stack.js';
import { EST_RUN_SECONDS_INSTALLED, EST_RUN_USD_INSTALLED, MIN_RUNS, SetupError } from './types.js';
import type { Case, Exec, RunFacts, Thresholds } from './types.js';

/** Per-run averages and skill outcomes of one arm, over the cases it ran. */
export interface ArmTotals {
  runs: number; errors: number;
  threw: number; // runs where a requirement grader threw (a broken case, not a result)
  usd: number | null; seconds: number | null; turns: number | null; // null when the runner reported none
  fire: number; fidelity: number | null;
}

export type PluginVerdict = 'helps' | 'hurts' | 'overhead' | 'neutral' | 'own-skills-only' | 'not-run' | 'cut-short' | 'inconclusive';

export interface PluginEffect {
  id: string; name: string; skills: number; hooks: string[]; listingChars: number;
  with: ArmTotals | null; // the all-plugins arm, on the cases this plugin's arm ran
  without: ArmTotals | null;
  verdict: PluginVerdict;
  error?: string; // why its arm did not run
}

export interface PluginReport { all: ArmTotals; effects: PluginEffect[]; costUsd: number; partial: boolean; claudeVersion: string }

const mean = (xs: (number | undefined)[]): number | null => {
  const v = xs.filter((x): x is number => typeof x === 'number');
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

export function totals(facts: RunFacts[]): ArmTotals {
  const ok = facts.filter((f) => f.error === null);
  const s = armStats(facts);
  return {
    runs: facts.length, errors: facts.length - ok.length, threw: facts.filter((f) => f.graderThrew.length).length,
    usd: mean(ok.map((f) => f.costUsd)), seconds: mean(ok.map((f) => f.seconds)), turns: mean(ok.map((f) => f.turns)),
    fire: s.triggerRate, fidelity: s.fidelity,
  };
}

// per arm; fewer and the verdict is inconclusive. A live run with 3 named a no-op plugin as helping.
export const MIN_PLUGIN_RUNS = MIN_RUNS;
export const OVERHEAD_SHARE = 0.1; // a plugin that adds this share of the cost per run, and changes nothing else

/**
 * What a plugin does to the skills that are not its own: `with` is the all-plugins arm, `without` the same cases with
 * this plugin left out. Positive quality deltas mean the other skills do better with the plugin loaded.
 */
export function pluginVerdict(w: ArmTotals, wo: ArmTotals, t: Thresholds): PluginVerdict {
  if (w.errors || wo.errors || w.threw || wo.threw || w.runs < MIN_PLUGIN_RUNS || wo.runs < MIN_PLUGIN_RUNS) return 'inconclusive';
  if ((w.fidelity === null) !== (wo.fidelity === null)) return 'inconclusive';
  const fire = w.fire - wo.fire;
  const fid = w.fidelity !== null && wo.fidelity !== null ? w.fidelity - wo.fidelity : 0;
  if (fire <= -t.triggerDrop + 1e-9 || fid <= -t.fidelityDrop + 1e-9) return 'hurts';
  if (fire >= t.triggerDrop - 1e-9 || fid >= t.fidelityDrop - 1e-9) return 'helps';
  const share = (a: number | null, b: number | null) => (a !== null && b !== null && b > 0 ? (a - b) / b : 0);
  // ponytail: cost only; run time drifts more than 10% between arms run minutes apart
  if (share(w.usd, wo.usd) >= OVERHEAD_SHARE) return 'overhead';
  return 'neutral';
}

const listing = (p: StackPlugin) => p.skills.filter((s) => !s.manualOnly)
  .reduce((n, s) => n + s.name.length + s.description.length + s.whenToUse.length, 0);

/** Cases a plugin's arm runs: everything except its own skills' cases, which cannot fire without it. */
export const casesWithout = (p: StackPlugin, cases: Case[]) => cases.filter((c) => !p.skills.some((s) => s.name === c.owner));

/**
 * One arm with every plugin loaded, then one arm per plugin with that plugin left out, sharing one budget.
 * only: plugin names or ids to leave out one at a time (default: all).
 */
const chosen = (st: Stack, only?: string[]) => st.plugins.filter((p) => !only || only.includes(p.name) || only.includes(p.id));

/** The cases the all-plugins arm needs: those at least one chosen plugin's arm will compare against. */
export function sharedCases(st: Stack, cases: Case[], only?: string[]): Case[] {
  const used = new Set(chosen(st, only).flatMap((p) => casesWithout(p, cases)));
  return cases.filter((c) => used.has(c));
}

const sameRun = (a: { owner: string; caseName: string }) => (b: { owner: string; caseName: string }) => a.owner === b.owner && a.caseName === b.caseName;

/**
 * One arm with every plugin loaded, then one arm per plugin with that plugin left out, sharing one budget.
 * only: plugin names or ids to leave out one at a time (default: all). An arm that fails or is cut short keeps the
 * arms before it.
 */
export async function pluginCost(exec: Exec, cfg: RunConfig, st: Stack, cases: Case[], outDir: string, buildDir: string,
  only?: string[], onArm?: (msg: string) => void): Promise<PluginReport> {
  const own = st.skills.filter((s) => !s.plugin);
  const shared = sharedCases(st, cases, only);
  if (!shared.length) throw new SetupError('Every tested skill belongs to a plugin you chose to leave out, so there is nothing to compare. Add skills from other plugins, or your own.');
  onArm?.(`All plugins: ${shared.length * cfg.runs} runs`);
  const all = await runArm(exec, cfg, 'all', path.join(buildDir, 'all'), own, shared, outDir, cfg.maxCostUsd, { plugins: st.plugins, pins: st.pins });
  let cost = all.costUsd, partial = all.partial;
  let out = all.partial; // budget gone: later arms are skipped (a failed arm does not stop the others)
  const effects: PluginEffect[] = [];
  for (const p of chosen(st, only)) {
    const base = { id: p.id, name: p.name, skills: p.skills.length, hooks: p.hooks, listingChars: listing(p) };
    const sub = casesWithout(p, shared);
    if (!sub.length) { effects.push({ ...base, with: null, without: null, verdict: 'own-skills-only' }); continue; }
    const subFacts = all.facts.filter((f) => sub.some((c) => c.owner === f.owner && c.name === f.caseName));
    // an arm started with less than one run's worth left would only be cut short
    if (out || cfg.maxCostUsd - cost < EST_RUN_USD_INSTALLED) { out = partial = true; effects.push({ ...base, with: totals(subFacts), without: null, verdict: 'not-run' }); continue; }
    onArm?.(`Without ${p.name}: ${sub.length * cfg.runs} runs`);
    let arm: Awaited<ReturnType<typeof runArm>>;
    try {
      arm = await runArm(exec, cfg, `without-${p.name}`, path.join(buildDir, 'without', p.name), own, sub, outDir,
        cfg.maxCostUsd - cost, { plugins: st.plugins.filter((x) => x !== p), pins: st.pins });
    } catch (e) {
      partial = true;
      effects.push({ ...base, with: totals(subFacts), without: null, verdict: 'not-run', error: e instanceof Error ? e.message.split('\n')[0] : String(e) });
      continue;
    }
    cost += arm.costUsd;
    partial ||= arm.partial;
    out ||= arm.partial;
    // a cut-short arm is compared only on the cases it reached
    const w = totals(arm.partial ? subFacts.filter((f) => arm.facts.some(sameRun(f))) : subFacts), wo = totals(arm.facts);
    effects.push({ ...base, with: w, without: wo, verdict: arm.partial ? 'cut-short' : pluginVerdict(w, wo, cfg.thresholds) });
  }
  return { all: totals(all.facts), effects, costUsd: cost, partial, claudeVersion: all.claudeVersion };
}

/** 3: a grader threw; 1: a plugin hurts; 2: partial, or something could not be judged; 0 otherwise. */
export function pluginExitCode(r: PluginReport): 0 | 1 | 2 | 3 {
  if (r.all.threw || r.effects.some((e) => e.without?.threw)) return 3;
  if (r.effects.some((e) => e.verdict === 'hurts')) return 1;
  const judged = ['helps', 'hurts', 'overhead', 'neutral'];
  if (r.partial || !r.effects.some((e) => judged.includes(e.verdict))
    || r.effects.some((e) => !judged.includes(e.verdict) && e.verdict !== 'own-skills-only')) return 2;
  return 0;
}

const SAYS: Record<PluginVerdict, string> = {
  helps: 'the tested skills do better with it',
  hurts: 'the tested skills do better without it',
  overhead: 'costs more per run and changes nothing measurable',
  neutral: 'no measurable effect',
  'own-skills-only': 'only its own skills were tested; nothing to compare',
  'not-run': 'its arm did not run (budget, or an error)',
  'cut-short': 'the budget ran out during its arm; the numbers cover only the runs it finished',
  inconclusive: `too few clean runs to judge (${MIN_RUNS} per arm needed); the cost columns still apply`,
};

const signed = (n: number | null, f: (x: number) => string) => (n === null ? '-' : `${n >= 0 ? '+' : '-'}${f(Math.abs(n))}`);
const diff = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null ? null : a - b);

export function formatPluginReport(r: PluginReport): string {
  const usd = (x: number) => `$${x.toFixed(3)}`, sec = (x: number) => `${x.toFixed(0)} s`, n2 = (x: number) => x.toFixed(2);
  const rows = [['PLUGIN', 'SKILLS', 'HOOKS', 'COST/RUN', 'TIME/RUN', 'TURNS', 'FIRE', 'FIDELITY', 'VERDICT'],
    ['(all loaded)', '', '', r.all.usd === null ? '-' : usd(r.all.usd), r.all.seconds === null ? '-' : sec(r.all.seconds),
      r.all.turns === null ? '-' : r.all.turns.toFixed(1), n2(r.all.fire), r.all.fidelity === null ? '-' : n2(r.all.fidelity), '']];
  for (const e of r.effects) {
    const ctx = e.hooks.filter((h) => CONTEXT_EVENTS.includes(h));
    rows.push([e.name, String(e.skills), ctx.length ? ctx.join(',') : e.hooks.length ? 'other' : '',
      signed(diff(e.with?.usd, e.without?.usd), usd), signed(diff(e.with?.seconds, e.without?.seconds), sec),
      signed(diff(e.with?.turns, e.without?.turns), (x) => x.toFixed(1)), signed(diff(e.with?.fire, e.without?.fire), n2),
      signed(diff(e.with?.fidelity, e.without?.fidelity), n2), e.verdict]);
  }
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((x) => x[i]!.length)));
  const table = rows.map((x) => x.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd()).join('\n');
  const notes = r.effects.map((e) => `  ${e.name}: ${SAYS[e.verdict]}${e.error ? ` (${e.error})` : ''}`);
  const threw = r.all.threw + r.effects.reduce((n, e) => n + (e.without?.threw ?? 0), 0);
  if (threw) notes.push(`  ${threw} runs had a grader that threw (a broken case). Fix the case; see the per-arm JSON next to this report.`);
  return [table, '',
    'Each plugin row is what that plugin adds: the all-plugins arm minus the same cases with the plugin left out.',
    "FIRE and FIDELITY are the other skills' trigger rate and requirements met (not the plugin's own skills).",
    ...notes, '', `${r.costUsd.toFixed(2)} USD notional${r.partial ? ', partial: the budget ran out' : ''}`].join('\n');
}

export function formatPluginDryRun(st: Stack, cases: Case[], runs: number, concurrency: number, only?: string[]): string {
  const shared = sharedCases(st, cases, only);
  const per = chosen(st, only).map((p) => ({ p, n: casesWithout(p, shared).length * runs }));
  const total = shared.length * runs + per.reduce((n, x) => n + x.n, 0);
  return [
    `All plugins: ${shared.length * runs} runs (${shared.length} cases x ${runs} runs)`,
    ...per.map(({ p, n }) => `Without ${p.name}: ${n ? `${n} runs` : 'skipped, only its own skills are tested'}`),
    '',
    `Estimated notional cost: up to $${(total * EST_RUN_USD_INSTALLED).toFixed(2)} (${total} runs x $${EST_RUN_USD_INSTALLED.toFixed(2)})`,
    `Estimated time: about ${Math.ceil((total * EST_RUN_SECONDS_INSTALLED) / concurrency / 60)} min`,
  ].join('\n');
}
