#!/usr/bin/env node
// Says whether a change needs a UI check, and whether the check that a PR reports still holds, so
// that neither depends on a model. It decides, and runs no check itself.
//
//   node ui-gate.mjs needed --files <path> ...           the paths given
//   node ui-gate.mjs needed --issue <n> --base <ref>     the issue's labels, and the files committed
//                                                        since the merge base of <ref> and HEAD
//     [--checked <sha>]                                  a check ran on <sha>: is a new one needed?
//   node ui-gate.mjs verdict --pr <m> --issue <n>        the result in the body of a PR
//
// A check is needed when the issue has the label `ui-check`, or when a changed file matches the
// table under "## UI check paths" in .claude/agent-pipeline.md, read from the working directory:
//
//   | Name | Paths |
//   |---|---|
//   | `screens` | `src/pages/**`, `src/components/**` |
//
// A PR reports a check in one line of its body, `UI check: PASS on <sha>` or `UI check: FAIL on
// <sha>`, with ` with uncommitted changes` at the end when the files were not those of the commit.
//
// `needed` prints NOT NEEDED, or one NEEDED line per reason. `verdict` prints one line: NOT NEEDED,
// MISSING, FAILED, OLDER or PASSED. Exit 0 for each of them; exit 1, with nothing on stdout, when
// anything could not be read: an error must never read as NOT NEEDED or PASSED.
import { execFileSync } from 'node:child_process';
import { gh } from './claim.mjs';
import { filesOfPr, matchRules, readRules, tidy } from './path-rules.mjs';

const LABEL = 'ui-check';
const SETTINGS = '.claude/agent-pipeline.md';
const TABLE = { heading: 'UI check paths', row: 'UI check path', rows: 'paths', columns: 'Name and Paths' };
const REPO = 'repos/{owner}/{repo}';
const NOT_AN_ANCESTOR = 'that commit is not in the history of the head commit';

// A file's name may hold a line break, which must not look like a line of this script's own.
const printable = (text) => text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, '?');

/**
 * Why a result no longer holds, or null when it does. `whole` is every file of the change, and
 * `since` what came after the commit that was checked: `{ files }`, or `{ why }` when that commit
 * cannot count. For the same commit, `files` is empty.
 */
const whyOlder = (rules, whole, since) => {
  if (since.why) return since.why;
  const matching = [...new Set(matchRules(rules, since.files).flatMap((hit) => hit.files))];
  // Without a match in the whole change only the label asks for the check, and any file counts.
  const ending = matchRules(rules, whole).length ? matching : since.files;
  return ending.length ? `changed since: ${ending.join(', ')}` : null;
};

const git = (args, options = {}) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['pipe', 'pipe', 'pipe'], ...options });
  } catch (error) {
    throw Object.assign(new Error(`git ${args[0]} failed: ${(error.stderr || error.message || '').toString().trim()}`), { status: error.status });
  }
};
// Without rename detection a moved file is one deleted and one added, which gives both names.
const filesBetween = (from, to) =>
  tidy(git(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to]).split('\0'));

const sinceInGit = (sha, head) => {
  // Unlike the other ways to ask, this one tells an unknown commit from a git that failed.
  if (/ missing$/.test(git(['cat-file', '--batch-check'], { input: `${sha}^{commit}\n` }).trim())) return { why: NOT_AN_ANCESTOR };
  try {
    git(['merge-base', '--is-ancestor', sha, head]);
  } catch (error) {
    if (error.status === 1) return { why: NOT_AN_ANCESTOR };
    throw error;
  }
  return { files: filesBetween(sha, head) };
};

