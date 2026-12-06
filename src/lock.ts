import fs from 'node:fs';
import path from 'node:path';
import { VERSION } from './types.js';
import type { Analysis, Lockfile, Skill } from './types.js';

export function buildLock(a: Analysis, skills: Skill[], sources: Record<string, string>, now: Date): Lockfile {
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
    claudeVersion: a.claudeVersion, model: a.model, runs: a.runs, skills: out,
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

export function checkLock(lock: Lockfile, skills: Skill[], claudeVersion: string): string[] {
  const why: string[] = [];
  for (const s of skills) {
    const l = lock.skills[s.name];
    if (!l) why.push(`new skill: ${s.name}`);
    else if (l.hash !== s.hash) why.push(`${s.name} changed`);
  }
  for (const n of Object.keys(lock.skills)) if (!skills.some(s => s.name === n)) why.push(`removed skill: ${n}`);
  if (lock.claudeVersion !== claudeVersion) why.push(`Claude Code ${lock.claudeVersion} -> ${claudeVersion}`);
  return why;
}
