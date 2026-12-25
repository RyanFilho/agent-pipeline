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
// loosen its own check. One zone is always on: the pipeline's own settings and permissions, and the
// commands of the UI check.
// A renamed file counts under its old path and its new one.
//
// Prints `clear`, or one `DANGER <zone>: <file>, <file>` line per zone. Exit 0 either way;
// exit 1, with nothing on stdout, when the files or any part of the zones table cannot be read:
// a zone this script does not understand must never read as `clear`.
import { filesOfPr, matchRules, readRules, tidy } from './path-rules.mjs';

const ALWAYS = { name: 'pipeline-config', globs: ['.claude/agent-pipeline.md', '.claude/settings.json', '.claude/ui-check.json'] };
const TABLE = { heading: 'Danger zones', row: 'danger zone', rows: 'zones', columns: 'Zone and Paths' };

const args = process.argv.slice(2);
const at = (name) => args.indexOf(name);

const changedFiles = () => {
  if (at('--pr') >= 0) {
    const pr = args[at('--pr') + 1];
    if (!/^\d+$/.test(pr ?? '')) throw new Error('--pr needs a pull request number');
    return filesOfPr(pr);
  }
  if (at('--files') < 0) throw new Error('usage: node danger-check.mjs (--pr <number> | --files <path> ...) [--settings <file>]');
  return tidy(args.slice(at('--files') + 1).filter((a, i, rest) => a !== '--settings' && rest[i - 1] !== '--settings'));
};

try {
  const files = changedFiles();
  const zones = [ALWAYS, ...readRules(at('--settings') >= 0 ? args[at('--settings') + 1] : '.claude/agent-pipeline.md', TABLE)];
  const hits = matchRules(zones, files).map((zone) => `DANGER ${zone.name}: ${zone.files.join(', ')}`);
  console.log(hits.length ? hits.join('\n') : 'clear');
} catch (error) {
  console.error(`danger-check: ${error.message}`);
  process.exit(1);
}
