# Harness notes (milestone 0)

Spike run on 2026-12-06 against Claude Code 2.1.337 on Windows 11, Node 22, Git 2.50.
Three fixture skills, one hand-written case, a `full/` plugin and a guard-hook variant.
Raw results: `fixtures/results/spike-full.json` (3 runs) and `fixtures/results/spike-guard-hook.json` (2 runs).
Local paths in them are replaced with `<spike>` and `<tmp>`.

## Open questions from the spec

### Field names of the per-run grader results

`cases[].arms.with[].graders[]`, one object per grader:

```json
{ "name": "req-2", "passed": true, "weight": 1, "explanation": "judge votes: PASS PASS PASS",
  "withOnly": false, "scored": true, "judgeVotes": [true, true, true], "evidence": "..." }
```

Each run object (`cases[].arms.with[]`) also has `score`, `passed`, `turns`, `costUsd`, `judgeCostUsd`,
`durationSeconds`, `startedAt`, `error` (null on success), `tracePath` and `skippedPaidGraders`.
Top level has `schemaVersion: 1`, `claudeVersion`, `costUsd`, `partial`, `suite`, `cases`, `aggregates`.

Gotchas:

- `cases[].runsPerCase` reports the case default (3) even under `--runs 1`. Count `arms.with.length` instead.
- A grader that throws (bad regex) comes back as `passed: false` with `explanation: "grader threw: ..."`.
  It is not an `error` on the run. Stackcheck must treat `grader threw` as a setup error, not a failed requirement.
- `tracePath` points into a temp dir that is deleted after the run unless `--keep-temp` is passed.

### Does the agent read `skills/<name>/SKILL.md` with `Read` instead of calling `Skill`?

No. 0 of 5 runs called `Read` on a `SKILL.md`; every run used the `Skill` tool. No second fired grader on `Read` is needed.

### In the `.md` grader layout, where does a `regex` pattern go?

Frontmatter. The body is only used by `llm` graders (it becomes `criteria`). Full key sets, from the runner's schema:

| type | keys |
|---|---|
| `regex` | `pattern`, `target` (default `last_message`), `flags` (JS flags `dgimsuvy`), `match` (`contains` \| `not_contains` \| `count:N`) |
| `tool_used` | `tool`, `input_match`, `min`, `max` |
| `file_exists` | `path` (glob), `exists` (default true) |
| `llm` | body = criteria, `focus` (default `last_message`) |
| all | `weight`, `arm` |

The grader name comes from the file name. Patterns are **JavaScript** RegExp: inline flags such as `(?m)` throw.
Use `flags: m` instead. The case generator must produce JS-compatible patterns.

### Do plugin hooks run inside an eval run, and does a `PreToolUse` deny on `Skill` redirect the agent?

Yes and yes. With `hooks/hooks.json` + `guard.mjs` denying `commit-style`, 2 of 2 runs got the deny
(`PreToolUse:Skill hook error: <reason>`), then called the skill named in the reason and followed it.

Gotcha: `tool_used` counts the denied call. In those runs `fired-commit-style` **passed** although the
call was denied. So under a guard hook the pinned rival always shows as fired once. Owner numbers are
unaffected; rival counts in guard-hook runs must not be read as "rival took over".

### Does `claude -p --safe-mode --tools "" --json-schema ...` work with the normal login?

Yes. Exit 0 in ~4 s, result in `structured_output`. With no `--model` it uses the user's default model
(Opus here, $0.026 for a tiny prompt). Fields: `structured_output`, `total_cost_usd`, `is_error`, `result`.

### Does `--model` on `claude plugin eval` accept aliases such as `sonnet`?

Yes. `suite.modelOverride` is `"sonnet"`, the trace shows `claude-sonnet-5-5`.

### Is each skill listed to the model as `stack:<name>` in both arms?

Yes. The trace's init event lists `stack:commit-style`, `stack:csv-summary`, `stack:gitmoji-commits`, and the
agent calls `Skill` with `{"skill":"stack:commit-style"}`. The solo plugin uses the same plugin name, so it gets the same prefix.

### How long does one run take, and what does it cost?

