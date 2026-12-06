# Stackcheck implementation plan

Sources: the build spec PDF, `docs/harness-notes.md` (wins over the spec where they differ), the recorded results in `fixtures/results/`, and `claude plugin eval --help` on Claude Code 2.1.337.

Planning notes:

1. `node --test dist/test/` fails on Node 22 for a directory argument. The test script is `tsc && node --test dist/test/*.test.js`.
2. `claude` here is `claude.exe`, so `spawn('claude', args, { shell: false })` works. An npm-installed `claude.cmd` would not spawn without a shell; treat that as "Claude Code not found" with a hint, no shell fallback.
3. Fixtures: three hand-written cases per fixture owner and widened commit descriptions are already in place (live check: `commit-style` stack trigger 1/3, solo 3/3).

## 1. Layout

```
package.json  tsconfig.json          # type: module, NodeNext, strict, rootDir ".", outDir "dist", bin: dist/src/cli.js
src/types.ts    shared types, DEFAULT_CONFIG, constants, SetupError, Exec
src/scan.ts     frontmatter, hash, findings, rival ranking
src/cases.ts    load cases; init (generate, validate, write)
src/build.ts    throwaway plugins, fired graders, guard hook files
src/runner.ts   the only module that spawns `claude`
src/run.ts      orchestrates stack arm, solo arms, shared budget
src/analyze.ts  result JSON -> RunFacts -> ArmStats -> verdicts -> Analysis, exit code
src/report.ts   table, report.md, dry-run text, before/after text
src/lock.ts     lockfile build + check
src/fix.ts      drafts, patches, verify, apply
src/cli.ts      commander wiring, config load, exit codes
test/*.test.ts  one per module that has pure functions
```

Imports use `.js` suffixes. Tests read fixtures with paths relative to `process.cwd()` (tests run from the repo root).

## 2. Shared types (`src/types.ts`)

See the file itself; it is the contract. Rules attached to the types:

- `ArmStats.runs` counts every run (`arms.with.length` summed over the owner's cases). `triggerRate` and `fidelity` are computed over runs with `error === null`. `fidelity` is `null` when no run has `reqTotal > 0`.
- A requirement grader is any grader whose name does not start with `fired-`.
- `Lockfile.skills` holds every skill in the folder, manual-only ones included, so "added or removed" is detectable.

## 3. Module contracts

### scan.ts (pure apart from reading files)
```ts
parseSkillMd(text: string): { data: Record<string, unknown>; body: string; parsed: boolean }
hashSkill(dir: string): string        // sha256 over files sorted by POSIX relative path (plain `sort()`):
                                      // update(relPath), update('\0'), update(bytes), update('\0')
jaccard(a: string, b: string): number // lower-cased words, stop words removed
scan(skillsDir: string): ScanResult   // throws SetupError when no <dir>/*/SKILL.md exists
formatScan(r: ScanResult): string
```
Findings: `duplicate-name`; `long-description` (description + when_to_use over 1,536); `listing-size` (always reported with the total, flagged over `LISTING_BUDGET`); `manual-only`; `unparsed`; `invalid-name` (name not matching `^[a-z0-9][a-z0-9-]*$`, because it becomes a file name and a regex); `shell-injection` (body matches ``/!`[^`]+`/``). Rivals: all pairs with score > 0, highest first, compared on description + when_to_use.

### cases.ts
```ts
loadCases(casesRoot: string, owner: string): Case[]      // [] when the owner folder is missing
readMeta(casesRoot: string, owner: string): CaseMeta | null
// init, pure parts
interface GeneratedCases {
  cases: { slug: string; prompt: string }[];
  requirements: { quote: string; graderType: GraderType; pattern?: string; flags?: string; match?: string; path?: string; rubric?: string }[];
}
CASE_SCHEMA: object
casePrompt(skill: Skill, skillMd: string, n: number, previousErrors: string[]): string
validateGenerated(g: GeneratedCases, skillMd: string, skillName: string, n: number): string[]   // [] = ok
renderCaseFiles(g: GeneratedCases, skill: Skill): { path: string; content: string }[]   // relative to cases/<skill>/
// init, impure
initSkill(exec: Exec, skill: Skill, cfg: Config, casesRoot: string, force: boolean): Promise<'written' | 'skipped'>
```
`loadCases` throws `SetupError` when a case has no `prompt.md`, no grader, unparseable frontmatter, or a grader named `fired-*`. `initSkill` makes up to 3 attempts, feeding `validateGenerated` errors back into the prompt, then throws. It skips an owner that already has cases unless `force`, and warns when `meta.json` `skillHash` differs from the skill on disk.

### build.ts
```ts
firedGrader(skillName: string): string     // .md text
firedOtherGrader(): string
guardFiles(pins: Record<string, string>, root: 'plugin' | 'project'): { path: string; content: string }[]
buildPlugin(dir: string, skills: Skill[], cases: Case[], opts?: {
  descriptions?: Record<string, string>;   // skill name -> replacement description (fix verify)
  pins?: Record<string, string>;           // rival -> deny reason (guard hook)
}): void
```
`buildPlugin` deletes `dir`, then writes `.claude-plugin/plugin.json` (`{"name":"stack","version":"0.0.0","description":"Stackcheck build"}`), `skills/<dirName>/` (`fs.cpSync`), `evals/<owner>--<case>/` (prompt and graders copied), and per case one `fired-<skill>.md` per skill in the plugin plus `fired-other.md`. Full, solo and verify plugins all come from this one function. Frontmatter is emitted with `yaml.stringify`, never by string concatenation.

Grader patterns (skill name regex-escaped):
- `fired-<skill>`: `type: tool_used`, `tool: Skill`, `input_match: "skill"\s*:\s*"(?:[\w-]+:)?<name>"`
- `fired-other`: `type: tool_used`, `tool: Skill`, `input_match: "skill"\s*:\s*"(?!stack:)[^"]+"`

