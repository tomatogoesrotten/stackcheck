import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/cli.js';
import { DEFAULT_CONFIG } from '../src/types.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cli-'));

test('defaults when no file and no flags', () => {
  assert.deepEqual(loadConfig(tmp(), {}), DEFAULT_CONFIG);
});

test('default < file < flag, thresholds merged by key', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'stackcheck.config.json'),
    JSON.stringify({ runs: 5, model: 'opus', thresholds: { triggerDrop: 0.4 } }));
  const c = loadConfig(d, { runs: 9, maxCostUsd: undefined, thresholds: { dormantSolo: 0.1 } });
  assert.equal(c.runs, 9);
  assert.equal(c.model, 'opus');
  assert.equal(c.judgeModel, DEFAULT_CONFIG.judgeModel);
  assert.deepEqual(c.thresholds, { ...DEFAULT_CONFIG.thresholds, triggerDrop: 0.4, dormantSolo: 0.1 });
});

test('stack: installed by default, folder when a skills folder is named, codex needs a folder', () => {
  assert.equal(loadConfig(tmp(), {}).stack, 'installed');
  assert.equal(loadConfig(tmp(), { skillsDir: 'x' }).stack, 'folder');
  const d = tmp();
  fs.writeFileSync(path.join(d, 'stackcheck.config.json'), JSON.stringify({ skillsDir: 'x' }));
  assert.equal(loadConfig(d, {}).stack, 'folder');
  assert.equal(loadConfig(d, { stack: 'installed' }).stack, 'installed');
  const both = tmp();
  fs.writeFileSync(path.join(both, 'stackcheck.config.json'), JSON.stringify({ stack: 'installed', skillsDir: 'x' }));
  assert.equal(loadConfig(both, {}).stack, 'installed', 'skillsDir in the file is the project folder when stack is set');
  assert.equal(loadConfig(both, { skillsDir: 'y' }).stack, 'folder', 'a --skills flag beats the file');
  assert.equal(loadConfig(tmp(), { harness: 'codex' }).stack, 'folder', 'codex defaults to a folder');
  assert.throws(() => loadConfig(tmp(), { harness: 'codex', stack: 'installed' }), /Codex harness tests a skills folder/);
  assert.throws(() => loadConfig(tmp(), { stack: 'x' as never }), /Unknown stack/);
});
