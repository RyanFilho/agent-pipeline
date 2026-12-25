import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { plugin, run, tempDir, write } from './helpers.mjs';

const merge = (dir, ...extra) => run('scripts/merge-settings.mjs', [
  '--template', path.join(plugin, 'templates/settings.json'), '--target', path.join(dir, 'settings.json'),
  '--set', 'MERGE_METHOD=--merge', '--set', 'DEFAULT_BRANCH=main', '--set', 'BUILD_COMMAND_PREFIX=npm run build', '--set', 'TEST_COMMAND_PREFIX=', ...extra]);
const uncovered = (command) => `! deny: Bash(${command}) has no PowerShell form: PowerShell(${command})`;
const named = ({ stdout }) => stdout.split('\n').filter((l) => l.startsWith('!'));
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));

// Claude Code's documented matching: `*` is any text, and a trailing ` *` also matches no arguments.
// A rule counts only for its own tool, and PowerShell ignores case.
// This is a model of it, not Claude Code itself.
const TOOLS = ['Bash', 'PowerShell'];
const matches = (tool, rule, command) => {
  const [, ruleTool, glob] = rule.match(/^(\w+)\((.*)\)$/s);
  if (ruleTool !== tool) return false;
  if (tool === 'PowerShell') return globMatches(glob.toLowerCase(), command.toLowerCase());
  return globMatches(glob, command);
};
const globMatches = (glob, command) => {
  const source = glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`, 's').test(command) || (glob.endsWith(' *') && glob.slice(0, -2) === command);
};
const decide = (tool, { allow, deny }, command) =>
  deny.some((r) => matches(tool, r, command)) ? 'deny' : allow.some((r) => matches(tool, r, command)) ? 'allow' : 'ask';
const inner = (rules, tool) => rules.filter((r) => r.startsWith(`${tool}(`)).map((r) => r.slice(tool.length));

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
  assert.doesNotMatch(JSON.stringify(merged), /PowerShell\((ls| )/);
  assert.match(merge(dir).stdout, /nothing to change/);
});

test('every rule of the template is merged for Bash and for PowerShell, from Bash rules only', (t) => {
  const template = fs.readFileSync(path.join(plugin, 'templates/settings.json'), 'utf8');
  assert.doesNotMatch(template, /PowerShell\(/);
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  for (const list of ['allow', 'deny']) {
    // TEST_COMMAND_PREFIX is empty, so its entry is dropped in both forms.
    const expected = JSON.parse(template).permissions[list].filter((r) => !r.includes('<TEST_COMMAND_PREFIX>')).map((r) => r.slice('Bash'.length)
      .replace('<MERGE_METHOD>', '--merge').replace('<DEFAULT_BRANCH>', 'main').replace('<BUILD_COMMAND_PREFIX>', 'npm run build'));
    for (const tool of TOOLS) assert.deepEqual(inner(permissions[list], tool), expected, `${list} ${tool}`);
    assert.equal(permissions[list].length, 2 * expected.length);
  }
});

test('merging into settings with only the Bash rules adds the PowerShell ones', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const full = read(dir);
  const bashOnly = structuredClone(full);
  for (const list of ['allow', 'deny']) bashOnly.permissions[list] = full.permissions[list].filter((r) => r.startsWith('Bash('));
  bashOnly.permissions.allow.unshift('Bash(ls *)');
  write(dir, 'settings.json', JSON.stringify(bashOnly));
  const expected = ['allow', 'deny'].flatMap((list) => full.permissions[list].filter((r) => r.startsWith('PowerShell(')).map((r) => `+ ${list}: ${r}`));
  assert.ok(expected.length > 0);
  assert.deepEqual(merge(dir, '--dry-run').stdout.trimEnd().split('\n'), expected);
  assert.equal(merge(dir).status, 0);
  const { allow, deny } = read(dir).permissions;
  assert.deepEqual([...allow].sort(), ['Bash(ls *)', ...full.permissions.allow].sort());
  assert.deepEqual([...deny].sort(), [...full.permissions.deny].sort());
  assert.equal(merge(dir).stdout, 'nothing to change\n');
});

test('merging turns the PowerShell tool off, unless the project has set it', (t) => {
  const dir = tempDir(t);
  merge(dir);
  assert.deepEqual(read(dir).env, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' });
  write(dir, 'settings.json', JSON.stringify({ env: { FOO: 'bar' } }));
  merge(dir);
  assert.deepEqual(read(dir).env, { FOO: 'bar', CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' });
  write(dir, 'settings.json', JSON.stringify({ env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', FOO: 'bar' } }));
  merge(dir);
  assert.deepEqual(read(dir).env, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', FOO: 'bar' });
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
  assert.equal(merge(dir).stdout, `nothing to change\n${uncovered('node *claim.mjs*')}\n${uncovered('rm *')}\n`);
});

test('a Bash deny rule of the project without a PowerShell form is named, and not added', (t) => {
  const dir = tempDir(t);
  const line = '! deny: Bash(terraform destroy *) has no PowerShell form: PowerShell(terraform destroy *)';
  write(dir, 'settings.json', JSON.stringify({ permissions: { deny: ['Bash(terraform destroy *)'] } }));
  const dry = merge(dir, '--dry-run');
  assert.equal(dry.status, 0);
  assert.deepEqual(named(dry), [line]);
  assert.equal(dry.stdout.trimEnd().split('\n').at(-1), line);
  const real = merge(dir);
  assert.equal(real.status, 0);
  assert.deepEqual(named(real), [line]);
  const [last, end] = real.stdout.trimEnd().split('\n').slice(-2);
  assert.equal(last, line);
  assert.match(end, /^updated /);
  assert.ok(!read(dir).permissions.deny.includes('PowerShell(terraform destroy *)'));

  const file = path.join(dir, 'settings.json');
  // Other formatting than the script writes, so that a rewrite would show.
  const before = JSON.stringify(read(dir));
  write(dir, 'settings.json', before);
  const again = merge(dir);
  assert.equal(again.status, 0);
  assert.equal(again.stdout, `nothing to change\n${line}\n`);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a deny rule that ends in :* is named with the form that ends in a space and *', (t) => {
  const dir = tempDir(t);
  write(dir, 'settings.json', JSON.stringify({ permissions: { deny: ['Bash(terraform destroy:*)'] } }));
  assert.deepEqual(named(merge(dir, '--dry-run')), ['! deny: Bash(terraform destroy:*) has no PowerShell form: PowerShell(terraform destroy *)']);
});

test('no rule is named when PowerShell has it, or when it is not a deny rule of the project', (t) => {
  const dir = tempDir(t);
  for (const permissions of [
    {},
    { deny: ['Bash(terraform destroy *)', 'PowerShell(terraform destroy *)'] },
    { deny: ['Bash(terraform destroy *)', 'PowerShell(Terraform Destroy *)'] },
    { deny: ['Bash(terraform destroy:*)', 'PowerShell(terraform destroy *)'] },
    { deny: ['Bash(terraform destroy *)', 'PowerShell(terraform destroy:*)'] },
    { deny: ['Bash(terraform destroy *)', 'PowerShell'] },
    { deny: ['Bash(terraform destroy *)', 'PowerShell(*)'] },
    { allow: ['Bash(ls *)'], ask: ['Bash(rm *)'] },
    { deny: ['Bash', 'Read(.env)'] },
  ]) {
    write(dir, 'settings.json', JSON.stringify({ permissions }));
    const result = merge(dir, '--dry-run');
    assert.equal(result.status, 0);
    assert.deepEqual(named(result), [], JSON.stringify(permissions));
  }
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
  for (const tool of TOOLS) for (const command of [
    'git push -u origin feat/12-domain-model',
    'git push origin fix/3-main-menu',
    'git push origin docs/4-maintenance',
    'git push origin --delete chore/5-x',
  ]) assert.equal(decide(tool, permissions, command), 'allow', `${tool}: ${command}`);
  for (const tool of TOOLS) for (const command of [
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
  ]) assert.equal(decide(tool, permissions, command), 'deny', `${tool}: ${command}`);
  assert.equal(decide('PowerShell', permissions, 'Git Push origin Main'), 'deny');
});

test('the lead can read when `blocked` was set, and only read', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  const command = `gh api repos/RyanFilho/agent-pipeline/issues/82/events --paginate --jq '.[] | select(.label.name == "blocked") | {event, created_at}'`;
  for (const tool of TOOLS) {
    assert.equal(decide(tool, permissions, command), 'allow', tool);
    assert.equal(decide(tool, permissions, `${command} -X POST`), 'ask', tool);
  }
});

test('a developer can replace the body of its PR from a file, and edit nothing else without a prompt', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  for (const tool of TOOLS) {
    assert.equal(decide(tool, permissions, 'gh pr edit 12 --body-file C:/scratch/body.md'), 'allow', tool);
    for (const command of ['gh pr edit 12 --body "x"', 'gh pr edit 12 --base other', 'gh pr edit 12 --add-label x', 'gh pr edit 12']) {
      assert.equal(decide(tool, permissions, command), 'ask', `${tool}: ${command}`);
    }
  }
});

// hooks/allow-scripts.mjs approves the plugin's own scripts: see allow-scripts.test.mjs.
test('no rule approves a node command because it names a script of the plugin', (t) => {
  const dir = tempDir(t);
  merge(dir);
  const { permissions } = read(dir);
  for (const tool of TOOLS) for (const command of ['node -e "x" claim.mjs', 'node -e "x" danger-check.mjs']) {
    assert.equal(decide(tool, permissions, command), 'ask', `${tool}: ${command}`);
  }
});
