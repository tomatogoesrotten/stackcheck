import { EST_RUN_SECONDS, EST_RUN_USD } from './types.js';
import type { Analysis, ArmStats, Config, RunFacts, SkillResult } from './types.js';

const r2 = (n: number | null) => (n === null ? '-' : n.toFixed(2));

function rivalCell(s: SkillResult): string {
  if (s.rival) return s.rival;
  if (s.verdict !== 'shadowed') return '';
  return s.builtinTookOver ? 'a built-in skill' : 'no skill';
}

function fidelityCell(s: SkillResult): string {
  if (s.verdict === 'dormant' || s.stack.fidelity === null) return '-';
  return s.solo?.fidelity != null ? `${r2(s.solo.fidelity)} -> ${r2(s.stack.fidelity)}` : r2(s.stack.fidelity);
}

export function formatTable(a: Analysis): string {
  const rows = [['SKILL', 'SOLO', 'STACK', 'FIDELITY', 'VERDICT', 'RIVAL'],
    ...a.skills.map((s) => [s.name, s.solo ? r2(s.solo.triggerRate) : '-', r2(s.stack.triggerRate),
      fidelityCell(s), s.verdict, rivalCell(s)])];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd());
  const bad = (['shadowed', 'degraded', 'dormant', 'inconclusive'] as const)
    .map((v) => [v, a.skills.filter((s) => s.verdict === v).length] as const).filter(([, n]) => n > 0);
  const runs = a.skills.reduce((n, s) => n + s.stack.runs + (s.solo?.runs ?? 0), 0);
  const summary = [`${a.skills.length} skills`, ...bad.map(([v, n]) => `${n} ${v}`), `${runs} runs`].join(', ');
  return `${lines.join('\n')}\n\n${summary}`;
}

const arm = (x: ArmStats | null) => x
  ? `${x.runs} runs, ${x.errors} errors, trigger ${r2(x.triggerRate)}, fidelity ${r2(x.fidelity)}`
  : 'not run';

const SENTENCE: Record<string, (s: SkillResult) => string> = {
  healthy: () => 'Healthy: it fires and follows its instructions when stacked.',
  dormant: () => 'Dormant: it rarely fires even when installed alone.',
  shadowed: (s) => `Shadowed: it fires less when stacked than alone${s.rival ? `, mostly because of ${s.rival}` : ''}.`,
  degraded: (s) => `Degraded: it fires, but its requirements are met less often when stacked${s.rival ? ` (${s.rival} also fires)` : ''}.`,
  inconclusive: () => 'Inconclusive: too few clean runs, or an arm did not run.',
};

export function renderReport(a: Analysis, stackFacts: RunFacts[], casesRoot: string): string {
  const out = [
    '# stackcheck report', '',
    `- Date: ${new Date().toISOString().slice(0, 10)}`,
    `- Model: ${a.model} (judge: ${a.judgeModel})`,
    `- Claude Code: ${a.claudeVersion}`,
    `- Runs per case: ${a.runs}`,
    `- Notional cost: $${a.costUsd.toFixed(2)}`,
    `- Partial: ${a.partial ? 'yes, the budget ran out' : 'no'}`,
    '', '```', formatTable(a), '```', '',
  ];
  for (const s of a.skills) {
    out.push(`## ${s.name}`, '', SENTENCE[s.verdict]!(s), '',
      `- Solo: ${arm(s.solo)}`, `- Stack: ${arm(s.stack)}`);
    if (s.rivals.length) out.push('- Rivals: ' + s.rivals.map((r) =>
      `${r.name} fired in ${r.firedInOwnerRuns} runs, ${r.firedWhenOwnerSilent} while ${s.name} was silent`).join('; '));
    if (s.takesWorkFrom.length) out.push(`- Takes work from: ${s.takesWorkFrom.join(', ')}`);
    for (const e of s.setupErrors) out.push(`- Setup error: ${e}`);
    if (s.verdict === 'dormant') out.push(`- The generated cases may be weak. Review them in \`${casesRoot}/${s.name}/\`.`);
    const sample = stackFacts.find((f) => f.owner === s.name && !f.ownerFired && f.error === null && f.reply);
    if (s.verdict !== 'healthy' && sample) {
      // fence longer than any backtick run in the reply, which often holds its own code block
      const fence = '`'.repeat(Math.max(3, ...(sample.reply!.match(/`+/g) ?? []).map((m) => m.length + 1)));
      out.push('', `Sample stack-arm reply (case ${sample.caseName}, ${s.name} silent):`, '', fence, sample.reply!, fence);
    }
    out.push('');
  }
  out.push('## Limits', '',
    '- Skills are tested as plugin skills named `stack:<name>`, with no CLAUDE.md, MCP servers or settings.',
    '- Built-in skills are present in both arms.',
    '- Nine runs per skill cannot show small effects.',
    '- Cost is notional on a subscription.', '');
  return out.join('\n');
}

export function formatDryRun(owners: { name: string; cases: string[] }[], cfg: Config): string {
  const n = owners.reduce((x, o) => x + o.cases.length, 0);
  const stack = n * cfg.runs;
  const total = stack * 2; // solo arms at most repeat every owner's cases
  const secs = Math.ceil((total * EST_RUN_SECONDS) / cfg.concurrency);
  return [
    ...owners.map((o) => `${o.name}: ${o.cases.length} cases (${o.cases.join(', ')})`),
    '',
    `Stack runs: ${stack} (${n} cases x ${cfg.runs} runs)`,
    `Solo runs: up to ${stack} (${n} cases x ${cfg.runs} runs)`,
    `Estimated notional cost: up to $${(total * EST_RUN_USD).toFixed(2)} (${total} runs x $${EST_RUN_USD.toFixed(2)})`,
    `Estimated time: about ${Math.ceil(secs / 60)} min (${total} runs x ${EST_RUN_SECONDS} s / ${cfg.concurrency})`,
  ].join('\n');
}

export function formatBeforeAfter(rows: { label: string; before: ArmStats | null; after: ArmStats | null; note?: string }[]): string {
  const pair = (b: number | null | undefined, a: number | null | undefined) => `${r2(b ?? null)} -> ${r2(a ?? null)}`;
  const lines = rows.map((r) => [r.label, `trigger ${pair(r.before?.triggerRate, r.after?.triggerRate)}`,
    `fidelity ${pair(r.before?.fidelity, r.after?.fidelity)}`, r.note ?? '']);
  const w = [0, 1, 2].map((i) => Math.max(...lines.map((l) => l[i]!.length)));
  return lines.map((l) => [l[0]!.padEnd(w[0]!), l[1]!.padEnd(w[1]!), l[2]!.padEnd(w[2]!), l[3]].join('  ').trimEnd()).join('\n');
}
