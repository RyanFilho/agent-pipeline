// Reads .claude/ui-check.json, and says whether its commands are the ones on the default branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const CONFIG = '.claude/ui-check.json';
const SETTINGS = '.claude/agent-pipeline.md';
const COMMANDS = ['install', 'build', 'serve', 'tests'];
const BROWSERS = ['chromium', 'firefox', 'webkit'];
/** How bad axe says a violation is, the mildest first. */
export const IMPACTS = ['minor', 'moderate', 'serious', 'critical'];

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPath = (value) => isText(value) && /^\/(?![/\\])/.test(value);
const isList = (value, of) => Array.isArray(value) && value.length > 0 && value.every(of);
// A day at most: a longer timer would overflow, and then fire at once.
const isUpTo = (max) => (value) => typeof value === 'number' && value > 0 && value <= max;
const isPixels = (value) => Number.isInteger(value) && value > 0 && value <= 10000;
const isSizes = (value) => isObject(value)
  && Object.keys(value).length > 0
  && Object.entries(value).every(([name, size]) => name.trim() && Array.isArray(size) && size.length === 2 && size.every(isPixels));

const isUrl = (value) => {
  if (!isText(value) || !value.includes('{port}')) return false;
  let url;
  try { url = new URL(withPort(value, 12345)); } catch { return false; }
  return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.port === '12345' && !url.username && !url.password && !url.search && !url.hash;
};

// Each field: whether a value will do, what it must be, and its default. No default: `required`, or
// left out. `read` reads what is inside the value.
const PAGE = {
  path: { ok: isPath, must: 'a path that starts with one /', required: true },
  signedIn: { ok: (value) => typeof value === 'boolean', must: 'true or false', fallback: false },
};
const ACCESSIBILITY = {
  failOn: { ok: (value) => IMPACTS.includes(value), must: `one of ${IMPACTS.join(', ')}`, fallback: 'serious' },
  ignore: { ok: (value) => Array.isArray(value) && value.every((id) => isText(id) && /^[\w-]+$/.test(id)), must: 'a list of axe rule ids', fallback: [] },
};
const SIGN_IN_FIELD = {
  selector: { ok: isText, must: 'a selector', required: true },
  env: { ok: (value) => isText(value) && /^[A-Za-z_]\w*$/.test(value), must: 'the name of an environment variable', required: true },
};
const SIGN_IN = {
  path: { ok: isPath, must: 'a path that starts with one /', required: true },
  fields: {
    ok: (value) => isList(value, isObject), must: 'a list of {"selector", "env"}', required: true,
    read: (value, name) => value.map((field, i) => readFields(field, SIGN_IN_FIELD, `${name}[${i}].`)),
  },
  submit: { ok: isText, must: 'a selector', required: true },
  done: { ok: isText, must: 'a selector', required: true },
};
const PAGES = {
  ok: (value) => isList(value, (page) => isPath(page) || isObject(page)),
  must: 'a list of paths that each start with one /, or {"path", "signedIn"}',
  read: (value, name) => value.map((page, i) => readFields(isObject(page) ? page : { path: page }, PAGE, `${name}[${i}].`)),
};
const SPEED = {
  pages: PAGES,
  runs: { ok: (value) => Number.isInteger(value) && value > 0 && value <= 100, must: 'a whole number from 1 to 100', fallback: 5 },
  warnAt: { ok: (value) => typeof value === 'number' && value > 0 && value <= 100, must: 'a number of points above 0, at most 100', fallback: 10 },
};
const FIELDS = {
  install: { ok: isText, must: 'a command' },
  build: { ok: isText, must: 'a command' },
  serve: { ok: isText, must: 'a command', required: true },
  url: { ok: isUrl, must: 'a base URL on localhost or 127.0.0.1 with {port} as its port', fallback: 'http://localhost:{port}' },
  ready: { ok: isPath, must: 'a path that starts with one /', fallback: '/' },
  readySeconds: { ok: isUpTo(86400), must: 'a number of seconds above 0, at most 86400', fallback: 120 },
  timeoutMinutes: { ok: isUpTo(1440), must: 'a number of minutes above 0, at most 1440', fallback: 15 },
  pages: { ...PAGES, required: true },
  browsers: { ok: (value) => isList(value, (name) => BROWSERS.includes(name)), must: `a list of any of ${BROWSERS.join(', ')}`, fallback: BROWSERS },
  sizes: { ok: isSizes, must: 'names with [width, height] in pixels, such as {"phone": [390, 844]}', fallback: { phone: [390, 844], desktop: [1440, 900] } },
  accessibility: { ok: isObject, must: 'an object', fallback: {}, read: (value, name) => readFields(value, ACCESSIBILITY, `${name}.`) },
  signIn: { ok: isObject, must: 'an object', read: (value, name) => readFields(value, SIGN_IN, `${name}.`) },
  tests: { ok: isText, must: 'a command' },
  speed: { ok: isObject, must: 'an object', read: (value, name) => readFields(value, SPEED, `${name}.`) },
};

