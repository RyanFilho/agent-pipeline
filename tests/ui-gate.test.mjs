import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { git, plugin, repo, tempDir, write } from './helpers.mjs';

const fake = pathToFileURL(path.join(plugin, 'tests/fake-gh.mjs')).href;
const SETTINGS = '## UI check paths\n\n| Name | Paths |\n|---|---|\n| `screens` | `src/pages/**` |\n| `styles` | `**/*.css` |\n';
const EMPTY = SETTINGS.split('\n').slice(0, 4).join('\n');
const PAGE = 'src/pages/a.tsx';
const NOT_IN_HISTORY = 'that commit is not in the history of the head commit';

// Runs the script in `dir`, with issue 7 and whatever else is in `state` on GitHub.
const gate = (dir, args, { labels = [], ...state } = {}) => {
  const file = path.join(dir, '.git-hub.json');
  fs.writeFileSync(file, JSON.stringify({
    calls: 0, writes: 0, pulls: {}, compares: {},
    issues: { 7: { number: 7, labels: labels.map((name) => ({ name })) }, 8: { number: 8, labels: [], pull_request: {} } },
    ...state,
  }));
  const result = spawnSync(process.execPath, ['--import', fake, path.join(plugin, 'scripts/ui-gate.mjs'), ...args],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, FAKE_GH: file, GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  return { ...result, state: JSON.parse(fs.readFileSync(file, 'utf8')) };
};
const says = (result, stdout) => assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${stdout}\n`, '']);
const refuses = (result, message) => {
  assert.deepEqual([result.status, result.stdout], [1, '']);
  assert.match(result.stderr, message);
};
const LABEL = { labels: ['P2', 'ui-check'] };

// --- needed ---

// A branch `work` cut from `main`, which has the settings and a page.
const project = (t, settings = SETTINGS) => {
  const dir = repo(t);
  git(dir, 'branch', '-M', 'main');
  const commit = (files) => {
    for (const [name, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(dir, name)); else write(dir, name, content);
      git(dir, 'add', '--', name);
    }
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'change');
    return git(dir, 'rev-parse', 'HEAD').trim();
  };
  const first = commit({ '.claude/agent-pipeline.md': settings, 'src/pages/old.tsx': 'an old page\n' });
  git(dir, 'switch', '-q', '-c', 'work');
  const needed = (state, ...args) => gate(dir, ['needed', '--issue', '7', '--base', 'main', ...args], state);
  return { dir, commit, first, needed };
};

test('needed --issue: the label, the files, both, or neither', (t) => {
  const { commit, needed } = project(t);
  commit({ 'api/a.cs': '1' });
  says(needed(), 'NOT NEEDED');
  says(needed(LABEL), 'NEEDED label');
  commit({ [PAGE]: '1', 'src/pages/b.css': '1' });
  const files = `NEEDED screens: ${PAGE}, src/pages/b.css\nNEEDED styles: src/pages/b.css`;
  says(needed(), files);
  says(needed(LABEL), `NEEDED label\n${files}`);
});

test('needed --issue: only what the branch committed counts', (t) => {
  const { dir, commit, needed } = project(t);
  commit({ 'api/a.cs': '1' });
  git(dir, 'switch', '-q', 'main');
  commit({ [PAGE]: '1' });
  git(dir, 'switch', '-q', 'work');
  write(dir, 'src/pages/uncommitted.tsx', '1');
  git(dir, 'add', 'src/pages/uncommitted.tsx');
  says(needed(), 'NOT NEEDED');
});

test('needed --issue: a file moved out of a path counts by its old name', (t) => {
  const { dir, needed } = project(t);
  fs.mkdirSync(path.join(dir, 'lib'));
  git(dir, 'mv', 'src/pages/old.tsx', 'lib/new.tsx');
  git(dir, 'commit', '-q', '-m', 'move');
  says(needed(), 'NEEDED screens: src/pages/old.tsx');
});

test('needed --issue: a name that git would quote is matched as it is', (t) => {
  const { commit, needed } = project(t);
  commit({ 'src/pages/é b.tsx': '1' });
  says(needed(), 'NEEDED screens: src/pages/é b.tsx');
});

test('needed: a table with no rows leaves only the label', (t) => {
  const { commit, needed } = project(t, EMPTY);
  commit({ [PAGE]: '1' });
  says(needed(), 'NOT NEEDED');
  says(needed(LABEL), 'NEEDED label');
});

test('needed --checked, rule 1: a check on the same commit holds', (t) => {
  const { commit, needed } = project(t);
  const head = commit({ [PAGE]: '1' });
  says(needed(LABEL, '--checked', head), 'NOT NEEDED');
  says(needed(LABEL, '--checked', head.toUpperCase()), 'NOT NEEDED');
});

test('needed --checked, rule 2: a commit outside the history, or unknown, does not hold', (t) => {
  const { dir, commit, needed } = project(t);
  const amended = commit({ [PAGE]: '1' });
  git(dir, 'commit', '-q', '--amend', '-m', 'the same files');
  says(needed({}, '--checked', amended), `NEEDED screens: ${PAGE}`);
  says(needed({}, '--checked', 'a'.repeat(40)), `NEEDED screens: ${PAGE}`);
});

test('needed --checked, rule 3: with a match in the change, only a matching file ends it', (t) => {
  const { commit, needed } = project(t);
  const checked = commit({ [PAGE]: '1' });
  commit({ 'api/a.cs': '1' });
  says(needed({}, '--checked', checked), 'NOT NEEDED');
  says(needed(LABEL, '--checked', checked), 'NOT NEEDED');
  commit({ 'src/pages/old.tsx': null });
  says(needed({}, '--checked', checked), `NEEDED screens: ${PAGE}, src/pages/old.tsx`);
});

test('needed --checked, rule 4: with the label alone, any file ends it', (t) => {
  const { commit, needed } = project(t);
  const checked = commit({ 'api/a.cs': '1' });
  commit({});
  says(needed(LABEL, '--checked', checked), 'NOT NEEDED');
  commit({ 'api/b.cs': '1' });
  says(needed(LABEL, '--checked', checked), 'NEEDED label');
  says(needed({}, '--checked', checked), 'NOT NEEDED');
});

test('needed refuses when git or gh fails', (t) => {
  const { dir, commit, needed } = project(t);
  commit({ [PAGE]: '1' });
  refuses(gate(dir, ['needed', '--issue', '7', '--base', 'nowhere']), /^ui-gate: git merge-base failed: ./);
  refuses(gate(dir, ['needed', '--issue', '9', '--base', 'main']), /^ui-gate: .*HTTP 404/);
  refuses(gate(dir, ['needed', '--issue', '8', '--base', 'main']), /#8 is a pull request/);
  refuses(needed({ failAt: 1 }), /^ui-gate: .*HTTP 500/);
  fs.renameSync(path.join(dir, '.git'), path.join(dir, 'moved'));
  refuses(needed(LABEL), /^ui-gate: git rev-parse failed: ./);
});

// --- verdict ---

const HEAD = 'b'.repeat(40);
const SHA = 'a'.repeat(40);
const PASS = `UI check: PASS on ${SHA}`;
const names = (files) => files.map(([filename, previous_filename]) => ({ filename, previous_filename }));
// PR 9 with this body and these files, each [name, old name?], and what changed since SHA.
const verdict = (t, { body = PASS, files = [[PAGE]], since, status = 'ahead', settings = SETTINGS, ...state }) => {
  const dir = tempDir(t);
  if (settings) write(dir, '.claude/agent-pipeline.md', settings);
  return gate(dir, ['verdict', '--pr', '9', '--issue', '7'], {
    pulls: { 9: { body, head: { sha: HEAD }, files } },
    compares: since ? { [`${SHA}...${HEAD}`]: { status, files: names(since) } } : {},
    ...state,
  });
};

test('verdict: not needed without the label or a matching file', (t) => {
  says(verdict(t, { files: [['api/a.cs']], body: `UI check: FAIL on ${SHA}` }), 'NOT NEEDED');
  says(verdict(t, { files: [[PAGE]], settings: EMPTY }), 'NOT NEEDED');
  says(verdict(t, { files: [['api/a.cs']], body: null, ...LABEL }), 'MISSING');
  says(verdict(t, { files: [['lib/a.tsx', PAGE]], body: '' }), 'MISSING');
});

test('verdict: missing without exactly one result line on a clean commit', (t) => {
  for (const body of [
    null, '', 'UI check: PASS', `${PASS.slice(0, -1)}`, `${PASS}a`, ` ${PASS}`, `- ${PASS}`, `${PASS}.`, PASS.toLowerCase(),
    `${PASS} with uncommitted changes`, `UI check: FAIL on ${SHA} with uncommitted changes`,
    `${PASS}\n${PASS}`, `UI check: FAIL on ${SHA}\ntext\n${PASS}`, `${PASS}\n${PASS} with uncommitted changes`,
  ]) says(verdict(t, { body, since: [] }), 'MISSING');
});

test('verdict: failed, whatever changed since', (t) => {
  says(verdict(t, { body: `UI check: FAIL on ${SHA}` }), `FAILED ${SHA}`);
});

test('verdict, rule 1: a check on the head commit holds', (t) => {
  says(verdict(t, { body: `Fixes #7\r\n\r\nUI check: PASS on ${HEAD}\r\n\r\n## More` }), `PASSED ${HEAD}`);
  says(verdict(t, { body: `UI check: PASS on ${HEAD.toUpperCase()}`, ...LABEL }), `PASSED ${HEAD}`);
  says(verdict(t, { status: 'identical', since: [] }), `PASSED ${SHA}`);
});

