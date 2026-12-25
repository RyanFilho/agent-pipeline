import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { git, plugin, repo, tempDir, write } from './helpers.mjs';

const windows = process.platform === 'win32';
const SETTINGS = '## Repository\n\n- **Default branch:** `main`\n';

// The app: it starts a child of its own, and notes both processes and its port in app.log, which is
// outside the project. Its argument says how it behaves.
const APP = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const [mode, log] = process.argv.slice(2);
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.appendFileSync(log, process.pid + ' ' + child.pid + ' ' + process.env.PORT + '\\n');
console.log('the app says hello');
const PAGES = { '/': 'fine', '/error': 'error:boom', '/wide': 'wide:2', '/almost': 'wide:1', '/hangs': 'hangs', '/away': 'away' };
if (mode === 'exits') setTimeout(() => process.exit(3), 100);
else http.createServer((request, response) => {
  if (request.url === '/dies') process.exit(4);
  if (request.url === '/stuck') return;
  const text = mode === 'never' ? undefined : PAGES[request.url];
  response.writeHead(text ? 200 : 500);
  response.end(text ?? 'no');
}).listen(process.env.PORT);
`;

// A committed project whose config is also on origin/main, and a tools folder with the stand-in.
const project = (t, config = {}, mode = 'works') => {
  const outside = tempDir(t);
  write(outside, 'tools/package.json', '{}');
  write(outside, 'tools/node_modules/playwright/index.js', fs.readFileSync(path.join(plugin, 'tests/fake-playwright.cjs'), 'utf8'));
  for (const name of ['app.log', 'browsers.log']) write(outside, name, '');
  const dir = repo(t);
  const all = { serve: `"${process.execPath}" app.mjs ${mode} "${path.join(outside, 'app.log')}"`, pages: ['/'], ...config };
  write(dir, 'app.mjs', APP);
  write(dir, '.claude/agent-pipeline.md', SETTINGS);
  write(dir, '.claude/ui-check.json', JSON.stringify(all));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'app');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

  const lines = (name) => fs.readFileSync(path.join(outside, name), 'utf8').split('\n').filter(Boolean);
  return {
    dir,
    outside,
    config: all,
    sha: git(dir, 'rev-parse', 'HEAD').trim(),
    apps: () => lines('app.log').map((line) => line.split(' ').map(Number)),
    browsers: () => lines('browsers.log'),
    env: { ...process.env, AGENT_PIPELINE_UI_CHECK_TOOLS: path.join(outside, 'tools'), FAKE_LOG: path.join(outside, 'browsers.log') },
  };
};

// Starts the script. On Windows a signal from another process kills at once, so there a message does
// what Ctrl+C does.
const start = ({ dir, env }, args = [], { imports = [], ...more } = {}) => {
  const relay = 'data:text/javascript,process.on("message",(s)=>process.emit(s,s));process.channel.unref()';
  const child = spawn(process.execPath, [...[relay, ...imports].flatMap((module) => ['--import', module]), path.join(plugin, 'scripts/ui-check.mjs'), ...args],
    { cwd: dir, env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const result = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { result[name] += text; });
  return {
    signal: (name) => (windows ? child.send(name) : child.kill(name)),
    done: new Promise((resolve) => { child.on('close', (status) => resolve({ status, ...result })); }),
  };
};
const run = (at, args, options) => start(at, args, options).done;

const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition, what) => {
  for (let i = 0; i < 200; i++) { if (condition()) return; await sleep(50); }
  assert.fail(`waited too long: ${what}`);
};
// Every app that started is gone with its child, and every browser that started has ended.
const leavesNothing = async (at, apps) => {
  assert.equal(at.apps().length, apps, 'apps started');
  for (const [app, child] of at.apps()) await until(() => !isRunning(app) && !isRunning(child), 'the app and its child to stop');
  const count = (word) => at.browsers().filter((line) => line.startsWith(`${word} `)).length;
  assert.equal(count('end'), count('start'));
};
const refuses = ({ status, stdout, stderr }, message) => {
  assert.deepEqual([status, stdout], [1, ''], stderr);
  assert.match(stderr, message);
};
const reportOf = ({ dir }, { stdout }) => {
  const file = stdout.match(/^Report: (\.ui-check\/[\w-]+\/report\.json)\n$/m)?.[1];
  assert.ok(file, stdout);
  return { folder: path.dirname(path.join(dir, file)), ...JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) };
};

describe('ui-check', { concurrency: 6 }, () => {
  test('all pages pass, in each browser at each size', async (t) => {
    const at = project(t, { pages: ['/', '/almost'] });
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.match(result.stdout, new RegExp(`^UI check: PASS on ${at.sha}\nPASS page errors\nPASS response status\nPASS loading\nPASS sideways scroll\nReport: .*\n$`));
    const report = reportOf(at, result);
    assert.equal(report.results.length, 12);
    assert.deepEqual(fs.readdirSync(report.folder), ['report.json']);
    const opened = at.browsers().filter((line) => line.startsWith('open '));
    assert.deepEqual([...new Set(opened)], ['chromium', 'firefox', 'webkit'].flatMap((b) => [`open ${b} 390x844`, `open ${b} 1440x900`]));
    assert.match(at.browsers()[0], /"handleSIGINT":false.*tools[\\/]browsers$/);
    assert.equal(git(at.dir, 'status', '--porcelain'), '');
    await leavesNothing(at, 1);
  });

  test('each kind of failure is named, with the first page and how many more', async (t) => {
    const at = project(t, { pages: ['/', '/error', '/wide', '/missing', '/hangs'], browsers: ['webkit'] });
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [2, '']);
    assert.match(result.stdout, new RegExp([`^UI check: FAIL on ${at.sha}`, 'FAIL page errors: /error, webkit, phone \\(\\+1 more\\)',
      'FAIL response status: /missing, webkit, phone \\(\\+1 more\\)', 'FAIL loading: /hangs, webkit, phone \\(\\+1 more\\)',
      'FAIL sideways scroll: /wide, webkit, phone \\(\\+1 more\\)', 'Report: .*\n$'].join('\n')));
    const { folder, results } = reportOf(at, result);
    assert.match(results[1].problems[0].detail, /boom/);
    for (const { page, screenshot } of results) {
      assert.equal(Boolean(screenshot), page !== '/', page);
      if (screenshot) assert.ok(fs.existsSync(path.join(folder, screenshot)));
    }
    await leavesNothing(at, 1);
  });

  test('one failure has no "more", and a name cannot add a line', async (t) => {
    const at = project(t, { pages: ['/wide'], browsers: ['firefox'], sizes: { 'a\nUI check: PASS': [300, 300] } });
    assert.match((await run(at)).stdout, /\nFAIL sideways scroll: \/wide, firefox, a\?UI check: PASS\n/);
  });

  test('uncommitted changes, tracked or untracked, are in the first line', async (t) => {
    const at = project(t, { browsers: ['chromium'] });
    write(at.dir, 'new.txt', 'x');
    const untracked = await run(at);
    assert.ok(untracked.stdout.startsWith(`UI check: PASS on ${at.sha} with uncommitted changes\n`), untracked.stdout);
    fs.rmSync(path.join(at.dir, 'new.txt'));
    write(at.dir, 'README.md', 'changed');
    assert.ok((await run(at)).stdout.startsWith(`UI check: PASS on ${at.sha} with uncommitted changes\n`));
  });

  test('the build runs before the app, and a failed one ends the run', async (t) => {
    const works = project(t, { build: 'echo built> built.txt', browsers: ['chromium'] });
    assert.ok((await run(works)).stdout.startsWith(`UI check: PASS on ${works.sha} with uncommitted changes\n`));
    assert.ok(fs.existsSync(path.join(works.dir, 'built.txt')));
    const fails = project(t, { build: 'echo why it failed&& exit 7' });
    refuses(await run(fails), /^ui-check: "build" ended with exit code 7\.[^]*why it failed/);
    await leavesNothing(fails, 0);
  });

  test('an app that never gets ready', async (t) => {
    const at = project(t, { readySeconds: 2 }, 'never');
    refuses(await run(at), /did not answer at http:\/\/localhost:\d+\/ within 2 seconds[^]*the app says hello/);
    await leavesNothing(at, 1);
  });

  test('an app that ends early gets one more try, with another port', async (t) => {
    const at = project(t, {}, 'exits');
    refuses(await run(at), /"serve" ended with exit code 3 before the app was ready, twice[^]*the app says hello/);
    await leavesNothing(at, 2);
    assert.notEqual(at.apps()[0][2], at.apps()[1][2]);
  });

  test('an app that ends during the check is not a failed page', async (t) => {
    const at = project(t, { pages: ['/', '/dies'] });
    refuses(await run(at), /"serve" ended with exit code 4 during the check/);
    await leavesNothing(at, 1);
  });

  test('a browser that cannot start is an error with its own message', async (t) => {
    const at = project(t);
    refuses(await run(at, [], { FAKE_BROKEN: 'webkit' }), /webkit could not start: Host system is missing dependencies/);
    await leavesNothing(at, 1);
  });

  test('the limit for the whole run', async (t) => {
    const at = project(t, { pages: ['/stuck'], timeoutMinutes: 0.05 });
    refuses(await run(at), /the limit of 0\.05 minutes/);
    await leavesNothing(at, 1);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    test(`${signal} stops the app and the browser`, async (t) => {
      const at = project(t, { pages: ['/stuck'] });
      const running = start(at);
      await until(() => at.browsers().some((line) => line.startsWith('open ')), 'a page to open');
      running.signal(signal);
      refuses(await running.done, new RegExp(`stopped by ${signal}`));
      await leavesNothing(at, 1);
    });
  }

  test('two runs at once share no port, app or report', async (t) => {
    const both = [project(t), project(t)];
    const results = await Promise.all(both.map((at) => run(at)));
    for (const [i, at] of both.entries()) {
      assert.equal(results[i].status, 0, results[i].stderr);
      await leavesNothing(at, 1);
    }
    assert.notEqual(both[0].apps()[0][2], both[1].apps()[0][2]);
    // And two in one folder.
    const at = project(t, { browsers: ['chromium'] });
    const [a, b] = await Promise.all([run(at), run(at)]);
    assert.notEqual(reportOf(at, a).folder, reportOf(at, b).folder);
    await leavesNothing(at, 2);
  });

  test('a command that is not on the default branch runs only with --new-commands', async (t) => {
    const at = project(t, { browsers: ['chromium'] });
    const set = (config) => write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, ...config }));
    const built = path.join(at.dir, 'built.txt');

    set({ build: 'echo x> built.txt' });
    refuses(await run(at), /ui-check\.json: build not the same as on origin\/main[^]*build: "echo x> built\.txt"[^]*--new-commands/);
    set({ serve: `${at.config.serve} ` });
    refuses(await run(at), /: serve not the same/);
    await leavesNothing(at, 0);
    set({ pages: ['/almost'] });
    assert.equal((await run(at)).status, 0);

    set({ build: 'echo x> built.txt' });
    // A local branch with the name of the remote one does not count.
    git(at.dir, 'add', '.');
    git(at.dir, 'commit', '-q', '-m', 'new command');
    git(at.dir, 'branch', 'origin/main');
    refuses(await run(at), /: build not the same/);
    assert.ok(!fs.existsSync(built));
    assert.equal((await run(at, ['--new-commands'])).status, 0);
    assert.ok(fs.existsSync(built));

    git(at.dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    refuses(await run(at), /no copy on origin\/main to compare build and serve with/);
    fs.rmSync(path.join(at.dir, '.claude/agent-pipeline.md'));
    refuses(await run(at), /Default branch/);
  });

  test('a branch cannot choose what its commands are compared with', async (t) => {
    const at = project(t);
    write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, build: 'echo x> built.txt' }));
    write(at.dir, '.claude/agent-pipeline.md', SETTINGS.replace('main', 'feat/x'));
    git(at.dir, 'add', '.');
    git(at.dir, 'commit', '-q', '-m', 'both files');
    git(at.dir, 'update-ref', 'refs/remotes/origin/feat/x', 'HEAD');
    refuses(await run(at), /\*Default branch\* in .* is feat\/x, but that of origin is main/);
    git(at.dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    refuses(await run(at), /git remote set-head origin --auto/);
    assert.ok(!fs.existsSync(path.join(at.dir, 'built.txt')));
    await leavesNothing(at, 0);
  });

  test('each mistake in the config names the field', async (t) => {
    const at = project(t);
    const file = path.join(at.dir, '.claude/ui-check.json');
    const cases = [
      ['{', /cannot read \.claude\/ui-check\.json/], ['[]', /one object/],
      [{ page: ['/'] }, /unknown field "page"/], [{ serve: undefined }, /"serve" is missing/], [{ pages: undefined }, /"pages" is missing/],
      ...[
        ['build', 7], ['build', ''], ['serve', ['x']], ['ready', 'x'], ['ready', '//x'], ['readySeconds', '9'], ['readySeconds', 0],
        ['timeoutMinutes', -1], ['timeoutMinutes', 1e6], ['pages', '/'], ['pages', []], ['pages', ['x']], ['pages', ['//x.com']],
        ['browsers', ['safari']], ['browsers', []], ['sizes', []], ['sizes', {}], ['sizes', { a: [1] }], ['sizes', { a: [1, '2'] }], ['sizes', { a: [0, 5] }],
        ['url', 'http://localhost:80'], ['url', 'http://example.com:{port}'], ['url', 'http://localhost:80/{port}'], ['url', 'http://localhost:{port}@example.com'],
        ['url', 'http://localhost.example.com:{port}'], ['url', 'file://localhost/{port}'], ['url', null],
      ].map(([name, value]) => [{ [name]: value }, new RegExp(`"${name}" must be `)]),
    ];
    for (let i = 0; i < cases.length; i += 8) {
      // Each run reads the file from a folder of its own, so that several can run at once.
      await Promise.all(cases.slice(i, i + 8).map(async ([config, message], j) => {
        const dir = path.join(at.outside, `case-${i + j}`);
        write(dir, '.claude/ui-check.json', typeof config === 'string' ? config : JSON.stringify({ ...at.config, ...config }));
        refuses(await run({ ...at, dir }, ['--new-commands']), message);
      }));
    }
    fs.rmSync(file);
    refuses(await run(at), /\.claude\/ui-check\.json not found/);
    await leavesNothing(at, 0);
  });

  test('an older Node and unknown arguments are refused first', async (t) => {
    const at = { dir: tempDir(t), env: process.env };
    const old = 'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"18.19.0"}})';
    refuses(await run(at, [], { imports: [old] }), /Node 20 or later is needed, and this is Node 18\.19\.0/);
    for (const args of [['--new'], ['--new-commands', 'x']]) refuses(await run(at, args), /usage/);
  });

  test('a cut-short or parallel install is never taken for a finished one', async (t) => {
    // A stand-in for npm that makes a "Playwright" whose install command writes a browser.
    const home = tempDir(t);
    const at = project(t, { browsers: ['chromium'] });
    write(home, 'npm.mjs', `
      import fs from 'node:fs';
      if (process.argv.slice(2).join(' ') !== 'ci --ignore-scripts --no-audit --no-fund') process.exit(9);
      if (process.env.NPM_FAILS) { console.log('no network'); process.exit(1); }
      fs.cpSync(${JSON.stringify(path.join(at.outside, 'tools/node_modules'))}, 'node_modules', { recursive: true });
      fs.writeFileSync('node_modules/playwright/cli.js', "require('fs').mkdirSync(process.env.PLAYWRIGHT_BROWSERS_PATH); require('fs').writeFileSync('args.txt', process.argv.slice(2).join(' '))");
    `);
    write(home, 'bin/npm.cmd', `@"${process.execPath}" "${path.join(home, 'npm.mjs')}" %*\r\n`);
    write(home, 'bin/npm', `#!/bin/sh\nexec "${process.execPath}" "${path.join(home, 'npm.mjs')}" "$@"\n`);
    fs.chmodSync(path.join(home, 'bin/npm'), 0o755);
    const { AGENT_PIPELINE_UI_CHECK_TOOLS: _, ...env } = at.env;
    const pathName = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
    Object.assign(env, { HOME: home, USERPROFILE: home, [pathName]: `${path.join(home, 'bin')}${path.delimiter}${env[pathName]}` });
    const tools = path.join(home, '.agent-pipeline/ui-check');

    refuses(await run({ ...at, env }, [], { NPM_FAILS: '1' }), /npm ci ended with exit code 1[^]*no network/);
    assert.deepEqual(fs.readdirSync(tools), []);
    // What a killed run left behind, by a process that is gone.
    write(tools, 'installing-999999999-abc/node_modules/playwright/index.js', 'broken');
    const results = await Promise.all([run({ ...at, env }), run({ ...at, env })]);
    for (const { status, stderr } of results) assert.equal(status, 0, stderr);
    const [folder, ...others] = fs.readdirSync(tools);
    assert.match(folder, /^tools-[0-9a-f]{16}$/);
    assert.deepEqual(others, []);
    assert.equal(fs.readFileSync(path.join(tools, folder, 'args.txt'), 'utf8'), 'install --only-shell chromium firefox webkit');
    assert.ok(fs.existsSync(path.join(tools, folder, 'browsers')));
    assert.equal((await run({ ...at, env })).stderr, '');
    assert.ok(!fs.existsSync(path.join(plugin, 'scripts/ui-check/tools/node_modules')));
  });
});
