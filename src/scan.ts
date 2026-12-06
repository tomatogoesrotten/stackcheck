import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { LISTING_BUDGET, MAX_DESCRIPTION, SetupError } from './types.js';
import type { RivalPair, ScanFinding, ScanResult, Skill } from './types.js';

const STOP = new Set(('a an and are as at be by for from has in is it its of on or that the this to use when with ' +
  'user users whenever asks wants').split(' '));

export function parseSkillMd(text: string): { data: Record<string, unknown>; body: string; parsed: boolean } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text, parsed: false };
  try {
    const data = YAML.parse(m[1]);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { data: {}, body: text, parsed: false };
    return { data: data as Record<string, unknown>, body: text.slice(m[0].length), parsed: true };
  } catch {
    return { data: {}, body: text, parsed: false };
  }
}

function listFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    // a symlinked or junction subfolder is a folder too
    if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(path.join(dir, r)).isDirectory())) out.push(...listFiles(dir, r));
    else out.push(r);
  }
  return out;
}

export function hashSkill(dir: string): string {
  const h = createHash('sha256');
  for (const rel of listFiles(dir).sort()) {
    h.update(rel); h.update('\0'); h.update(fs.readFileSync(path.join(dir, rel))); h.update('\0');
  }
  return `sha256:${h.digest('hex')}`;
}

const words = (s: string): Set<string> =>
  new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => !STOP.has(w)));

export function jaccard(a: string, b: string): number {
  const x = words(a), y = words(b);
  let inter = 0;
  for (const w of x) if (y.has(w)) inter++;
  const union = x.size + y.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** One skill folder. Plugin skills are named `<plugin>:<name>`, the way Claude Code lists them. */
export function readSkill(dir: string, plugin?: string): Skill {
  const { data, body, parsed } = parseSkillMd(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const dirName = path.basename(dir);
  const bare = str(data.name) || dirName;
  return {
    name: plugin ? `${plugin}:${bare}` : bare, dirName, dir,
    description: str(data.description), whenToUse: str(data.when_to_use),
    manualOnly: data['disable-model-invocation'] === true, parsed, body, hash: hashSkill(dir),
    ...(plugin && { plugin }),
  };
}

/** Every `<root>/<dir>/SKILL.md`, sorted by folder name; [] when there are none. */
export function readSkills(root: string, plugin?: string): Skill[] {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(e => fs.existsSync(path.join(root, e.name, 'SKILL.md'))) // a junction or symlink counts too
    .map(e => e.name).sort().map(d => readSkill(path.join(root, d), plugin));
}

export function scan(skillsDir: string): ScanResult {
  const root = path.resolve(skillsDir);
  const skills = readSkills(root);
  if (skills.length === 0) throw new SetupError(`No skills found: no <dir>/*/SKILL.md under ${root}`);
  return scanSkills(skills);
}

export function scanSkills(skills: Skill[]): ScanResult {
  const findings: ScanFinding[] = [];
  const add = (kind: ScanFinding['kind'], names: string[], message: string) => findings.push({ kind, skills: names, message });

  const byName = new Map<string, string[]>();
  for (const s of skills) byName.set(s.name, [...(byName.get(s.name) ?? []), s.dirName]);
  for (const [name, dn] of byName) if (dn.length > 1) add('duplicate-name', [name], `name "${name}" used by ${dn.join(', ')}`);

  for (const s of skills) {
    const len = s.description.length + s.whenToUse.length;
    if (len > MAX_DESCRIPTION) add('long-description', [s.name], `${s.name}: description + when_to_use is ${len} chars (over ${MAX_DESCRIPTION}, the listing cuts it)`);
    if (s.manualOnly) add('manual-only', [s.name], `${s.name}: disable-model-invocation is true; not tested`);
    if (!s.parsed) add('unparsed', [s.name], `${s.name}: frontmatter missing or not valid YAML`);
    // plugin skills are named by their author; only folder skills can be renamed
    if (!s.plugin && !/^[a-z0-9][a-z0-9-]*$/.test(s.name)) add('invalid-name', [s.name], `${s.name}: name must match ^[a-z0-9][a-z0-9-]*$`);
    if (s.name === 'other') add('invalid-name', [s.name], 'other: reserved, the fired-other grader tracks built-in skills');
    if (/!`[^`]+`/.test(s.body)) add('shell-injection', [s.name], `${s.name}: body has !\`command\` shell injection`);
  }

  const listingChars = skills.filter(s => !s.manualOnly)
    .reduce((n, s) => n + s.name.length + s.description.length + s.whenToUse.length, 0);
  add('listing-size', skills.filter(s => !s.manualOnly).map(s => s.name),
    `listing is ${listingChars} chars of ${LISTING_BUDGET}${listingChars > LISTING_BUDGET ? ' (over budget)' : ''}`);

  const rivals: RivalPair[] = [];
  for (let i = 0; i < skills.length; i++) for (let j = i + 1; j < skills.length; j++) {
    const [a, b] = [skills[i], skills[j]].sort((p, q) => (p.name < q.name ? -1 : 1));
    const score = jaccard(`${a.description} ${a.whenToUse}`, `${b.description} ${b.whenToUse}`);
    if (score > 0) rivals.push({ a: a.name, b: b.name, score });
  }
  rivals.sort((p, q) => q.score - p.score);

  return { skills, findings, rivals, listingChars };
}

const MAX_RIVALS = 15;

export function formatScan(r: ScanResult): string {
  const lines = [`Skills (${r.skills.length}):`];
  for (const s of r.skills) lines.push(`  ${s.name}${s.manualOnly ? '  [manual-only]' : ''}`);
  lines.push('', 'Findings:');
  for (const f of r.findings) lines.push(`  ${f.kind}: ${f.message}`);
  lines.push('', 'Likely rivals (description overlap):');
  if (r.rivals.length === 0) lines.push('  none');
  for (const p of r.rivals.slice(0, MAX_RIVALS)) lines.push(`  ${p.a} / ${p.b}  ${p.score.toFixed(2)}`);
  if (r.rivals.length > MAX_RIVALS) lines.push(`  ... and ${r.rivals.length - MAX_RIVALS} weaker pairs`);
  return lines.join('\n');
}