// From GitHub, because the lead's checkout may not have the commits.
const sinceOnGitHub = (sha, head) => {
  if (sha === head) return { files: [] };
  let answer;
  try {
    answer = JSON.parse(gh(`${REPO}/compare/${sha}...${head}`, '--jq', '{status, files: [.files[] | {filename, previous_filename}]}'));
  } catch (error) {
    if (error.notFound) return { why: NOT_AN_ANCESTOR };
    throw error;
  }
  if (answer.status !== 'ahead' && answer.status !== 'identical') return { why: NOT_AN_ANCESTOR };
  if (answer.files.length >= 300) return { why: '300 files or more changed since, and GitHub lists only the first 300' };
  return { files: tidy(answer.files.flatMap((file) => [file.filename, file.previous_filename ?? ''])) };
};

const hasLabel = (n) => {
  const issue = JSON.parse(gh(`${REPO}/issues/${n}`));
  if (issue.pull_request) throw new Error(`#${n} is a pull request, not an issue`);
  return issue.labels.some((label) => label.name === LABEL);
};

const needed = ({ files, issue, base, checked }) => {
  const rules = readRules(SETTINGS, TABLE);
  const labelled = issue ? hasLabel(issue) : false;
  let whole = files;
  let head;
  if (issue) {
    head = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    whole = filesBetween(git(['merge-base', base, head]).trim(), head);
  }
  const reasons = [
    ...(labelled ? ['NEEDED label'] : []),
    ...matchRules(rules, whole).map((hit) => `NEEDED ${hit.name}: ${hit.files.join(', ')}`),
  ];
  if (!reasons.length || (checked && !whyOlder(rules, whole, sinceInGit(checked, head)))) return 'NOT NEEDED';
  return reasons.map(printable).join('\n');
};

const verdict = ({ pr, issue }) => {
  const rules = readRules(SETTINGS, TABLE);
  const labelled = hasLabel(issue);
  const { body, head } = JSON.parse(gh(`${REPO}/pulls/${pr}`));
  const whole = filesOfPr(pr);
  if (!labelled && !matchRules(rules, whole).length) return 'NOT NEEDED';

  const results = (body ?? '').split(/\r?\n/)
    .map((line) => line.match(/^UI check: (PASS|FAIL) on ([0-9a-fA-F]{40})( with uncommitted changes)?$/))
    .filter(Boolean);
  // Any second result line makes it unclear which one counts, also one with uncommitted changes.
  if (results.length !== 1 || results[0][3]) return 'MISSING';
  const sha = results[0][2].toLowerCase();
  if (results[0][1] === 'FAIL') return `FAILED ${sha}`;
  const why = whyOlder(rules, whole, sinceOnGitHub(sha, head.sha));
  return why ? printable(`OLDER ${sha}: ${why}`) : `PASSED ${sha}`;
};

const USAGE = 'usage: node ui-gate.mjs needed --files <path> ... | needed --issue <n> --base <ref> [--checked <sha>] | verdict --pr <m> --issue <n>';
const NUMBER = /^[1-9]\d*$/;
const FORMATS = { '--issue': NUMBER, '--pr': NUMBER, '--base': /^[^-]/, '--checked': /^[0-9a-fA-F]{40}$/ };
const parse = ([command, ...args]) => {
  if (command === 'needed' && args[0] === '--files') {
    const files = tidy(args.slice(1));
    if (!files.length || args.slice(1).some((arg) => arg.startsWith('--'))) throw new Error(USAGE);
    return { files };
  }
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i], args[i + 1] ?? ''];
    if (!Object.hasOwn(FORMATS, name) || Object.hasOwn(options, name.slice(2))) throw new Error(USAGE);
    if (!FORMATS[name].test(value)) throw new Error(`${name} cannot be "${value}"\n${USAGE}`);
    options[name.slice(2)] = value;
  }
  const given = Object.keys(options).filter((name) => command !== 'needed' || name !== 'checked').sort().join();
  if (given !== { needed: 'base,issue', verdict: 'issue,pr' }[command]) throw new Error(USAGE);
  return options;
};

try {
  const [command] = process.argv.slice(2);
  const options = parse(process.argv.slice(2));
  console.log(command === 'needed' ? needed(options) : verdict(options));
} catch (error) {
  console.error(`ui-gate: ${error.message}`);
  process.exit(1);
}
