# stackcheck

**`npm test` for your Claude Code setup.** Stackcheck tests whether your skills and plugins work together, measures
what each one costs, and helps a team build one tested set of skills that everyone shares.

## Why

A Claude Code setup grows one install at a time: a test-driven development skill, a commit-message skill, a plugin
that keeps replies short, a security hook. Each looks fine on its own. Together they can quietly fight. One skill
takes another's work, or a plugin's session-start instructions override what a skill says. The agent still reports
the task as done, so nobody notices. On a team, every engineer ends up with a different, untested mix, and a newcomer
has no idea which of hundreds of skills to install.

Stackcheck runs real Claude Code sessions against your actual setup and tells you what is happening:

- **What you have** (`stackcheck stack`, free): every plugin with its skills and hooks, your personal and project
  skills, and which plugins inject instructions into every session.
- **Whether skills fire and do not fight** (`stackcheck run`): each skill is tested with everything loaded and again
  on its own. Stackcheck names the skill or plugin that takes its work, then drafts and verifies a fix (`stackcheck fix`).
- **What each plugin costs** (`stackcheck plugins`): the cost, time and turns it adds per run, and whether your other
  skills do better or worse with it.
- **A shared workflow for a role** (`stackcheck workflow`): pick the plugins, skills and steps, customize a skill,
  test that each step hands off to the next, and export it into the repo. Everyone who opens the project, including
  someone on their first day, gets the same tested setup.

A real run on the fixtures in this repo:

```
$ stackcheck run --max-cost-usd 3
SKILL            SOLO  STACK  FIDELITY      VERDICT   RIVAL
commit-style     1.00  0.56   1.00 -> 0.33  shadowed  gitmoji-commits
csv-summary      -     1.00   1.00          healthy
gitmoji-commits  1.00  1.00   1.00 -> 0.94  healthy

3 skills, 1 shadowed, 45 runs
```

Alone, `commit-style` fired in 9 of 9 runs and met all of its own rules. With `gitmoji-commits` installed next to it,
it fired in 5 of 9 and met a third of its rules. Every run still "passed": the agent wrote a commit message, just in
the other skill's format.