Guard files: `hooks/hooks.json` (spec text; command `node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"`, or `node "${CLAUDE_PROJECT_DIR}/.claude/hooks/guard.mjs"` for `project`), `guard.mjs` (the spike script `fixtures/spike/hooks/guard.mjs`, reading pins from a sibling `guard.json`), and `guard.json` (`{ "<rival>": "<reason>" }`). Pins live in a JSON file so a second `--apply` merges keys instead of overwriting the first pin.

### runner.ts (the only `child_process` import)
```ts
execClaude: Exec        // spawn('claude', args, { shell: false, windowsHide: true }); rejects with SetupError on ENOENT
interface EvalOptions { pluginDir: string; jsonPath: string; runs: number; model: string; judgeModel: string;
                        allowTools: string[]; maxCostUsd: number; concurrency: number }
parseVersion(stdout: string): [number, number, number] | null
checkVersion(exec: Exec): Promise<string>            // returns "2.1.337"; SetupError when missing or below 2.1.269
validatePlugin(exec: Exec, dir: string): Promise<void>   // SetupError carrying the runner's output on non-zero
evalArgs(o: EvalOptions): string[]
runEval(exec: Exec, o: EvalOptions): Promise<{ result: EvalResult; budgetHit: boolean }>
generate<T>(exec: Exec, prompt: string, schema: object, model: string): Promise<{ output: T; costUsd: number }>
```

### analyze.ts (pure)
```ts
toFacts(result: EvalResult, cases: Case[], skillNames: string[]): RunFacts[]
armStats(facts: RunFacts[]): ArmStats                  // facts of one owner
needsSolo(stack: ArmStats): boolean                    // errors > 0 || triggerRate < 1 || (fidelity !== null && fidelity < 1)
verdict(solo: ArmStats | null, stack: ArmStats, t: Thresholds): Verdict
rivalCounts(ownerFacts: RunFacts[]): RivalCount[]
pickRival(v: Verdict, ownerFacts: RunFacts[], share: number): string | null
analyze(i: { stack: RunFacts[]; solo: Record<string, RunFacts[]>; owners: string[]; cfg: Config;
             claudeVersion: string; costUsd: number; partial: boolean }): Analysis
exitCode(a: Analysis): 0 | 1 | 2 | 3
```
`toFacts` maps a case to its owner through `Case.evalName`, never by splitting the name.