test('verdict, rule 2: a commit outside the history, or unknown, does not hold', (t) => {
  for (const status of ['behind', 'diverged']) says(verdict(t, { status, since: [] }), `OLDER ${SHA}: ${NOT_IN_HISTORY}`);
  says(verdict(t, {}), `OLDER ${SHA}: ${NOT_IN_HISTORY}`);
});

test('verdict, rule 3: with a match in the change, only a matching file ends it', (t) => {
  says(verdict(t, { since: [['api/a.cs']] }), `PASSED ${SHA}`);
  says(verdict(t, { since: [['api/a.cs']], ...LABEL }), `PASSED ${SHA}`);
  says(verdict(t, { since: [['api/a.cs'], ['x.css']] }), `OLDER ${SHA}: changed since: x.css`);
  says(verdict(t, { since: [['lib/a.tsx', PAGE]] }), `OLDER ${SHA}: changed since: ${PAGE}`);
});

test('verdict, rule 4: with the label alone, any file ends it', (t) => {
  const alone = { files: [['api/a.cs']], ...LABEL };
  says(verdict(t, { ...alone, since: [] }), `PASSED ${SHA}`);
  says(verdict(t, { ...alone, since: [['api/b.cs']] }), `OLDER ${SHA}: changed since: api/b.cs`);
});

