import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { plugin, run, tempDir, write } from './helpers.mjs';

const template = (name) => fs.readFileSync(path.join(plugin, 'templates', name), 'utf8');

test('the UI check paths can be read, and the placeholder row is no rule', (t) => {
  const settings = template('agent-pipeline.md');
  const row = '| `<screens>` | `<src/pages/**>`, `<src/components/**>` |';
  assert.ok(settings.includes(row));
  const dir = tempDir(t);
  const needed = (text) => {
    write(dir, '.claude/agent-pipeline.md', text);
    const { status, stdout, stderr } = run('scripts/ui-gate.mjs', ['needed', '--files', 'src/pages/a.tsx'], { cwd: dir });
    return [status, stdout, stderr];
  };
  assert.deepEqual(needed(settings), [0, 'NOT NEEDED\n', '']);
  assert.deepEqual(needed(settings.replace(row, row.replace(/[<>]/g, ''))), [0, 'NEEDED screens: src/pages/a.tsx\n', '']);
});

test('ui-check.json is a valid config', (t) => {
  const dir = tempDir(t);
  write(dir, '.claude/ui-check.json', template('ui-check.json'));
  // The reader takes the config from the working directory, so it runs in a process of its own.
  const reader = pathToFileURL(path.join(plugin, 'scripts/ui-check/config.mjs')).href;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { readConfig } from ${JSON.stringify(reader)}; console.log(JSON.stringify(readConfig()));`], { cwd: dir, encoding: 'utf8' });
  assert.deepEqual([status, stderr], [0, '']);
  const config = JSON.parse(stdout);
  assert.deepEqual(config.pages, [{ path: '/', signedIn: false }]);
  assert.match(config.serve, /\{port\}/);
});

test('labels.json has ui-check, and every label can be created', () => {
  const labels = JSON.parse(template('labels.json'));
  assert.ok(labels.some(({ name }) => name === 'ui-check'));
  assert.equal(new Set(labels.map(({ name }) => name)).size, labels.length);
  for (const { name, color, description } of labels) {
    assert.match(color, /^[0-9A-F]{6}$/, name);
    // GitHub refuses a longer one.
    assert.ok(description.length > 0 && description.length <= 100, name);
  }
});

test('no issue template sets ui-check', () => {
  const files = fs.readdirSync(path.join(plugin, 'templates/ISSUE_TEMPLATE'));
  assert.ok(files.length);
  for (const file of files) assert.doesNotMatch(template(`ISSUE_TEMPLATE/${file}`), /ui-check/, file);
});