`verdict`, first match wins:
1. `inconclusive`: either arm present with `errors > 0` or `runs < MIN_RUNS`; or `solo === null && needsSolo(stack)` (budget ran out before the solo arm).
2. `healthy` when `solo === null` (skipped by rule).
3. `dormant`: `solo.triggerRate < dormantSolo`.
4. `shadowed`: `solo.triggerRate - stack.triggerRate >= triggerDrop`.
5. `degraded`: both fidelities non-null and `solo.fidelity - stack.fidelity >= fidelityDrop`.
6. `healthy`.

Compare with a `1e-9` tolerance so 1.0 - 0.7 counts as 0.3.

`pickRival`: for `shadowed`, the skill with the highest `firedWhenOwnerSilent`, if it reaches `share` of the stack runs where the owner was silent. For `degraded`, the skill with the highest `firedInOwnerRuns`, if it reaches `share` of all stack runs. Otherwise `null`.

### run.ts
```ts
interface ArmResults { stack: RunFacts[]; solo: Record<string, RunFacts[]>; costUsd: number; partial: boolean; claudeVersion: string }
soloOrder(owners: string[], rivals: RivalPair[]): string[]     // pure: owners in rival-rank order, the rest after
runArms(exec: Exec, cfg: Config & { maxCostUsd: number }, skills: Skill[], cases: Case[], outDir: string, buildDir: string): Promise<ArmResults>
```
Flow: build `full/`, validate, eval to `full.json`; `toFacts`; for each owner in `soloOrder` with `needsSolo`: stop with `partial = true` when `remaining < 0.01`, otherwise build `solo/<skill>/`, validate, eval to `solo-<skill>.json` with `maxCostUsd = remaining`. `remaining = cfg.maxCostUsd - sum(result.costUsd)`. A `budgetHit` or `result.partial` sets `partial` and stops further arms. Arms run one after another; parallelism is the runner's `--concurrency`.

### report.ts (pure; the cli writes the strings)
```ts
formatTable(a: Analysis): string        // spec table plus the summary line
renderReport(a: Analysis, stackFacts: RunFacts[], casesRoot: string): string    // report.md
formatDryRun(owners: { name: string; cases: string[] }[], cfg: Config): string
formatBeforeAfter(rows: { label: string; before: ArmStats | null; after: ArmStats | null; note?: string }[]): string
```
Table cells: rates with 2 decimals; SOLO is `-` when skipped; FIDELITY is `solo -> stack`, the stack value alone when solo was skipped, `-` when null or dormant. RIVAL for a shadowed owner: the rival name, else `a built-in skill` when `otherFiredWhenSilent` reaches `rivalShare` of the silent runs, else `no skill`.

`report.md`: header (date, model, judge model, Claude Code version, runs, notional cost, partial flag); the table; per skill the verdict sentence, both arms, rival counts, `takesWorkFrom`, setup errors, and one stack-arm `reply` from a run where the owner was silent; for `dormant`, "the generated cases may be weak" with the path to the cases folder; a fixed limits section (tested as plugin skills named `stack:<name>` with no CLAUDE.md, MCP servers or settings; built-in skills present in both arms; nine runs cannot show small effects; cost is notional on a subscription).

### lock.ts
```ts
buildLock(a: Analysis, skills: Skill[], sources: Record<string, string>, now: Date): Lockfile     // pure
readSources(projectRoot: string): Record<string, string>    // skills-lock.json -> skills[name].source; {} on any problem
checkLock(lock: Lockfile, skills: Skill[], claudeVersion: string): string[]    // pure; reasons it is stale, [] = current
```

