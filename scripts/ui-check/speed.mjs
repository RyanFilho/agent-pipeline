// Measures with Lighthouse how fast pages load on the merge base and on the branch, in turns.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claimPort } from './app.mjs';
import { isRunning } from './tools.mjs';

const POLL_MS = 500;
// A process number can belong to another program by now, so each run also shows that it is alive.
const ALIVE_MS = 5000;
const GONE_MS = 60000;

const queueFolder = () => path.join(os.homedir(), '.agent-pipeline', 'ui-check', 'speed-queue');

/**
 * Waits until no other run on this machine measures, and gives a function that lets the next one.
 *
 * This is Lamport's bakery: a run takes a number above all it sees, and the lowest one measures. It
 * holds `choosing-…` meanwhile, and nobody goes ahead while another run chooses. No run ever takes a
 * lock over from another, so two that find the same stale one cannot both have it.
 */
export const takeTurn = async (run) => {
  const folder = queueFolder();
  fs.mkdirSync(folder, { recursive: true });
  const id = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  // One that cannot be removed is out of date soon.
  const remove = (name) => { try { fs.rmSync(path.join(folder, name), { force: true }); } catch { /* as above */ } };
  // The files of the other runs. What a run left that is gone is removed.
  const others = () => fs.readdirSync(folder).filter((name) => {
    const pid = Number(name.match(/^(?:choosing|\d+)-(\d+)-[0-9a-f]+$/)?.[1]);
    if (!pid || name.endsWith(id)) return false;
    let seen;
    try { seen = fs.statSync(path.join(folder, name)).mtimeMs; } catch { return false; }
    if (isRunning(pid) && Date.now() - seen < GONE_MS) return true;
    remove(name);
    return false;
  });
  const numberOf = (name) => Number(name.match(/^\d+/)?.[0] ?? 0);

  run.signal.throwIfAborted();
  const choosing = `choosing-${id}`;
  let mine;
  let alive;
  const leave = () => {
    clearInterval(alive);
    for (const name of [choosing, mine]) if (name) remove(name);
  };
  run.onEnd(leave);
  fs.writeFileSync(path.join(folder, choosing), '');
  const number = Math.max(0, ...others().map(numberOf)) + 1;
  mine = `${number}-${id}`;
  fs.writeFileSync(path.join(folder, mine), '');
  remove(choosing);
  alive = setInterval(() => {
    const now = new Date();
    try { fs.utimesSync(path.join(folder, mine), now, now); } catch { /* the next one may work */ }
  }, ALIVE_MS);

  // One that still chooses has no number yet. It is waited for, but it may well come after this run.
  const isBefore = (name) => !name.startsWith('choosing-') && (numberOf(name) < number || (numberOf(name) === number && name < mine));
  // Two looks: one that has chosen by the first one shows its number in the second one.
  const mustWait = () => others().some((name) => name.startsWith('choosing-')) || others().some(isBefore);
  let isTold = false;
  while (mustWait()) {
    if (!isTold && others().some(isBefore)) {
      isTold = true;
      console.error('ui-check: another run measures speed on this machine: waiting for it to end.');
    }
    await sleep(POLL_MS);
    run.signal.throwIfAborted();
  }
  return leave;
};

// One load of a page, in a browser of its own, so that nothing is left from the load before.
const measure = async (run, { playwright, lighthouse, base, page }) => {
  const port = await claimPort(run);
  run.signal.throwIfAborted();
  const launching = playwright.chromium.launch({
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    // As for the other checks, a certificate made for localhost is not checked.
    args: [`--remote-debugging-port=${port}`, '--ignore-certificate-errors'],
  });
  run.onEnd(async () => (await launching.catch(() => null))?.close());
  const browser = await launching;
  try {
    const { lhr } = await lighthouse(base + page, { port, logLevel: 'silent', locale: 'en-US', output: 'json', onlyCategories: ['performance'] }) ?? {};
    if (lhr?.runtimeError) throw Object.assign(new Error(lhr.runtimeError.message), { code: lhr.runtimeError.code });
    const score = lhr?.categories.performance?.score;
    const [lcp, tbt] = ['largest-contentful-paint', 'total-blocking-time'].map((id) => lhr?.audits[id]?.numericValue);
    if (![score, lcp, tbt].every(Number.isFinite)) throw new Error('Lighthouse gave no score');
    return { score: Math.round(score * 100), lcp, tbt };
  } finally {
    await browser.close();
  }
};

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
// The score is rounded here, so that the summary shows the numbers that are compared.
const mediansOf = (runs) => ({
  score: Math.round(median(runs.map(({ score }) => score))), lcp: median(runs.map(({ lcp }) => lcp)), tbt: median(runs.map(({ tbt }) => tbt)),
});

const whyNot = (error, page, side) => {
  const status = error.code === 'ERRORED_DOCUMENT_REQUEST' && error.message.match(/\b[45]\d\d\b/)?.[0];
  if (side === 'base' && ['404', '410'].includes(status)) return `the base does not have ${page}: it answers with ${status}`;
  return `${page} on the ${side}: ${error.message}`;
};

/**
 * Measures each page `runs` times on each side, base then branch. `sides` has what `serveApp` gives
 * for `base` and for `branch`. Adds one entry per page to `done`, which keeps them if a later one is cut short.
 */
export const measureSpeed = async (run, { playwright, lighthouse, sides, speed, done }) => {
  for (const { path: page } of speed.pages) {
    const runs = { base: [], branch: [] };
    let side;
    try {
      for (let i = 0; i < speed.runs; i++) {
        for (side of ['base', 'branch']) runs[side].push(await measure(run, { playwright, lighthouse, base: sides[side].base, page }));
      }
    } catch (error) {
      run.signal.throwIfAborted();
      const { server } = sides[side];
      // The page fails a moment before the end of the app is seen.
      await Promise.race([server.exited, sleep(2000)]);
      if (server.ended()) throw new Error(`"serve" ${server.ended().how} on the ${side} while ${page} was measured.${await server.tail()}`);
      done.push({ page, notMeasured: whyNot(error, page, side) });
      continue;
    }
    const [base, branch] = [mediansOf(runs.base), mediansOf(runs.branch)];
    done.push({ page, slower: base.score - branch.score >= speed.warnAt, base: { ...base, runs: runs.base }, branch: { ...branch, runs: runs.branch } });
  }
};

/** The line of the summary for an entry of `done`. */
export const speedLine = ({ page, slower, base, branch }) => {
  const both = (show) => `${show(base)} -> ${show(branch)}`;
  return `${slower ? 'WARN' : 'PASS'} speed ${page}: score ${both(({ score }) => score)}, `
    + `LCP ${both(({ lcp }) => `${(lcp / 1000).toFixed(1)}s`)}, TBT ${both(({ tbt }) => `${Math.round(tbt)}ms`)}`;
};
