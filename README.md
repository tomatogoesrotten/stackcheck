# stackcheck

Integration tests for agent skill stacks. Stackcheck finds the skills in a Claude Code skills folder that silently lose
their work to a neighbour, drafts a fix, and shows whether the fix works.

It runs the real agent headless through `claude plugin eval`: once with every skill loaded (the stack arm) and once with
each affected skill on its own (the solo arm). It then reports the difference per skill.

```
$ stackcheck run --max-cost-usd 3
SKILL            SOLO  STACK  FIDELITY      VERDICT   RIVAL
commit-style     1.00  0.56   1.00 -> 0.33  shadowed  gitmoji-commits
csv-summary      -     1.00   1.00          healthy
gitmoji-commits  1.00  1.00   1.00 -> 0.94  healthy

3 skills, 1 shadowed, 45 runs
Report: .stackcheck/results/2026-12-06T05-49-54Z/report.md (and report.html)
```

That is a real run on the fixtures in this repo. Alone, `commit-style` fired in 9 of 9 runs and met all of its own
requirements. With `gitmoji-commits` installed next to it, it fired in 5 of 9 runs, and only a third of its
requirements were met. The task still "passed" every time: the agent wrote a commit message, just in the other skill's format.

## Install

Needs Node 20 or later and Claude Code 2.1.269 or later (for `claude plugin eval`), logged in.

```
npx github:tomatogoesrotten/stackcheck scan
```

Or from a clone:

```
git clone https://github.com/tomatogoesrotten/stackcheck && cd stackcheck
npm install          # also builds dist/
node dist/src/cli.js --help
```

Agent runs use your normal Claude Code login. They count against your plan usage, or your API bill. Costs shown are
the runner's notional figures; on a subscription they are a measure of quota used.

## Quick start on the fixtures

The repo is set up to test its own fixtures (`stackcheck.config.json` points `skillsDir` at `fixtures/skills`):

```
node dist/src/cli.js scan                               # free: names, listing size, likely rivals
node dist/src/cli.js run --dry-run                      # free: planned cases, run count, cost estimate
node dist/src/cli.js run --max-cost-usd 3               # about 90 s and $1.30 on Sonnet
node dist/src/cli.js fix commit-style --verify --max-cost-usd 3
node dist/src/cli.js check                              # exit 1 once a skill or Claude Code changes
```

On your own project, skills default to `.claude/skills`:

```
stackcheck scan
stackcheck init                     # one generator call per skill, writes stackcheck/cases/<skill>/
stackcheck run --max-cost-usd 5
```

## Commands

| Command | What it does | Model calls |
|---|---|---|
| `scan` | Parses every `SKILL.md`; prints static findings and likely rivals | None |
| `init` | Writes test cases for skills that have none (`--force` regenerates) | One per skill |
| `run` | Stack arm, then the solo arm where needed; writes the report and lockfile | Many, capped by `--max-cost-usd` |
| `fix <skill>` | Drafts fixes for a shadowed or degraded skill; `--verify` re-runs the affected cases; `--apply` writes the verified fix into the project | One per draft, plus re-runs |
| `check` | Compares `stackcheck.lock.json` with the skills on disk and the installed Claude Code | None |

Shared options: `--skills <dir>`, `--skill <name...>`, `--model` (default `sonnet`), `--judge-model` (default `haiku`),
`--runs <n>` (default 3), `--max-cost-usd <usd>` (required by `run` and `fix --verify`), `--concurrency <n>` (1 to 8),
`--allow-tools <tools...>` (default `Write Edit`), `--dry-run`, `--instructions <file>`, `--harness claude|codex`.
Every option can also live in `stackcheck.config.json`; flags win.

`run` writes `report.md` and a self-contained `report.html` (verdict table, one section per skill, a per-case table)
to `.stackcheck/results/<time>/`. Open the HTML file in any browser.

### Project instructions

`--instructions CLAUDE.md` (or `"instructions": "CLAUDE.md"` in the config) gives the agent your project instructions
in both arms, so you see interference with them in place. With Claude Code the text is added to every case's system
prompt (`append_system_prompt`), worded like Claude Code's own CLAUDE.md context. With Codex it is written to
`AGENTS.md` in the run's workspace. The lockfile records the file's hash, and `check` flags a change.

### Codex harness

`--harness codex` runs the same cases with OpenAI's Codex CLI instead of `claude plugin eval`. It needs Codex installed
(`npm install -g @openai/codex`) and logged in (`codex login`). Claude Code is still used to write cases (`init`), draft
fixes and judge `llm` graders.

