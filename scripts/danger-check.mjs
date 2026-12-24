#!/usr/bin/env node
// Matches a set of changed files against the project's danger zones, so the stop for a risky
// change does not depend on a model noticing it.
//
//   node danger-check.mjs --pr <number>          the files of a pull request (asks gh)
//   node danger-check.mjs --files <path> ...     the paths given
//   [--settings <file>]                          default: .claude/agent-pipeline.md in the cwd
//
// Zones are the rows of the table under "## Danger zones" in the settings file:
//
//   | Zone | Paths |
//   |---|---|
//   | `migrations` | `db/migrations/**`, `**/*.sql` |
//
// The settings are read from the working directory, not from the pull request, so a PR cannot
// loosen its own check. One zone is always on: the pipeline's own settings and permissions.
// A renamed file counts under its old path and its new one.
//
// Prints `clear`, or one `DANGER <zone>: <file>, <file>` line per zone. Exit 0 either way;
// exit 1, with nothing on stdout, when the files or any part of the zones table cannot be read:
// a zone this script does not understand must never read as `clear`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const fail = (message) => { console.error(`danger-check: ${message}`); process.exit(1); };
const at = (name) => args.indexOf(name);
const settingsPath = at('--settings') >= 0 ? args[at('--settings') + 1] : '.claude/agent-pipeline.md';

let files;
if (at('--pr') >= 0) {
  const pr = args[at('--pr') + 1];
  if (!/^\d+$/.test(pr ?? '')) fail('--pr needs a pull request number');
  try {
    // Not `gh pr diff --name-only`: it leaves out the old path of a renamed file.
    const rows = execFileSync('gh', ['api', `repos/{owner}/{repo}/pulls/${pr}/files?per_page=100`, '--paginate',
      '--jq', '.[] | [.filename, (.previous_filename // empty)] | @json'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    files = rows.split('\n').filter((row) => row.trim()).map((row) => JSON.parse(row));
  } catch (error) {
    fail(`could not list the files of PR #${pr}: ${(error.stderr || error.message || '').toString().trim()}`);
  }
  if (files.length >= 3000) fail(`PR #${pr} has 3000 files or more, and GitHub lists only the first 3000: check it by hand`);
  files = files.flat();
} else if (at('--files') >= 0) {
  files = args.slice(at('--files') + 1).filter((a, i, rest) => a !== '--settings' && rest[i - 1] !== '--settings');
} else {
  fail('usage: node danger-check.mjs (--pr <number> | --files <path> ...) [--settings <file>]');
}
files = [...new Set(files.map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];

const zones = [{ name: 'pipeline-config', globs: ['.claude/agent-pipeline.md', '.claude/settings.json'] }];
if (!fs.existsSync(settingsPath)) fail(`${settingsPath} not found: run /agent-pipeline:adopt first`);
const section = fs.readFileSync(settingsPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '').split(/^## /m).find((s) => /^Danger zones\b/i.test(s));
if (!section) fail(`${settingsPath} has no "## Danger zones" section: run /agent-pipeline:adopt to add it`);

const rows = section.split('\n').map((line) => line.trim()).filter((line) => line.includes('|'))
  .map((line) => line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
const divider = rows.findIndex((cells) => cells.every((cell) => /^:?-+:?$/.test(cell)));
if (divider !== 1) fail(`"## Danger zones" in ${settingsPath} needs a table with the columns Zone and Paths; with no zones, keep the header and leave the rows out`);
for (const cells of rows.slice(2)) {
  const bad = (why) => fail(`cannot read this danger zone in ${settingsPath}: "| ${cells.join(' | ')} |": ${why}`);
  const paths = (cells[1] ?? '').replace(/<br\s*\/?>/gi, ', ');
  // A row still holding the template's <placeholder> is not a zone.
  if (/<[^>]*>/.test(cells[0] + paths)) continue;
  const name = cells[0].replace(/`/g, '').trim();
  const globs = [...paths.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  if (!name) bad('it has no name');
  if (!globs.length) bad('put each path in backticks');
  if (paths.replace(/`[^`]+`/g, '').replace(/\band\b/g, '').replace(/[\s,]/g, '')) bad('put each path in backticks, separated by commas, and notes in a third column');
  for (const glob of globs) if (/[{},]|^!/.test(glob)) bad(`\`${glob}\` uses {a,b}, a comma or !, which are not supported: list each path on its own`);
  zones.push({ name, globs });
}

// GitHub-style globs: `*` stays inside a folder, `**` crosses folders, `?` is one character, and
// a pattern without a slash matches that name in any folder.
const toRegExp = (glob) => {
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

const hits = [];
for (const zone of zones) {
  const patterns = zone.globs.map(toRegExp);
  const matched = files.filter((f) => patterns.some((p) => p.test(f)));
  if (matched.length) hits.push(`DANGER ${zone.name}: ${matched.join(', ')}`);
}
console.log(hits.length ? hits.join('\n') : 'clear');
