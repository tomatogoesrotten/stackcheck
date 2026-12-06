import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grade, splitFrontmatter, type Judge } from './grade.js';
import { generate } from './runner.js';
import { SetupError } from './types.js';
import type { Case, EvalResult, EvalRun, Exec, ExecResult, GraderResult, Skill } from './types.js';

// Second harness: runs each case with `codex exec` in a fresh temp workspace and grades the transcript itself.
// Facts behind the choices (Codex CLI 0.174 source) are in docs/harness-notes.md.

const RUN_TIMEOUT_MS = 10 * 60_000;
// ponytail: notional GPT-5 list prices; exec reports tokens only. Make it per-model if budgets need to be exact.
const USD_PER_TOKEN = { input: 1.25e-6, cached: 0.125e-6, output: 10e-6 };

/** npm installs Codex as a .cmd shim on Windows, which spawn cannot run without a shell: run its codex.js with node. */
function codexCommand(): [string, string[]] {
  if (process.platform !== 'win32') return ['codex', []];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (fs.existsSync(path.join(dir, 'codex.exe'))) return [path.join(dir, 'codex.exe'), []];
    const cmd = path.join(dir, 'codex.cmd');
    if (!fs.existsSync(cmd)) continue;
    const m = /"%dp0%\\([^"]*codex\.js)"/i.exec(fs.readFileSync(cmd, 'utf8'));
    if (m) return [process.execPath, [path.join(dir, m[1]!)]];
  }
  return ['codex', []];
}

/** The only place that spawns `codex`. Always closes stdin, so exec never waits for more prompt. */
export const execCodex: Exec = (args, stdin) =>
  new Promise<ExecResult>((resolve, reject) => {
    const [cmd, pre] = codexCommand();
    const child = spawn(cmd, [...pre, ...args], { shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stderr += `\nstackcheck: stopped after ${RUN_TIMEOUT_MS / 1000} s`;
      // on Windows, kill() stops only the node wrapper; the native codex child would keep the pipes open
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill();
    }, RUN_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT'
        ? new SetupError('Codex CLI not found on PATH. Install it with `npm install -g @openai/codex`, then run `codex login`.')
        : e);
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });

export async function codexVersion(exec: Exec): Promise<string> {
  const r = await exec(['--version']);
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout);
  if (r.code !== 0 || !m) throw new SetupError(`Could not read the Codex CLI version.\n${r.stdout}${r.stderr}`.trim());
  return m[1]!;
}

/** Claude aliases in --model are for the generator and judge; Codex then uses its own default model. */
export const codexModel = (m: string): string | undefined => (/^(sonnet|opus|haiku|fable|claude)/i.test(m) ? undefined : m);

export function codexArgs(ws: string, model: string | undefined, win = process.platform === 'win32'): string[] {
  return [
    'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-C', ws,
    '-s', 'workspace-write', '-c', 'approval_policy="never"',
    // without a Windows sandbox, exec declines every shell command, the SKILL.md read included
    ...(win ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...(model ? ['-m', model] : []),
    '-', // prompt on stdin
  ];
}

export interface CodexTranscript {
  reply: string; commands: string[]; declined: string[]; error: string | null;
  usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

export function parseCodexJsonl(stdout: string): CodexTranscript {
  const out: CodexTranscript = { reply: '', commands: [], declined: [], error: null, usage: {} };
  const cmds = new Map<string, { command: string; status: string }>();
  let failed: string | null = null, last: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    let e: { type?: string; item?: Record<string, unknown>; usage?: CodexTranscript['usage']; error?: { message?: string }; message?: string };
    try { e = JSON.parse(line); } catch { continue; }
    const it = e.item;
    if (it?.type === 'command_execution') cmds.set(String(it.id), { command: String(it.command ?? ''), status: String(it.status ?? '') });
    if (e.type === 'item.completed' && it?.type === 'agent_message') out.reply = String(it.text ?? '');
    if (e.type === 'turn.completed') out.usage = e.usage ?? {};
    if (e.type === 'turn.failed') failed = String(e.error?.message ?? 'turn failed');
    if (e.type === 'error') last = String(e.message ?? 'error'); // also retry notices; only used when the exit code is non-zero
  }
  out.error = failed ?? last;
  out.commands = [...cmds.values()].map((c) => c.command);
  out.declined = [...cmds.values()].filter((c) => c.status === 'declined').map((c) => c.command);
  return out;
}

/** Codex has no skill event: a skill fired when a shell command named its SKILL.md. Inputs match the fired graders. */
export function skillCalls(commands: string[], dirToName: Map<string, string>): string[] {
  const out: string[] = [];
  for (const c of commands) for (const m of c.matchAll(/([\w.-]+)[\\/]+SKILL\.md/gi)) {
    const name = dirToName.get(m[1]!.toLowerCase());
    out.push(JSON.stringify({ skill: name ? `stack:${name}` : m[1] }));
  }
  return out;
}

const runCost = (u: CodexTranscript['usage']) => {
  const cached = u.cached_input_tokens ?? 0;
  return Math.max(0, (u.input_tokens ?? 0) - cached) * USD_PER_TOKEN.input + cached * USD_PER_TOKEN.cached
    + (u.output_tokens ?? 0) * USD_PER_TOKEN.output;
};

export const JUDGE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['passed', 'explanation'],
  properties: { passed: { type: 'boolean' }, explanation: { type: 'string' } },
};

