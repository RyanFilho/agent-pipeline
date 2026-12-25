// Installs the pinned tools and their browsers in a folder of their own, once per version and machine.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runToEnd } from './app.mjs';

const PINNED = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools');
const lockfile = () => fs.readFileSync(path.join(PINNED, 'package-lock.json'), 'utf8');

// Throws when this Node is older than a tool needs. `what` starts the message.
const checkNodeFor = (tool, what) => {
  const { version, engines } = JSON.parse(lockfile()).packages[`node_modules/${tool}`];
  const needed = engines.node.match(/^>=\s*([\d.]+)/)[1];
  const [major, minor = 0] = needed.split('.').map(Number);
  const [ownMajor, ownMinor] = process.versions.node.split('.').map(Number);
  if (ownMajor < major || (ownMajor === major && ownMinor < minor)) {
    throw new Error(`${what(needed, version.split('.')[0])}, and this is Node ${process.versions.node}`);
  }
};

export const checkNode = () => checkNodeFor('playwright', (needed) => `Node ${needed} or later is needed`);
/** Lighthouse needs a newer Node than the browsers. */
export const checkNodeForSpeed = () => checkNodeFor('lighthouse', (needed, major) => `Lighthouse ${major} needs Node ${needed} or later`);

export const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

const remove = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

// Each run installs in a folder of its own and renames it when it is complete. So a folder with the
// final name is always finished, and two runs never write to the same one.
const install = async (run, home, target) => {
  fs.mkdirSync(home, { recursive: true });
  for (const name of fs.readdirSync(home)) {
    const pid = name.match(/^installing-(\d+)-/)?.[1];
    if (pid && !isRunning(Number(pid))) await remove(path.join(home, name));
  }
  run.signal.throwIfAborted();
  const dir = fs.mkdtempSync(path.join(home, `installing-${process.pid}-`));
  run.onEnd(() => remove(dir));
  console.error(`ui-check: installing the browsers in ${run.secrets.mask(target)}. This happens once per version, and takes several hundred MB.`);
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(PINNED, file), path.join(dir, file));

  // Lighthouse needs a newer Node than the browsers do, and must not stop their install where npm is strict.
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'browsers'), npm_config_engine_strict: 'false' };
  delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
  await runToEnd(run, 'npm ci', 'npm ci --ignore-scripts --no-audit --no-fund', { cwd: dir, env });
  await runToEnd(run, 'the install of the browsers', process.execPath, {
    args: [path.join(dir, 'node_modules', 'playwright', 'cli.js'), 'install', '--only-shell', 'chromium', 'firefox', 'webkit'], cwd: dir, env,
  });
  for (let tries = 1; ; tries++) {
    run.signal.throwIfAborted();
    try { fs.renameSync(dir, target); return; } catch (error) {
      if (fs.existsSync(target)) return; // another run was first, and this copy goes at the end
      // On Windows a virus scanner can hold a new file for a moment.
      if (tries === 20) throw new Error(`could not finish the install in ${target}: ${error.message}`);
      await sleep(500);
    }
  }
};

/**
 * Playwright, axe's `AxeBuilder` for it, and a function that loads Lighthouse, installed first if this
 * machine does not have the pinned versions.
 */
export const loadTools = async (run) => {
  // Tests point this at a folder with a stand-in.
  let dir = process.env.AGENT_PIPELINE_UI_CHECK_TOOLS;
  if (!dir) {
    const home = path.join(os.homedir(), '.agent-pipeline', 'ui-check');
    dir = path.join(home, `tools-${crypto.createHash('sha256').update(lockfile()).digest('hex').slice(0, 16)}`);
    if (!fs.existsSync(dir)) await install(run, home, dir);
  }
  dir = path.resolve(dir);
  // Playwright reads this when it loads. Without it, it would use the folder that every project shares.
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(dir, 'browsers');
  // With these, Playwright writes what it types into a page to stderr, or waits for a person.
  for (const name of ['DEBUG', 'DEBUG_FILE', 'PWDEBUG']) delete process.env[name];
  const load = createRequire(path.join(dir, 'package.json'));
  return {
    playwright: load('playwright'),
    AxeBuilder: load('@axe-core/playwright').AxeBuilder,
    loadLighthouse: async () => (await import(pathToFileURL(load.resolve('lighthouse')))).default,
  };
};
