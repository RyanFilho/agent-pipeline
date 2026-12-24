import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { git, repo, run, tempDir, write } from './helpers.mjs';

const BOM = '\uFEFF';
const LOCAL = '.claude/settings.local.json';
const guard = (cwd, command, tool = 'Bash') =>
  run('hooks/guard-commit.mjs', [], { input: JSON.stringify({ tool_name: tool, cwd, tool_input: { command } }) });
const allows = (cwd, command, tool) => {
  const r = guard(cwd, command, tool);
  assert.equal(r.status, 0, `should allow: ${command}\n${r.stderr}`);
};
const blocks = (cwd, command, reason, tool) => {
  const r = guard(cwd, command, tool);
  assert.equal(r.status, 2, `should block: ${command}\n${r.stderr}`);
  assert.match(r.stderr, reason);
};
const slashes = (p) => p.replaceAll('\\', '/');

test('allows a clean commit', (t) => {
  const dir = repo(t);
  write(dir, 'a.md', 'fine\n');
  git(dir, 'add', 'a.md');
  allows(dir, 'git commit -m "add a"');
});

test('blocks staged local config, a new BOM and invalid UTF-8', (t) => {
  const dir = repo(t);
  write(dir, LOCAL, '{}');
  git(dir, 'add', '-f', LOCAL);
  blocks(dir, 'git commit -m x', /local Claude config/);
  git(dir, 'rm', '-q', '--cached', '-f', LOCAL);
  write(dir, 'a.md', `${BOM}hi`);
  git(dir, 'add', 'a.md');
  blocks(dir, 'git commit -m x', /a\.md: introduces a UTF-8 BOM/);
  write(dir, 'a.md', Buffer.from([0x63, 0xe9, 0x0a]));
  git(dir, 'add', 'a.md');
  blocks(dir, 'git commit -m x', /not valid UTF-8/);
});

test('sees what an earlier git add in the same command will stage', (t) => {
  const dir = repo(t);
  write(dir, LOCAL, '{}');
  write(dir, 'ok.md', 'ok\n');
  write(dir, 'docs/bad.md', `${BOM}hi`);
  blocks(dir, `git add -f ${LOCAL} && git commit -m x`, /local Claude config/);
  blocks(dir, `git add -f ${LOCAL}; git commit -m x`, /local Claude config/, 'PowerShell');
  blocks(dir, 'git add docs/bad.md 2>/dev/null\ngit commit -m x', /docs\/bad\.md/);
  blocks(dir, 'cd docs && git add . && git commit -m x', /docs\/bad\.md/);
  blocks(dir, 'F=docs/bad.md; git add "$F" && git commit -m x', /docs\/bad\.md/);
  allows(dir, 'git add ok.md && git commit -m x');
  allows(dir, 'git add ok.md > /dev/null 2>&1 && git commit -m x');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '', 'the guard must not stage anything');
});

test('a file fixed in the working tree and added again is judged by its new content', (t) => {
  const dir = repo(t);
  write(dir, 'a.md', `${BOM}hi`);
  git(dir, 'add', 'a.md');
  write(dir, 'a.md', 'hi');
  allows(dir, 'git add a.md && git commit -m x');
  blocks(dir, 'git commit -m x', /BOM/);
});

test('follows cd and git -C to the repository', (t) => {
  const dir = repo(t);
  const elsewhere = tempDir(t);
  write(dir, LOCAL, '{}');
  git(dir, 'add', '-f', LOCAL);
  const local = /local Claude config/;
  blocks(elsewhere, `cd "${slashes(dir)}" && git commit -m x`, local);
  blocks(elsewhere, `git -C "${slashes(dir)}" commit -m x`, local);
  blocks(elsewhere, `git -c core.autocrlf=false -C "${slashes(dir)}" commit -m x`, local);
  blocks(elsewhere, `Set-Location "${dir}"; git commit -m x`, local, 'PowerShell');
  blocks(path.dirname(dir), `cd ${path.basename(dir)} && git commit -m x`, local);
  if (process.platform === 'win32') {
    blocks(elsewhere, `cd ${slashes(dir).replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`)} && git commit -m x`, local);
  }
  allows(elsewhere, 'git commit -m x');
});

test('checks tracked changes for -a and for paths, and only then', (t) => {
  const dir = repo(t);
  write(dir, 'README.md', `${BOM}# Test\n`);
  for (const c of ['git commit -am x', 'git commit -a -m x', 'git commit --all -m x', 'git commit README.md -m x', 'git commit -m x -- README.md']) {
    blocks(dir, c, /README\.md/);
  }
  for (const c of ['git commit -m "all -a"', 'git commit -m "-a"', 'git commit -ma', 'git commit --message "fix --all"']) allows(dir, c);
});

test('finds the commit inside wrappers', (t) => {
  const dir = repo(t);
  write(dir, LOCAL, '{}');
  git(dir, 'add', '-f', LOCAL);
  for (const c of [
    'GIT_EDITOR=true git commit -m x',
    'if true; then git commit -m x; fi',
    '(git commit -m x)',
    'bash -c "git commit -m x"',
    'git commit -m x | tail -1',
    'git commit \\\n  -m x',
  ]) blocks(dir, c, /local Claude config/);
  blocks(dir, '& git.exe commit -m x', /local Claude config/, 'PowerShell');
});

test('is not thrown off by quotes in a heredoc or a here-string', (t) => {
  const dir = repo(t);
  write(dir, LOCAL, '{}');
  const local = /local Claude config/;
  blocks(dir, `cat > n.txt <<'EOF'\ndon't; stop\nEOF\ngit add -f ${LOCAL}\ngit commit -m "$(cat <<'EOF'\nIt's "done" && dusted\nEOF\n)"`, local);
  blocks(dir, `git add -f ${LOCAL}\ngit commit -m @'\nIt's "done"; yes\n'@`, local, 'PowerShell');
  allows(dir, `git commit -m "$(cat <<'EOF'\ndon't run git add -f ${LOCAL} && git commit\nEOF\n)"`);
});

test('leaves commands alone that only mention a commit', (t) => {
  const dir = repo(t);
  write(dir, LOCAL, '{}');
  git(dir, 'add', '-f', LOCAL);
  for (const c of ['git log --grep commit', 'git commit-graph write', 'git show HEAD -- commit', 'git status']) allows(dir, c);
});

test('allows a file that already had a BOM', (t) => {
  const dir = repo(t);
  write(dir, 'old.md', `${BOM}old`);
  git(dir, 'add', 'old.md');
  git(dir, 'commit', '-q', '-m', 'old');
  write(dir, 'old.md', `${BOM}new`);
  allows(dir, 'git commit -am x');
});
