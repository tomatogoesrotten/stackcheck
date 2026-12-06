import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { GraderResult } from './types.js';

/** What a harness saw in one run, in the terms the eval runner's graders use. */
export interface Transcript {
  reply: string; // final assistant message
  workspace: string; // run directory, for file_exists
  seeded?: string[]; // workspace paths the harness put there (skills, AGENTS.md); file_exists ignores them
  skillCalls: string[]; // one JSON input per skill load, e.g. {"skill":"stack:commit-style"}
}
export type Judge = (criteria: string, reply: string) => Promise<{ passed: boolean; explanation: string; costUsd: number }>;

export function splitFrontmatter(text: string): { fm: Record<string, unknown>; body: string } {
  const m = /^---\r?\n()---\r?\n?/.exec(text) ?? /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm = parse(m[1]!) as unknown;
  return { fm: fm && typeof fm === 'object' ? (fm as Record<string, unknown>) : {}, body: text.slice(m[0].length) };
}

// ponytail: *, ** and ? only; no braces or classes
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function files(dir: string, rel = ''): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? files(dir, r) : [r];
  });
}

/**
 * Grades one run the way `claude plugin eval` would, for the grader types stackcheck writes:
 * regex and llm on the final reply, file_exists in the workspace, tool_used on Skill.
 * Anything else comes back as "grader threw:", which stackcheck reports as a setup error.
 */
export async function grade(name: string, graderMd: string, t: Transcript, judge: Judge):
  Promise<{ result: GraderResult; costUsd: number }> {
  const res = (passed: boolean, explanation: string, evidence?: string) =>
    ({ result: { name, passed, explanation, ...(evidence !== undefined && { evidence }) }, costUsd: 0 });
  try {
    const { fm, body } = splitFrontmatter(graderMd);
    const str = (k: string) => (fm[k] === undefined ? undefined : String(fm[k]));
    const target = str('target') ?? str('focus') ?? 'last_message';
    if (target !== 'last_message') throw new Error(`target ${target} is not supported by this harness`);
    switch (fm.type) {
      case 'regex': {
        const flags = str('flags') ?? '';
        const match = str('match') ?? 'contains';
        const re = new RegExp(str('pattern') ?? '', flags);
        const found = re.test(t.reply); // once: a g flag makes test() stateful
        if (match === 'contains') return res(found, `pattern ${found ? 'found' : 'not found'}`, t.reply);
        if (match === 'not_contains') return res(!found, `pattern ${found ? 'found' : 'not found'}`, t.reply);
        const n = /^count:(\d+)$/.exec(match);
        if (!n) throw new Error(`unknown match ${match}`);
        const count = (t.reply.match(new RegExp(re.source, flags.includes('g') ? flags : flags + 'g')) ?? []).length;
        return res(count === Number(n[1]), `${count} matches`, t.reply);
      }
      case 'file_exists': {
        const re = globToRegExp(str('path') ?? '');
        const seeded = t.seeded ?? [];
        const hit = files(t.workspace).some((f) => re.test(f) && !seeded.some((p) => f === p || f.startsWith(`${p}/`)));
        const want = fm.exists !== false;
        return res(hit === want, hit ? 'file found' : 'no file matches');
      }
      case 'tool_used': {
        if (str('tool') !== 'Skill') throw new Error(`tool_used on ${str('tool')} is not supported by this harness`);
        const re = new RegExp(str('input_match') ?? '');
        const count = t.skillCalls.filter((c) => re.test(c)).length;
        const min = Number(fm.min ?? 1), max = fm.max === undefined ? Infinity : Number(fm.max);
        // no evidence: stackcheck takes the first grader evidence as the reply
        return res(count >= min && count <= max, `${count} matching Skill calls: ${t.skillCalls.join(' ') || 'none'}`);
      }
      case 'llm': {
        const v = await judge(body.trim(), t.reply);
        return { ...res(v.passed, v.explanation, t.reply), costUsd: v.costUsd };
      }
      default: throw new Error(`unknown grader type ${String(fm.type)}`);
    }
  } catch (e) {
    return res(false, `grader threw: ${(e as Error).message}`);
  }
}
