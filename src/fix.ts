import fs from 'node:fs';
import path from 'node:path';
import { armStats, verdict } from './analyze.js';
import { fileKey, guardFiles, isOwnGuard, setDescription } from './build.js';
import { formatBeforeAfter } from './report.js';
import { runArm, type RunConfig } from './run.js';
import { generate } from './runner.js';
import { MAX_DESCRIPTION, SetupError } from './types.js';
import type { StackPlugin } from './stack.js';
import type { Analysis, ArmStats, Case, Exec, FixDraft, Skill, Thresholds } from './types.js';

export { setDescription };

export const FIX_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['ownerDescription', 'rivalDescription', 'denyReason'],
  properties: {
    ownerDescription: { type: 'string' },
    rivalDescription: { type: 'string' },
    denyReason: { type: 'string' },
  },
};

export function fixPrompt(owner: Skill, rival: Skill, ownerMd: string, rivalMd: string): string {
  return [
    `Two agent skills are installed together. The agent picks "${rival.name}" for requests that belong to "${owner.name}".`,
    '',
    `<SKILL.md skill="${owner.name}" role="owner">`, ownerMd, '</SKILL.md>',
    '',
    `<SKILL.md skill="${rival.name}" role="rival">`, rivalMd, '</SKILL.md>',
    '',
    `Rewrite both "description" values so each says what the skill is for and names what belongs to the other. Keep each skill's real job, keep the "Use when ..." form, stay under 1,024 characters each, and change nothing else.`,
    'Return them as ownerDescription and rivalDescription.',
    '',
    `denyReason: one or two sentences shown to the agent when a hook blocks "${rival.name}", in the form "For <job> use the ${owner.name} skill. ${rival.name} is manual-only in this project."`,
  ].join('\n');
}

// ponytail: assumes both texts end with "\n"; no "\ No newline" marker
export function singleHunkPatch(relPath: string, before: string, after: string): string {
  if (before === after) return '';
  const a = before.split('\n'), b = after.split('\n');
  if (a[a.length - 1] === '') a.pop();
  if (b[b.length - 1] === '') b.pop();
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const pre = a.slice(Math.max(0, p - 3), p);
  const post = a.slice(a.length - s, a.length - s + Math.min(3, s));
  const del = a.slice(p, a.length - s), add = b.slice(p, b.length - s);
  const start = p - pre.length + 1;
  const oldCount = pre.length + del.length + post.length;
  const newCount = pre.length + add.length + post.length;
  return [
    `--- a/${relPath}`, `+++ b/${relPath}`,
    `@@ -${oldCount ? start : start - 1},${oldCount} +${newCount ? start : start - 1},${newCount} @@`,
    ...pre.map((l) => ' ' + l), ...del.map((l) => '-' + l), ...add.map((l) => '+' + l), ...post.map((l) => ' ' + l),
  ].join('\n') + '\n';
}

/** Owner healthy against its earlier solo numbers; a description fix must also not cost the rival its own trigger rate. */
export function isVerified(kind: 'description' | 'hook', soloBefore: ArmStats, ownerAfter: ArmStats,
  rivalBefore: ArmStats | null, rivalAfter: ArmStats | null, t: Thresholds): boolean {
  if (verdict(soloBefore, ownerAfter, t) !== 'healthy') return false;
  if (kind === 'description' && rivalBefore && rivalAfter) return rivalBefore.triggerRate - rivalAfter.triggerRate < t.triggerDrop - 1e-9;
  return true;
}

const skillMdOf = (s: Skill) => fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
const relMd = (s: Skill) => path.relative(process.cwd(), path.join(s.dir, 'SKILL.md')).split(path.sep).join('/');

