// Opens each page in each browser at each size, and says what is wrong with it.
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The kinds of check, in the order of the summary. */
export const CHECKS = ['page errors', 'response status', 'loading', 'sideways scroll'];

const LOAD_MS = 30000;
// After the load event, an app that renders in the browser may still be at work, and fail then.
const SETTLE_MS = 3000;
const clip = (text) => String(text).slice(0, 2000);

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

const checkPage = async (page, url) => {
  const problems = [];
  const errors = [];
  let status = null;
  page.on('pageerror', (error) => { if (errors.length < 20) errors.push(clip(error?.stack || error)); });
  try {
    const response = await page.goto(url, { waitUntil: 'load', timeout: LOAD_MS });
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
  } catch (error) {
    problems.push({ check: 'loading', detail: clip(error.message) });
  }
  problems.push(...errors.map((detail) => ({ check: 'page errors', detail })));
  return { status, problems };
};

const fileName = (number, ...parts) =>
  `${[String(number).padStart(3, '0'), ...parts.map((part) => part.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'root')].join('-')}.png`;

/** One result per page, browser and size. Screenshots of the failed ones go in `folder`. */
export const checkPages = async (run, { playwright, config, base, server, folder }) => {
  const results = [];
  const mustRun = async (browser, name, { problems }) => {
    // When the app ends, the page fails a moment before the end of the process is seen.
    if (problems.some(({ check }) => check === 'loading')) await Promise.race([server.exited, sleep(2000)]);
    if (server.ended()) throw new Error(`"serve" ${server.ended().how} during the check.${await server.tail()}`);
    if (!browser.isConnected()) throw new Error(`${name} stopped during the check`);
  };
  for (const name of config.browsers) {
    run.signal.throwIfAborted();
    // Playwright's own signal handlers would end this process before the app is stopped.
    const launching = playwright[name].launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    run.onEnd(async () => (await launching.catch(() => null))?.close());
    const browser = await launching.catch((error) => { throw new Error(`${name} could not start: ${error.message}`); });
    for (const [size, [width, height]] of Object.entries(config.sizes)) {
      for (const path_ of config.pages) {
        run.signal.throwIfAborted();
        const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
        const page = await context.newPage();
        const result = { page: path_, browser: name, size, ...await checkPage(page, base + path_) };
        await mustRun(browser, name, result);
        if (result.problems.length) {
          const file = fileName(results.length + 1, path_, name, size);
          // A page that hangs may not let itself be photographed, and it has failed already.
          await page.screenshot({ path: path.join(folder, file), timeout: 10000 }).then(() => { result.screenshot = file; }, () => {});
        }
        results.push(result);
        await context.close();
      }
    }
    await browser.close();
  }
  return results;
};
