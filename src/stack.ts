import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LISTING_BUDGET, SetupError } from './types.js';
import { readSkill, readSkills, scan, scanSkills } from './scan.js';
import { workflowStack } from './workflow.js';
import type { Config, ScanResult, Skill } from './types.js';

/** One installed Claude Code plugin, read from its folder in the plugin cache. */
export interface StackPlugin {
  id: string; // name@marketplace, the key in enabledPlugins
  name: string; marketplace: string; version: string; dir: string;
  enabled: boolean; // after user, project and local settings
  skills: Skill[]; // named `<plugin>:<skill>`
  commands: string[]; agents: string[];
  hooks: string[]; // hook event names, e.g. SessionStart
}

/** Everything Claude Code loads for this project, plus the installed plugins that are switched off. */
export interface Installed {
  plugins: StackPlugin[];
  personal: Skill[]; // <claude dir>/skills
  project: Skill[]; // <project>/.claude/skills
  personalDir: string; projectDir: string;
}

/** Hook events that put text in front of the model, so they can clash with other instructions. */
export const CONTEXT_EVENTS = ['SessionStart', 'UserPromptSubmit', 'SubagentStart'];

/** Claude Code's config folder: $CLAUDE_CONFIG_DIR, else ~/.claude. */
export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

const list = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const mdNames = (dir: string): string[] => fs.existsSync(dir) && fs.statSync(dir).isDirectory()
  ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort() : [];

/** enabledPlugins from user, then project, then local settings; later files win. */
export function enabledPlugins(home: string, cwd: string): Record<string, boolean> {
  const files = [path.join(home, 'settings.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')];
  return Object.assign({}, ...files.map((f) => readJson(f)?.enabledPlugins ?? {}));
}

/** Skills, commands, agents and hook events of one plugin folder, from its manifest and the default folders. */
export function readPlugin(dir: string, id: string, version: string, enabled: boolean): StackPlugin {
  const manifest = readJson(path.join(dir, '.claude-plugin', 'plugin.json')) ?? {};
  const [idName, marketplace = ''] = id.split('@');
  const name: string = typeof manifest.name === 'string' ? manifest.name : idName!;
  const at = (rel: string) => path.resolve(dir, rel);

  const skills = new Map<string, Skill>();
  for (const root of [at('skills'), ...list(manifest.skills).map(at)]) {
    const found = fs.existsSync(path.join(root, 'SKILL.md')) ? [readSkill(root, name)] : readSkills(root, name);
    for (const s of found) skills.set(s.dir, s);
  }
  const commands = [...new Set([at('commands'), ...list(manifest.commands).map(at)].flatMap(mdNames))];
  const agents = [...new Set([at('agents'), ...list(manifest.agents).map(at)].flatMap(mdNames))];

  const events = new Set<string>();
  const addEvents = (h: unknown) => {
    const obj = (h as { hooks?: unknown })?.hooks ?? h;
    // an event with no hooks listed does nothing
    if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) if (/^[A-Z]/.test(k) && (!Array.isArray(v) || v.length)) events.add(k);
  };
  addEvents(readJson(at('hooks/hooks.json')));
  if (manifest.hooks && typeof manifest.hooks === 'object' && !Array.isArray(manifest.hooks)) addEvents(manifest.hooks);
  for (const f of list(manifest.hooks)) addEvents(readJson(at(f)));

  return {
    id, name, marketplace, version, dir, enabled,
    skills: [...skills.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
    commands, agents, hooks: [...events].sort(),
  };
}

