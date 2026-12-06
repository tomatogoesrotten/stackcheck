import { fileKey } from './build.js';
import { EST_RUN_SECONDS, EST_RUN_SECONDS_INSTALLED, EST_RUN_USD, EST_RUN_USD_INSTALLED } from './types.js';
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

const COLUMNS = ['SKILL', 'SOLO', 'STACK', 'FIDELITY', 'VERDICT', 'RIVAL'];
const tableRows = (a: Analysis) => a.skills.map((s) => [s.name, s.solo ? r2(s.solo.triggerRate) : '-',
  r2(s.stack.triggerRate), fidelityCell(s), s.verdict, rivalCell(s)]);

function summary(a: Analysis): string {
  const bad = (['shadowed', 'degraded', 'dormant', 'inconclusive'] as const)
    .map((v) => [v, a.skills.filter((s) => s.verdict === v).length] as const).filter(([, n]) => n > 0);
  const runs = a.skills.reduce((n, s) => n + s.stack.runs + (s.solo?.runs ?? 0), 0);
  return [`${a.skills.length} skills`, ...bad.map(([v, n]) => `${n} ${v}`), `${runs} runs`].join(', ');
}

export function formatTable(a: Analysis): string {
  const rows = [COLUMNS, ...tableRows(a)];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd());
  return `${lines.join('\n')}\n\n${summary(a)}`;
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

/** Report header facts and limits for both renderers; the wording follows the harness and instructions file. */
function context(a: Analysis): { meta: [string, string][]; limits: string[] } {
  const codex = a.harness === 'codex';
  const instr = a.instructions || null;
  return {
    meta: [
      ['Date', new Date().toISOString().slice(0, 10)],
      ['Model', `${a.model} (judge: ${a.judgeModel})`],
      ['Agent', `${codex ? 'Codex' : 'Claude Code'} ${a.claudeVersion}`],
      ['Instructions', instr ?? 'none'],
      ['Runs per case', String(a.runs)],
      ['Notional cost', `$${a.costUsd.toFixed(2)}`],
      ['Partial', a.partial ? 'yes, the budget ran out' : 'no'],
    ],
    limits: [
      codex
        ? 'Skills are installed in a fresh temp workspace for each run; your Codex user config, user skills and global AGENTS.md may load in both arms.'
        : a.stack && a.stack !== 'folder'
          ? 'Enabled plugins were copied in with their skills and hooks; their MCP servers do not start. Your own skills are named `stack:<name>`; no settings or CLAUDE.md load.'
          : 'Skills are tested as plugin skills named `stack:<name>`, with no MCP servers or settings.',
      instr
        ? `Project instructions from ${instr} were ${codex ? 'written to AGENTS.md' : 'added to the system prompt'} in both arms.`
        : `No project instructions (${codex ? 'AGENTS.md' : 'CLAUDE.md'}) were given; pass --instructions to add them.`,
      codex ? 'Codex system skills are present in both arms.' : 'Built-in skills are present in both arms.',
      'Nine runs per skill cannot show small effects.',
      'Cost is notional on a subscription.',
    ],
  };
}

function skillBullets(s: SkillResult, casesRoot: string): string[] {
  const own = s.name.includes(':') ? ` (only the ${s.name.split(':')[0]} plugin, its hooks included)` : '';
  const out = [`Solo${own}: ${arm(s.solo)}`, `Stack: ${arm(s.stack)}`];
  if (s.rivals.length) out.push('Rivals: ' + s.rivals.map((r) =>
    `${r.name} fired in ${r.firedInOwnerRuns} runs, ${r.firedWhenOwnerSilent} while ${s.name} was silent`).join('; '));
  if (s.takesWorkFrom.length) out.push(`Takes work from: ${s.takesWorkFrom.join(', ')}`);
  for (const e of s.setupErrors) out.push(`Setup error: ${e}`);
  if (s.verdict === 'dormant') out.push(`The generated cases may be weak. Review them in \`${casesRoot}/${fileKey(s.name)}/\`.`);
  return out;
}