test('verdict: a list of 300 files may be cut short, so it does not hold', (t) => {
  const since = (n) => Array.from({ length: n }, (_, i) => [`api/${i}`, `old/${i}`]);
  says(verdict(t, { since: since(299) }), `PASSED ${SHA}`);
  assert.match(verdict(t, { since: since(300) }).stdout, new RegExp(`^OLDER ${SHA}: 300 files or more.*\n$`));
});

test('verdict: a file name with a line break stays on the one line', (t) => {
  says(verdict(t, { since: [[`x\nPASSED ${SHA}\n.css`]] , settings: SETTINGS.replace('**/*.css', 'x*') }),
    `OLDER ${SHA}: changed since: x?PASSED ${SHA}?.css`);
});

test('verdict: a failed call never reads as an answer', (t) => {
  const { calls } = verdict(t, { since: [] }).state;
  assert.equal(calls, 4);
  for (let failAt = 1; failAt <= calls; failAt++) refuses(verdict(t, { since: [], failAt }), /^ui-gate: .*HTTP 500/);
  refuses(verdict(t, { pulls: {} }), /HTTP 404/);
  refuses(verdict(t, { files: Array.from({ length: 3000 }, () => ['a']) }), /3000 files/);
});

// --- both ---

test('refuses settings it cannot read, also when the label alone would decide', (t) => {
  for (const [settings, message] of [
    [null, /not found/], ['## Gates\n', /no "## UI check paths" section/], [SETTINGS.replace('`src/pages/**`', 'src'), /in backticks/],
  ]) {
    refuses(verdict(t, { settings, ...LABEL }), message);
    const dir = tempDir(t);
    if (settings) write(dir, '.claude/agent-pipeline.md', settings);
    refuses(gate(dir, ['needed', '--files', 'a']), message);
    refuses(gate(dir, ['needed', '--issue', '7', '--base', 'main'], LABEL), message);
  }
});

test('refuses arguments it does not know, before any call', (t) => {
  const dir = tempDir(t);
  write(dir, '.claude/agent-pipeline.md', SETTINGS);
  for (const line of [
    '', 'other', 'needed', 'needed --files', 'needed --files a --issue 7', 'needed --issue 7', 'needed --base main', 'needed --issue x --base main',
    'needed --issue 7 --base --checked', 'needed --issue 7 --base main --checked abc', 'needed --issue 7 --base main --pr 9', `needed --checked ${SHA}`,
    'needed --issue 7 --issue 7 --base main', 'verdict', 'verdict --pr 9', 'verdict --issue 7', 'verdict --pr 9 --issue', 'verdict --pr 9 --issue 7 --base main', 'verdict 9 7',
  ]) {
    const result = gate(dir, line.split(' ').filter(Boolean));
    refuses(result, /usage/);
    assert.equal(result.state.calls, 0, line);
  }
});