/** The installed plugins (from installed_plugins.json) and the personal and project skills. */
export function discover(cwd = process.cwd(), home = claudeDir(), projectSkills = '.claude/skills'): Installed {
  const installed = readJson(path.join(home, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const enabled = enabledPlugins(home, cwd);
  const plugins: StackPlugin[] = [];
  // Windows paths compare case-insensitively
  const same = (a: string, b: string) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
  for (const [id, entries] of Object.entries(installed)) {
    type Entry = { scope?: string; projectPath?: string; installPath?: string; version?: string };
    const all = (Array.isArray(entries) ? entries : [entries]).filter((x): x is Entry => Boolean(x) && typeof x === 'object');
    // a plugin installed for another project is not part of this one
    const e = all.find((x) => x.scope === 'user' || !x.projectPath || same(x.projectPath, cwd));
    if (!e?.installPath || !fs.existsSync(e.installPath)) continue;
    try {
      plugins.push(readPlugin(e.installPath, id, e.version ?? 'unknown', enabled[id] === true));
    } catch (err) { // one broken plugin folder should not hide the rest
      console.warn(`warning: could not read plugin ${id} at ${e.installPath}: ${(err as Error).message}`);
    }
  }
  plugins.sort((a, b) => (a.id < b.id ? -1 : 1));
  const personalDir = path.join(home, 'skills'), projectDir = path.resolve(cwd, projectSkills);
  return { plugins, personal: readSkills(personalDir), project: readSkills(projectDir), personalDir, projectDir };
}

/** Every skill the agent sees: project, personal, then each enabled plugin's. */
export function stackSkills(i: Installed): Skill[] {
  // same name in both: the personal skill wins, as in Claude Code
  const project = i.project.filter((s) => !i.personal.some((x) => x.name === s.name));
  return [...project, ...i.personal, ...i.plugins.filter((p) => p.enabled).flatMap((p) => p.skills)];
}

export function formatStack(i: Installed, sr: ScanResult | null): string {
  const on = i.plugins.filter((p) => p.enabled), off = i.plugins.filter((p) => !p.enabled);
  const lines = [`Plugins (${on.length} enabled${off.length ? `, ${off.length} off` : ''}):`];
  if (!on.length) lines.push('  none');
  for (const p of on) {
    const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
    const parts = [n(p.skills.length, 'skill')];
    if (p.commands.length) parts.push(n(p.commands.length, 'command'));
    if (p.agents.length) parts.push(n(p.agents.length, 'agent'));
    const ctx = p.hooks.filter((h) => CONTEXT_EVENTS.includes(h));
    if (p.hooks.length) parts.push(`hooks: ${p.hooks.join(', ')}`);
    lines.push(`  ${p.id} ${p.version}  ${parts.join(', ')}${ctx.length ? '  [adds instructions]' : ''}`);
  }
  if (off.length) lines.push(`  off: ${off.map((p) => p.name).join(', ')}`);
  const names = (s: Skill[]) => (s.length ? s.map((x) => x.name).join(', ') : 'none');
  lines.push('', `Personal skills (${i.personalDir}): ${names(i.personal)}`, `Project skills (${i.projectDir}): ${names(i.project)}`);
  const ctx = on.filter((p) => p.hooks.some((h) => CONTEXT_EVENTS.includes(h)));
  if (ctx.length) lines.push('', `Plugins with hooks that can add instructions at session start or on every prompt: ${ctx.map((p) => p.name).join(', ')}.`,
    'Whatever they add reaches every skill, so it can override what a skill says.');
  if (sr) {
    const invocable = stackSkills(i).filter((s) => !s.manualOnly).length;
    lines.push('', `Skill listing: ${invocable} skills the model can pick, ${sr.listingChars} chars of about ${LISTING_BUDGET}`
      + (sr.listingChars > LISTING_BUDGET ? ' (over: Claude Code shortens descriptions, so skills are easier to miss)' : ''));
    lines.push('', 'Likely rivals (description overlap):');
    if (!sr.rivals.length) lines.push('  none');
    for (const r of sr.rivals.slice(0, 10)) lines.push(`  ${r.a} / ${r.b}  ${r.score.toFixed(2)}`);
  }
  return lines.join('\n');
}

/** Discovery plus the static scan of everything that loads. */
export function inspect(cwd = process.cwd(), home = claudeDir(), projectSkills = '.claude/skills'): { installed: Installed; sr: ScanResult | null } {
  const installed = discover(cwd, home, projectSkills);
  const skills = stackSkills(installed);
  return { installed, sr: skills.length ? scanSkills(skills) : null };
}

/** What a command tests: every skill the agent sees, and the plugins to load next to the test plugin. */
export interface Stack {
  skills: Skill[]; plugins: StackPlugin[]; sr: ScanResult; where: string;
  pins?: Record<string, string>; // plugin skills blocked by the guard hook (a workflow replaced them with a fork)
}

export function loadStack(cfg: Config, cwd = process.cwd()): Stack {
  // a workflow's project skills are .claude/skills, where export writes them
  if (cfg.stack === 'workflow') return workflowStack(cwd, false, claudeDir());
  if (cfg.stack === 'folder') {
    const sr = scan(path.resolve(cwd, cfg.skillsDir));
    return { skills: sr.skills, plugins: [], sr, where: cfg.skillsDir };
  }
  const { installed, sr } = inspect(cwd, claudeDir(), cfg.skillsDir);
  if (!sr) throw new SetupError('No skills found: no enabled plugin has skills, and there are no personal or project skills. See `stackcheck stack`.');
  const plugins = installed.plugins.filter((p) => p.enabled);
  const own = installed.personal.length + installed.project.length;
  return { skills: sr.skills, plugins, sr, where: `your Claude Code setup (${plugins.length} plugins, ${own} personal and project skills)` };
}

export const pluginVersions = (plugins: StackPlugin[]) => Object.fromEntries(plugins.map((p) => [p.id, p.version]));
