import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import type { StackPlugin } from './stack.js';
import type { Case, Skill } from './types.js';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const grader = (fm: object) => `---\n${stringify(fm)}---\n`;

/** Skill names in file and folder names: `plugin:skill` becomes `plugin__skill` (Windows has no colons in paths). */
export const fileKey = (name: string) => name.replace(':', '__');

/**
 * Matches the Skill tool input that loads this skill. A plugin skill may be called with or without its prefix. A
 * folder skill takes any prefix, unless plugins are loaded too (strict): then only `stack:`, so a plugin skill with
 * the same short name does not count as it.
 */
export function skillCallRe(skillName: string, strict = false): string {
  const i = skillName.indexOf(':');
  const prefix = i >= 0 ? `(?:${escapeRe(skillName.slice(0, i))}:)?` : strict ? '(?:stack:)?' : String.raw`(?:[\w-]+:)?`;
  return String.raw`"skill"\s*:\s*"` + prefix + escapeRe(skillName.slice(i + 1)) + '"';
}

export function firedGrader(skillName: string, strict = false): string {
  return grader({ type: 'tool_used', tool: 'Skill', input_match: skillCallRe(skillName, strict) });
}

/** Passes when skill a is loaded before skill b (strict as in firedGrader). */
export function orderGrader(a: string, b: string, strict = true): string {
  return grader({ type: 'tool_order', before: { tool: 'Skill', input_match: skillCallRe(a, strict) }, after: { tool: 'Skill', input_match: skillCallRe(b, strict) } });
}

/** Any skill outside the stack: not `stack:` and not one of the loaded plugins. */
export function firedOtherGrader(plugins: string[] = []): string {
  const not = plugins.length ? `(?:${['stack', ...plugins].map(escapeRe).join('|')}):` : 'stack:';
  return grader({ type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"(?!` + not + String.raw`)[^"]+"` });
}

const GUARD_MJS = String.raw`import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pins = JSON.parse(readFileSync(fileURLToPath(new URL('./guard.json', import.meta.url)), 'utf8'));
let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const full = String(JSON.parse(raw)?.tool_input?.skill ?? '');
  // the exact name; a test-plugin skill (stack:x) pinned as x; or a bare call to a pinned plugin skill
  const key = Object.hasOwn(pins, full) ? full
    : full.startsWith('stack:') && Object.hasOwn(pins, full.slice(6)) ? full.slice(6)
    : full.includes(':') ? undefined : Object.keys(pins).find((k) => k.endsWith(':' + full));
  if (key !== undefined) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: pins[key] } }));
  }
});
`;

/** guard.mjs as stackcheck 0.1.0 wrote it; still ours, so applying a fix may replace it. */
const GUARD_MJS_0_1 = String.raw`import { readFileSync } from 'node:fs';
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

/** True when a guard.mjs on disk was written by stackcheck (this or an earlier version). */
export const isOwnGuard = (content: string) => content === GUARD_MJS || content.replace(/\r\n/g, '\n') === GUARD_MJS_0_1;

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

/** Set a frontmatter key to a value; the file is unchanged when it has no frontmatter. */
export const setFrontmatterKey = (md: string, key: string, value: unknown) => setKey(md, key, () => value) ?? md;

/** Set one frontmatter key; the body stays byte-identical. Returns null when the file has no frontmatter. */
function setKey(md: string, key: string, value: (old: unknown) => unknown): string | null {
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

/** Load exactly these plugin folders in a case (paths relative to the case folder). */
export function withPlugins(promptMd: string, plugins: string[]): string {
  return setKey(promptMd, 'plugins', () => plugins) ?? `---\n${stringify({ plugins })}---\n\n${promptMd}`;
}

/** The instructions block, worded like Claude Code's own CLAUDE.md context. */
export const instructionsBlock = (fileName: string, text: string) =>
  `Contents of ${fileName} (project instructions, checked into the codebase):\n\n${text.trim()}`;

export function buildPlugin(dir: string, skills: Skill[], cases: Case[], opts: {
  descriptions?: Record<string, string>; pins?: Record<string, string>;
  instructions?: string; // text for append_system_prompt in every case
  plugins?: StackPlugin[]; // copied into vendor/ and loaded next to this plugin in every case
} = {}): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'stack', version: '0.0.0', description: 'Stackcheck build' }, null, 2) + '\n');

  const plugins = opts.plugins ?? [];
  const graded = [...skills, ...plugins.flatMap((p) => p.skills)].map((s) => s.name);
  for (const s of skills) {
    const dest = join(dir, 'skills', s.dirName);
    cpSync(s.dir, dest, { recursive: true, dereference: true }); // a skill folder may be a junction
    const desc = opts.descriptions?.[s.name];
    if (desc !== undefined) {
      const f = join(dest, 'SKILL.md');
      writeFileSync(f, setDescription(readFileSync(f, 'utf8'), desc));
    }
  }

  // ponytail: a full copy per arm; claude plugin eval refuses plugin paths outside the plugin under test
  for (const p of plugins) cpSync(p.dir, join(dir, 'vendor', p.name), { recursive: true, dereference: true });

  for (const c of cases) {
    const dest = join(dir, 'evals', c.evalName);
    cpSync(c.dir, dest, { recursive: true });
    const p = join(dest, 'prompt.md');
    if (opts.instructions) writeFileSync(p, withInstructions(readFileSync(p, 'utf8'), opts.instructions));
    if (plugins.length) writeFileSync(p, withPlugins(readFileSync(p, 'utf8'), ['../..', ...plugins.map((x) => `../../vendor/${x.name}`)]));
    mkdirSync(join(dest, 'graders'), { recursive: true });
    for (const n of graded) writeFileSync(join(dest, 'graders', `fired-${fileKey(n)}.md`), firedGrader(n, plugins.length > 0));
    writeFileSync(join(dest, 'graders', 'fired-other.md'), firedOtherGrader(plugins.map((x) => x.name)));
  }

  if (opts.pins) {
    for (const f of guardFiles(opts.pins, 'plugin')) {
      mkdirSync(join(dir, 'hooks'), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
  }
}
