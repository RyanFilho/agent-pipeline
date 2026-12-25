// Checks out the commit where the branch left the default branch, in a temporary folder outside the
// repository, and serves the app from there.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runToEnd, serveApp } from './app.mjs';
import { CONFIG, defaultBranch } from './config.mjs';

// Removing an installed app can take long on Windows.
const REMOVE_MS = 120000;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// It runs at the end, when `start` starts nothing any more.
const removeWorktree = (dir) => new Promise((resolve) => {
  // Twice, because a checkout that was cut short is still locked.
  execFile('git', ['worktree', 'remove', '--force', '--force', dir], { windowsHide: true, timeout: 30000 }, (error) => resolve(!error));
});

const remove = async (dir) => {
  const empty = (name) => fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  // Node removes a link and never what it leads to, so git gets a folder without the installed
  // packages. It needs `.git` to know the worktree.
  await Promise.all(fs.readdirSync(dir).filter((name) => name !== '.git').map(empty));
  const removed = await removeWorktree(dir);
  await empty('.');
  // Without its folder, git also removes the record of a checkout that never got its `.git`.
  if (!removed) await removeWorktree(dir);
};

/**
 * Serves the merge base of `sha` and the default branch, with the commands in `config`. Gives its
 * `branch` and `commit`, the folder `cwd` of the app, and what `serveApp` gives. It stops and goes when the run ends.
 */
export const serveBase = async (run, { config, env, sha }) => {
  if (!config.install) throw new Error(`"install" is not in ${CONFIG}`);
  const branch = defaultBranch();
  // The full name of the ref, because a local branch or tag may also be called origin/<branch>.
  let commit;
  try { commit = git('merge-base', sha, `refs/remotes/origin/${branch}`); } catch {
    throw new Error(`git finds no common commit of this branch and origin/${branch}`);
  }
  // The project can be in a folder of the repository.
  const inside = git('rev-parse', '--show-prefix');

  run.signal.throwIfAborted();
  // The real path: on Windows the temporary folder can have a short name, which confuses build tools.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pipeline-ui-check-')));
  run.onEnd(() => remove(dir), REMOVE_MS);
  // Without hooks: one that runs on a checkout is for the folders people work in.
  await runToEnd(run, 'the checkout of the base', 'git', { args: ['-c', `core.hooksPath=${path.join(dir, '.git', 'no-hooks')}`, 'worktree', 'add', '--detach', dir, commit] });
  const cwd = path.join(dir, inside);
  if (!fs.existsSync(cwd)) throw new Error(`the base has no folder ${inside}`);
  await runToEnd(run, '"install"', config.install, { cwd, env });
  if (config.build) await runToEnd(run, '"build"', config.build, { cwd, env });
  return { branch, commit, cwd, ...await serveApp(run, config, env, cwd) };
};
