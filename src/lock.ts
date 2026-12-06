import fs from 'node:fs';
import path from 'node:path';
import { VERSION } from './types.js';
import type { Analysis, Lockfile, Skill } from './types.js';

export type InstructionsLock = Lockfile['instructions'];

export function buildLock(a: Analysis, skills: Skill[], sources: Record<string, string>, now: Date,
  instructions?: InstructionsLock): Lockfile {
  const out: Lockfile['skills'] = {};
  for (const s of skills) {
    const r = a.skills.find(x => x.name === s.name);
    out[s.name] = {
      hash: s.hash,
      ...(sources[s.name] ? { source: sources[s.name] } : {}),
      verdict: s.manualOnly || !r ? 'manual-only' : r.verdict,
      ...(r?.rival ? { rival: r.rival } : {}),
    };
  }
  return {
    schemaVersion: 1, testedAt: now.toISOString(), stackcheckVersion: VERSION,
    claudeVersion: a.claudeVersion, model: a.model, runs: a.runs,
    ...(a.harness === 'codex' && { harness: 'codex' as const }), ...(instructions && { instructions }), skills: out,
  };
}

export function readSources(projectRoot: string): Record<string, string> {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(projectRoot, 'skills-lock.json'), 'utf8'));
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(j.skills ?? {})) {
      const src = (v as { source?: unknown })?.source;
      if (typeof src === 'string') out[k] = src;
    }
    return out;
  } catch {
    return {};
  }
}

/** agentVersion is Claude Code's, or Codex's when the lock says harness codex. */
export function checkLock(lock: Lockfile, skills: Skill[], agentVersion: string, instructions?: InstructionsLock): string[] {
  const why: string[] = [];
  for (const s of skills) {
    const l = lock.skills[s.name];
    if (!l) why.push(`new skill: ${s.name}`);
    else if (l.hash !== s.hash) why.push(`${s.name} changed`);
  }
  for (const n of Object.keys(lock.skills)) if (!skills.some(s => s.name === n)) why.push(`removed skill: ${n}`);
  if (lock.claudeVersion !== agentVersion) why.push(`${lock.harness === 'codex' ? 'Codex' : 'Claude Code'} ${lock.claudeVersion} -> ${agentVersion}`);
  const was = lock.instructions, now = instructions;
  if (was?.hash !== now?.hash) why.push(!was ? `instructions added: ${now!.path}` : !now ? `instructions removed: ${was.path}` : `${now.path} changed`);
  return why;
}
