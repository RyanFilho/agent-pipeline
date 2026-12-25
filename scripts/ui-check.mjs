#!/usr/bin/env node
// Builds and serves a web app, opens its pages in Chromium, Firefox and WebKit at each size, and
// says in a few lines whether they load without errors and without sideways scrolling.
//
//   node ui-check.mjs [--new-commands]
//
// It reads .claude/ui-check.json from the working directory: see ui-check/config.mjs for its fields.
// The commands come only from that file, and must be those on the default branch. `--new-commands`
// lifts that, for a person who has read them.
//
//   UI check: FAIL on <sha>
//   PASS page errors
//   FAIL sideways scroll: /orders, webkit, phone (+2 more)
//   Report: .ui-check/<run>/report.json
//
// ui-gate.mjs reads the first line, so its form is exact. It ends in ` with uncommitted changes`
// when the files were not those of the commit.
//
// Exit 0 when all passed, 2 when a check failed, and 1, with the reason on stderr and nothing on
// stdout, when the check could not run. Whatever happens, it stops the app and the browsers.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runToEnd, serveApp } from './ui-check/app.mjs';
import { readConfig, refuseNewCommands } from './ui-check/config.mjs';
import { CHECKS, checkPages } from './ui-check/pages.mjs';
import { checkNode, loadPlaywright } from './ui-check/tools.mjs';

const REPORTS = '.ui-check';
const CLEAN_UP_MS = 12000;

// A path or a name from the config must not look like a line of this script's own.
const printable = (text) => text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, '?').slice(0, 200);

const git = (...args) => {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    throw new Error(`git ${args[0]} failed: ${(error.stderr || error.message).toString().trim()}`);
  }
};
const head = () => git('rev-parse', '--verify', 'HEAD^{commit}');
const isChanged = () => git('status', '--porcelain', '--untracked-files=normal') !== '';

const newFolder = () => {
  fs.mkdirSync(REPORTS, { recursive: true });
  fs.writeFileSync(path.join(REPORTS, '.gitignore'), '*\n');
  const time = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const folder = `${REPORTS}/${time}-${crypto.randomBytes(3).toString('hex')}`;
  fs.mkdirSync(folder);
  return folder;
};

const summary = (results) => CHECKS.map((check) => {
  const [first, ...more] = results.filter(({ problems }) => problems.some((problem) => problem.check === check));
  if (!first) return `PASS ${check}`;
  return `FAIL ${check}: ${[first.page, first.browser, first.size].map(printable).join(', ')}${more.length ? ` (+${more.length} more)` : ''}`;
});

const check = async (run, args) => {
  if (args.some((arg) => arg !== '--new-commands')) throw new Error('usage: node ui-check.mjs [--new-commands]');
  checkNode();
  const config = readConfig();
  if (!args.length) refuseNewCommands(config);
  const env = { ...process.env };
  const playwright = await loadPlaywright(run);

  const limit = config.timeoutMinutes;
  setTimeout(() => run.stop(`the limit of ${limit} minutes ("timeoutMinutes") was reached`), limit * 60000);
  const sha = head();
  let changed = isChanged();
  if (config.build) await runToEnd(run, '"build"', config.build, { env });
  const { base, server } = await serveApp(run, config, env);
  const folder = newFolder();
  const results = await checkPages(run, { playwright, config, base, server, folder });

  // Somebody may have edited or committed during the run, and then the pages were not those of `sha`.
  if (head() !== sha) throw new Error('another commit was checked out during the check: run it again');
  changed ||= isChanged();
  const failed = results.some(({ problems }) => problems.length);
  const verdict = failed ? 'FAIL' : 'PASS';
  const report = `${folder}/report.json`;
  fs.writeFileSync(report, `${JSON.stringify({ result: verdict, commit: sha, uncommittedChanges: changed, sizes: config.sizes, results }, null, 2)}\n`);
  return {
    code: failed ? 2 : 0,
    text: [`UI check: ${verdict} on ${sha}${changed ? ' with uncommitted changes' : ''}`, ...summary(results), `Report: ${report}`].join('\n'),
  };
};

const controller = new AbortController();
const cleanUps = [];
const run = {
  signal: controller.signal,
  stop: (why) => controller.abort(new Error(why)),
  /** Runs at the end, whatever the outcome, the last one first. */
  onEnd: (cleanUp) => cleanUps.push(cleanUp),
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => run.stop(`stopped by ${signal}`));
process.on('uncaughtException', (error) => run.stop(error?.stack ?? String(error)));

const stopped = new Promise((_, reject) => {
  run.signal.addEventListener('abort', () => reject(run.signal.reason));
});
let outcome;
try {
  outcome = await Promise.race([check(run, process.argv.slice(2)), stopped]);
} catch (error) {
  outcome = { code: 1, error: `ui-check: ${error.message}` };
}
// From here on, what is left of the check above can start nothing new.
run.stop('the check has ended');
while (cleanUps.length) {
  const cleanUp = cleanUps.pop();
  let timer;
  const patience = new Promise((resolve) => { timer = setTimeout(resolve, CLEAN_UP_MS); });
  await Promise.race([Promise.resolve().then(cleanUp).catch(() => {}), patience]);
  clearTimeout(timer);
}
const [stream, text] = outcome.error ? [process.stderr, outcome.error] : [process.stdout, outcome.text];
stream.write(`${text}\n`, () => process.exit(outcome.code));