### fix.ts
```ts
FIX_SCHEMA: object
fixPrompt(owner: Skill, rival: Skill, ownerMd: string, rivalMd: string): string
setDescription(skillMd: string, description: string): string   // yaml parseDocument, set, toString({ lineWidth: 0 })
singleHunkPatch(relPath: string, before: string, after: string): string  // unified diff: common prefix/suffix lines, one hunk
isVerified(kind: 'description' | 'hook', soloBefore: ArmStats, ownerAfter: ArmStats,
           rivalBefore: ArmStats | null, rivalAfter: ArmStats | null, t: Thresholds): boolean
draftFix(exec: Exec, owner: Skill, rival: Skill, model: string, fixDir: string): Promise<{ draft: FixDraft; costUsd: number }>
verifyFix(exec: Exec, draft: FixDraft, prev: Analysis, cfg: Config & { maxCostUsd: number }, skills: Skill[], cases: Case[],
          outDir: string, buildDir: string): Promise<{ verified: FixDraft['verified']; partial: boolean; text: string }>
applyFix(draft: FixDraft, skills: Skill[], projectRoot: string): void
```
- `draftFix` writes `.stackcheck/fixes/<owner>/`: `fix.json` (the `FixDraft`), `<owner>.description.patch`, `<rival>.description.patch`, and the three guard files under `hooks/`. It also prints "Option: remove `<rival>` (not tested)".
- `isVerified`: `verdict(soloBefore, ownerAfter, t) === 'healthy'`; for `description`, additionally `rivalBefore.triggerRate - rivalAfter.triggerRate < triggerDrop` when the rival has cases.
- `verifyFix` step 1: `build/verify-desc/` = all skills with both descriptions replaced, plus the owner's and the rival's cases. Step 2, only when step 1 fails: `build/verify-hook/` = original skills, the pin, and the owner's cases only. Each step validates, evals with the remaining budget, and writes `verify-desc.json` or `verify-hook.json` under the results folder. It stops at the first verified fix, records `verified` in `fix.json`, and returns the before/after text. "Before" numbers come from the previous `analysis.json`. Hook output carries two notes: the rival is manual-only by design, and the rival's fired count includes denied calls.
- `applyFix` refuses (`SetupError`) when `draft.verified` is null or a stored hash differs from the skill on disk. `description`: writes `setDescription` output to both `SKILL.md` files. `hook`: merges the pin into `.claude/hooks/guard.json`, writes `.claude/hooks/guard.mjs`, and appends the `PreToolUse` entry to `.claude/settings.json` unless an entry with the same command exists. It prints the `skillOverrides` alternative as a suggestion only.

### cli.ts
```
stackcheck scan
stackcheck init  [--force] [--cases-per-skill <n>]
stackcheck run   [--dry-run]
stackcheck fix <skill> [--verify] [--apply]
stackcheck check
shared: --skills <dir> --skill <name...> --model --judge-model --runs --max-cost-usd --concurrency --allow-tools <tools...> --dry-run
```
`loadConfig(cwd, flags): Config` merges `DEFAULT_CONFIG`, then `stackcheck.config.json`, then flags; `thresholds` merge key by key. All paths resolve from `process.cwd()`. One top-level `try/catch` prints a `SetupError` message and exits 3.

`run`: checkVersion; scan; exit 3 on `duplicate-name` or `invalid-name`; owners = non-manual skills, filtered by `--skill`; load cases, exit 3 naming owners without cases and suggesting `stackcheck init`; `--dry-run` prints and exits 0; require `maxCostUsd`; `runArms`; `analyze`; print the table; write `analysis.json` and `report.md` to `.stackcheck/results/<timestamp>/`; write `stackcheck.lock.json` only when `--skill` was not used; exit with `exitCode`. Timestamp: ISO, colons replaced with `-`, milliseconds dropped.

`fix`: reads the newest `.stackcheck/results/*/analysis.json` (exit 3 when none or when the skill has no `rival`). Without `--apply` it drafts. `--verify` then verifies. `--apply` alone does not redraft: it reads `fix.json` and applies the verified fix. `--verify --apply` together draft, verify, then apply.

## 4. Command lines and exit codes

All through `execClaude`, no shell, absolute paths, cwd = project root.

Version check: `claude --version` -> `"2.1.337 (Claude Code)"`; parse `/^(\d+)\.(\d+)\.(\d+)/`.