const sampleFor = (s: SkillResult, facts: RunFacts[]) => s.verdict === 'healthy' ? undefined
  : facts.find((f) => f.owner === s.name && !f.ownerFired && f.error === null && f.reply);

export function renderReport(a: Analysis, stackFacts: RunFacts[], casesRoot: string): string {
  const { meta, limits } = context(a);
  const out = ['# stackcheck report', '', ...meta.map(([k, v]) => `- ${k}: ${v}`), '', '```', formatTable(a), '```', ''];
  for (const s of a.skills) {
    out.push(`## ${s.name}`, '', SENTENCE[s.verdict]!(s), '', ...skillBullets(s, casesRoot).map((b) => `- ${b}`));
    const sample = sampleFor(s, stackFacts);
    if (sample) {
      // fence longer than any backtick run in the reply, which often holds its own code block
      const fence = '`'.repeat(Math.max(3, ...(sample.reply!.match(/`+/g) ?? []).map((m) => m.length + 1)));
      out.push('', `Sample stack-arm reply (case ${sample.caseName}, ${s.name} silent):`, '', fence, sample.reply!, fence);
    }
    out.push('');
  }
  out.push('## Limits', '', ...limits.map((l) => `- ${l}`), '');
  return out.join('\n');
}

const ENTITY: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ENTITY[c]!);
const inline = (t: string) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>'); // Markdown code spans only
const badge = (v: string) => `<span class="badge ${esc(v)}">${esc(v)}</span>`;

function htmlTable(head: string[], rows: string[][], numeric: number[], cell = (c: string, _i: number) => esc(c)): string {
  const tr = (r: string[]) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="n"' : ''}>${cell(c, i)}</td>`).join('')}</tr>`;
  return `<div class="wrap"><table>\n<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>\n`
    + `<tbody>\n${rows.map(tr).join('\n')}\n</tbody></table></div>`;
}

/** One row per stack-arm case. Fired, rival and requirement counts cover the runs without error. */
function caseRows(facts: RunFacts[]): string[][] {
  const groups = new Map<string, RunFacts[]>();
  for (const f of facts) {
    const k = `${f.owner}\n${f.caseName}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  return [...groups.values()].map((fs) => {
    const clean = fs.filter((f) => f.error === null);
    const rivals = new Map<string, number>();
    for (const r of clean.flatMap((f) => f.rivalsFired)) rivals.set(r, (rivals.get(r) ?? 0) + 1);
    const sum = (k: 'reqPassed' | 'reqTotal') => clean.reduce((n, f) => n + f[k], 0);
    return [fs[0]!.owner, fs[0]!.caseName, String(fs.length), `${clean.filter((f) => f.ownerFired).length}/${clean.length}`,
      String(fs.length - clean.length), [...rivals].map(([n, c]) => `${n} (${c})`).join(', '),
      `${sum('reqPassed')}/${sum('reqTotal')}`];
  });
}

const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--code:#f6f8fa;
--healthy:#1a7f37;--shadowed:#cf222e;--degraded:#9a6700;--dormant:#59636e;--inconclusive:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--code:#151b23;
--healthy:#3fb950;--shadowed:#f85149;--degraded:#d29922;--dormant:#9198a1;--inconclusive:#4493f8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:60rem;margin:0 auto;padding:1rem}
h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem}
p,li,dd{overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.15rem 1rem}dt{color:var(--muted)}dd{margin:0}
.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.35rem .6rem;border-bottom:1px solid var(--line);white-space:nowrap}
th{font-size:.8rem;color:var(--muted)}
.n,code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}
.summary,summary{color:var(--muted)}
.badge{display:inline-block;padding:0 .5rem;border:1px solid currentColor;border-radius:1rem;font-size:.85rem;font-weight:600}
.healthy{color:var(--healthy)}.shadowed{color:var(--shadowed)}.degraded{color:var(--degraded)}
.dormant{color:var(--dormant)}.inconclusive{color:var(--inconclusive)}
pre{background:var(--code);padding:.75rem;border-radius:.4rem;white-space:pre-wrap;overflow-wrap:anywhere}`;

export function renderHtml(a: Analysis, stackFacts: RunFacts[], casesRoot: string): string {
  const { meta, limits } = context(a);
  const skills = a.skills.map((s) => {
    const sample = sampleFor(s, stackFacts);
    return [`<section>\n<h2>${esc(s.name)} ${badge(s.verdict)}</h2>`, `<p>${esc(SENTENCE[s.verdict]!(s))}</p>`,
      `<ul>${skillBullets(s, casesRoot).map((b) => `<li>${inline(b)}</li>`).join('')}</ul>`,
      sample ? `<details><summary>Sample stack-arm reply (case ${esc(sample.caseName)}, ${esc(s.name)} silent)</summary>`
        + `<pre>${esc(sample.reply!)}</pre></details>` : '', '</section>'].filter(Boolean).join('\n');
  });
  return ['<!doctype html>', '<html lang="en">', '<head>', '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">', '<title>stackcheck report</title>',
    `<style>\n${CSS}\n</style>`, '</head>', '<body>', '<main>', '<h1>stackcheck report</h1>',
    `<dl>${meta.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`,
    htmlTable(COLUMNS, tableRows(a), [1, 2, 3], (c, i) => (i === 4 ? badge(c) : esc(c))),
    `<p class="summary">${esc(summary(a))}</p>`,
    ...skills,
    '<section>\n<h2>Cases (stack arm)</h2>',
    htmlTable(['Owner', 'Case', 'Runs', 'Owner fired', 'Errors', 'Rivals fired', 'Requirements'], caseRows(stackFacts), [2, 3, 4, 6]),
    '</section>',
    `<section>\n<h2>Limits</h2>\n<ul>${limits.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>\n</section>`,
    '</main>', '</body>', '</html>', ''].join('\n');
}

export function formatDryRun(owners: { name: string; cases: string[] }[], cfg: Config): string {
  const n = owners.reduce((x, o) => x + o.cases.length, 0);
  const stack = n * cfg.runs;
  const total = stack * 2; // solo arms at most repeat every owner's cases
  const [usd, sec] = cfg.stack === 'installed' ? [EST_RUN_USD_INSTALLED, EST_RUN_SECONDS_INSTALLED] : [EST_RUN_USD, EST_RUN_SECONDS];
  const secs = Math.ceil((total * sec) / cfg.concurrency);
  return [
    ...owners.map((o) => `${o.name}: ${o.cases.length} cases (${o.cases.join(', ')})`),
    '',
    `Stack runs: ${stack} (${n} cases x ${cfg.runs} runs)`,
    `Solo runs: up to ${stack} (${n} cases x ${cfg.runs} runs)`,
    `Estimated notional cost: up to $${(total * usd).toFixed(2)} (${total} runs x $${usd.toFixed(2)})`,
    `Estimated time: about ${Math.ceil(secs / 60)} min (${total} runs x ${sec} s / ${cfg.concurrency})`,
  ].join('\n');
}

export function formatBeforeAfter(rows: { label: string; before: ArmStats | null; after: ArmStats | null; note?: string }[]): string {
  const pair = (b: number | null | undefined, a: number | null | undefined) => `${r2(b ?? null)} -> ${r2(a ?? null)}`;
  const lines = rows.map((r) => [r.label, `trigger ${pair(r.before?.triggerRate, r.after?.triggerRate)}`,
    `fidelity ${pair(r.before?.fidelity, r.after?.fidelity)}`, r.note ?? '']);
  const w = [0, 1, 2].map((i) => Math.max(...lines.map((l) => l[i]!.length)));
  return lines.map((l) => [l[0]!.padEnd(w[0]!), l[1]!.padEnd(w[1]!), l[2]!.padEnd(w[2]!), l[3]].join('  ').trimEnd()).join('\n');
}
