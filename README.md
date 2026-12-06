# stackcheck

Integration tests for Claude Code skill stacks, and a builder for a team's set of skills. Stackcheck:

- **shows your real setup**: every plugin, its skills and hooks, your personal and project skills (`stackcheck stack`)
- **tests that skills fire and do not fight**, with your plugins and their hooks loaded, and names the skill or plugin
  that takes another's work (`stackcheck run`), then drafts and verifies a fix (`stackcheck fix`)
- **measures what each plugin costs** per run and what it does to your other skills (`stackcheck plugins`)
- **builds a workflow for a role**: pick the plugins, skills and steps, customize a skill, test that each step hands
  off to the next, and export it into the project so the whole team gets the same tested setup (`stackcheck workflow`)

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
requirements. With `gitmoji-commits` installed next to it, it fired in only 5 of 9 runs, and only a third of its
requirements were met. The task still "passed" every time: the agent wrote a commit message, just in the other skill's
format. Nothing in a normal session tells you this is happening.

**Contents:** [How it works](#how-it-works) · [Install](#install) · [Interactive mode](#interactive-mode) ·
[Walkthrough](#walkthrough-test-your-own-skills) · [Team workflow](#build-a-team-workflow) ·
[Reading the results](#reading-the-results) ·
[Test cases](#test-cases) · [Configuration](#configuration) · [Files](#files-stackcheck-writes) ·
[Troubleshooting](#troubleshooting) · [Limits](#limits)

## How it works

1. Each skill gets a few **test cases**: a realistic user request that should make that skill fire, plus **graders**
   that check the reply against requirements quoted from the skill's own `SKILL.md`.
2. **Stack arm.** Stackcheck runs every case with all your skills loaded, through Claude Code's headless eval runner
   (`claude plugin eval`). This is what your users get.
3. **Solo arm.** For each skill that did not score perfectly, it runs that skill's cases again with only that skill
   loaded. This is what the skill can do on its own.
4. It compares the two arms per skill and gives each a **verdict**: `healthy`, `shadowed`, `degraded`, `dormant` or
   `inconclusive`, plus the **rival** skill that took its work.
5. For a skill that lost, `fix` drafts a fix (a rewritten description, or a hook that blocks the rival), re-runs the
   cases to prove it works, and can apply it.

## Install

You need:

- **Node.js 20 or later.** Check with `node --version`.
- **Claude Code 2.1.269 or later, logged in.** Check with `claude --version`; upgrade with `claude update`. Stackcheck
  uses your normal Claude Code login, so runs count against your plan's usage (or your API bill if you use a key).

Then pick one:

```
# Run straight from GitHub, nothing to install
npx github:tomatogoesrotten/stackcheck --help

# Or clone it and put a `stackcheck` command on your PATH
git clone https://github.com/tomatogoesrotten/stackcheck
cd stackcheck
npm install        # installs dependencies and builds dist/
npm link           # makes `stackcheck` available in every folder
```

Without `npm link`, run it as `node /path/to/stackcheck/dist/src/cli.js` instead of `stackcheck`.

Always run stackcheck from your **project root**, the folder that contains `.claude/skills/`. Everything it writes
goes into that folder.

## Interactive mode

Run `stackcheck tui` (or just `stackcheck`) in a terminal and you get a menu:

```
┌  stackcheck 0.1.0
│
●  45 skills in your Claude Code setup (8 plugins, 1 personal and project skills), model sonnet, no run yet
│
◆  What do you want to do?
│  ○ Show my Claude Code setup
│  ○ Scan skills
│  ○ Write test cases
│  ● Run tests
│  ○ Open last report
│  ○ Fix a skill
│  ○ Measure plugin cost
│  ○ Check lockfile
│  ○ Build a workflow
│  ○ Quit
└
```

Use the arrow keys to move, Enter to choose, and Space to tick items in a list. Esc goes back to the menu, or quits
from the menu itself. The menu starts on the
step it thinks you need next. Before anything that calls a model it shows the plan and the cost estimate, asks for a
spend limit, and asks you to confirm. While a run is going it shows which arm is running and the elapsed time. When the
run finishes it shows the results table and offers to open the HTML report in your browser.

Every menu item is also a plain command (below), which is what you use in scripts and CI. Without a terminal (piped
output, CI), `stackcheck` with no command prints the help instead.

## Walkthrough: test your own skills

By default stackcheck tests **your whole setup**: every enabled plugin (copied into the test, hooks included), your
personal skills and the project's `.claude/skills`. Plugin skills are named the way Claude Code lists them,
`<plugin>:<skill>`, for example `superpowers:test-driven-development`. A setup has dozens of skills, so you pick the
ones to test: `init` needs `--skill`, and `run` tests the skills that have cases.

To test one skills folder on its own instead (no plugins), add `--skills <dir>` to every command, or set `skillsDir`
once in [stackcheck.config.json](#configuration). That is the `folder` stack.

### 0. See your whole setup (free)

```
stackcheck stack
```

This reads what Claude Code loads for the current project, without calling a model:

- every installed plugin, whether it is on (user settings, then `.claude/settings.json`, then
  `.claude/settings.local.json`), and its skills, commands, agents and hook events
- your personal skills (`~/.claude/skills`, or `$CLAUDE_CONFIG_DIR/skills`) and the project's `.claude/skills`
- the plugins whose hooks add instructions at session start or on every prompt. Those instructions reach every skill,
  so they are the usual cause of a skill being ignored or followed only halfway.
- the size of the combined skill listing. Over the budget, Claude Code shortens descriptions and skills get missed.
- the plugin skills whose descriptions overlap most

### 1. Scan (free)

```
stackcheck scan
```

This reads every `SKILL.md` without calling a model. It lists your skills and prints:

- **Findings**: names that clash or are invalid, `SKILL.md` files that do not parse, descriptions too long for Claude
  Code's skill listing, manual-only skills (`disable-model-invocation: true`, not tested), skills whose body runs a
  shell command when loaded, and the total listing size against Claude Code's budget.
- **Likely rivals**: pairs of skills whose descriptions overlap. These are the pairs most likely to steal from each
  other. The score is a word-overlap measure from 0 to 1; it is a hint, not a verdict.

Fix any name clash before going on; `init` and `run` refuse to start while one exists.

### 2. Write test cases (one model call per skill)

```
stackcheck init --skill superpowers:test-driven-development archify   # your setup: pick skills
stackcheck init --skills .claude/skills                               # a folder: every skill without cases
```

For each skill without cases, Claude reads its `SKILL.md` and writes 3 test cases to `stackcheck/cases/<skill>/`
(`stackcheck/cases/<plugin>__<skill>/` for a plugin skill).
Skills marked `disable-model-invocation: true` are skipped, because the model can never fire them on its own.

**Read the cases before you trust a verdict.** A case whose request does not really need the skill makes that skill
look `dormant`. Edit the prompts and graders by hand as much as you like; see [Test cases](#test-cases) for the
format. `init` never overwrites existing cases unless you pass `--force`. Use `--cases-per-skill <n>` for more or fewer.

### 3. Check the plan (free)

```
stackcheck run --dry-run
```

This prints the cases per skill, the number of runs in each arm, and an upper estimate of the cost and time. The
estimate assumes every skill needs a solo arm; most runs cost less.

### 4. Run the tests

```
stackcheck run --max-cost-usd 5
```

`--max-cost-usd` is required. It is a hard limit: once the runs reach it, stackcheck stops, reports what it has, and
marks the result as partial. On a subscription plan the dollar figure is notional and measures quota used. A run of
3 skills takes about 90 seconds and about $1.30 on Sonnet. With a whole setup loaded each run costs more: in our test
setup (8 plugins, 4 of them with session hooks) a run was about $0.07 and 40 seconds, against $0.03 and 6 seconds
for the skill alone. `--dry-run` uses those figures.

For a plugin skill, the solo arm loads only its own plugin, hooks included, because that is how its author ships it.
A skill that wins alone but loses in the stack is losing to another plugin's skill or to another plugin's hooks.

When it finishes, stackcheck prints the results table and writes:

- `.stackcheck/results/<time>/report.html`: open this in a browser. It has the verdict table, one section per skill
  with a sample reply, and a table of every case.
- `.stackcheck/results/<time>/report.md`: the same report as Markdown.
- `stackcheck.lock.json`: the verdicts, plus a hash of each skill and the Claude Code version they were measured on.

To test only some skills, add `--skill <name> <name>`. The other skills are still loaded in the stack arm, so you
still see interference from them. A partial run like this does not update the lockfile. On your whole setup the
lockfile also records each plugin's version, and `stackcheck check` reports a plugin update as a reason to re-run.

See [Reading the results](#reading-the-results) for what the numbers mean.

### 4b. What each plugin costs (your whole setup)

```
stackcheck plugins --skill commit-style --max-cost-usd 5
stackcheck plugins --plugin superpowers caveman --max-cost-usd 3   # only leave out these two
```

This runs the chosen skills' cases once with every enabled plugin loaded, then once per plugin with that plugin left
out. The difference is what the plugin adds to each run (cost, seconds, agent turns) and what it does to the other
skills (how often they fire, how many of their requirements are met). A real run on this repo's `commit-style` cases,
one run per case:

```
PLUGIN             SKILLS  HOOKS                                        COST/RUN  TIME/RUN  TURNS  FIRE   FIDELITY  VERDICT
(all loaded)                                                            $0.067    38 s      5.0    1.00   0.50
caveman            22      SessionStart,SubagentStart,UserPromptSubmit  +$0.009   +12 s     +0.0   +0.00  +0.00     inconclusive
ponytail           6       SessionStart,SubagentStart,UserPromptSubmit  +$0.013   +2 s      +0.0   +0.00  +0.00     inconclusive
superpowers        15      SessionStart                                 +$0.012   +0 s      +1.3   +0.67  +0.33     inconclusive
...
```

Read a plugin row as "with this plugin, each run costs this much more, and the tested skills fire this much more
often". Verdicts:

| Verdict | Meaning |
|---|---|
| `helps` | The other skills fire or follow their instructions more often with it loaded |
| `hurts` | They do better without it: a hook or a rival skill is getting in the way |
| `overhead` | It adds at least 10% to the cost per run and changes nothing measurable (time drifts too much between arms to judge on) |
| `neutral` | No measurable effect either way |
| `own-skills-only` | Only its own skills were tested, so there is nothing to compare |
| `inconclusive` | Fewer than 6 clean runs in an arm, or a case's grader broke; the cost columns still apply |
| `not-run`, `cut-short` | The budget ran out (or the arm failed) before or during its arm |

Exit codes: 0 every chosen plugin was judged, 1 a plugin `hurts`, 2 partial or something could not be judged, 3 a
grader broke or setup failed. A plugin whose own skills are all you tested is left out of the all-plugins arm too, so
you never pay for runs nothing is compared against.

That example had 3 runs per arm, too few for a verdict, but the columns already say something: caveman and ponytail
each add about a cent per run, and without superpowers `commit-style` fired in 1 of 3 runs instead of 3 of 3. With
`--runs 2` on 3 cases you get the 6 runs a verdict needs. The run costs one arm per plugin, so `--dry-run` first. Results go to `.stackcheck/results/<time>/plugins.md`
and `plugins.json`.

### 5. Fix a skill that lost

```
stackcheck fix commit-style                  # draft fixes only (one model call)
stackcheck fix commit-style --verify --max-cost-usd 3
stackcheck fix commit-style --apply          # apply the fix that verified
```

`fix` works on a skill that the last run marked `shadowed` or `degraded` with a named rival. It drafts two fixes into
`.stackcheck/fixes/<skill>/`:

1. **Description rewrite.** New `description` text for both the skill and its rival, so each says clearly when to use
   it and when not to. `--verify` re-runs both skills' cases with the patched copies. It passes only if the skill
   becomes `healthy` **and** the rival keeps its own trigger rate.
2. **Guard hook.** A `PreToolUse` hook that blocks the rival skill and points the model to the right one instead.
   `--verify` re-runs the skill's cases with the hook installed. This makes the rival manual-only, so it is the
   stronger option.

`--verify` tries them in that order and stops at the first one that works. It prints a before-and-after table.
Everything happens on copies in `.stackcheck/build/`.

Your installed skills and settings change **only** with `--apply`. It writes the verified fix: the new descriptions
into the two `SKILL.md` files, or the hook into `.claude/settings.json` and `.claude/hooks/`. `fix --verify --apply`
does both steps at once. It applies nothing if no fix verified. A third option, removing the rival skill, is listed
but not tested.

When the skill or its rival ships in a plugin, the description rewrite is drafted but not tested or applied: the next
plugin update would overwrite the edit. The guard hook still works, because it lives in your project.

After applying a fix, run `stackcheck run` again to confirm and to refresh the lockfile.

### 6. Keep the results honest (free)

```
stackcheck check
```

Commit `stackcheck.lock.json` and your `stackcheck/cases/` folder. `check` compares the lockfile with the skills on
disk and the installed Claude Code. It exits `1` and lists the reasons when a skill was added, removed or edited,
Claude Code was upgraded, or the instructions file changed. Any of those can change the verdicts, so re-run
`stackcheck run` when that happens.

`check` makes no model calls, so it is cheap to run in CI. It still needs Claude Code installed, to read its version.
It checks the stack the lockfile was written for. A lockfile from your whole setup (`installed`) lists your own
plugins and personal skills, so it only matches your machine; for CI, test a skills folder or a workflow.

## Build a team workflow

A workflow is a role's stack and its steps: which plugins and skills the team uses, and in what order the skills
should run. Someone sets it up once, tests it, and exports it into the project; everyone who opens the project gets the
same tested setup. Newcomers do not need to know which of hundreds of skills to install.

The easiest way is the interactive menu: `stackcheck`, then **Build a workflow**. It walks through the same steps as
the commands below.

### 1. Pick the steps

```
stackcheck workflow init --name swe --description "Software engineer: test-first changes, verified before review"   --step superpowers:test-driven-development superpowers:verification-before-completion superpowers:requesting-code-review
```

This writes `stackcheck/workflow.json`. The plugins default to the ones that own a step; add others (say a style
plugin every step should follow) with `--plugin <id...>`, and your own skills with `--skill <name...>`. `stackcheck
workflow` shows it and checks that everything it names is installed.

Stackcheck also writes a **guide skill**, `<name>-workflow`, from the steps: it tells the agent to load each step's
skill in order. It is tested with the workflow and exported with it.

### 2. Customize a skill (optional)

```
stackcheck workflow fork superpowers:verification-before-completion --as verify-first
```

A plugin skill cannot be edited in place: the next plugin update would undo it. `fork` copies it into
`stackcheck/skills/verify-first/` for you to change, and the workflow uses the copy from then on. Without `--as` the
copy is named `<workflow>-<skill>`; it cannot keep the original's short name, because the hook that blocks the
original would block it too. In tests, and in the
project after export, a guard hook blocks the original so the agent loads your copy instead.

### 3. Test the hand-offs

```
stackcheck workflow test --mine --max-cost-usd 3
```

For each pair of neighbouring steps, Claude writes hand-off cases (one model call per pair, into
`stackcheck/handoffs/`): requests that need the first step's job and then the second's, in one session. Each case
checks that the first skill was loaded before the second. `--mine` runs the same cases again on your own setup with the
workflow on top, which shows whether your personal plugins get in the way. A real run:

```
HAND-OFF                                             FIRST  SECOND  IN ORDER  VERDICT            ON YOUR SETUP
superpowers:test-driven-development -> verify-first  1.00   0.00    0.00      stops-after-first  0.00 neither
verify-first -> superpowers:requesting-code-review   0.00   0.00    0.00      neither            0.00 neither

On your setup these do worse, so your own plugins or skills get in the way (`stackcheck plugins` shows which):
  superpowers:test-driven-development -> verify-first (first 1.00 -> 0.00)
```

The guide skill and test-driven development fired in every run, but the verification step never followed: in a test
run the agent has no shell, so there was nothing to verify. On a full personal setup (eight plugins; caveman,
ponytail and security-guidance add their own instructions at session start) test-driven development stopped firing
altogether.

| Verdict | Meaning |
|---|---|
| `hands-off` | The second skill followed the first in at least half the runs |
| `stops-after-first` | The first skill runs; the second rarely follows |
| `skips-first` | The agent goes straight to the second skill |
| `neither` | Neither skill fires |
| `out-of-order` | Both fire, but not first-then-second |
| `inconclusive` | Fewer than 3 clean runs |

To test whether the step skills fight each other, test the workflow's stack like any other:
`stackcheck init --stack workflow --skill <step>...`, then `stackcheck run --stack workflow`. `stackcheck plugins
--stack workflow` measures the workflow's plugins.

### 4. Export it for the team

```
stackcheck workflow export            # show what would change
stackcheck workflow export --apply    # write it
```

Export writes into the project:

- `.claude/settings.json`: `enabledPlugins` for the workflow's plugins, and `extraKnownMarketplaces` for any that
  come from a marketplace other than the official one. Your other settings are kept.
- `.claude/skills/`: the guide skill, your forks, and any personal skills the workflow uses.
- `.claude/hooks/guard.mjs` and `guard.json`, when a fork replaces a plugin skill. Pins it wrote for forks you have
  since dropped are removed; pins from `fix --apply` stay.

If a project skill of the same name already exists with different content (say a teammate edited the exported copy),
export lists it as `REPLACE` and `--apply` stops; compare the two, then add `--force` to replace it.

Commit `.claude/` and `stackcheck/`. When teammates open the project and trust it, Claude Code asks them to install the
listed plugins. A lockfile from `stackcheck run --stack workflow` describes only the team's stack, so
`stackcheck check` matches on any machine (or CI runner) that has the team's plugins installed.

## Reading the results

| Column | Meaning |
|---|---|
| `SOLO` | Trigger rate in the solo arm: the share of runs in which the skill fired when it was the only skill loaded. `-` means the solo arm was skipped because the skill scored perfectly in the stack. |
| `STACK` | Trigger rate in the stack arm, with all skills loaded. |
| `FIDELITY` | Share of the skill's requirement graders that passed, solo `->` stack. Only one number means only one arm ran. |
| `VERDICT` | See below. |
| `RIVAL` | For a shadowed skill, the skill that fired most often instead of it. For a degraded skill, the skill that fired most often alongside it. Blank when no single skill stands out. |

Verdicts, first match wins:

| Verdict | Means | What to do |
|---|---|---|
| `inconclusive` | Runs errored, or an arm had fewer than 6 clean runs. | Look at the errors in the report, raise the budget, or raise `--runs`. |
| `dormant` | The skill fired in fewer than half of its runs even when alone. | The problem is the skill or its cases, not the stack. Check its description and its test prompts. |
| `shadowed` | The trigger rate dropped by 0.3 or more in the stack. Another skill takes its work. | Run `fix`. |
| `degraded` | It still fires, but fidelity dropped by 0.15 or more. Another skill changes how the work is done. | Run `fix`. |
| `healthy` | None of the above. | Nothing. |

A skill that scores 1.0 on both trigger rate and fidelity in the stack skips its solo arm, which saves money. The
thresholds are starting values, not calibrated ones; you can change them in the config file.

Exit codes, for scripts and CI:

| Code | `run`, `fix --verify` | `check` |
|---|---|---|
| `0` | Every skill healthy, or the fix verified | Lockfile is current |
| `1` | A skill is shadowed, degraded or dormant, or no fix verified | Lockfile is stale |
| `2` | Partial or inconclusive: budget hit, run errors, too few runs | |
| `3` | Setup error: Claude Code missing or too old, bad config, no cases, a broken grader | Same |

## Test cases

Cases live in `stackcheck/cases/<skill>/<case>/`, in the eval runner's own format, so you can write or edit them by
hand:

```
stackcheck/cases/commit-style/
  meta.json                    # written by init: the quoted requirements and the skill's hash
  dark-mode/
    prompt.md                  # the user's request
    graders/
      req-1.md                 # one file per requirement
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

Write the request the way a real user would, without naming the skill. Keep `Skill` in `allowed_tools`, or the agent
cannot fire any skill. Put any data the agent needs (a CSV, a code snippet) in the prompt itself.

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

`regex` checks the agent's final reply, `llm` asks the judge model (default `haiku`) to apply your PASS/FAIL rule to
the final reply, and `file_exists` checks the run's workspace for a file matching the glob. Prefer `regex`: it is free
and exact. Each `llm` grader adds judge calls to every run. A `file_exists` case needs `Write` in `allowed_tools`.

Do not name a grader `fired-*.md`. Stackcheck adds `fired-<skill>` graders to every case itself, to record which
skills fired.

## Configuration

Every option can be set in `stackcheck.config.json` in your project root. Command-line flags win over the file.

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
| `--stack <kind>` | `stack` | `installed` | `installed`: plugins, personal and project skills. `workflow`: the plugins and skills in `stackcheck/workflow.json`. `folder`: only `skillsDir` |
| `--skills <dir>` | `skillsDir` | `.claude/skills` | The project skills folder. Setting it (flag or file) switches to the `folder` stack unless `stack` is set |
| `--skill <name...>` | | all | Test only these skills; the rest stay loaded |
| `--model <model>` | `model` | `sonnet` | Model that runs the cases and writes cases and fixes |
| `--judge-model <model>` | `judgeModel` | `haiku` | Model that applies `llm` graders |
| `--runs <n>` | `runs` | `3` | Runs per case in each arm. Raise it for decisions that matter |
| `--max-cost-usd <usd>` | `maxCostUsd` | none | Spend limit. Required by `run` and `fix --verify` |
| `--concurrency <n>` | `concurrency` | `4` | Runs in parallel, 1 to 8. They share one rate limit |
| `--allow-tools <tools...>` | `allowTools` | `Write Edit` | Tools the agent may use. `Bash` is never allowed unless you add it |
| `--instructions <file>` | `instructions` | none | Project instructions given to the agent in both arms |
| `--dry-run` | | | Show the plan and estimate; no model calls |
| `--cases-per-skill <n>` | `casesPerSkill` | `3` | `init` only |
| `--force` | | | `init` only: regenerate existing cases |
| `--verify`, `--apply` | | | `fix` only; see [step 5](#5-fix-a-skill-that-lost) |

`thresholds` sets the verdict rules: `dormantSolo` is the minimum solo trigger rate, `triggerDrop` and
`fidelityDrop` are the drops that mark a skill shadowed or degraded, and `rivalShare` is the share of the affected
runs one skill must fire in before it is named as the rival.

### Project instructions

By default the agent sees no `CLAUDE.md` during a run. To test your skills together with your project instructions,
pass `--instructions CLAUDE.md` (or set `"instructions"` in the config). The file's text is added to the agent's
system prompt in both arms, worded the way Claude Code presents a `CLAUDE.md`. The lockfile records the file's hash,
and `check` flags a change. In interactive mode, stackcheck asks whether to include `CLAUDE.md` when it finds one,
and saves a yes in `stackcheck.config.json` so later `check` and `fix` runs use it too.

## Files stackcheck writes

| Path | What | Commit it? |
|---|---|---|
| `stackcheck/cases/` | Test cases | Yes |
| `stackcheck.lock.json` | Last full run's verdicts, skill hashes and Claude Code version | Yes |
| `stackcheck.config.json` | Your settings (you create this) | Yes |
| `.stackcheck/results/<time>/` | Reports and raw run output | No, add `.stackcheck/` to `.gitignore` |
| `.stackcheck/build/` | Temporary copies of your skills for each arm | No |
| `.stackcheck/fixes/<skill>/` | Drafted fixes | No |
| `stackcheck/workflow.json` | Your workflow: plugins, skills, steps | Yes |
| `stackcheck/skills/` | The workflow's own skills (customized copies of plugin skills) | Yes |
| `stackcheck/handoffs/` | Hand-off test cases | Yes |
| `.stackcheck/workflow/` | The generated guide skill | No |

Stackcheck writes nowhere else, except when you pass `--apply` (to `fix` or `workflow export`).

## Troubleshooting

| Message | Fix |
|---|---|
| `Claude Code not found on PATH` | Install Claude Code and make sure `claude --version` works in the same terminal. |
| `Claude Code x.y.z is too old` | Run `claude update`. |
| `No skills found: no <dir>/*/SKILL.md under ...` | Run from your project root, or pass `--skills <dir>`. |
| `Fix these skill names first` | Two skills share a name, or a name is invalid. Rename one in its `SKILL.md`. |
| `No cases for: <skill>` | Run `stackcheck init --skill <skill>`, or test the others with `--skill`. |
| `No skill in your setup has test cases yet` | Pick a few skills: `stackcheck init --skill <plugin>:<skill> ...` (`stackcheck scan` lists them). |
| `stackcheck/workflow.json does not match what is installed` | A plugin or skill it names is missing here. Install it, or edit the workflow. |
| `--max-cost-usd is required` | Add `--max-cost-usd <usd>`, or set `maxCostUsd` in the config. |
| `claude plugin eval produced no usable result` | Run `claude plugin eval --help` to check the runner works on your account. The message includes the runner's own output. |
| A skill is `inconclusive` | Open the report: it lists run errors per skill. Usually the budget ran out (raise `--max-cost-usd`) or a case is broken. |
| A skill is `dormant` alone | The case prompts probably do not need the skill. Rewrite them, or improve the skill's description. |

## Limits

- **Cost.** Runs = cases x runs for the stack arm, and up to the same again for the solo arm. Each `llm` grader adds
  three judge calls per run. Use `--dry-run`, prefer `regex` graders, and iterate on a cheaper model.
- **Small samples.** Nine runs per arm cannot show small effects; one run moves a rate by 11 points. Raise `--runs`
  for decisions that matter.
- **Results age.** A verdict holds for one model and one Claude Code version. The lockfile records both, and `check`
  flags a change.
- **Clean room.** Your own skills are tested as plugin skills named `stack:<name>`. Plugins are copied in with their
  skills and hooks, but their MCP servers do not start, and no settings or `CLAUDE.md` load unless you pass
  `--instructions`. Claude Code's built-in skills are present in both arms.
- **Hand-offs are one session.** A skill that stops to ask the user something will not hand off inside a test run.
  Generated hand-off cases give the answers up front for that reason; read them.
- **Listing budget.** Claude Code drops descriptions from an over-budget listing, least-used first, and a fresh
  sandbox has no usage history. Treat results for very large stacks as indicative.
- **Weak generated cases.** A case that does not need the skill makes its owner look dormant. Read the cases.
- **Untrusted skills.** The eval runner loads skills as you, and a skill body can run shell commands when loaded.
  `scan` flags `` !`command` `` bodies, and stackcheck never grants `Bash` by default. Test unknown skills in a
  container or CI runner.
- **Guard hooks.** A denied call still counts as the rival firing, so rival numbers under a hook are not a takeover.

See `docs/harness-notes.md` for what was measured about the eval runner, and `docs/plan.md` for the design.

## Experimental: Codex harness

`--harness codex` runs the same cases with OpenAI's Codex CLI instead of Claude Code. It has been tested offline only,
never against a logged-in Codex. It needs Codex installed (`npm install -g @openai/codex`) and logged in
(`codex login`); Claude Code is still used to write cases, draft fixes and judge `llm` graders.

Each run gets a fresh temporary workspace with the skills in `.agents/skills/` and any instructions in `AGENTS.md`.
A skill counts as fired when a shell command reads its `SKILL.md`, since Codex has no skill event. `--model` takes a
Codex model such as `gpt-5.5`; a Claude alias leaves Codex on its default. Costs are notional, at GPT-5 list prices.
The guard-hook fix is not available. Codex cannot switch off your personal skills (`~/.agents/skills`) or global
`AGENTS.md`, so they load in both arms. On Windows it relies on Codex's unelevated sandbox; a run whose shell commands
were declined counts as an error and is printed as `codex run error: ...`.

## Development

```
npm test        # tsc, then node --test; no model calls
```

`src/runner.ts` is the only module that spawns `claude`, and `src/codex.ts` the only one that spawns `codex`.
`src/tui.ts` is the interactive menu; it calls the same command functions as the CLI. Tests replay recorded runner
output from `fixtures/results/` and use a fake `codex`.

To try stackcheck on this repo's own fixtures, run it from the repo root: `stackcheck.config.json` points `skillsDir`
at `fixtures/skills`, and the cases are already written.

MIT licence.