Validate: `claude plugin validate <abs plugin dir>`; exit 0 with warnings is fine; any other exit -> SetupError with stdout + stderr.

Eval, same for stack (`.stackcheck/build/full`), solo (`.stackcheck/build/solo/<skill>`) and verify plugins:
```
claude plugin eval <abs plugin dir>
  --ablation none --threshold 0
  --runs <n> --model <model> --judge-model <judge>
  --allow-tools <tool> <tool> ...          (omitted when the list is empty)
  --max-cost-usd <remaining, 2 decimals>
  --concurrency <n>
  --trust-plugin --no-publish
  --json <abs .stackcheck/results/<ts>/<label>.json>
```
Target first; `--allow-tools` is variadic and is followed by another option. Never `--keep-temp`. The results folder is created before the call.

`runEval` outcome:

| Runner exit | JSON file | Result |
|---|---|---|
| 0 | readable, `schemaVersion` 1 | `{ result, budgetHit: false }` |
| 2 | readable | `{ result, budgetHit: true }` |
| 1 or other | readable, has cases | `{ result, budgetHit: false }`; run errors are in each run's `error` |
| any | missing, unparseable or other schema version | `SetupError` with the runner's stderr and stdout verbatim |

The last row covers the "early access / unavailable" message without matching its text.

Generator (init and fix), prompt on stdin:
```
claude -p --safe-mode --tools "" --output-format json --model <model> --json-schema <JSON.stringify(schema)>
```
Parse stdout as JSON. Non-zero exit, `is_error`, or a missing `structured_output` is a `SetupError`. Cost is `total_cost_usd`.

Stackcheck's exit code:

| Code | `run` | `fix` | `check` | `init`, `scan` |
|---|---|---|---|---|
| 3 | `SetupError` anywhere, or any `setupErrors` in the analysis (`grader threw:`) | `SetupError` | no lockfile, Claude Code missing | `SetupError` |
| 1 | any owner shadowed, degraded or dormant | `--verify` ran and nothing verified | stale | - |
| 2 | no code-1 verdict, and `partial` or any owner inconclusive | budget hit before a result | - | - |
| 0 | all healthy | drafted, verified or applied | current | done |

`exitCode(a)` checks in the order 3, 1, 2, 0. A grader that threw still lets the report be written first.

## 5. Generator schemas and prompts

Counts and formats are checked in code, not in the schema.

Case generation (`CASE_SCHEMA`):
```json
{
  "type": "object", "additionalProperties": false, "required": ["cases", "requirements"],
  "properties": {
    "cases": { "type": "array", "items": {
      "type": "object", "additionalProperties": false, "required": ["slug", "prompt"],
      "properties": { "slug": { "type": "string" }, "prompt": { "type": "string" } } } },
    "requirements": { "type": "array", "items": {
      "type": "object", "additionalProperties": false, "required": ["quote", "graderType"],
      "properties": {
        "quote": { "type": "string" },
        "graderType": { "type": "string", "enum": ["regex", "file_exists", "llm"] },
        "pattern": { "type": "string" }, "flags": { "type": "string" }, "match": { "type": "string" },
        "path": { "type": "string" }, "rubric": { "type": "string" } } } }
  }
}
```
Prompt outline (`casePrompt`):
1. Role: you write test cases for one agent skill; reply only through the schema.
2. The full `SKILL.md` between markers.
3. `cases`: exactly N user requests. Each reads like something a user would type, is self-contained (the run starts in an empty workspace, so paste any data inline), never contains the text `<skill name>`, and asks for the answer in the reply or in a named file. `slug` is 1 to 4 lower-case words joined by hyphens, unique.
4. `requirements`: 3 to 5 instructions copied word for word from the skill. Pick ones that are checkable in the output, that hold for every case, and that a different skill doing the same job would not follow by accident.
5. Grader choice: prefer `regex`, then `file_exists`, then `llm`. `regex`: a JavaScript RegExp `pattern` tested against the final reply; no inline flags such as `(?m)`, put flags in `flags`; `match` is `contains` (default), `not_contains` or `count:N`. `file_exists`: `path` glob. `llm`: a `rubric` with one "PASS if ..." line and one "FAIL if ..." line.
6. On a retry: the list of validation errors from the previous attempt.

