import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { run, tempDir, write } from './helpers.mjs';

const TABLE = '| Zone | Paths |\n|---|---|\n';
const check = (t, zones, files, eol = '\n') => {
  const dir = tempDir(t);
  write(dir, 'settings.md', `# Settings\n\n${zones}\n\n## Gates\n\n| not | a zone |\n`.replaceAll('\n', eol));
  return run('scripts/danger-check.mjs', ['--files', ...files, '--settings', 'settings.md'], { cwd: dir });
};
const zones = (rows) => `## Danger zones\n\nSome text.\n\n${TABLE}${rows}`;
const says = (result, stdout) => assert.deepEqual([result.status, result.stdout.trim()], [0, stdout], result.stderr);
const refuses = (result, message) => {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
};

test('matches GitHub-style globs, one line per zone', (t) => {
  const rows = '| `db` | `db/migrations/**`, `**/*.sql` |\n| `ci` | `.github/workflows/**` |\n| `deps` | `package.json` |';
  says(check(t, zones(rows), ['src/app.ts', 'docs/db.md']), 'clear');
  says(check(t, zones(rows), ['db/migrations/a/1.cs', 'x/y.sql', 'web/package.json']),
    'DANGER db: db/migrations/a/1.cs, x/y.sql\nDANGER deps: web/package.json');
});

test('reads settings with CRLF line endings', (t) => {
  says(check(t, zones('| `db` | `db/**` |'), ['db/a'], '\r\n'), 'DANGER db: db/a');
});

test('the pipeline settings are always a zone', (t) => {
  says(check(t, zones(''), ['.claude/settings.json']), 'DANGER pipeline-config: .claude/settings.json');
});

test('the config of the UI check is in that zone too', (t) => {
  says(check(t, zones(''), ['.claude/ui-check.json', 'web/ui-check.json']), 'DANGER pipeline-config: .claude/ui-check.json');
});

test('a table with no rows means no zones, and a placeholder row is skipped', (t) => {
  says(check(t, zones(''), ['a.txt']), 'clear');
  says(check(t, zones('| `<auth>` | `<src/auth/**>` |\n| `ci` | `ci/**` |'), ['ci/a']), 'DANGER ci: ci/a');
});

test('accepts paths split by <br>, brackets in a path, and a third column', (t) => {
  says(check(t, zones('| auth | `a/**`<br>`app/[id]/**` | the login code |'), ['app/[id]/page.tsx']), 'DANGER auth: app/[id]/page.tsx');
});

test('refuses what it cannot read instead of printing clear', (t) => {
  refuses(check(t, '## Something else', ['a']), /no "## Danger zones" section/);
  refuses(check(t, '## Danger zones\n\n- `db/**`', ['db/a']), /needs a table/);
  refuses(check(t, zones('| db | db/** |'), ['db/a']), /in backticks/);
  refuses(check(t, zones('| `db` | `db/**`, infra/** |'), ['infra/a']), /in backticks/);
  refuses(check(t, zones('| `db` | `{db,infra}/**` |'), ['db/a']), /not supported/);
  refuses(check(t, zones('| `db` | `db/**, infra/**` |'), ['db/a']), /not supported/);
  refuses(check(t, zones('| `db` | `!db/**` |'), ['db/a']), /not supported/);
  refuses(check(t, zones('| | `db/**` |'), ['db/a']), /no name/);
});

test('refuses when there is no settings file', (t) => {
  refuses(run('scripts/danger-check.mjs', ['--files', 'a'], { cwd: tempDir(t) }), /not found/);
});

// A stand-in `gh` that prints what GitHub's API would. Windows cannot run a script named `gh`.
const pr = (t, output, status = 0) => {
  const dir = tempDir(t);
  write(dir, 'settings.md', zones('| `db` | `db/**` |'));
  write(dir, 'output', output);
  write(dir, 'bin/gh', `#!/bin/sh\necho "$@" > "${dir}/args"\ncat "${dir}/output"\nexit ${status}\n`);
  fs.chmodSync(path.join(dir, 'bin/gh'), 0o755);
  const result = run('scripts/danger-check.mjs', ['--pr', '7', '--settings', 'settings.md'],
    { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } });
  return { result, args: fs.readFileSync(path.join(dir, 'args'), 'utf8') };
};
const skip = process.platform === 'win32' && 'needs a shell script on PATH';

test('--pr counts a file moved out of a zone', { skip }, (t) => {
  const { result, args } = pr(t, '["src/a.sql","db/a.sql"]\n["README.md"]\n');
  says(result, 'DANGER db: db/a.sql');
  assert.match(args, /pulls\/7\/files.*--paginate/);
});

test('--pr refuses when gh fails, or when GitHub cuts the list short', { skip }, (t) => {
  refuses(pr(t, '', 1).result, /could not list the files/);
  refuses(pr(t, '["a"]\n'.repeat(3000)).result, /first 3000/);
});
