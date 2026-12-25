// Reads .claude/ui-check.json, and says whether its commands are the ones on the default branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const CONFIG = '.claude/ui-check.json';
const SETTINGS = '.claude/agent-pipeline.md';
const COMMANDS = ['build', 'serve'];
const BROWSERS = ['chromium', 'firefox', 'webkit'];

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isPath = (value) => isText(value) && /^\/(?![/\\])/.test(value);
const isList = (value, of) => Array.isArray(value) && value.length > 0 && value.every(of);
// A day at most: a longer timer would overflow, and then fire at once.
const isUpTo = (max) => (value) => typeof value === 'number' && value > 0 && value <= max;
const isPixels = (value) => Number.isInteger(value) && value > 0 && value <= 10000;
const isSizes = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length > 0
  && Object.entries(value).every(([name, size]) => name.trim() && Array.isArray(size) && size.length === 2 && size.every(isPixels));

const isUrl = (value) => {
  if (!isText(value) || !value.includes('{port}')) return false;
  let url;
  try { url = new URL(withPort(value, 12345)); } catch { return false; }
  return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.port === '12345' && !url.username && !url.password && !url.search && !url.hash;
};

// Each field: whether a value will do, what it must be, and its default. No default: `required`, or left out.
const FIELDS = {
  build: { ok: isText, must: 'a command' },
  serve: { ok: isText, must: 'a command', required: true },
  url: { ok: isUrl, must: 'a base URL on localhost or 127.0.0.1 with {port} as its port', fallback: 'http://localhost:{port}' },
  ready: { ok: isPath, must: 'a path that starts with one /', fallback: '/' },
  readySeconds: { ok: isUpTo(86400), must: 'a number of seconds above 0, at most 86400', fallback: 120 },
  timeoutMinutes: { ok: isUpTo(1440), must: 'a number of minutes above 0, at most 1440', fallback: 15 },
  pages: { ok: (value) => isList(value, isPath), must: 'a list of paths that each start with one /', required: true },
  browsers: { ok: (value) => isList(value, (name) => BROWSERS.includes(name)), must: `a list of any of ${BROWSERS.join(', ')}`, fallback: BROWSERS },
  sizes: { ok: isSizes, must: 'names with [width, height] in pixels, such as {"phone": [390, 844]}', fallback: { phone: [390, 844], desktop: [1440, 900] } },
};

export const withPort = (text, port) => text.replaceAll('{port}', String(port));

const parse = (text) => {
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('it must hold one object');
  return value;
};

export const readConfig = () => {
  let text;
  try {
    text = fs.readFileSync(CONFIG, 'utf8');
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `${CONFIG} not found in ${process.cwd()}` : `cannot read ${CONFIG}: ${error.message}`);
  }
  let given;
  try { given = parse(text); } catch (error) { throw new Error(`cannot read ${CONFIG}: ${error.message}`); }

  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(FIELDS, name)) throw new Error(`${CONFIG}: unknown field ${JSON.stringify(name)}`);
  }
  const config = {};
  for (const [name, { ok, must, required, fallback }] of Object.entries(FIELDS)) {
    if (Object.hasOwn(given, name)) {
      if (!ok(given[name])) throw new Error(`${CONFIG}: "${name}" must be ${must}`);
      config[name] = given[name];
    } else {
      if (required) throw new Error(`${CONFIG}: "${name}" is missing: it must be ${must}`);
      config[name] = fallback;
    }
  }
  for (const name of ['pages', 'browsers']) config[name] = [...new Set(config[name])];
  return config;
};

/**
 * Refuses a command that is not the one on the default branch: a lane runs this script without a
 * prompt, so a branch must not be able to bring commands of its own.
 */
export const refuseNewCommands = (config) => {
  let settings = '';
  try { settings = fs.readFileSync(SETTINGS, 'utf8'); } catch { /* the message below covers it */ }
  const branch = settings.match(/^[-*] \*\*Default branch:\*\* `([\w./-]+)`/m)?.[1];
  if (!branch) throw new Error(`cannot read the *Default branch* in ${SETTINGS}, so the commands cannot be compared with it`);
  // The branch under check can change the settings, and could name itself there. What the remote's
  // default branch is stands in the clone, where no commit reaches it.
  let actual;
  try {
    actual = execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().replace('refs/remotes/origin/', '');
  } catch {
    throw new Error('this clone does not say what the default branch of origin is, so the commands cannot be compared with it. `git remote set-head origin --auto` asks the remote. Nothing was run.');
  }
  if (actual !== branch) throw new Error(`the *Default branch* in ${SETTINGS} is ${branch}, but that of origin is ${actual}. Nothing was run.`);

  let known = null;
  try {
    // The full name of the ref, because a local branch or tag may also be called origin/<branch>.
    known = parse(execFileSync('git', ['show', `refs/remotes/origin/${branch}:./${CONFIG}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { /* no copy that can be read, so every command is new */ }
  const changed = COMMANDS.filter((name) => config[name] !== known?.[name]);
  if (!changed.length) return;
  throw new Error([
    known ? `${CONFIG}: ${changed.join(' and ')} not the same as on origin/${branch}. Nothing was run.`
      : `${CONFIG}: no copy on origin/${branch} to compare ${changed.join(' and ')} with. Nothing was run.`,
    ...changed.map((name) => `  ${name}: ${config[name] === undefined ? '(removed)' : JSON.stringify(config[name])}`),
    'A person who has read them can allow them with --new-commands.',
  ].join('\n'));
};