`validateGenerated` rejects: case count not N; slug not `^[a-z0-9]+(-[a-z0-9]+)*$` or duplicated; a prompt containing the skill name (case-insensitive); requirement count outside 3 to 5; a quote not found in `SKILL.md` after collapsing whitespace runs on both sides; `regex` without a pattern or where `new RegExp(pattern, flags)` throws; `file_exists` without `path`; `llm` without `rubric`.

`renderCaseFiles` writes `meta.json` and, per case, `prompt.md` (`max_turns: 10`, `allowed_tools: [Read, Glob, Grep, Skill]`, plus `Write` when any requirement is `file_exists`) and every `graders/req-<n>.md`. Every requirement goes into every case.

Fix drafts (`FIX_SCHEMA`), one call returning all three texts:
```json
{
  "type": "object", "additionalProperties": false,
  "required": ["ownerDescription", "rivalDescription", "denyReason"],
  "properties": {
    "ownerDescription": { "type": "string" },
    "rivalDescription": { "type": "string" },
    "denyReason": { "type": "string" }
  }
}
```
Prompt outline (`fixPrompt`):
1. Two skills are installed together; the agent picks `<rival>` for requests that belong to `<owner>`.
2. Both `SKILL.md` files in full, labelled.
3. Rewrite both `description` values so each says what the skill is for and names what belongs to the other. Keep each skill's real job, keep the "Use when ..." form, stay under 1,024 characters, change nothing else.
4. `denyReason`: one or two sentences shown to the agent when a hook blocks `<rival>`, in the form "For <job> use the <owner> skill. <rival> is manual-only in this project."

Code checks: both descriptions non-empty, at most `MAX_DESCRIPTION`, and different from the current text; `denyReason` contains the owner's name.

## 6. Work packages

"Pure" = testable with files and recorded JSON, no model call. Live steps are run by the orchestrating session.

