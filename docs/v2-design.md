# Stackcheck v2: your real stack, plugin cost, workflows

## Why

v1 tests one skills folder. People actually run a whole stack: several plugins, some of them with hooks that add
instructions to every session, plus personal and project skills. The goal of v2 is to help one person (a team lead,
or someone setting up AI-assisted coding for the first time) build a tested set of skills for a role and share it
with a team. Claude Code already handles the sharing: a project's `.claude/settings.json` can list plugins and
marketplaces, and `.claude/skills` is checked in. Stackcheck does the part Claude Code does not: choose the skills,
prove they fire and do not fight, measure what each plugin costs, and notice when an update breaks the set.

## What gets built

1. **Discovery** (`stackcheck stack`, free). Installed plugins from `<claude dir>/plugins/installed_plugins.json`,
   enabled after user, project and local settings; each plugin's skills (default `skills/` plus manifest paths),
   commands, agents and hook events; personal skills (`<claude dir>/skills`) and project skills (`.claude/skills`).
   Plugin skills are named `<plugin>:<skill>`, as Claude Code lists them.
2. **Real-stack runs** (`--stack installed`). The test plugin copies each enabled plugin into `vendor/<name>` and
   every case lists them in its `plugins:` key, so their skills keep their names and their hooks fire.
3. **Plugin cost** (`stackcheck plugins`). The same cases with everything loaded, then once per plugin with that
   plugin left out. The difference is what the plugin costs (USD, turns, seconds per run) and what it does to the
   other skills (fire rate, requirements met).
4. **Workflows** (`stackcheck workflow`). A role's ordered steps (each a skill) and the plugins and skills that make
   up its stack, in `stackcheck/workflow.json`. Hand-off cases check that each step's skill fires before the next
   one (`tool_order`). `--mine` runs the same cases on your own installed stack too, so you see whether your
   personal plugins fight the team's. `export` writes the stack into the project for the team.

## Facts the design rests on (spike, Claude Code 2.1.337)

- `plugins:` entries must resolve inside the plugin under test ("containment root"). An absolute path to the
  plugin cache is refused, so plugins are copied in.
- The `plugins:` list is exact: a case that lists only `../../vendor/ponytail` does not load the test plugin's own
  skills. Every arm is one list.
- Copied plugins keep their names (`superpowers:brainstorming`) and their SessionStart hooks fire (ponytail,
  superpowers and security-guidance context appeared in the run).
- Cost: one 1-turn run with all 8 enabled plugins was $0.07 and 28 s; with ponytail alone, $0.04 and 7 s.

## Calls made without asking (side project, "just finish it")

- Arms are one eval call each against one build folder; the plugins are copied once per command.
- A plugin skill's solo arm is its own plugin, hooks included, since that is how its author ships it.
- `fix` does not edit plugin skills (a plugin update would overwrite the edit). The guard-hook fix still works,
  and the workflow builder can copy a plugin skill into `.claude/skills` to change it.
- Hand-off tests are single-session: a skill that stops to ask the user a question will not hand off inside one run.