/** One generator call; writes fix.json, one patch per description and the guard hook files to fixDir. */
export async function draftFix(exec: Exec, owner: Skill, rival: Skill, model: string, fixDir: string):
  Promise<{ draft: FixDraft; costUsd: number }> {
  const ownerMd = skillMdOf(owner), rivalMd = skillMdOf(rival);
  const { output, costUsd } = await generate<Pick<FixDraft, 'ownerDescription' | 'rivalDescription' | 'denyReason'>>(
    exec, fixPrompt(owner, rival, ownerMd, rivalMd), FIX_SCHEMA, model);
  for (const [s, d] of [[owner, output.ownerDescription], [rival, output.rivalDescription]] as const) {
    if (!d.trim() || d.length > MAX_DESCRIPTION || d.trim() === s.description) throw new SetupError(`The drafted description for ${s.name} is empty, too long or unchanged; run fix again.`);
  }
  if (!output.denyReason.includes(owner.name)) throw new SetupError(`The drafted deny reason does not name ${owner.name}; run fix again.`);
  const draft: FixDraft = { owner: owner.name, rival: rival.name, ...output,
    hashes: { [owner.name]: owner.hash, [rival.name]: rival.hash }, verified: null };
  fs.rmSync(fixDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(fixDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(fixDir, 'fix.json'), JSON.stringify(draft, null, 2) + '\n');
  // a plugin skill is not patched: the next plugin update would undo it
  if (!owner.plugin && !rival.plugin) {
    fs.writeFileSync(path.join(fixDir, `${owner.name}.description.patch`), singleHunkPatch(relMd(owner), ownerMd, setDescription(ownerMd, output.ownerDescription)));
    fs.writeFileSync(path.join(fixDir, `${rival.name}.description.patch`), singleHunkPatch(relMd(rival), rivalMd, setDescription(rivalMd, output.rivalDescription)));
  }
  for (const f of guardFiles({ [rival.name]: output.denyReason }, 'project')) fs.writeFileSync(path.join(fixDir, f.path), f.content);
  return { draft, costUsd };
}

/** Description rewrite first, guard hook second; stops at the first fix that verifies. Runs only in buildDir. */
export async function verifyFix(exec: Exec, draft: FixDraft, prev: Analysis, cfg: RunConfig, skills: Skill[], cases: Case[],
  outDir: string, buildDir: string, plugins: StackPlugin[] = [], pins: Record<string, string> = {}): Promise<{ verified: FixDraft['verified']; partial: boolean; text: string }> {
  const t = cfg.thresholds;
  const ownerPrev = prev.skills.find((s) => s.name === draft.owner);
  if (!ownerPrev?.solo) throw new SetupError(`The last run has no solo numbers for ${draft.owner}; run \`stackcheck run\` first.`);
  const rivalPrev = prev.skills.find((s) => s.name === draft.rival)?.stack ?? null;
  const ownerCases = cases.filter((c) => c.owner === draft.owner);
  const rivalCases = cases.filter((c) => c.owner === draft.rival);
  if (rivalCases.length && !rivalPrev) throw new SetupError(`The last run has no stack numbers for ${draft.rival}; run \`stackcheck run\` without --skill first.`);
  const of = <T extends { owner: string }>(facts: T[], who: string) => facts.filter((f) => f.owner === who);
  const lines = [`Solo baseline for ${draft.owner}: trigger ${ownerPrev.solo.triggerRate.toFixed(2)}, fidelity ${ownerPrev.solo.fidelity?.toFixed(2) ?? '-'}`, ''];
  let budget = cfg.maxCostUsd;

  const inPlugin = skills.filter((s) => (s.name === draft.owner || s.name === draft.rival) && s.plugin).map((s) => s.name);
  if (inPlugin.length) {
    lines.push(`Description rewrite: not tested, ${inPlugin.join(' and ')} ship${inPlugin.length === 1 ? 's' : ''} in a plugin and a plugin update would undo the edit.`, '');
  } else {
    const d = await runArm(exec, cfg, 'verify-desc', path.join(buildDir, 'verify-desc'), skills, [...ownerCases, ...rivalCases], outDir, budget,
      { descriptions: { [draft.owner]: draft.ownerDescription, [draft.rival]: draft.rivalDescription }, plugins, pins });
    budget -= d.costUsd;
    const ownerAfter = armStats(of(d.facts, draft.owner));
    const rivalAfter = rivalCases.length ? armStats(of(d.facts, draft.rival)) : null;
    const descOk = !d.partial && isVerified('description', ownerPrev.solo, ownerAfter, rivalPrev, rivalAfter, t);
    lines.push('Description rewrite (stack arm):', formatBeforeAfter([
      { label: draft.owner, before: ownerPrev.stack, after: ownerAfter },
      { label: draft.rival, before: rivalPrev, after: rivalAfter, note: rivalCases.length ? undefined : 'no cases, rival not checked' },
    ]), `-> ${descOk ? 'verified' : 'not verified'}`, '');
    if (descOk) return { verified: 'description', partial: false, text: lines.join('\n') };
    if (d.partial || budget < 0.01) return { verified: null, partial: true, text: [...lines, 'Budget ran out before the guard hook was tested.'].join('\n') };
  }
  if (cfg.harness === 'codex') return { verified: null, partial: false, text: [...lines, 'Guard hook not tested: it is a Claude Code PreToolUse hook, Codex has no equivalent.'].join('\n') };

  const h = await runArm(exec, cfg, 'verify-hook', path.join(buildDir, 'verify-hook'), skills, ownerCases, outDir, budget,
    { pins: { ...pins, [draft.rival]: draft.denyReason }, plugins });
  const hookAfter = armStats(of(h.facts, draft.owner));
  const hookOk = !h.partial && isVerified('hook', ownerPrev.solo, hookAfter, null, null, t);
  lines.push('Guard hook (stack arm, owner cases):', formatBeforeAfter([
    { label: draft.owner, before: ownerPrev.stack, after: hookAfter },
    { label: draft.rival, before: null, after: null, note: 'manual-only by design; its fired count includes denied calls' },
  ]), `-> ${hookOk ? 'verified' : 'not verified'}`);
  return { verified: hookOk ? 'hook' : null, partial: h.partial, text: lines.join('\n') };
}

/** Only with --apply: write the verified fix into the project. Refuses when either skill changed since the draft. */
export function applyFix(draft: FixDraft, skills: Skill[], projectRoot: string): string[] {
  if (!draft.verified) throw new SetupError(`No verified fix for ${draft.owner}. Run \`stackcheck fix ${draft.owner} --verify\` first.`);
  if (draft.verified === 'description' && skills.some((s) => (s.name === draft.owner || s.name === draft.rival) && s.plugin)) {
    throw new SetupError('A description fix cannot be applied to a plugin skill: the next plugin update would undo it.');
  }
  const byName = (n: string) => skills.find((s) => s.name === n);
  for (const n of [draft.owner, draft.rival]) {
    if (byName(n)?.hash !== draft.hashes[n]) throw new SetupError(`${n} changed since the fix was drafted. Run \`stackcheck fix ${draft.owner}\` again.`);
  }
  // Everything is read and validated before the first write, so a bad file never leaves a half-applied fix.
  const writes: { file: string; content: string; old?: string }[] = [];
  if (draft.verified === 'description') {
    for (const [n, desc] of [[draft.owner, draft.ownerDescription], [draft.rival, draft.rivalDescription]] as const) {
      const file = path.join(byName(n)!.dir, 'SKILL.md');
      const old = fs.readFileSync(file, 'utf8');
      writes.push({ file, content: setDescription(old, desc), old });
    }
  } else {
    const hooksDir = path.join(projectRoot, '.claude', 'hooks');
    const readJson = (file: string): unknown => {
      if (!fs.existsSync(file)) return undefined;
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
        throw new SetupError(`${file} is not plain JSON (${(e as Error).message}); add the guard hook by hand from .stackcheck/fixes/${fileKey(draft.owner)}/hooks/.`);
      }
    };
    const pins = readJson(path.join(hooksDir, 'guard.json')) ?? {};
    if (typeof pins !== 'object' || Array.isArray(pins) || Object.values(pins as object).some((v) => typeof v !== 'string')) {
      throw new SetupError(`${path.join(hooksDir, 'guard.json')} is not a map of skill name to deny reason; it was not written by stackcheck.`);
    }
    const files = guardFiles({ ...(pins as Record<string, string>), [draft.rival]: draft.denyReason }, 'project');
    const script = files.find((x) => x.path === 'hooks/guard.mjs')!;
    const scriptFile = path.join(hooksDir, 'guard.mjs');
    if (fs.existsSync(scriptFile) && !isOwnGuard(fs.readFileSync(scriptFile, 'utf8'))) {
      throw new SetupError(`${scriptFile} exists and was not written by stackcheck; not overwriting it.`);
    }
    const settingsFile = path.join(projectRoot, '.claude', 'settings.json');
    const settings = (readJson(settingsFile) ?? {}) as { hooks?: { PreToolUse?: unknown } };
    const pre = settings.hooks?.PreToolUse ?? [];
    if (typeof settings !== 'object' || Array.isArray(settings) || !Array.isArray(pre)) {
      throw new SetupError(`${settingsFile} has an unexpected shape; add the guard hook by hand from .stackcheck/fixes/${fileKey(draft.owner)}/hooks/.`);
    }
    const entry = JSON.parse(files.find((x) => x.path === 'hooks/hooks.json')!.content).hooks.PreToolUse[0];
    writes.push({ file: scriptFile, content: script.content },
      { file: path.join(hooksDir, 'guard.json'), content: files.find((x) => x.path === 'hooks/guard.json')!.content });
    if (!pre.some((e: { hooks?: { command?: string }[] }) => e?.hooks?.some((h) => h.command === entry.hooks[0].command))) {
      settings.hooks = { ...settings.hooks, PreToolUse: [...pre, entry] };
      writes.push({ file: settingsFile, content: JSON.stringify(settings, null, 2) + '\n' });
    }
  }
  const done: typeof writes = [];
  try {
    for (const w of writes) {
      fs.mkdirSync(path.dirname(w.file), { recursive: true });
      fs.writeFileSync(w.file, w.content);
      done.push(w);
    }
  } catch (e) {
    // ponytail: best-effort rollback of skill files only; new hook files are harmless until settings.json names them
    for (const w of done) if (w.old !== undefined) fs.writeFileSync(w.file, w.old);
    throw e;
  }
  return writes.map((w) => path.relative(projectRoot, w.file));
}
