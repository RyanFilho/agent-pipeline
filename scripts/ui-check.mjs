#!/usr/bin/env node
// Builds and serves a web app, opens its pages in Chromium, Firefox and WebKit at each size, and
// says in a few lines whether they load without errors, sideways scrolling and accessibility problems.
// Then it runs the project's own tests against the app, if the config names them.
//
//   node ui-check.mjs [--new-commands]
//
// It reads .claude/ui-check.json from the working directory: see ui-check/config.mjs for its fields.
// The commands come only from that file, and must be those on the default branch, and so must the
// environment variables that the sign-in uses. `--new-commands` lifts that, for a person who has read them.
//
//   UI check: FAIL on <sha>
//   PASS page errors
//   FAIL sideways scroll: /orders, webkit, phone (+2 more)
//   FAIL accessibility: image-alt, /orders, chromium, phone (+4 more), 2 below serious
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
import { setTimeout as sleep } from 'node:timers/promises';
import { runToEnd, serveApp, start } from './ui-check/app.mjs';
import { readConfig, refuseNewCommands } from './ui-check/config.mjs';
import { CHECKS, checkPages } from './ui-check/pages.mjs';
import { takeSecrets } from './ui-check/sign-in.mjs';
import { checkNode, loadTools } from './ui-check/tools.mjs';

const REPORTS = '.ui-check';
const CLEAN_UP_MS = 12000;

// A path or a name from the config must not look like a line of this script's own.
const printable = (text) => run.secrets.mask(text).replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, '?').slice(0, 200);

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

const summary = (results, { failOn }) => CHECKS.map((check) => {
  // One per page, browser and size, and for accessibility also one per rule.
  const [first, ...more] = results.flatMap((result) => {
    const found = result.problems.filter((problem) => problem.check === check);
    return (check === 'accessibility' ? found : found.slice(0, 1)).map(({ rule }) => ({ ...result, rule }));
  });
  const milder = check === 'accessibility' ? results.flatMap(({ notes }) => notes).filter(({ why }) => why !== 'ignored').length : 0;
  const counted = milder ? `, ${milder} below ${failOn}` : '';
  if (!first) return `PASS ${check}${counted}`;
  const where = [first.rule, first.page + (first.signedIn ? ' (signed in)' : ''), first.browser, first.size].filter(Boolean);
  return `FAIL ${check}: ${where.map(printable).join(', ')}${more.length ? ` (+${more.length} more)` : ''}${counted}`;
});

// The project's own tests, against the app that is up. Their output goes in the report folder.
const runTests = async (command, { env, base, server, folder }) => {
  const own = { ...env, BASE_URL: base };
  // The project has a Playwright of its own, with browsers of its own.
  delete own.PLAYWRIGHT_BROWSERS_PATH;
  const child = start(run, command, { env: own, keep: 5e6 });
  const { ok, how } = await child.exited;
  // The tests can fail a moment before the end of the app is seen.
  if (!ok) await Promise.race([server.exited, sleep(2000)]);
  const log = `${folder}/tests.log`;
  fs.writeFileSync(log, await child.output());
  if (!ok && server.ended()) throw new Error(`"serve" ${server.ended().how} during "tests".${await server.tail()}`);
  return { ok, how, log };
};

// Everything the pages and the browsers said, without the values of the sign-in.
const masked = (value) => {
  if (typeof value === 'string') return run.secrets.mask(value);
  if (Array.isArray(value)) return value.map(masked);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, inside]) => [name, masked(inside)])) : value;
};

const check = async (run, args) => {
  if (args.some((arg) => arg !== '--new-commands')) throw new Error('usage: node ui-check.mjs [--new-commands]');
  checkNode();
  const config = readConfig();
  // First, because the next line takes the variables that the config names out of the environment.
  // Without the one that keeps Windows from running programs in the working directory, a branch's own
  // git.exe would run.
  if (!args.length) refuseNewCommands(config);
  run.secrets = takeSecrets(config);
  const env = { ...process.env };
  const { playwright, AxeBuilder } = await loadTools(run);

  const limit = config.timeoutMinutes;
  setTimeout(() => run.stop(`the limit of ${limit} minutes ("timeoutMinutes") was reached`), limit * 60000);
  const sha = head();
  let changed = isChanged();
  if (config.build) await runToEnd(run, '"build"', config.build, { env });
  const { base, server } = await serveApp(run, config, env);
  const folder = newFolder();
  const results = await checkPages(run, { playwright, AxeBuilder, config, base, server, folder });
  const tests = config.tests && await runTests(config.tests, { env, base, server, folder });

  // Somebody may have edited or committed during the run, and then the pages were not those of `sha`.
  if (head() !== sha) throw new Error('another commit was checked out during the check: run it again');
  changed ||= isChanged();
  const failed = results.some(({ problems }) => problems.length) || tests?.ok === false;
  const verdict = failed ? 'FAIL' : 'PASS';
  const report = `${folder}/report.json`;
  fs.writeFileSync(report, `${JSON.stringify({ result: verdict, commit: sha, uncommittedChanges: changed, sizes: config.sizes, results: masked(results), ...(tests && { tests }) }, null, 2)}\n`);
  return {
    code: failed ? 2 : 0,
    text: [`UI check: ${verdict} on ${sha}${changed ? ' with uncommitted changes' : ''}`, ...summary(results, config.accessibility),
      ...(tests ? [tests.ok ? 'PASS own tests' : `FAIL own tests: ${tests.how}, see ${tests.log}`] : []), `Report: ${report}`].join('\n'),
  };
};

const controller = new AbortController();
const cleanUps = [];
const run = {
  signal: controller.signal,
  /** The values of the sign-in, once the config is read. */
  secrets: { values: new Map(), mask: String, longest: 0 },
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
  outcome = { code: 1, error: `ui-check: ${run.secrets.mask(error.message)}` };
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
