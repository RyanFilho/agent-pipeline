// Opens each page in each browser at each size, and says what is wrong with it.
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { IMPACTS } from './config.mjs';
import { signIn } from './sign-in.mjs';

/** The kinds of check, in the order of the summary. */
export const CHECKS = ['page errors', 'response status', 'loading', 'sideways scroll', 'accessibility'];

const LOAD_MS = 30000;
const AXE_MS = 60000;
// After the load event, an app that renders in the browser may still be at work, and fail then.
const SETTLE_MS = 3000;

const within = (promise, ms, what) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} seconds`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

// Runs in the page. How far the document is wider than the viewport, without the vertical scrollbar.
const overflow = () => {
  const root = document.scrollingElement ?? document.documentElement;
  return root.scrollWidth - root.clientWidth;
};

// `problems` fail the page. `notes` are the violations that do not: too mild, or ignored.
const checkAccessibility = async (page, AxeBuilder, { failOn, ignore }) => {
  const { violations } = await within(new AxeBuilder({ page }).analyze(), AXE_MS, 'the accessibility check');
  const problems = [];
  const notes = [];
  for (const { id, impact, help, helpUrl, nodes } of violations) {
    const found = { check: 'accessibility', rule: id, impact, detail: help, helpUrl, elements: nodes.length, first: nodes.slice(0, 5).map(({ target }) => target.flat().join(' ')) };
    if (ignore.includes(id)) notes.push({ ...found, why: 'ignored' });
    // One without an impact that this script knows fails, so that it is seen.
    else if (IMPACTS.includes(impact) && IMPACTS.indexOf(impact) < IMPACTS.indexOf(failOn)) notes.push({ ...found, why: `below ${failOn}` });
    else problems.push(found);
  }
  return { problems, notes };
};

const checkPage = async (run, page, base, path_, { AxeBuilder, accessibility }) => {
  // Masked before it is cut, or a part of a value could stay.
  const clip = (text) => run.secrets.mask(text).slice(0, 2000);
  // What a problem is compared by with the default branch. The port differs in each run.
  const { host } = new URL(base);
  const withoutPort = (text) => clip(String(text).replaceAll(host, ''));
  let notes = [];
  const problems = [];
  const errors = [];
  let status = null;
  page.on('pageerror', (error) => {
    const detail = clip(error?.stack || error);
    // An old error that repeats must not fill the list and hide a new one.
    if (errors.length >= 20 || errors.some((known) => known.detail === detail)) return;
    errors.push({ check: 'page errors', message: withoutPort(error?.message || error), detail });
  });
  try {
    const response = await page.goto(base + path_, { waitUntil: 'load', timeout: LOAD_MS });
    status = response?.status() ?? null;
    if (status >= 400) problems.push({ check: 'response status', detail: `the page answered with ${status}` });
    await page.waitForLoadState('networkidle', { timeout: SETTLE_MS }).catch(() => {});
    // The page may be moving to another address just now, so one failure is not the answer.
    const measure = () => within(page.evaluate(overflow), LOAD_MS, 'measuring the page');
    const wider = await measure().catch(async () => {
      await page.waitForLoadState('load', { timeout: LOAD_MS });
      return measure();
    });
    if (wider > 1) problems.push({ check: 'sideways scroll', detail: `the document is ${wider} pixels wider than the viewport` });
    const found = await checkAccessibility(page, AxeBuilder, accessibility);
    problems.push(...found.problems);
    ({ notes } = found);
  } catch (error) {
    problems.push({ check: 'loading', message: withoutPort(error.message.split('\n')[0]), detail: clip(error.message) });
  }
  problems.push(...errors);
  return { status, problems, notes };
};

// Where an address leads, also in an app that keeps its routes after a #.
const placeOf = (url) => {
  const { pathname, hash } = new URL(url);
  return pathname.replace(/\/+$/, '') + (hash.startsWith('#/') ? hash.replace(/\?.*/, '') : '');
};

const fileName = (number, ...parts) =>
  `${[String(number).padStart(3, '0'), ...parts.map((part) => part.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'root')].join('-')}.png`;

/**
 * One result per page, browser and size, or for those that `only` picks. Screenshots of the failed
 * ones go in `folder`, if there is one.
 */
export const checkPages = async (run, { playwright, AxeBuilder, config, base, server, folder, only = () => true }) => {
  const results = [];
  const mustRun = async (browser, name, isLoaded) => {
    // When the app ends, the page fails a moment before the end of the process is seen.
    if (!isLoaded) await Promise.race([server.exited, sleep(2000)]);
    if (server.ended()) throw new Error(`"serve" ${server.ended().how} during the check.${await server.tail()}`);
    if (!browser.isConnected()) throw new Error(`${name} stopped during the check`);
  };
  for (const name of config.browsers) {
    const views = Object.entries(config.sizes).flatMap(([size, [width, height]]) => config.pages
      .map(({ path: path_, signedIn }) => ({ path_, signedIn, size, viewport: { width, height } })))
      .filter(({ path_, signedIn, size }) => only({ page: path_, signedIn, browser: name, size }));
    if (!views.length) continue;
    run.signal.throwIfAborted();
    // Playwright's own signal handlers would end this process before the app is stopped.
    const launching = playwright[name].launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    run.onEnd(async () => (await launching.catch(() => null))?.close());
    const browser = await launching.catch((error) => { throw new Error(`${name} could not start: ${error.message}`); });
    let session;
    if (views.some(({ signedIn }) => signedIn)) {
      session = await signIn(run, { browser, config, base }).catch(async (error) => {
        await mustRun(browser, name, false);
        throw new Error(`could not sign in at ${config.signIn.path} in ${name}: ${run.secrets.mask(stripVTControlCharacters(error.message)).slice(0, 2000)}`);
      });
    }
    for (const { path_, signedIn, size, viewport } of views) {
      run.signal.throwIfAborted();
      const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true, ...(signedIn && { storageState: session }) });
      const page = await context.newPage();
      const result = { page: path_, signedIn, browser: name, size, ...await checkPage(run, page, base, path_, { AxeBuilder, accessibility: config.accessibility }) };
      await mustRun(browser, name, !result.problems.some(({ check }) => check === 'loading'));
      if (signedIn) {
        // The sign-in page itself would pass, and the page was never seen.
        const form = placeOf(base + config.signIn.path);
        if (placeOf(page.url()) === form && placeOf(base + path_) !== form) {
          throw new Error(`${path_} led back to the sign-in page in ${name}, although the sign-in worked: the app did not accept the session in a new window`);
        }
      }
      if (folder && result.problems.length) {
        const file = fileName(results.length + 1, run.secrets.mask(path_), name, size);
        // A page that hangs may not let itself be photographed, and it has failed already.
        // A signed-in page can show the name of the account, also in a field.
        const mask = signedIn ? [...[...run.secrets.values.values()].map((value) => page.getByText(value)), page.locator('input, textarea')] : [];
        await page.screenshot({ path: path.join(folder, file), timeout: 10000, mask }).then(() => { result.screenshot = file; }, () => {});
      }
      results.push(result);
      await context.close();
    }
    await browser.close();
  }
  return results;
};
