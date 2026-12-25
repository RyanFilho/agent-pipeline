import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { plugin, run, tempDir, write } from './helpers.mjs';

test('a settings file with a comment is refused in one line that quotes none of it, and left alone', (t) => {
  const dir = tempDir(t);
  const content = '{\n  // hidden-comment\n  "model": "hidden-value"\n}\n';
  write(dir, 'settings.json', content);
  const target = path.join(dir, 'settings.json');
  const result = run('scripts/merge-settings.mjs', [
    '--template', path.join(plugin, 'templates/settings.json'), '--target', target,
    '--set', 'MERGE_METHOD=--merge', '--set', 'DEFAULT_BRANCH=main', '--set', 'BUILD_COMMAND_PREFIX=', '--set', 'TEST_COMMAND_PREFIX=']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr,
    `merge-settings: ${target} is not valid JSON, so it was not changed: remove any comments and trailing commas, then run this again\n`);
  assert.doesNotMatch(result.stderr, /hidden|model/);
  assert.equal(fs.readFileSync(target, 'utf8'), content);
});