Each run gets a fresh temp workspace with the skills in `.agents/skills/`, and `codex exec --json` does the work.
Stackcheck grades the transcript itself: `regex` and `llm` graders on the final reply, `file_exists` in the workspace,
and a skill counts as fired when a shell command reads its `SKILL.md` (Codex has no skill event). `--model` passes a
Codex model such as `gpt-5.5`; a Claude alias leaves Codex on its default model. Codex reports tokens only, so the cost
is notional, at GPT-5 list prices. The guard-hook fix is Claude Code only.

Exit codes gate CI: `0` all healthy (or lockfile current), `1` a skill is shadowed, degraded or dormant (or lockfile
stale), `2` partial or inconclusive (budget hit, run errors, too few runs), `3` setup error.

## How it decides

Each test case is one realistic user request for an owner skill, plus graders built from requirements quoted word for
word from that skill's `SKILL.md`. Cases live in `stackcheck/cases/<skill>/<case>/` in the eval runner's own format
(`prompt.md` plus `graders/req-<n>.md`), so you can edit them by hand.

For every run, stackcheck adds one `fired-<skill>` grader per skill (did the agent call that skill?) and one
`fired-other` grader (did it call a built-in Claude Code skill instead?). Per owner and arm:

- **Trigger rate**: share of runs in which the owner fired.
- **Fidelity**: share of the owner's requirement graders that passed.

Verdicts, first match wins: `inconclusive` (errors, or fewer than 6 runs in an arm), `dormant` (solo trigger rate
below 0.5), `shadowed` (trigger rate drops by 0.3 or more in the stack), `degraded` (fidelity drops by 0.15 or more),
`healthy`. An owner at 1.0 on both in the stack skips its solo arm. The thresholds are uncalibrated starting values and
can be changed in `stackcheck.config.json`.

## Fixes

`fix <skill>` drafts two fixes into `.stackcheck/fixes/<skill>/`, and lists removing the rival as an untested option:

1. **Description rewrite**: new `description` text for both skills, as patches. `--verify` re-runs both skills' cases
   with the patched copies. The fix verifies only if the owner becomes healthy and the rival keeps its own trigger rate.
2. **Guard hook**: a `PreToolUse` hook that denies the rival and names the owner. `--verify` re-runs the owner's cases.
   This makes the rival manual-only by design.

`--verify` tries them in that order and stops at the first that works. Everything happens in `.stackcheck/build/`.
Installed skills and settings change only with `--apply`.

## Limits

- **Cost.** Runs = owners x cases x runs for the stack arm, and up to the same again for the solo arm. Each `llm`
  grader adds three judge calls per run. Use `--dry-run`, prefer `regex` graders, and iterate on a cheaper model.
- **Small samples.** Nine runs per arm cannot show small effects; one run moves a rate by 11 points. Raise `--runs`
  for decisions that matter.
- **Results age.** A verdict holds for one model and one Claude Code version. The lockfile records both, and `check`
  flags a change.
- **Clean room.** Skills are tested as plugin skills named `stack:<name>`, without MCP servers or settings, and
  without your `CLAUDE.md` unless you pass `--instructions`. Claude Code's built-in skills are present in both arms.
- **Codex is less clean.** Codex has no way to switch off user skills (`~/.agents/skills`) or the global `AGENTS.md`,
  so they load in both arms, next to Codex's system skills. A skill read with a command that does not name its folder
  (`cd` first, then `cat SKILL.md`) is missed. Not yet run live against a logged-in Codex; on Windows it relies on
  Codex's unelevated sandbox (`windows.sandbox`). A run whose shell commands were declined counts as an error, and
  each distinct run error is printed as `codex run error: ...`.
- **Listing budget.** Claude Code drops descriptions from an over-budget listing, least-used first, and a fresh
  sandbox has no usage history. Treat results for very large stacks as indicative.
- **Weak generated cases.** A case that does not need the skill makes its owner look dormant. Read the cases.
- **Untrusted skills.** The eval runner loads skills as you, and a skill body can run shell commands when loaded.
  `scan` flags `` !`command` `` bodies, and stackcheck never grants `Bash` by default. Test unknown skills in a
  container or CI runner.
- **Guard hooks.** A denied call still counts as the rival firing, so rival numbers under a hook are not a takeover.
- **Availability.** If `claude plugin eval` is unavailable on your account, stackcheck exits 3 with the runner's own message.

See `docs/harness-notes.md` for what was measured about the eval runner, and `docs/plan.md` for the design.

## Development

```
npm test        # tsc, then node --test; no model calls
```

`src/runner.ts` is the only module that spawns `claude`, and `src/codex.ts` the only one that spawns `codex`. Tests
replay recorded runner output from `fixtures/results/` and use a fake `codex`.

MIT licence.
