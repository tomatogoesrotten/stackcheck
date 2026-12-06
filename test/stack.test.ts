import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discover, formatStack, inspect, readPlugin, stackSkills } from '../src/stack.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-stack-'));
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const skill = (dir: string, name: string, desc = `does ${name}`) => write(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\nbody\n`);

/** A fake Claude config folder with two plugins and a personal skill, and a project with one skill. */
function world() {
  const home = tmp(), cwd = tmp();
  const alpha = path.join(home, 'plugins', 'cache', 'mk', 'alpha', '1.0.0');
  write(path.join(alpha, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'alpha', hooks: { SessionStart: [{ hooks: [] }], Stop: [] } }));
  skill(path.join(alpha, 'skills'), 'plan');
  skill(path.join(alpha, 'skills'), 'review');
  write(path.join(alpha, 'commands', 'go.md'), '---\ndescription: go\n---\n');
  write(path.join(alpha, 'agents', 'helper.md'), '---\nname: helper\n---\n');
  const beta = path.join(home, 'plugins', 'cache', 'mk', 'beta', '2.0.0');
  write(path.join(beta, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'beta', skills: ['./extra/one'] }));
  skill(path.join(beta, 'extra'), 'one');
  write(path.join(beta, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [] }] } }));
  const other = path.join(home, 'plugins', 'cache', 'mk', 'other', '1.0.0');
  skill(path.join(other, 'skills'), 'x');
  write(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'alpha@mk': [{ scope: 'user', installPath: alpha, version: '1.0.0' }],
    'beta@mk': [{ scope: 'user', installPath: beta, version: '2.0.0' }],
    'other@mk': [{ scope: 'project', projectPath: path.join(cwd, 'elsewhere'), installPath: other, version: '1.0.0' }],
    'gone@mk': [{ scope: 'user', installPath: path.join(home, 'missing'), version: '1' }],
    'v1@mk': { scope: 'user', installPath: path.join(home, 'missing') }, 'null@mk': [null],
  } }));
  write(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'alpha@mk': true, 'beta@mk': true } }));
  write(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'beta@mk': false } }));
  skill(path.join(home, 'skills'), 'mine');
  skill(path.join(cwd, '.claude', 'skills'), 'ours');
  return { home, cwd, alpha };
}

test('readPlugin: skills, commands, agents, hook events', () => {
  const { alpha } = world();
  const p = readPlugin(alpha, 'alpha@mk', '1.0.0', true);
  assert.deepEqual(p.skills.map((s) => s.name), ['alpha:plan', 'alpha:review']);
  assert.equal(p.skills[0]!.plugin, 'alpha');
  assert.deepEqual([p.commands, p.agents, p.hooks], [['go'], ['helper'], ['SessionStart']]);
  assert.equal(p.marketplace, 'mk');
});

test('discover: enabled after local settings, other projects and missing folders left out', () => {
  const { home, cwd } = world();
  const i = discover(cwd, home);
  assert.deepEqual(i.plugins.map((p) => [p.id, p.enabled]), [['alpha@mk', true], ['beta@mk', false]]);
  assert.deepEqual(i.plugins[1]!.skills.map((s) => s.name), ['beta:one'], 'manifest skill path that is itself a skill');
  assert.deepEqual(i.plugins[1]!.hooks, ['PreToolUse']);
  assert.deepEqual(stackSkills(i).map((s) => s.name), ['ours', 'mine', 'alpha:plan', 'alpha:review']);
});

test('formatStack names the plugins that add instructions and the listing size', () => {
  const { home, cwd } = world();
  const { installed, sr } = inspect(cwd, home);
  const out = formatStack(installed, sr);
  assert.match(out, /alpha@mk 1\.0\.0 {2}2 skills, 1 command, 1 agent, hooks: SessionStart {2}\[adds instructions\]/);
  assert.match(out, /off: beta/);
  assert.match(out, /Personal skills .*: mine/);
  assert.match(out, /Plugins with hooks that can add instructions .*: alpha\./);
  assert.match(out, /Skill listing: 4 skills/);
});

test('a plugin skill name is not held to the folder-name rule', () => {
  const { home, cwd } = world();
  assert.ok(!inspect(cwd, home).sr!.findings.some((f) => f.kind === 'invalid-name'));
});

test('a personal skill wins over a project skill of the same name', () => {
  const { home, cwd } = world();
  skill(path.join(cwd, '.claude', 'skills'), 'mine', 'project copy');
  const names = stackSkills(discover(cwd, home)).filter((s) => s.name === 'mine');
  assert.equal(names.length, 1);
  assert.equal(names[0]!.description, 'does mine');
});
