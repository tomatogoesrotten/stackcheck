import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { type Exec, type ExecResult, type EvalResult, MIN_CLAUDE, SetupError } from './types.js';

/** The only place that spawns `claude`. */
export const execClaude: Exec = (args, stdin) =>
  new Promise<ExecResult>((resolve, reject) => {
    const child = spawn('claude', args, { shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    child.on('error', (e: NodeJS.ErrnoException) => {
      reject(e.code === 'ENOENT'
        ? new SetupError('Claude Code not found on PATH. Install it from https://claude.com/claude-code (an npm .cmd shim cannot be spawned without a shell).')
        : e);
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => {}); // child may exit before reading stdin
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
  });

export interface EvalOptions {
  pluginDir: string; jsonPath: string; runs: number; model: string; judgeModel: string;
  allowTools: string[]; maxCostUsd: number; concurrency: number;
}

export function parseVersion(stdout: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(stdout.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export async function checkVersion(exec: Exec): Promise<string> {
  const r = await exec(['--version']);
  const v = r.code === 0 ? parseVersion(r.stdout) : null;
  const min = MIN_CLAUDE.join('.');
  if (!v) throw new SetupError(`Could not read the Claude Code version (need ${min} or newer).\n${r.stdout}${r.stderr}`.trim());
  const i = [0, 1, 2].find((k) => v[k] !== MIN_CLAUDE[k]);
  if (i !== undefined && v[i]! < MIN_CLAUDE[i]!) {
    throw new SetupError(`Claude Code ${v.join('.')} is too old: stackcheck needs ${min} or newer (claude plugin eval). Run \`claude update\`.`);
  }
  return v.join('.');
}

export async function validatePlugin(exec: Exec, dir: string): Promise<void> {
  const r = await exec(['plugin', 'validate', dir]);
  if (r.code !== 0) throw new SetupError(`claude plugin validate failed for ${dir}:\n${r.stdout}${r.stderr}`);
}

export function evalArgs(o: EvalOptions): string[] {
  return [
    'plugin', 'eval', o.pluginDir, '--ablation', 'none', '--threshold', '0',
    '--runs', String(o.runs), '--model', o.model, '--judge-model', o.judgeModel,
    ...(o.allowTools.length ? ['--allow-tools', ...o.allowTools] : []),
    '--max-cost-usd', o.maxCostUsd.toFixed(2), '--concurrency', String(o.concurrency),
    '--trust-plugin', '--no-publish', '--json', o.jsonPath,
  ];
}

export async function runEval(exec: Exec, o: EvalOptions): Promise<{ result: EvalResult; budgetHit: boolean }> {
  rmSync(o.jsonPath, { force: true }); // never read a stale result left at the same path
  const r = await exec(evalArgs(o));
  let result: EvalResult | null = null;
  try {
    const j = JSON.parse(readFileSync(o.jsonPath, 'utf8'));
    if (j && j.schemaVersion === 1 && Array.isArray(j.cases) && j.cases.length > 0) result = j as EvalResult;
  } catch { /* handled below */ }
  if (!result) throw new SetupError(`claude plugin eval produced no usable result (exit ${r.code}).\n${r.stderr}\n${r.stdout}`.trim());
  return { result, budgetHit: r.code === 2 };
}

export async function generate<T>(exec: Exec, prompt: string, schema: object, model: string): Promise<{ output: T; costUsd: number }> {
  const r = await exec(['-p', '--safe-mode', '--tools', '', '--output-format', 'json', '--model', model,
    '--json-schema', JSON.stringify(schema)], prompt);
  if (r.code !== 0) throw new SetupError(`claude -p failed (exit ${r.code}):\n${r.stderr}\n${r.stdout}`.trim());
  let j: { structured_output?: T; total_cost_usd?: number; is_error?: boolean; result?: string };
  try { j = JSON.parse(r.stdout); } catch { throw new SetupError(`claude -p returned non-JSON output:\n${r.stdout}`); }
  if (j.is_error) throw new SetupError(`claude -p reported an error: ${j.result ?? r.stdout}`);
  if (j.structured_output === undefined || j.structured_output === null) throw new SetupError('claude -p returned no structured_output.');
  return { output: j.structured_output, costUsd: j.total_cost_usd ?? 0 };
}
