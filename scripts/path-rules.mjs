// What the scripts that match changed files against the project's settings share: danger-check.mjs
// and ui-gate.mjs. It throws on anything it cannot read, and each script prints that with its own
// prefix: a table or a list of files that is not understood must never read as "no match".
//
// The rules are the rows of a table under a `## ` heading in the settings file:
//
//   | Zone | Paths |
//   |---|---|
//   | `migrations` | `db/migrations/**`, `**/*.sql` |
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** Paths as the patterns expect them: forward slashes, no leading `./`, each one once. */
export const tidy = (files) =>
  [...new Set(files.map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];

// GitHub-style globs: `*` stays inside a folder, `**` crosses folders, `?` is one character, and
// a pattern without a slash matches that name in any folder.
export const toRegExp = (glob) => {
  let g = glob.replace(/^\.?\//, '');
  if (g.endsWith('/')) g += '**';
  if (!g.includes('/')) g = `**/${g}`;
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
};

/** The rules that match some of the files, as `{ name, files }`, in the order of the rules. */
export const matchRules = (rules, files) => rules
  .map(({ name, globs }) => {
    const patterns = globs.map(toRegExp);
    return { name, files: files.filter((f) => patterns.some((p) => p.test(f))) };
  })
  .filter((hit) => hit.files.length);

/**
 * The rows of the table under `## <heading>`, as `{ name, globs }`. The other words are for the
 * error messages: what one row is, what the rows are together, and the names of the two columns.
 */
export const readRules = (settingsPath, { heading, row, rows, columns }) => {
  if (!fs.existsSync(settingsPath)) throw new Error(`${settingsPath} not found: run /agent-pipeline:adopt first`);
  const section = fs.readFileSync(settingsPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '').split(/^## /m)
    .find((s) => new RegExp(`^${heading}\\b`, 'i').test(s));
  if (!section) throw new Error(`${settingsPath} has no "## ${heading}" section: run /agent-pipeline:adopt to add it`);

  const table = section.split('\n').map((line) => line.trim()).filter((line) => line.includes('|'))
    .map((line) => line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  const divider = table.findIndex((cells) => cells.every((cell) => /^:?-+:?$/.test(cell)));
  if (divider !== 1) throw new Error(`"## ${heading}" in ${settingsPath} needs a table with the columns ${columns}; with no ${rows}, keep the header and leave the rows out`);

  const rules = [];
  for (const cells of table.slice(2)) {
    const bad = (why) => { throw new Error(`cannot read this ${row} in ${settingsPath}: "| ${cells.join(' | ')} |": ${why}`); };
    const paths = (cells[1] ?? '').replace(/<br\s*\/?>/gi, ', ');
    // A row still holding the template's <placeholder> is not a rule.
    if (/<[^>]*>/.test(cells[0] + paths)) continue;
    const name = cells[0].replace(/`/g, '').trim();
    const globs = [...paths.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    if (!name) bad('it has no name');
    if (!globs.length) bad('put each path in backticks');
    if (paths.replace(/`[^`]+`/g, '').replace(/\band\b/g, '').replace(/[\s,]/g, '')) bad('put each path in backticks, separated by commas, and notes in a third column');
    for (const glob of globs) if (/[{},]|^!/.test(glob)) bad(`\`${glob}\` uses {a,b}, a comma or !, which are not supported: list each path on its own`);
    rules.push({ name, globs });
  }
  return rules;
};

/** The files of a pull request, a moved one under its old path and its new one. */
export const filesOfPr = (pr) => {
  let files;
  try {
    // Not `gh pr diff --name-only`: it leaves out the old path of a renamed file.
    const rows = execFileSync('gh', ['api', `repos/{owner}/{repo}/pulls/${pr}/files?per_page=100`, '--paginate',
      '--jq', '.[] | [.filename, (.previous_filename // empty)] | @json'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    files = rows.split('\n').filter((row) => row.trim()).map((row) => JSON.parse(row));
  } catch (error) {
    throw new Error(`could not list the files of PR #${pr}: ${(error.stderr || error.message || '').toString().trim()}`);
  }
  if (files.length >= 3000) throw new Error(`PR #${pr} has 3000 files or more, and GitHub lists only the first 3000: check it by hand`);
  return tidy(files.flat());
};