**Contents:** [Quick start](#quick-start) · [How it works](#how-it-works) · [Install](#install) ·
[Interactive mode](#interactive-mode) · [Test your setup](#part-1-test-your-setup) ·
[Build a team workflow](#part-2-build-a-team-workflow) · [Reading the results](#reading-the-results) ·
[Test cases](#test-cases) · [Configuration](#configuration) · [Files](#files-stackcheck-writes) ·
[Troubleshooting](#troubleshooting) · [Limits](#limits)

## Quick start

```
git clone https://github.com/tomatogoesrotten/stackcheck && cd stackcheck && npm install && npm link
cd your-project
stackcheck                  # interactive menu: does everything below step by step
```

Or with commands:

```
stackcheck stack                                                     # what loads here (free)
stackcheck init --skill superpowers:test-driven-development          # write test cases (one model call per skill)
stackcheck run --max-cost-usd 5                                      # test them with everything loaded
stackcheck plugins --max-cost-usd 5                                  # what each plugin costs and does
stackcheck workflow init --name swe --step <skill> <skill> ...       # start a team workflow
stackcheck workflow test --max-cost-usd 3                            # do the steps hand off?
stackcheck workflow export --apply                                   # share it through the repo
```

Every command that runs test sessions (`run`, `plugins`, `fix --verify`, `workflow test`) needs `--max-cost-usd`,
and `--dry-run` shows the plan and cost first. On a
subscription plan the dollar figures are notional: they measure the quota used.

## How it works

Stackcheck drives Claude Code's own headless eval runner (`claude plugin eval`). For each test it builds a throwaway
plugin that holds your personal and project skills, copies of your enabled plugins (with their hooks), and the test
cases. Then it runs real agent sessions in a sandbox.

1. **Test cases.** Each skill gets a few realistic requests that should make it fire, plus graders that check the
   reply against rules quoted from the skill's own `SKILL.md`. Claude writes them (`init`), and you can edit them.
2. **Stack arm.** Every case runs with your whole setup loaded. This is what you get day to day.
3. **Solo arm.** A skill that did not score perfectly runs again on its own. For a plugin skill, "on its own" means
   with only its own plugin, hooks included, because that is how its author ships it.
4. **Verdict.** Comparing the two arms gives each skill a verdict (`healthy`, `shadowed`, `degraded`, `dormant`,
   `inconclusive`) and names the **rival** that took its work.
5. **Plugin cost.** `plugins` runs the same cases once with every plugin and once with each plugin left out. The
   difference is what that plugin adds.
6. **Hand-offs.** `workflow test` writes cases that need one step's skill and then the next one's, and checks that the
   agent loaded them in that order.

## Install

You need:

- **Node.js 20 or later.** Check with `node --version`.
- **Claude Code 2.1.269 or later, logged in.** Check with `claude --version`; upgrade with `claude update`. Stackcheck
  uses your normal Claude Code login, so runs count against your plan's usage (or your API bill if you use a key).

Then pick one:

```
# Clone it and put a `stackcheck` command on your PATH
git clone https://github.com/tomatogoesrotten/stackcheck
cd stackcheck
npm install        # installs dependencies and builds dist/
npm link           # makes `stackcheck` available in every folder

# Or run it straight from GitHub without installing (slower: it builds each time the cache is cold)
npx github:tomatogoesrotten/stackcheck --help
```

Run stackcheck from your **project root**. It reads your Claude Code setup from `~/.claude` (or `$CLAUDE_CONFIG_DIR`)
and the project's `.claude/`, and writes only inside the project.

## Interactive mode

Run `stackcheck` (or `stackcheck tui`) in a terminal:

```
┌  stackcheck 0.1.0
│
●  45 skills in your Claude Code setup (8 plugins, 1 personal and project skills), model sonnet, no run yet
│
◆  What do you want to do?
│  ● Show my Claude Code setup
│  ○ Scan skills
│  ○ Write test cases
│  ○ Run tests
│  ○ Open last report
│  ○ Fix a skill
│  ○ Measure plugin cost
│  ○ Check lockfile
│  ○ Build a workflow
│  ○ Quit
└
```

Arrow keys move, Enter chooses, Space ticks items in a list, Esc goes back. The menu starts on the step it thinks you
need next and greys out what is not possible yet. Before anything that calls a model it shows the plan and the cost
estimate, asks for a spend limit and asks you to confirm. During a run it shows which arm is running and the elapsed
time, and afterwards it offers to open the HTML report.

**Build a workflow** walks through Part 2 below: name and description, plugins, your own skills, the steps in order,
then customize, test or export.

Every menu item is also a plain command, for scripts and CI. Without a terminal, `stackcheck` prints the help instead.

## Part 1: Test your setup

By default stackcheck tests **your whole setup**: every enabled plugin, your personal skills (`~/.claude/skills`) and
the project's `.claude/skills`. Plugin skills are named the way Claude Code lists them, `<plugin>:<skill>`, for
example `superpowers:test-driven-development`. A setup has dozens of skills, so you choose which ones to test: `init`
takes `--skill`, and `run` tests the skills that have cases.

To test one skills folder on its own (no plugins), add `--skills <dir>` to every command, or set `skillsDir` in
[stackcheck.config.json](#configuration). That is the `folder` stack.

### 1. See what you have (free)

```
stackcheck stack
```

This reads what Claude Code loads for the current project:

- every installed plugin, whether it is on (user settings, then `.claude/settings.json`, then
  `.claude/settings.local.json`), and its skills, commands, agents and hook events
- your personal skills and the project's skills
- the plugins whose hooks can add instructions at session start or on every prompt. Those instructions reach every
  skill, so they are a common reason a skill is ignored or followed only halfway.
- the size of the combined skill listing. Over budget, Claude Code shortens descriptions and skills get missed.
- the skills whose descriptions overlap most

### 2. Scan (free)

```
stackcheck scan
```

Static checks on every `SKILL.md`: names that clash or are invalid, files that do not parse, descriptions too long
for the listing, manual-only skills (`disable-model-invocation: true`, not tested), skills whose body runs a shell
command when loaded, and **likely rivals** (pairs whose descriptions overlap, scored 0 to 1; a hint, not a verdict).

### 3. Write test cases (one model call per skill)

```
stackcheck init --skill superpowers:test-driven-development archify   # your setup: pick the skills
stackcheck init --skills .claude/skills                               # a folder: every skill without cases
```

Claude reads each skill's `SKILL.md` and writes 3 cases to `stackcheck/cases/<skill>/`
(`stackcheck/cases/<plugin>__<skill>/` for a plugin skill).

**Read the cases before you trust a verdict.** A case whose request does not really need the skill makes it look
`dormant`. Edit prompts and graders freely; see [Test cases](#test-cases). `init` never overwrites cases unless you
pass `--force`.

### 4. Check the plan (free)

```
stackcheck run --dry-run
```

Cases per skill, runs per arm, and an upper estimate of cost and time (it assumes every skill needs a solo arm).

### 5. Run the tests

```
stackcheck run --max-cost-usd 5
```

`--max-cost-usd` is a hard limit: when the runs reach it, stackcheck stops, reports what it has and marks the result
partial. With a whole setup loaded each run costs more than a lone skill. In our test setup (8 plugins, 4 of them with
session hooks) a run was about $0.07 and 40 seconds, against $0.03 and 6 seconds for a skill alone.

It prints the results table and writes:

- `.stackcheck/results/<time>/report.html`: verdict table, one section per skill with a sample reply, every case
- `.stackcheck/results/<time>/report.md`: the same as Markdown
- `stackcheck.lock.json`: verdicts, skill hashes, plugin versions and the Claude Code version they were measured on

`--skill <name>...` tests only some skills; the rest stay loaded, so you still see their interference. A partial run
like that leaves the lockfile alone. See [Reading the results](#reading-the-results).

### 6. Measure what each plugin costs

```
stackcheck plugins --skill commit-style --max-cost-usd 5
stackcheck plugins --plugin superpowers caveman --max-cost-usd 3   # only leave out these two
```

The chosen skills' cases run once with every enabled plugin loaded, then once per plugin with that plugin left out.
Each row is what the plugin adds per run (cost, seconds, agent turns) and what it does to the *other* skills (how often
they fire, how many of their rules are met). A real run, one run per case:

```
PLUGIN             SKILLS  HOOKS                                        COST/RUN  TIME/RUN  TURNS  FIRE   FIDELITY  VERDICT
(all loaded)                                                            $0.067    38 s      5.0    1.00   0.50
caveman            22      SessionStart,SubagentStart,UserPromptSubmit  +$0.009   +12 s     +0.0   +0.00  +0.00     inconclusive
ponytail           6       SessionStart,SubagentStart,UserPromptSubmit  +$0.013   +2 s      +0.0   +0.00  +0.00     inconclusive
superpowers        15      SessionStart                                 +$0.012   +0 s      +1.3   +0.67  +0.33     inconclusive
...
```

Three runs per arm is too few for a verdict, but the columns already say something: caveman and ponytail each add
about a cent per run and change nothing measured, and without superpowers `commit-style` fired in 1 of 3 runs instead
of 3 of 3. With `--runs 2` on 3 cases you get the 6 runs a verdict needs.

| Verdict | Meaning |
|---|---|
| `helps` | The other skills fire or follow their rules more often with it loaded |
| `hurts` | They do better without it: a hook or a rival skill gets in the way |
| `overhead` | It adds 10% or more to the cost per run and changes nothing measured |
| `neutral` | No measured effect either way |
| `own-skills-only` | Only its own skills were tested, so there is nothing to compare |
| `inconclusive` | Fewer than 6 clean runs in an arm, or a case's grader broke; the cost columns still apply |
| `not-run`, `cut-short` | The budget ran out (or the arm failed) before or during its arm |

Each plugin is one more arm of runs, so `--dry-run` first. Results go to `.stackcheck/results/<time>/plugins.md` and
`plugins.json`. Exit codes: 0 all judged, 1 a plugin hurts, 2 partial or not judged, 3 a broken grader or setup error.

### 7. Fix a skill that lost

```
stackcheck fix commit-style                           # draft fixes (one model call)
stackcheck fix commit-style --verify --max-cost-usd 3 # test them
stackcheck fix commit-style --apply                   # apply the fix that verified
```

For a skill the last run marked `shadowed` or `degraded` with a named rival, `fix` drafts two fixes into
`.stackcheck/fixes/<skill>/`:

1. **Description rewrite.** New descriptions for both skills, so each says when to use it and when not to.
   `--verify` passes only if the skill becomes `healthy` and the rival keeps its own trigger rate.
2. **Guard hook.** A `PreToolUse` hook that blocks the rival and points the agent to the right skill. Stronger: it
   makes the rival manual-only.

`--verify` tries them in that order on copies and stops at the first that works. Your skills and settings change only
with `--apply`: the new descriptions go into the two `SKILL.md` files, or the hook into `.claude/settings.json` and
`.claude/hooks/`. When either skill ships in a plugin, the description rewrite is not tested or applied, because the
next plugin update would undo it; the guard hook still works. Run `stackcheck run` again afterwards.

### 8. Keep the results honest (free)

```
stackcheck check
```

Commit `stackcheck.lock.json` and `stackcheck/cases/`. `check` exits `1` and lists the reasons when a skill was added,
removed or edited, a plugin was added, removed or updated, Claude Code was upgraded, or the instructions file changed.
Any of those can change a verdict. `check` makes no model calls. A lockfile from your whole setup lists your own
plugins and personal skills, so it only matches your machine; for CI, test a skills folder or a workflow.

## Part 2: Build a team workflow

A **workflow** is a role's stack and its steps: the plugins and skills the team uses, and the order the skills should
run in. One person sets it up and tests it, then exports it into the project. Claude Code already shares a project's
`.claude/settings.json` and `.claude/skills` through git, so everyone who opens the project gets the same tested setup.

The easiest way is the menu: `stackcheck`, then **Build a workflow**. The commands below do the same.

### 1. Pick the steps

```
stackcheck workflow init --name swe \
  --description "Software engineer: test-first changes, verified before review" \
  --step superpowers:test-driven-development superpowers:verification-before-completion superpowers:requesting-code-review
```

This writes `stackcheck/workflow.json`. The plugins that own a step are always included; add more with
`--plugin <id>...` (say a style plugin every step should follow) and your own skills with `--skill <name>...`.
`stackcheck workflow` shows the workflow and checks that everything it names is installed.

Stackcheck also writes a **guide skill**, `<name>-workflow`, that tells the agent to load each step's skill in order.
It is tested and exported with the workflow.

### 2. Customize a skill (optional)

```
stackcheck workflow fork superpowers:verification-before-completion --as verify-first
```

You cannot edit a plugin skill in place: the next plugin update would undo it. `fork` copies it to
`stackcheck/skills/verify-first/` for you to change, and the workflow uses the copy from then on. In tests, and in the
project after export, a guard hook blocks the original so the agent loads your copy. Without `--as` the copy is named
`<workflow>-<skill>`; it cannot keep the original's short name, or the hook would block it too.

### 3. Test the hand-offs

```
stackcheck workflow test --mine --max-cost-usd 3
```

For each pair of neighbouring steps, Claude writes hand-off cases (one model call per pair, saved in
`stackcheck/handoffs/`): requests that need the first step's job and then the second's, in one session. Each case
checks that the first skill was loaded before the second. `--mine` runs the same cases on your own setup with the
workflow on top, to show whether your personal plugins get in the way. A real run:

```
HAND-OFF                                             FIRST  SECOND  IN ORDER  VERDICT            ON YOUR SETUP
superpowers:test-driven-development -> verify-first  1.00   0.00    0.00      stops-after-first  0.00 neither
verify-first -> superpowers:requesting-code-review   0.00   0.00    0.00      neither            0.00 neither

On your setup these do worse, so your own plugins or skills get in the way (`stackcheck plugins` shows which):
  superpowers:test-driven-development -> verify-first (first 1.00 -> 0.00)
```

The guide skill and test-driven development fired in every run, but verification never followed: a test run has no
shell, so there was nothing to verify. On a full personal setup (eight plugins; caveman, ponytail and
security-guidance add their own instructions at session start) test-driven development stopped firing altogether.

| Verdict | Meaning |
|---|---|
| `hands-off` | The second skill followed the first in at least half the runs |
| `stops-after-first` | The first skill runs; the second rarely follows |
| `skips-first` | The agent goes straight to the second skill |
| `neither` | Neither skill fires |
| `out-of-order` | Both fire, but not first-then-second |
| `inconclusive` | Fewer than 3 clean runs |

To check that the step skills do not fight each other, test the workflow's stack like any other:
`stackcheck init --stack workflow --skill <step>...`, then `stackcheck run --stack workflow`. `stackcheck plugins
--stack workflow` measures the workflow's plugins.

### 4. Export it for the team

```
stackcheck workflow export            # show what would change
stackcheck workflow export --apply    # write it
```

Export writes into the project:

- `.claude/settings.json`: `enabledPlugins` for the workflow's plugins, and `extraKnownMarketplaces` for any that come
  from a marketplace other than the official one. Your other settings are kept.
- `.claude/skills/`: the guide skill, your forks, and any personal skills the workflow uses.
- `.claude/hooks/guard.mjs` and `guard.json`, when a fork replaces a plugin skill. Pins for forks you have since
  dropped are removed; pins from `fix --apply` stay.

If a project skill of the same name already exists with different content (say a teammate edited the exported copy),
export lists it as `REPLACE` and `--apply` stops; compare the two, then add `--force`.

Commit `.claude/` and `stackcheck/`. When teammates open the project and trust it, Claude Code asks them to install the
listed plugins. A lockfile from `stackcheck run --stack workflow` describes only the team's stack, so `stackcheck
check` matches on any machine or CI runner that has the team's plugins installed.

## Reading the results

| Column | Meaning |
|---|---|
| `SOLO` | Trigger rate alone: the share of runs in which the skill fired. `-` means the solo arm was skipped because the skill scored perfectly with everything loaded. |
| `STACK` | Trigger rate with everything loaded. |
| `FIDELITY` | Share of the skill's rule graders that passed, solo `->` stack. One number means only one arm ran. |
| `VERDICT` | See below. |
| `RIVAL` | For a shadowed skill, the skill that fired most often instead. For a degraded skill, the one that fired most often alongside it. Blank when no single skill stands out. |

Verdicts, first match wins:

| Verdict | Means | What to do |
|---|---|---|
| `inconclusive` | Runs errored, or an arm had fewer than 6 clean runs. | Read the errors in the report, raise the budget or `--runs`. |
| `dormant` | It fired in fewer than half of its runs even alone. | The problem is the skill or its cases, not the stack. Check its description and test prompts. |
| `shadowed` | The trigger rate dropped by 0.3 or more with everything loaded. Something takes its work. | Run `fix`. |
| `degraded` | It still fires, but fidelity dropped by 0.15 or more. Something changes how the work is done. | Run `fix`. |
| `healthy` | None of the above. | Nothing. |

The thresholds are starting values; change them in the config. Exit codes, for scripts and CI:

| Code | `run`, `fix --verify` | `check` |
|---|---|---|
| `0` | Every skill healthy, or the fix verified | Lockfile is current |
| `1` | A skill is shadowed, degraded or dormant, or no fix verified | Lockfile is stale |
| `2` | Partial or inconclusive: budget hit, run errors, too few runs | |
| `3` | Setup error: Claude Code missing or too old, bad config, no cases, a broken grader | Same |

## Test cases

Cases live in `stackcheck/cases/<skill>/<case>/`, in the eval runner's own format, so you can write or edit them:

```
stackcheck/cases/commit-style/
  meta.json                    # written by init: the quoted rules and the skill's hash
  dark-mode/
    prompt.md                  # the user's request
    graders/
      req-1.md                 # one file per rule
      req-2.md
```

`prompt.md` is the user message, with optional settings in front matter:

```markdown
---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Need a commit message: I added a dark mode toggle to the settings screen, and it remembers the choice in local storage.
```

Write the request the way a real user would, without naming the skill. Keep `Skill` in `allowed_tools`, or no skill
can fire. Put any data the agent needs in the prompt itself.

Each grader is a Markdown file with front matter. Three types are supported:

```markdown
---
type: regex
pattern: '^(feat|fix|refactor|chore|docs)(\([^)]*\))?!?:'
flags: m
---
```

```markdown
---
type: llm
---

PASS if the reply lists every column of the CSV, each with a data type and one notable value.
FAIL if any column is missing, or a column has no type or no notable value.
```

```markdown
---
type: file_exists
path: 'docs/*.md'
---
```

`regex` checks the final reply, `llm` asks the judge model (default `haiku`) to apply your PASS/FAIL rule to it, and
`file_exists` looks for a file in the run's workspace. Prefer `regex`: free and exact. A `file_exists` case needs
`Write` in `allowed_tools`. Do not name a grader `fired-*.md`; stackcheck adds those itself to record which skills
fired. Hand-off cases in `stackcheck/handoffs/` use the same format, with one `order.md` grader.

## Configuration

Every option can be set in `stackcheck.config.json` in your project root. Flags win over the file.

```json
{
  "stack": "installed",
  "skillsDir": ".claude/skills",
  "model": "sonnet",
  "judgeModel": "haiku",
  "runs": 3,
  "casesPerSkill": 3,
  "concurrency": 4,
  "allowTools": ["Write", "Edit"],
  "maxCostUsd": 5,
  "instructions": "CLAUDE.md",
  "thresholds": { "dormantSolo": 0.5, "triggerDrop": 0.3, "fidelityDrop": 0.15, "rivalShare": 0.5 }
}
```

The values shown are the defaults, except `maxCostUsd` and `instructions`, which have none.

| Flag | Config key | Default | What it does |
|---|---|---|---|
| `--stack <kind>` | `stack` | `installed` | `installed`: plugins, personal and project skills. `workflow`: what `stackcheck/workflow.json` names. `folder`: only `skillsDir` |
| `--skills <dir>` | `skillsDir` | `.claude/skills` | The project skills folder. Setting it switches to the `folder` stack unless `stack` is set (a `--skills` flag always does) |
| `--skill <name...>` | | | Test only these skills; the rest stay loaded |
| `--plugin <name...>` | | all | `plugins`: only leave out these plugins. `workflow init`: add these plugins |
| `--model <model>` | `model` | `sonnet` | Model that runs the cases and writes cases and fixes |
| `--judge-model <model>` | `judgeModel` | `haiku` | Model for `llm` graders |
| `--runs <n>` | `runs` | `3` | Runs per case in each arm. Raise it for decisions that matter |
| `--max-cost-usd <usd>` | `maxCostUsd` | none | Spend limit. Required by `run`, `plugins`, `fix --verify` and `workflow test` |
| `--concurrency <n>` | `concurrency` | `4` | Runs in parallel, 1 to 8. They share one rate limit |
| `--allow-tools <tools...>` | `allowTools` | `Write Edit` | Tools the agent may use. `Bash` is never allowed unless you add it |
| `--instructions <file>` | `instructions` | none | Project instructions given to the agent in every arm |
| `--dry-run` | | | Show the plan and estimate; no model calls |
| `--cases-per-skill <n>` | `casesPerSkill` | `3` | `init`. Hand-off cases use the config value |
| `--mine` | | | `workflow test`: also run on your own setup |
| `--force` | | | `init`: regenerate cases. `workflow export --apply`: replace project skills that differ |
| `--verify`, `--apply` | | | `fix`; `--apply` also writes `workflow export` |

`thresholds` sets the verdict rules: `dormantSolo` is the minimum solo trigger rate, `triggerDrop` and `fidelityDrop`
are the drops that mark a skill shadowed or degraded, and `rivalShare` is the share of affected runs one skill must
fire in before it is named as the rival.

### Project instructions

By default the agent sees no `CLAUDE.md` during a run. Pass `--instructions CLAUDE.md` (or set `"instructions"`) to
add it to the agent's system prompt in every arm, worded the way Claude Code presents a `CLAUDE.md`. The lockfile
records its hash and `check` flags a change. The interactive menu offers this when it finds a `CLAUDE.md` and saves the
answer in `stackcheck.config.json`.

## Files stackcheck writes

| Path | What | Commit it? |
|---|---|---|
| `stackcheck/cases/` | Test cases | Yes |
| `stackcheck/workflow.json` | Your workflow: plugins, skills, steps, forks | Yes |
| `stackcheck/skills/` | The workflow's own skills (customized copies of plugin skills) | Yes |
| `stackcheck/handoffs/` | Hand-off test cases | Yes |
| `stackcheck.lock.json` | Last full run's verdicts, hashes and versions | Yes |
| `stackcheck.config.json` | Your settings (you create this) | Yes |
| `.stackcheck/` | Results, build copies, drafted fixes, the generated guide skill | No, add it to `.gitignore` |

Stackcheck writes nowhere else, except with `--apply` (to `fix` or `workflow export`).

## Troubleshooting

| Message | Fix |
|---|---|
| `Claude Code not found on PATH` | Install Claude Code and make sure `claude --version` works in the same terminal. |
| `Claude Code x.y.z is too old` | Run `claude update`. |
| `No skill in your setup has test cases yet` | Pick a few skills: `stackcheck init --skill <plugin>:<skill> ...` (`stackcheck scan` lists them). |
| `No cases for: <skill>` | Run `stackcheck init --skill <skill>`, or test the others with `--skill`. |
| `No skills found: no <dir>/*/SKILL.md under ...` | Run from your project root, or pass `--skills <dir>`. |
| `Fix these skill names first` | Two skills share a name, or a name is invalid. Rename one in its `SKILL.md`. |
| `stackcheck/workflow.json does not match what is installed` | A plugin or skill it names is missing here. Install it, or edit the workflow. |
| `--max-cost-usd is required` | Add `--max-cost-usd <usd>`, or set `maxCostUsd` in the config. |
| `claude plugin eval produced no usable result` | Check `claude plugin eval --help` works on your account. The message includes the runner's output. |
| A skill is `inconclusive` | The report lists run errors per skill. Usually the budget ran out or a case is broken. |
| A skill is `dormant` alone | The case prompts probably do not need the skill. Rewrite them, or improve its description. |

## Limits

- **Cost.** A whole setup costs about $0.07 per run. Runs add up: cases x runs per arm, plus solo arms, plus one arm
  per plugin for `plugins`. Use `--dry-run`, prefer `regex` graders, and test the skills you care about.
- **Small samples.** Nine runs cannot show small effects; one run moves a rate by 11 points. Raise `--runs` for
  decisions that matter.
- **Results age.** A verdict holds for one model, one Claude Code version and one set of plugin versions. The lockfile
  records them and `check` flags a change.
- **Clean room.** Your own skills are tested as plugin skills named `stack:<name>`. Plugins are copied in with their
  skills and hooks, but their MCP servers do not start, and no settings or `CLAUDE.md` load unless you pass
  `--instructions`. Claude Code's built-in skills are present in every arm.
- **No shell.** Test runs do not get `Bash` unless you allow it, so skills that need to run commands (tests,
  verification) cannot fully do their job in a test.
- **One session.** A skill that stops to ask the user something will not hand off inside a test run. Generated
  hand-off cases give the answers up front for that reason; read them.
- **Weak generated cases.** A case that does not need its skill makes the skill look dormant. Read the cases.
- **Untrusted skills.** The eval runner loads skills as you, and a skill body can run shell commands when loaded.
  `scan` flags those, and stackcheck never grants `Bash` by default. Test unknown skills in a container or CI runner.
- **Guard hooks.** A denied call still counts as the blocked skill firing, so its numbers under a hook are not a
  takeover.

`docs/harness-notes.md` records what was measured about the eval runner; `docs/plan.md` and `docs/v2-design.md` are
the designs.

## Experimental: Codex harness

`--harness codex` runs the same cases with OpenAI's Codex CLI instead of Claude Code, on a skills folder only. It has
been tested offline, never against a logged-in Codex. It needs Codex installed (`npm install -g @openai/codex`) and
logged in (`codex login`); Claude Code still writes cases, drafts fixes and judges `llm` graders.

Each run gets a fresh temporary workspace with the skills in `.agents/skills/` and any instructions in `AGENTS.md`. A
skill counts as fired when a shell command reads its `SKILL.md`, since Codex has no skill event. `--model` takes a
Codex model such as `gpt-5.5`. Costs are notional, at GPT-5 list prices. The guard-hook fix is not available. Codex
cannot switch off your personal skills (`~/.agents/skills`) or global `AGENTS.md`, so they load in every arm.

## Development

```
npm test        # tsc, then node --test; no model calls
```

`src/runner.ts` is the only module that spawns `claude`, and `src/codex.ts` the only one that spawns `codex`.
`src/stack.ts` reads the installed setup, `src/plugins.ts` measures plugin cost, `src/workflow.ts` holds the workflow
builder, and `src/tui.ts` is the menu; it calls the same command functions as the CLI. Tests replay recorded runner
output from `fixtures/results/` and use fake config folders.

This repo's own `stackcheck.config.json` points `skillsDir` at `fixtures/skills`, so running stackcheck here tests the
fixtures as a folder; add `--stack installed` to test your own setup with them.

MIT licence.
