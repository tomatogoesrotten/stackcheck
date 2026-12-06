import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatScan, hashSkill, jaccard, parseSkillMd, scan } from '../src/scan.js';
import { SetupError } from '../src/types.js';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'sc-scan-')); }
function mk(root: string, dir: string, text: string): void {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, dir, 'SKILL.md'), text);
}
const fm = (name: string, extra = '', body = 'body') => `---\nname: ${name}\ndescription: does ${name}\n${extra}---\n${body}\n`;
const kinds = (root: string) => scan(root).findings.map(f => f.kind);

test('fixtures: 3 skills, commit pair ranks first', () => {
  const r = scan('fixtures/skills');
  assert.equal(r.skills.length, 3);
  assert.deepEqual([r.rivals[0].a, r.rivals[0].b], ['commit-style', 'gitmoji-commits']);
  assert.match(formatScan(r), /commit-style \/ gitmoji-commits\s+\d\.\d\d/);
});

test('parseSkillMd', () => {
  assert.equal(parseSkillMd('---\nname: x\n---\nhi').parsed, true);
  assert.equal(parseSkillMd('no frontmatter').parsed, false);
  assert.equal(parseSkillMd('---\nname: [oops\n---\nhi').parsed, false);
});

test('jaccard', () => {
  assert.equal(jaccard('write commit messages', 'write commit messages'), 1);
  assert.equal(jaccard('alpha beta', 'gamma delta'), 0);
});

test('hash stable, changes on one-byte edit, same on copy', () => {
  const a = tmp(); mk(a, 's', fm('s'));
  fs.mkdirSync(path.join(a, 's', 'sub')); fs.writeFileSync(path.join(a, 's', 'sub', 'x.txt'), 'x');
  const b = tmp(); fs.cpSync(a, b, { recursive: true });
  const h = hashSkill(path.join(a, 's'));
  assert.match(h, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashSkill(path.join(b, 's')), h);
  fs.appendFileSync(path.join(b, 's', 'sub', 'x.txt'), 'y');
  assert.notEqual(hashSkill(path.join(b, 's')), h);
});

test('scan throws SetupError on empty folder', () => {
  assert.throws(() => scan(tmp()), SetupError);
});

test('findings', () => {
  const r = tmp();
  mk(r, 'a', fm('dup'));
  mk(r, 'b', fm('dup'));
  mk(r, 'long', `---\nname: long\ndescription: ${'x'.repeat(1600)}\n---\nb\n`);
  mk(r, 'man', fm('man', 'disable-model-invocation: true\n'));
  mk(r, 'bad', 'no frontmatter');
  mk(r, 'Upper', fm('Upper_Name'));
  mk(r, 'sh', fm('sh', '', 'run !`ls` now'));
  const k = kinds(r);
  for (const kind of ['duplicate-name', 'long-description', 'listing-size', 'manual-only', 'unparsed', 'invalid-name', 'shell-injection'])
    assert.ok(k.includes(kind as never), kind);
  assert.equal(scan(r).skills.find(s => s.name === 'man')?.manualOnly, true);
});

test('clean folder has only listing-size', () => {
  const r = tmp(); mk(r, 'a', fm('a'));
  assert.deepEqual(kinds(r), ['listing-size']);
});
