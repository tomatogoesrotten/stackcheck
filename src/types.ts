export const VERSION = '0.1.0';
export const MIN_CLAUDE = [2, 1, 269] as const;
export const MIN_RUNS = 6; // per arm; below this the verdict is inconclusive
export const MAX_DESCRIPTION = 1536; // description + when_to_use, Claude Code's listing cut
export const LISTING_BUDGET = 8000; // chars; ponytail: 1% of a 200k-token window, make it model-aware if 1M windows matter
export const EST_RUN_USD = 0.04; // measured in milestone 0 (docs/harness-notes.md)
export const EST_RUN_SECONDS = 9;
/** One run with a whole installed setup loaded (8 plugins, 4 with session hooks), measured in the v2 spike. */
export const EST_RUN_USD_INSTALLED = 0.07;
export const EST_RUN_SECONDS_INSTALLED = 28;
export const EST_GEN_USD = 0.05; // one case-writing call (claude -p), measured at $0.03 with Sonnet

/** Setup problems: Claude Code missing or too old, no skills, cases that fail to load. The CLI exits 3. */
export class SetupError extends Error {}

export interface ExecResult { code: number; stdout: string; stderr: string }
/** Runs the `claude` binary with args (and optional stdin). Injected so tests replay recorded output. */
export type Exec = (args: string[], stdin?: string) => Promise<ExecResult>;

export type Harness = 'claude' | 'codex';
/** folder: one skills folder (skillsDir). installed: what Claude Code loads here, plugins and their hooks included. */
export type StackMode = 'folder' | 'installed' | 'workflow'; // workflow: the plugins and skills in stackcheck/workflow.json
export interface Thresholds { dormantSolo: number; triggerDrop: number; fidelityDrop: number; rivalShare: number }
export interface Config {
  skillsDir: string; model: string; judgeModel: string; runs: number; casesPerSkill: number;
  allowTools: string[]; maxCostUsd?: number; concurrency: number; thresholds: Thresholds;
  harness: Harness; // agent that runs the cases
  instructions?: string; // project instructions file (e.g. CLAUDE.md) given to the agent in both arms
  stack: StackMode; // default installed, or folder when skillsDir is set
}
export const DEFAULT_CONFIG: Config = {
  skillsDir: '.claude/skills', model: 'sonnet', judgeModel: 'haiku', runs: 3, casesPerSkill: 3,
  allowTools: ['Write', 'Edit'], concurrency: 4, harness: 'claude', stack: 'installed',
  thresholds: { dormantSolo: 0.5, triggerDrop: 0.3, fidelityDrop: 0.15, rivalShare: 0.5 },
};

export interface Skill {
  name: string; // frontmatter name, else dirName; `<plugin>:<name>` for a plugin skill
  dirName: string;
  dir: string; // absolute
  description: string; // '' when frontmatter did not parse
  whenToUse: string;
  manualOnly: boolean; // disable-model-invocation: true
  parsed: boolean;
  body: string; // SKILL.md after the frontmatter
  hash: string; // "sha256:<hex>"
  plugin?: string; // plugin name, for a skill that ships in a plugin
}
export type FindingKind = 'duplicate-name' | 'long-description' | 'listing-size' | 'manual-only'
  | 'unparsed' | 'invalid-name' | 'shell-injection';
export interface ScanFinding { kind: FindingKind; skills: string[]; message: string }
export interface RivalPair { a: string; b: string; score: number } // Jaccard, a < b
export interface ScanResult { skills: Skill[]; findings: ScanFinding[]; rivals: RivalPair[]; listingChars: number }

export interface Case { owner: string; name: string; evalName: string; dir: string } // evalName = `${owner}--${name}`
export type GraderType = 'regex' | 'file_exists' | 'llm';
export interface Requirement { id: string; quote: string; graderType: GraderType }
export interface CaseMeta { skill: string; skillHash: string; generatedBy: string; requirements: Requirement[] }

/** Subset of `claude plugin eval --json` output (schemaVersion 1) that stackcheck reads. */
export interface GraderResult { name: string; passed: boolean; explanation: string; evidence?: string }
export interface EvalRun {
  error: string | null; costUsd: number; skippedPaidGraders: boolean; graders: GraderResult[];
  turns?: number; durationSeconds?: number;
}
export interface EvalResult {
  schemaVersion: 1; claudeVersion: string; costUsd: number; partial: boolean;
  cases: { name: string; promptMarkdown: string; arms: { with: EvalRun[] } }[];
}

export interface RunFacts {
  owner: string; caseName: string;
  error: string | null; // run.error, or 'paid graders skipped' when skippedPaidGraders
  ownerFired: boolean;
  rivalsFired: string[]; // other stack skills whose fired grader passed
  otherFired: boolean; // fired-other passed (a built-in skill)
  reqPassed: number; reqTotal: number; // graders that threw are in neither
  graderThrew: string[]; // "<grader>: <explanation>"
  reply?: string; // first grader `evidence`, for report.md
  evalName?: string; // the case's eval name, unique per run (owner + case name is not, for hand-off cases)
  costUsd?: number; turns?: number; seconds?: number; // per run, when the runner reports them
}
export interface ArmStats { runs: number; errors: number; triggerRate: number; fidelity: number | null }
export type Verdict = 'inconclusive' | 'dormant' | 'shadowed' | 'degraded' | 'healthy';
export interface RivalCount { name: string; firedInOwnerRuns: number; firedWhenOwnerSilent: number }
export interface SkillResult {
  name: string; verdict: Verdict;
  solo: ArmStats | null; // null = skipped by rule, or not reached (then verdict is inconclusive)
  stack: ArmStats;
  rivals: RivalCount[]; // only rivals with a non-zero count, highest first
  rival: string | null; // the named rival, a stack skill
  otherFiredWhenSilent: number;
  builtinTookOver: boolean; // shadowed, no named rival, and fired-other reached rivalShare of the silent runs
  takesWorkFrom: string[]; // owners whose `rival` is this skill
  setupErrors: string[]; // graderThrew, deduplicated
}
export interface Analysis {
  schemaVersion: 1; claudeVersion: string; model: string; judgeModel: string;
  runs: number; partial: boolean; costUsd: number; skills: SkillResult[];
  harness?: Harness; // absent = claude; claudeVersion then holds the agent's version
  instructions?: string | null; // instructions file used in both arms
  stack?: StackMode; // absent = folder
}
export interface Lockfile {
  schemaVersion: 1; testedAt: string; stackcheckVersion: string; claudeVersion: string;
  model: string; runs: number;
  harness?: 'codex'; // absent = claude
  instructions?: { path: string; hash: string };
  stack?: StackMode; // absent: a folder
  plugins?: Record<string, string>; // plugin id -> version, when plugins were loaded
  skills: Record<string, { hash: string; source?: string; verdict: Verdict | 'manual-only' | 'untested'; rival?: string }>;
}
export interface FixDraft {
  owner: string; rival: string;
  ownerDescription: string; rivalDescription: string; denyReason: string;
  hashes: Record<string, string>; // owner and rival skill hashes at draft time
  verified: 'description' | 'hook' | null;
}
