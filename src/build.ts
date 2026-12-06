import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import type { Case, Skill } from './types.js';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const grader = (fm: object) => `---\n${stringify(fm)}---\n`;

export function firedGrader(skillName: string): string {
  return grader({
    type: 'tool_used', tool: 'Skill',
    input_match: String.raw`"skill"\s*:\s*"(?:[\w-]+:)?` + escapeRe(skillName) + '"',
  });
}

export function firedOtherGrader(): string {
  return grader({ type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"(?!stack:)[^"]+"` });
}

const GUARD_MJS = String.raw`import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pins = JSON.parse(readFileSync(fileURLToPath(new URL('./guard.json', import.meta.url)), 'utf8'));
let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const name = String(JSON.parse(raw)?.tool_input?.skill ?? '').replace(/^[^:]*:/, '');
  if (Object.hasOwn(pins, name)) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: pins[name] } }));
  }
});
`;

export function guardFiles(pins: Record<string, string>, root: 'plugin' | 'project'): { path: string; content: string }[] {
  const command = root === 'plugin'
    ? 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"'
    : 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/guard.mjs"';
  const hooks = { hooks: { PreToolUse: [{ matcher: 'Skill', hooks: [{ type: 'command', command }] }] } };
  return [
    { path: 'hooks/hooks.json', content: JSON.stringify(hooks, null, 2) + '\n' },
    { path: 'hooks/guard.mjs', content: GUARD_MJS },
    { path: 'hooks/guard.json', content: JSON.stringify(pins, null, 2) + '\n' },
  ];
}

/** Set one frontmatter key; the body stays byte-identical. Returns null when the file has no frontmatter. */
function setKey(md: string, key: string, value: (old: unknown) => string): string | null {
  const m = /^---\r?\n()---/.exec(md) ?? /^---\r?\n([\s\S]*?)\r?\n---/.exec(md); // empty frontmatter first
  if (!m) return null;
  const doc = parseDocument(m[1]!);
  doc.set(key, value(doc.get(key)));
  const eol = m[0].includes('\r\n') ? '\r\n' : '\n'; // keep CRLF files CRLF
  const fm = doc.toString({ lineWidth: 0 }).trimEnd().split('\n').join(eol);
  return `---${eol}${fm}${eol}---` + md.slice(m[0].length);
}

/** Replace the frontmatter description; the body stays byte-identical. */
export function setDescription(skillMd: string, description: string): string {
  return setKey(skillMd, 'description', () => description) ?? skillMd;
}

/** Add project instructions to a case's prompt.md as `append_system_prompt`, after any the case already has. */
export function withInstructions(promptMd: string, text: string): string {
  return setKey(promptMd, 'append_system_prompt', (old) => (typeof old === 'string' && old.trim() ? `${old.trim()}\n\n${text}` : text))
    ?? `---\n${stringify({ append_system_prompt: text }, { lineWidth: 0 })}---\n\n${promptMd}`;
}

/** The instructions block, worded like Claude Code's own CLAUDE.md context. */
export const instructionsBlock = (fileName: string, text: string) =>
  `Contents of ${fileName} (project instructions, checked into the codebase):\n\n${text.trim()}`;

export function buildPlugin(dir: string, skills: Skill[], cases: Case[], opts: {
  descriptions?: Record<string, string>; pins?: Record<string, string>;
  instructions?: string; // text for append_system_prompt in every case
} = {}): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'stack', version: '0.0.0', description: 'Stackcheck build' }, null, 2) + '\n');

  for (const s of skills) {
    const dest = join(dir, 'skills', s.dirName);
    cpSync(s.dir, dest, { recursive: true });
    const desc = opts.descriptions?.[s.name];
    if (desc !== undefined) {
      const f = join(dest, 'SKILL.md');
      writeFileSync(f, setDescription(readFileSync(f, 'utf8'), desc));
    }
  }

  for (const c of cases) {
    const dest = join(dir, 'evals', c.evalName);
    cpSync(c.dir, dest, { recursive: true });
    if (opts.instructions) {
      const p = join(dest, 'prompt.md');
      writeFileSync(p, withInstructions(readFileSync(p, 'utf8'), opts.instructions));
    }
    mkdirSync(join(dest, 'graders'), { recursive: true });
    for (const s of skills) writeFileSync(join(dest, 'graders', `fired-${s.name}.md`), firedGrader(s.name));
    writeFileSync(join(dest, 'graders', 'fired-other.md'), firedOtherGrader());
  }

  if (opts.pins) {
    for (const f of guardFiles(opts.pins, 'plugin')) {
      mkdirSync(join(dir, 'hooks'), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
  }
}