- **WP0 skeleton**: `package.json`, `tsconfig.json`, `src/types.ts`. Done.
- **M1 scan**: WP1 `src/scan.ts` + tests; WP1b `src/cli.ts` shell (`loadConfig`, command stubs, `SetupError` -> exit 3) + `loadConfig` test. Done when `stackcheck scan --skills fixtures/skills` lists three skills, ranks the two commit skills as the top pair, and makes no model call.
- **M2 stack arm**: WP2a `src/runner.ts` (fake `Exec` tests: exact `evalArgs`, `parseVersion`, `checkVersion` rejects 2.1.268, every `runEval` outcome row, `generate`); WP2b `src/build.ts` (fired grader patterns match `{"skill":"stack:commit-style"}` and `{"skill":"commit-style"}` but not `gitmoji-commits`; `fired-other` matches `{"skill":"dataviz"}` not `{"skill":"stack:x"}`; layout; guard script denies a pinned name via `node` + stdin); WP2c `loadCases`/`readMeta`; WP2d `toFacts`/`armStats`/`rivalCounts` (spike files: 3 runs, owner fired, 2/2 reqs; guard file: `rivalsFired: ['gitmoji-commits']`; spike-only graders `fired-ns-commit-style` and `read-skillmd` are leftovers: unknown `fired-*` names are ignored, `read-skillmd` counts as a requirement in those two files only; `grader threw:` goes to `graderThrew`, not `reqTotal`; `error` counts in `errors`); WP2f `src/run.ts`, `formatTable`, `formatDryRun`, `run` command. Live done-when: `stackcheck run --skills fixtures/skills --max-cost-usd 3` prints stack trigger rates and `report.md` shows which skills fired.
- **M3 solo arm, outputs, check**: WP3a `verdict`/`needsSolo`/`pickRival`/`analyze`/`exitCode` (all five verdicts from a `fakeResult` helper, first-match order, skipped solo = healthy, missing-but-needed solo = inconclusive, 0.3 boundary, `pickRival` at exactly half, `takesWorkFrom`, exit codes 0-3); WP3b `renderReport`; WP3c `src/lock.ts` + `check` command. Live done-when: a run writes all three files; after editing a fixture skill `stackcheck check` exits 1. Save live `full.json` and one `solo-*.json` to `fixtures/results/`.
- **M4 case generation**: WP4a `CASE_SCHEMA`, `casePrompt`, `validateGenerated`, `renderCaseFiles` (accepts a good object; one error each for non-verbatim quote, prompt naming the skill, `(?m)^x` regex, wrong count, duplicate slug; wrapped quote passes; rendered files round-trip through `loadCases`); WP4b `initSkill` + `init` command (fake `Exec`: invalid then valid reply = two calls; existing cases skipped without `--force`). Live done-when: init on a real skills folder, then `run --runs 1 --max-cost-usd 2` loads every case with no load error.
- **M5 fixes**: WP5a `FIX_SCHEMA`, `fixPrompt`, `setDescription`, `singleHunkPatch`, `isVerified`; WP5b `draftFix`, `verifyFix`, `applyFix`, `fix` command, `formatBeforeAfter` (fake `Exec`: description verifies so no hook eval; description fails and hook verifies; `applyFix` merges `guard.json` without duplicating the settings entry; refuses on hash mismatch). Live done-when: `stackcheck fix commit-style --verify --max-cost-usd 3` prints before and after for owner and rival, and `fixtures/skills` is unchanged.
- Last: `README.md` (install, quick start on the fixtures, limits from the spec's Risks table).

## 7. Spec ambiguities resolved

- `--max-cost-usd` "required": satisfied by the flag or by `maxCostUsd` in the config; missing both is exit 3.
- "Other skills are absent": built-ins are present in both arms; `fired-other` tracks them and the report says "a built-in skill".
- "Fewer than 6 runs" applies to each arm that ran, including the stack arm of an owner whose solo arm was skipped.
- "Solo skipped means healthy" applies only when the skip rule skipped it; a solo arm not reached because of the budget is inconclusive.
- Mixed verdicts: exit 1 (a real finding) beats 2 (partial or inconclusive). Too few runs exits 2.
- `grader threw:` is a setup error: excluded from fidelity, listed in the report, exit 3 after the outputs are written.
- A run with `skippedPaidGraders: true` counts as an errored run.
- Fidelity with no requirement graders is `null`, shown as `-`, and never triggers the solo arm or `degraded`.
- Trigger rate and fidelity are computed over non-errored runs; `runs` counts all.
- Rival for a `degraded` owner: the skill that fired in at least `rivalShare` of all the owner's stack runs.
- `takesWorkFrom`: the owners whose named `rival` is this skill.
- Requirements apply to every case of an owner; each case gets every `req-<n>.md`.
- Quote check is verbatim after collapsing whitespace.
- "Case mentions the skill's name": the literal name, case-insensitive.
- Generator model: the `--model` value (default `sonnet`), not the account default.
- `--skill` on `run` limits the owners (cases), not the stack; `full/` always holds every skill, and the lockfile is not rewritten on a filtered run.
- `fix --verify` uses dedicated plugins (`verify-desc/`, `verify-hook/`) holding only the needed cases.
- Rival check for a description fix compares against the rival's earlier stack trigger rate; skipped with a note when the rival has no cases.
- Under a guard hook the rival's fired count includes denied calls; output says so and only the owner's numbers decide.
- `--apply` applies only the fix recorded as verified in `fix.json`, and refuses when the skill changed since the draft.
- Duplicate or invalid skill names stop `run` with exit 3.
- Skill hash bytes: `path \0 bytes \0` per file, POSIX paths, sorted by code unit.
- `skills-lock.json` shape assumed `skills[name].source`; anything else yields no `source`. Not verified against the `npx skills` CLI.
- Listing budget is a fixed 8,000 characters; scan always prints the total.
- The runner's own `evals/results/` output and HTML report stay inside the throwaway build folder.

To confirm in the first live run: how a budget-breached run looks in the JSON, and whether exit 1 under `--threshold 0` ever comes with a usable JSON file.
