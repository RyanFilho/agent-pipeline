import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { plugin, run, tempDir, write } from './helpers.mjs';

const merge = (dir, ...extra) => run('scripts/merge-settings.mjs', [
  '--template', path.join(plugin, 'templates/settings.json'), '--target', path.join(dir, 'settings.json'),
  '--set', 'MERGE_METHOD=--merge', '--set', 'DEFAULT_BRANCH=main', '--set', 'BUILD_COMMAND_PREFIX=npm run build', '--set', 'TEST_COMMAND_PREFIX=', ...extra]);
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));

// Claude Code's documented matching: `*` is any text, and a trailing ` *` also matches no arguments.
// This is a model of it, not Claude Code itself.
const matches = (rule, command) => {
  const glob = rule.match(/^Bash\((.*)\)$/s)[1];
  const source = glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`, 's').test(command) || (glob.endsWith(' *') && glob.slice(0, -2) === command);
};
const decide = ({ allow, deny }, command) =>
  deny.some((r) => matches(r, command)) ? 'deny' : allow.some((r) => matches(r, command)) ? 'allow' : 'ask';

test('merging the template keeps existing settings, drops empty placeholders and can be repeated', (t) => {
  const dir = tempDir(t);
  write(dir, 'settings.json', JSON.stringify({ model: 'x', permissions: { allow: ['Bash(ls *)'], ask: ['Bash(rm *)'] } }));
  assert.equal(merge(dir).status, 0);
  const merged = read(dir);
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.permissions.ask, ['Bash(rm *)']);
  assert.ok(merged.permissions.allow.includes('Bash(ls *)'));
  assert.ok(merged.permissions.allow.includes('Bash(npm run build *)'));
  assert.doesNotMatch(JSON.stringify(merged), /<[A-Z_]+>|Bash\( \*\)/);
  assert.match(merge(dir).stdout, /nothing to change/);
});

const OLD_RULES = ['Bash(node *danger-check.mjs*)', 'Bash(node *claim.mjs*)'];

test('merging removes the two old rules for the scripts, and nothing else', (t) => {
  const dir = tempDir(t);
  const before = JSON.stringify({ permissions: { allow: ['Bash(ls *)', OLD_RULES[0], 'Bash(node x.js)', OLD_RULES[1], 'Bash(cat *)'], deny: ['Bash(node *claim.mjs*)', 'Bash(rm *)'] } });
  write(dir, 'settings.json', before);
  const dry = merge(dir, '--dry-run');
  assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), before);
  assert.deepEqual(dry.stdout.split('\n').filter((l) => l.startsWith('- ')), OLD_RULES.map((r) => `- allow: ${r}`));
  const real = merge(dir);
  assert.ok(real.stdout.startsWith(dry.stdout), real.stdout);
  const { allow, deny } = read(dir).permissions;
  assert.deepEqual(allow.slice(0, 3), ['Bash(ls *)', 'Bash(node x.js)', 'Bash(cat *)']);
  for (const rule of OLD_RULES) assert.ok(!allow.includes(rule), rule);
  assert.deepEqual(deny.slice(0, 2), ['Bash(node *claim.mjs*)', 'Bash(rm *)']);
  assert.equal(merge(dir).stdout, 'nothing to change\n');
});

test('the two old rules are removed when they are the only ones', (t) => {
  const dir = tempDir(t);
  write(dir, 'settings.json', JSON.stringify({ permissions: { allow: OLD_RULES } }));
  // A template that allows nothing, so that the list ends up empty.
  write(dir, 'template.json', JSON.stringify({ permissions: { allow: [] } }));
  const bare = () => run('scripts/merge-settings.mjs', ['--template', path.join(dir, 'template.json'), '--target', path.join(dir, 'settings.json')]);
  assert.equal(bare().status, 0);
  assert.deepEqual(read(dir).permissions.allow, []);
  assert.equal(bare().stdout, 'nothing to change\n');

  write(dir, 'settings.json', JSON.stringify({ permissions: { allow: OLD_RULES } }));
  merge(dir);
  for (const rule of OLD_RULES) assert.ok(!read(dir).permissions.allow.includes(rule), rule);
});

test('lanes can push their branch, and nothing that reaches the default branch', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  // `:*` at the end of a rule is the old spelling of ` *`, and would refuse every push.
  for (const rule of permissions.deny) assert.doesNotMatch(rule, /:\*\)$/);
  for (const command of [
    'git push -u origin feat/12-domain-model',
    'git push origin fix/3-main-menu',
    'git push origin docs/4-maintenance',
    'git push origin --delete chore/5-x',
  ]) assert.equal(decide(permissions, command), 'allow', command);
  for (const command of [
    'git push origin main',
    'git push -u origin main',
    'git push origin HEAD:main',
    'git push origin feat/x:main',
    'git push -u origin feat/x:refs/heads/main',
    'git push origin feat/x:heads/main',
    'git push origin feat/x main',
    'git push origin feat/x main fix/y',
    'git push origin feat/x refs/heads/main',
    'git push origin feat/x :',
    'git push origin feat/x +feat/x',
    'git push origin --delete feat/x main',
    'git push origin feat/x --all',
    'git push origin feat/x --mirror',
    'git push origin feat/x --force-with-lease',
    'git push origin feat/x -f',
    'gh pr merge 1 --merge --admin',
  ]) assert.equal(decide(permissions, command), 'deny', command);
});

// hooks/allow-scripts.mjs approves the plugin's own scripts: see allow-scripts.test.mjs.
test('no rule approves a node command because it names a script of the plugin', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  for (const command of ['node -e "x" claim.mjs', 'node -e "x" danger-check.mjs']) assert.equal(decide(permissions, command), 'ask', command);
});
