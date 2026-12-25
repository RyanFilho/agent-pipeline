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

test('lanes can run the scripts of the plugin', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  for (const command of [
    'node "C:/Users/x/.claude/plugins/agent-pipeline/scripts/danger-check.mjs" --pr 7',
    'node /home/x/agent-pipeline/scripts/claim.mjs show 7',
    'node "C:/Users/x/.claude/plugins/agent-pipeline/scripts/claim.mjs" take 7 --build --serial "area: skills"',
    'node /home/x/agent-pipeline/scripts/claim.mjs release 7 --by local_1',
  ]) assert.equal(decide(permissions, command), 'allow', command);
});