Sonnet, one short commit-message case, judge Haiku:

| | value |
|---|---|
| wall time per run | 7 to 10 s |
| agent cost per run | $0.03 warm cache, $0.053 cold |
| judge cost per `llm` grader | about $0.0001 (3 Haiku votes) |
| `claude plugin validate` | about 1 s, exit 0 with plugin-directory warnings (README, LICENSE, icon) that do not fail it |

`--dry-run` estimate: `runs x $0.04` and `runs x 9 s / concurrency`.

## Findings that differ from the spec

1. **Built-in skills are present in both arms.** The spec says other skills are absent from a run. Bundled
   skills are not: the sandbox lists `deep-research`, `dataviz`, `update-config`, `verify`, `debug`,
   `code-review`, `simplify`, `batch`, `fewer-permission-prompts`, `loop`, `schedule`, `claude-api`,
   `workflow-authoring`, `run`, `run-skill-generator`, `plugin-authoring`. They are the same in both arms, so
   they do not bias the solo/stack difference, but one of them can take an owner's work. A free extra grader
   `fired-other` (`tool_used` on `Skill`, `input_match` for any name not starting `stack:`) catches that, so the
   report never says "answered without any skill" when a built-in fired.
2. **Denied calls count as fired** (see above).
3. **The fixture pair did not conflict.** `commit-style` fired in 4 of 4 stack runs; `gitmoji-commits` never fired.
   The spec anticipates this: widen the description overlap before milestone 2.

## Other observations

- Windows: `--keep-temp` warns it cannot seal the agent-written temp dirs and asks you to delete them. Stackcheck should never pass `--keep-temp`.
- With no `--allow-tools`, the run's tool list is `Task, Glob, Grep, Read, Skill, TaskStop, ToolSearch`.
- Not tested: the "early access / unavailable" message (cannot reproduce on this account).

## Stretch: project instructions (Claude Code)

`claude plugin eval` loads no CLAUDE.md from anywhere, not even one a scaffold script writes. The documented route is
`append_system_prompt` in `prompt.md` frontmatter. Stackcheck adds it to the build copy of every case. Verified live:
a codeword given only through `append_system_prompt` came back in 1 of 1 runs, and a "end every reply with ..." rule
from `--instructions` was followed in 6 of 6 `csv-summary` runs.

## Stretch: Codex harness

From the Codex CLI 0.174.0 source (`github.com/openai/codex`, tag `rust-v0.174.0`) and `codex exec --help`:

- Repo skills load from `.agents/skills` in each folder from the cwd up to the project root (`.git` marker; with no
  marker, only `cwd/.agents/skills`). User skills (`~/.agents/skills`, `$CODEX_HOME/skills`) and system skills
  (`$CODEX_HOME/skills/.system`) also load; no flag or config key drops the user folders.
- Only name, description and path go into the prompt. The model is told to read the `SKILL.md` itself, which shows as
  a `command_execution` item. `codex exec --json` has no skill event, so a skill counts as fired when a command names
  `<dir>/SKILL.md`.
- Events: `thread.started`, `turn.started`, `item.started|updated|completed`, `turn.completed{usage}`,
  `turn.failed{error}`, `error{message}` (retry notices too). Usage is tokens only, no USD.
- Flags used: `exec --json --skip-git-repo-check --ephemeral --ignore-user-config -C <ws> -s workspace-write
  -c approval_policy="never"`, `-m` when a non-Claude model is given, prompt on stdin (`-`). On Windows also
  `-c windows.sandbox="unelevated"`: from the source, with no Windows sandbox every shell command needs approval and
  exec declines it, the `SKILL.md` read included.
- AGENTS.md loads from the project root down to the cwd, plus `$CODEX_HOME/AGENTS.md`.
- npm installs a `codex.cmd` shim on Windows; stackcheck runs the shim's `codex.js` with node, since `spawn` without a
  shell cannot run `.cmd` files.

Checked offline: `codex --version` and `exec --help` through the shim, and one `exec` against a dead local provider,
which accepted every flag and config key above and read the prompt from stdin. Not checked: a logged-in run.