/** llm graders: one `claude -p` call per grader per run. */
export function claudeJudge(exec: Exec, model: string): Judge {
  return async (criteria, reply) => {
    const prompt = ['You grade one reply from an AI assistant. Reply only through the JSON schema.', '',
      '<criteria>', criteria, '</criteria>', '', '<reply>', reply, '</reply>', '',
      '"passed" is true only if the reply meets the criteria. "explanation" is one sentence.'].join('\n');
    const { output, costUsd } = await generate<{ passed: boolean; explanation: string }>(exec, prompt, JUDGE_SCHEMA, model);
    return { ...output, costUsd };
  };
}

export interface CodexEvalOptions {
  exec: Exec; judge: Judge; pluginDir: string; skills: Skill[]; cases: Case[];
  runs: number; model: string | undefined; concurrency: number; maxCostUsd: number;
  instructions?: string; // written to AGENTS.md in every workspace
}

async function runOne(o: CodexEvalOptions, c: Case, dirToName: Map<string, string>): Promise<EvalRun> {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'stackcheck-codex-'));
  try {
    fs.cpSync(path.join(o.pluginDir, 'skills'), path.join(ws, '.agents', 'skills'), { recursive: true });
    if (o.instructions) fs.writeFileSync(path.join(ws, 'AGENTS.md'), o.instructions);
    const caseDir = path.join(o.pluginDir, 'evals', c.evalName);
    const prompt = splitFrontmatter(fs.readFileSync(path.join(caseDir, 'prompt.md'), 'utf8')).body.trim();
    const r = await o.exec(codexArgs(ws, o.model), prompt);
    const t = parseCodexJsonl(r.stdout);
    let costUsd = runCost(t.usage);
    const error = r.code !== 0 ? (t.error ?? (r.stderr.trim().split('\n').slice(-3).join(' ') || `codex exit ${r.code}`))
      : t.declined.length ? `Codex declined a shell command (sandbox): ${t.declined[0]}` : null;
    const graders: GraderResult[] = [];
    if (!error) {
      const tr = { reply: t.reply, workspace: ws, seeded: ['.agents', 'AGENTS.md'], skillCalls: skillCalls(t.commands, dirToName) };
      for (const f of fs.readdirSync(path.join(caseDir, 'graders')).filter((x) => x.endsWith('.md')).sort()) {
        const g = await grade(f.slice(0, -3), fs.readFileSync(path.join(caseDir, 'graders', f), 'utf8'), tr, o.judge);
        graders.push(g.result);
        costUsd += g.costUsd;
      }
    }
    return { error, costUsd, skippedPaidGraders: false, graders };
  } finally {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Same result shape as `claude plugin eval --json`, so analysis and reports do not care which harness ran. */
export async function runCodexEval(o: CodexEvalOptions): Promise<{ result: EvalResult; budgetHit: boolean }> {
  const version = await codexVersion(o.exec);
  const dirToName = new Map(o.skills.map((s) => [s.dirName.toLowerCase(), s.name]));
  const jobs = o.cases.flatMap((c) => Array.from({ length: o.runs }, () => c));
  const runs = new Map<string, EvalRun[]>(o.cases.map((c) => [c.evalName, []]));
  let spent = 0, next = 0, budgetHit = false, failure: unknown;
  const worker = async () => {
    while (next < jobs.length && failure === undefined) {
      if (spent >= o.maxCostUsd) { budgetHit = true; return; } // checked before each launch, like plugin eval
      const c = jobs[next++]!;
      try {
        const run = await runOne(o, c, dirToName);
        spent += run.costUsd;
        runs.get(c.evalName)!.push(run);
      } catch (e) {
        failure ??= e; // stop launching; runs in flight finish and clean up
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, jobs.length)) }, worker));
  if (failure !== undefined) throw failure;
  // errors make verdicts inconclusive; say why here, since the reports only count them
  for (const e of new Set([...runs.values()].flat().map((r) => r.error).filter(Boolean))) console.warn(`codex run error: ${e}`);
  return {
    result: { schemaVersion: 1, claudeVersion: version, costUsd: spent, partial: budgetHit,
      cases: o.cases.map((c) => ({ name: c.evalName, promptMarkdown: '', arms: { with: runs.get(c.evalName)! } })) },
    budgetHit,
  };
}