// `prefix` says where the fields are: `signIn.` for those inside "signIn".
const readFields = (given, fields, prefix = '') => {
  for (const name of Object.keys(given)) {
    if (Object.hasOwn(fields, name)) continue;
    if (/^(value|password)$/i.test(name)) {
      throw new Error(`${CONFIG}: ${JSON.stringify(prefix + name)} is refused: this file is checked in, so it never holds a credential. Name the environment variable that does in "env"`);
    }
    throw new Error(`${CONFIG}: unknown field ${JSON.stringify(prefix + name)}`);
  }
  const read = {};
  for (const [name, { ok, must, required, fallback, read: inside }] of Object.entries(fields)) {
    const full = prefix + name;
    if (Object.hasOwn(given, name) && !ok(given[name])) throw new Error(`${CONFIG}: "${full}" must be ${must}`);
    if (!Object.hasOwn(given, name) && required) throw new Error(`${CONFIG}: "${full}" is missing: it must be ${must}`);
    const value = Object.hasOwn(given, name) ? given[name] : fallback;
    read[name] = inside && value !== undefined ? inside(value, full) : value;
  }
  return read;
};

export const withPort = (text, port) => text.replaceAll('{port}', String(port));

const parse = (text) => {
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isObject(value)) throw new Error('it must hold one object');
  return value;
};

const keyOf = ({ path, signedIn = false }) => `${signedIn} ${path}`;

/** Says whether the config in the folder `dir`, which may be an old one, lists a page. */
export const listedIn = (dir) => {
  let pages;
  try { ({ pages } = parse(fs.readFileSync(`${dir}/${CONFIG}`, 'utf8'))); } catch { /* it lists nothing */ }
  const keys = (Array.isArray(pages) ? pages : []).map((page) => keyOf(isObject(page) ? page : { path: page }));
  return (page) => keys.includes(keyOf(page));
};

const withoutDoubles = (pages) => [...new Map(pages.map((page) => [keyOf(page), page])).values()];

export const readConfig = () => {
  let text;
  try {
    text = fs.readFileSync(CONFIG, 'utf8');
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `${CONFIG} not found in ${process.cwd()}` : `cannot read ${CONFIG}: ${error.message}`);
  }
  let given;
  try { given = parse(text); } catch (error) { throw new Error(`cannot read ${CONFIG}: ${error.message}`); }

  const config = readFields(given, FIELDS);
  config.browsers = [...new Set(config.browsers)];
  config.pages = withoutDoubles(config.pages);
  const inside = config.pages.find(({ signedIn }) => signedIn);
  if (inside && !config.signIn) throw new Error(`${CONFIG}: the page ${JSON.stringify(inside.path)} is "signedIn", and "signIn" is missing`);
  if (config.speed) {
    config.speed.pages = withoutDoubles(config.speed.pages ?? config.pages.slice(0, 1));
    // A path that "pages" lists only with a sign-in shows something else without one.
    const isOnlyInside = (path) => {
      const same = config.pages.filter((page) => page.path === path);
      return same.length > 0 && same.every(({ signedIn }) => signedIn);
    };
    const hidden = config.speed.pages.find(({ path, signedIn }) => signedIn || isOnlyInside(path));
    if (hidden) throw new Error(`${CONFIG}: "speed.pages" has ${JSON.stringify(hidden.path)}, which is "signedIn": speed is measured without a sign-in only. Without "speed.pages", it is the first entry of "pages"`);
  }
  return config;
};

/** The default branch of origin, which must be the one in the settings. */
export const defaultBranch = () => {
  let settings = '';
  try { settings = fs.readFileSync(SETTINGS, 'utf8'); } catch { /* the message below covers it */ }
  const branch = settings.match(/^[-*] \*\*Default branch:\*\* `([\w./-]+)`/m)?.[1];
  if (!branch) throw new Error(`cannot read the *Default branch* in ${SETTINGS}`);
  // The branch under check can change the settings, and could name itself there. What the remote's
  // default branch is stands in the clone, where no commit reaches it.
  let actual;
  try {
    actual = execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().replace('refs/remotes/origin/', '');
  } catch {
    throw new Error('this clone does not say what the default branch of origin is. `git remote set-head origin --auto` asks the remote');
  }
  if (actual !== branch) throw new Error(`the *Default branch* in ${SETTINGS} is ${branch}, but that of origin is ${actual}`);
  return branch;
};

/**
 * Refuses a command that is not the one on the default branch: a lane runs this script without a
 * prompt, so a branch must not be able to bring commands of its own. The same goes for a variable of
 * the sign-in: its value is typed into a page of the branch, which could send it anywhere.
 */
export const refuseNewCommands = (config) => {
  let branch;
  try { branch = defaultBranch(); } catch (error) {
    throw new Error(`${error.message}. The commands cannot be compared with the default branch, so nothing was run.`);
  }

  let known = null;
  try {
    // The full name of the ref, because a local branch or tag may also be called origin/<branch>.
    known = parse(execFileSync('git', ['show', `refs/remotes/origin/${branch}:./${CONFIG}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { /* no copy that can be read, so every command is new */ }
  const changed = COMMANDS.filter((name) => config[name] !== known?.[name]);
  const variables = (from) => {
    const fields = from?.signIn?.fields;
    return Array.isArray(fields) ? fields.map((field) => field?.env) : [];
  };
  const added = [...new Set(variables(config))].filter((name) => !variables(known).includes(name));
  if (!changed.length && !added.length) return;
  const what = [...changed, ...(added.length ? ['the variables of "signIn"'] : [])].join(' and ');
  throw new Error([
    known ? `${CONFIG}: ${what} not the same as on origin/${branch}. Nothing was run.`
      : `${CONFIG}: no copy on origin/${branch} to compare ${what} with. Nothing was run.`,
    ...changed.map((name) => `  ${name}: ${config[name] === undefined ? '(removed)' : JSON.stringify(config[name])}`),
    ...(added.length ? [`  "signIn" would type the value of ${added.join(', ')} into a page`] : []),
    'A person who has read them can allow them with --new-commands.',
  ].join('\n'));
};
