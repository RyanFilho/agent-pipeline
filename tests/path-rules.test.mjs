import assert from 'node:assert/strict';
import test from 'node:test';
import { matchRules, readRules, tidy, toRegExp } from '../scripts/path-rules.mjs';
import { run, tempDir, write } from './helpers.mjs';

const SCRIPTS = [
  { script: 'scripts/danger-check.mjs', args: ['--files'], heading: 'Danger zones', row: 'danger zone', hit: 'DANGER', none: 'clear' },
  { script: 'scripts/ui-gate.mjs', args: ['needed', '--files'], heading: 'UI check paths', row: 'UI check path', hit: 'NEEDED', none: 'NOT NEEDED' },
];

for (const { script, args, heading, row, hit, none } of SCRIPTS) {
  const check = (t, settings, files) => {
    const dir = tempDir(t);
    if (settings !== null) write(dir, '.claude/agent-pipeline.md', settings);
    return run(script, [...args, ...files], { cwd: dir });
  };
  const table = (rows) => `# Settings\n\n## ${heading}\n\nText.\n\n| Name | Paths |\n|---|---|\n${rows}\n\n## Gates\n\n| not | a row |\n`;
  const says = (result, stdout) => assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${stdout}\n`, '']);
  const prefix = script.match(/([\w-]+)\.mjs/)[1];

  test(`${prefix}: reads the table`, (t) => {
    const rows = '| `web` | `src/pages/**`<br>`*.css` | a note |\n| `<name>` | `<path>` |\n| api | `api/**` and `rpc/**` |';
    says(check(t, table(rows), ['./src/pages/a.tsx', 'x\\b.css', 'rpc/c', 'README.md']), `${hit} web: src/pages/a.tsx, x/b.css\n${hit} api: rpc/c`);
    says(check(t, table(rows).replaceAll('\n', '\r\n'), ['api/a']), `${hit} api: api/a`);
    says(check(t, table(rows), ['README.md']), none);
    says(check(t, table(''), ['src/pages/a.tsx']), none);
  });

  test(`${prefix}: refuses a table it cannot read, with its own prefix`, (t) => {
    for (const [settings, message] of [
      [null, 'not found'],
      ['## Something else\n', `no "## ${heading}" section`],
      [`## ${heading}\n\n- \`src/**\`\n`, 'needs a table'],
      [table('| `web` | src/** |'), `cannot read this ${row} .*in backticks`],
      [table('| `web` | `src/**`, app/** |'), 'in backticks'],
      [table('| `web` | `{src,app}/**` |'), 'not supported'],
      [table('| `web` | `!src/**` |'), 'not supported'],
      [table('| | `src/**` |'), 'no name'],
    ]) {
      const result = check(t, settings, ['src/a']);
      assert.deepEqual([result.status, result.stdout], [1, ''], message);
      assert.match(result.stderr, new RegExp(`^${prefix}: .*${message}`));
    }
  });
}

test('tidies paths, and lists each one once', () => {
  assert.deepEqual(tidy(['./a\\b', 'a/b', ' c ', '']), ['a/b', 'c']);
});

test('turns a glob into a pattern', () => {
  for (const [glob, yes, no] of [
    ['src/*.ts', 'src/a.ts', 'src/a/b.ts'],
    ['src/**/a.ts', 'src/a.ts', 'src/b.ts'],
    ['src/', 'src/a/b', 'web/src/a'],
    ['a?.md', 'docs/ab.md', 'docs/abc.md'],
    ['app/[id]/x+y', 'app/[id]/x+y', 'app/i/xxy'],
  ]) {
    assert.match(yes, toRegExp(glob));
    assert.doesNotMatch(no, toRegExp(glob));
  }
});

test('throws instead of ending the process, and gives only the rules that match', () => {
  assert.throws(() => readRules('no/such/file', { heading: 'X' }), /^Error: no\/such\/file not found/);
  const rules = [{ name: 'a', globs: ['a/**'] }, { name: 'b', globs: ['b/**'] }];
  assert.deepEqual(matchRules(rules, ['b/1', 'c']), [{ name: 'b', files: ['b/1'] }]);
});
