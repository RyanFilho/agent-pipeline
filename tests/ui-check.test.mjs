import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { git, plugin, repo, tempDir, write } from './helpers.mjs';

const windows = process.platform === 'win32';
const SETTINGS = '## Repository\n\n- **Default branch:** `main`\n';

// The app: it starts a child of its own, and notes both processes and its port in app.log, which is
// outside the project. Its argument says how it behaves. The child gets the path of app.log only to be
// known by it: see isRunning.
const APP = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const [mode, log] = process.argv.slice(2);
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', log], { stdio: 'ignore' });
fs.appendFileSync(log, process.pid + ' ' + child.pid + ' ' + process.env.PORT + '\\n');
console.log('the app says hello');
const USER = 'Ann <ann@example.com>', PASSWORD = 'p&ss "wörd" 1/2';
const PAGES = { '/login': '#user #password #go', '/env': 'error:env ' + (process.env.UI_USER ?? 'none') + ' ' + (process.env.UI_PASSWORD ?? 'none'),
  '/leak': 'error:' + [PASSWORD, encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD), USER.toLowerCase(), 'x'.repeat(1900) + PASSWORD].join(' '),
  '/axe': 'axe:image-alt=critical,label=serious,region=moderate', '/mild': 'axe:region=moderate,list=minor',
  ...JSON.parse(fs.existsSync('pages.json') ? fs.readFileSync('pages.json', 'utf8') : '{}'),
  '/': 'fine', '/error': 'error:boom', '/wide': 'wide:2', '/almost': 'wide:1', '/hangs': 'hangs', '/away': 'away' };
if (mode === 'exits') setTimeout(() => process.exit(3), 100);
else http.createServer((request, response) => {
  if (request.url === '/port') return response.end('error:failed at ' + request.headers.host);
  if (request.url === '/gone') return response.writeHead(404).end('axe:label=serious');
  if (request.url === '/dies') {
    if (mode !== 'lingers') process.exit(4);
    // As under a wrapper, which ends a moment after the app.
    setTimeout(() => process.exit(4), 700);
    return request.socket.destroy();
  }
  if (request.url === '/back') return response.writeHead(302, { location: '/login' }).end();
  if (request.url === '/stuck') return;
  if (request.method === 'POST') {
    let body = '';
    request.on('data', (chunk) => { body += chunk; }).on('end', () => {
      console.log('sign-in with ' + body);
      const sent = JSON.parse(body);
      const ok = sent['#user'] === USER && sent['#password'] === PASSWORD && mode !== 'rejects';
      if (mode === 'crashes') process.exit(5);
      response.writeHead(200, ok ? { 'set-cookie': 'session=1' } : {}).end(ok ? '#account' : 'wrong password');
    });
    return;
  }
  if (request.url === '/private') return response.end(request.headers.cookie === 'session=1' ? 'fine' : 'error:signed out');
  if (request.url === '/public') return response.end(request.headers.cookie ? 'error:signed in' : 'fine');
  if (request.url === '/private-leak') return response.end('error:' + PASSWORD);
  const text = mode === 'never' ? undefined : PAGES[request.url];
  response.writeHead(text ? 200 : 500);
  response.end(text ?? 'no');
}).listen(process.env.PORT);
`;

const SIGN_IN = {
  path: '/login', fields: [{ selector: '#user', env: 'UI_USER' }, { selector: '#password', env: 'UI_PASSWORD' }], submit: '#go', done: '#account',
};
const ACCOUNT = { UI_USER: 'Ann <ann@example.com>', UI_PASSWORD: 'p&ss "wörd" 1/2' };

// A committed project whose config is also on origin/main, and a tools folder with the stand-in.
const project = (t, config = {}, mode = 'works') => {
  const outside = tempDir(t);
  write(outside, 'tools/package.json', '{}');
  write(outside, 'tools/node_modules/playwright/index.js', fs.readFileSync(path.join(plugin, 'tests/fake-playwright.cjs'), 'utf8'));
  write(outside, 'tools/node_modules/@axe-core/playwright/index.js', fs.readFileSync(path.join(plugin, 'tests/fake-playwright.cjs'), 'utf8'));
  write(outside, 'tools/node_modules/lighthouse/index.js', fs.readFileSync(path.join(plugin, 'tests/fake-playwright.cjs'), 'utf8'));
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
    log: path.join(outside, 'app.log'),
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

const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
// Whether an app that writes to `log`, or its child, still runs under this number. Windows soon gives
// the number of an ended process to another program, so there the command line must have the path of
// `log`. Only a clear "no" counts: a query that failed must not hide a process that is left.
const isRunning = async (pid, log, powershell = POWERSHELL) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (!windows) return true;
  // Compared in there, because the output would not keep every character of a path.
  const query = `$ErrorActionPreference = 'Stop'; $line = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine; `
    + "if ($line -and $line.Contains($env:APP_LOG)) { 'yes' } else { 'no' }";
  return new Promise((resolve) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, timeout: 20000, env: { ...process.env, APP_LOG: log } },
      (error, stdout) => resolve(Boolean(error) || stdout.trim() !== 'no'));
  });
};
const until = async (condition, what) => {
  const end = Date.now() + 60000;
  do { if (await condition()) return; await sleep(50); } while (Date.now() < end);
  assert.fail(`waited too long: ${what}`);
};
// Every app that started is gone with its child, and every browser that started has ended.
const leavesNothing = async (at, apps) => {
  assert.equal(at.apps().length, apps, 'apps started');
  for (const [app, child] of at.apps()) await until(async () => !await isRunning(app, at.log) && !await isRunning(child, at.log), 'the app and its child to stop');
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
  test('a number that Windows gave to another program is not the app', { skip: !windows }, async (t) => {
    const at = project(t);
    write(at.outside, 'app.log', `${process.pid} ${process.pid} 1\n`);
    await leavesNothing(at, 1);
    assert.equal(await isRunning(process.pid, at.log, path.join(at.outside, 'none.exe')), true, 'a query that failed');
  });

  test('an app and a child that still run are both found', { skip: !windows }, async (t) => {
    const at = project(t);
    const server = spawn(process.execPath, ['app.mjs', 'works', at.log], { cwd: at.dir, env: { ...at.env, PORT: '0' }, stdio: 'ignore' });
    const ended = new Promise((resolve) => { server.on('close', resolve); });
    let child;
    try {
      await until(() => at.apps().length, 'the app to start');
      const [[app, itsChild]] = at.apps();
      child = itsChild;
      assert.deepEqual([await isRunning(app, at.log), await isRunning(child, at.log)], [true, true]);
      process.kill(child);
      await until(async () => !await isRunning(child, at.log), 'the child to stop');
      assert.equal(await isRunning(app, at.log), true);
      child = undefined;
      server.kill();
      await ended;
      await leavesNothing(at, 1);
    } finally {
      if (child) process.kill(child);
      server.kill();
      await ended;
    }
  });

  test('all pages pass, in each browser at each size', async (t) => {
    const at = project(t, { pages: ['/', '/almost'] });
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.match(result.stdout, new RegExp(`^UI check: PASS on ${at.sha}\nPASS page errors\nPASS response status\nPASS loading\nPASS sideways scroll\nPASS accessibility\nReport: .*\n$`));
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
      'FAIL sideways scroll: /wide, webkit, phone \\(\\+1 more\\)', 'PASS accessibility',
      'base not compared: "install" is not in \\.claude/ui-check\\.json', 'Report: .*\n$'].join('\n')));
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

  test('a violation fails from the impact in the config, and an ignored rule never does', async (t) => {
    const at = project(t, { pages: ['/', '/axe', '/mild'], browsers: ['firefox'] });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /\nFAIL accessibility: image-alt, \/axe, firefox, phone \(\+3 more\), 6 below serious\n/);
    const axe = reportOf(at, result).results[1];
    assert.deepEqual(axe.problems.map(({ rule }) => rule), ['image-alt', 'label']);
    assert.deepEqual([axe.problems[0].impact, axe.problems[0].first, axe.notes[0].rule], ['critical', ['main img'], 'region']);

    const set = (accessibility) => write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, accessibility }));
    set({ failOn: 'critical', ignore: ['image-alt'] });
    const ignored = await run(at);
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.match(ignored.stdout, /\nPASS accessibility, 8 below critical\n/);
    assert.deepEqual(reportOf(at, ignored).results[1].notes.map(({ rule, why }) => [rule, why]),
      [['image-alt', 'ignored'], ['label', 'below critical'], ['region', 'below critical']]);
    set({ failOn: 'minor' });
    assert.match((await run(at)).stdout, /\nFAIL accessibility: image-alt, \/axe, firefox, phone \(\+9 more\)\n/);
  });

  test('it signs in once per browser, for the signed-in pages only', async (t) => {
    const at = project(t, { signIn: SIGN_IN, pages: ['/public', { path: '/private', signedIn: true }, { path: '/public', signedIn: false }], browsers: ['chromium', 'webkit'] });
    const result = await run(at, [], ACCOUNT);
    assert.deepEqual([result.status, result.stderr], [0, ''], result.stdout);
    assert.equal(reportOf(at, result).results.length, 8);
    assert.deepEqual(at.browsers().filter((line) => line.startsWith('sign-in ')), ['sign-in chromium', 'sign-in webkit']);
    await leavesNothing(at, 1);
  });

  test('no value of the sign-in is written or passed on', async (t) => {
    const show = (file) => `node -e "const fs = require('fs'); fs.writeFileSync('${file}', 'env ' + process.env.UI_USER + process.env.UI_PASSWORD)"`;
    const at = project(t, {
      signIn: SIGN_IN, browsers: ['chromium'], build: show('build.txt'),
      tests: `${show('own.txt')} && node -e "console.log(${"'p&ss ' + String.fromCharCode(34) + 'w\\u00f6rd' + String.fromCharCode(34) + ' 1/2'"})"`,
      pages: ['/env', '/leak', { path: '/private-leak', signedIn: true }],
    });
    // Debug output of Playwright would show what is filled in.
    const result = await run(at, [], { ...ACCOUNT, DEBUG: 'pw:api' });
    assert.equal(result.status, 2, result.stderr);
    for (const file of ['build.txt', 'own.txt']) assert.equal(fs.readFileSync(path.join(at.dir, file), 'utf8'), 'env undefinedundefined');
    const { folder, results } = reportOf(at, result);
    assert.match(results[0].problems[0].detail, /env none none/);
    assert.match(results[1].problems[0].detail, /\[hidden\] \[hidden\] "\[hidden\]" \[hidden\] x+/);
    assert.equal(fs.readFileSync(path.join(folder, 'tests.log'), 'utf8').trim(), '[hidden]');
    const written = result.stdout + result.stderr + ['report.json', 'tests.log'].map((name) => fs.readFileSync(path.join(folder, name), 'utf8')).join('');
    for (const part of ['p&ss', 'p%26ss', 'ann@']) assert.ok(!written.toLowerCase().includes(part), part);
    // Only a signed-in page can show the account.
    const photos = at.browsers().filter((line) => line.startsWith('photo '));
    assert.deepEqual(photos.map((line) => line.includes('input, textarea') && line.includes(ACCOUNT.UI_USER)), [false, false, true, false, false, true]);
  });

  test('a sign-in that does not work is an error, and shows no value', async (t) => {
    const config = { signIn: SIGN_IN, pages: ['/', { path: '/private', signedIn: true }] };
    const cases = [
      ['rejects', config, /could not sign in at \/login in chromium: "done" \(#account\) did not appear: [^]*\[hidden\]/],
      ['crashes', config, /"serve" ended with exit code 5 during the check[^]*sign-in with [^]*\[hidden\]/],
      ['works', { ...config, signIn: { ...SIGN_IN, done: '#go' } }, /"done" \(#go\) is on the page before the sign-in/],
      ['works', { ...config, signIn: { ...SIGN_IN, path: '/' } }, /could not sign in at \/ in chromium/],
    ];
    await Promise.all(cases.map(async ([mode, own, message]) => {
      const at = project(t, own, mode);
      const result = await run(at, [], ACCOUNT);
      refuses(result, message);
      assert.ok(!/ss |ann@/i.test(result.stderr), result.stderr);
      assert.ok(!at.browsers().some((line) => line.startsWith('photo ')));
      await leavesNothing(at, 1);
    }));
  });

  test('a signed-in page that leads back to the sign-in is an error, and not a pass', async (t) => {
    const at = project(t, { signIn: SIGN_IN, pages: ['/back', { path: '/login', signedIn: true }, { path: '/back', signedIn: true }], browsers: ['webkit'] });
    refuses(await run(at, [], ACCOUNT), /^ui-check: \/back led back to the sign-in page in webkit/);
    await leavesNothing(at, 1);
    // Without the last one, both are fine: one is not signed in, and the other is the sign-in page.
    write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, pages: at.config.pages.slice(0, 2) }));
    assert.equal((await run(at, [], ACCOUNT)).status, 0);
  });

  test('a branch cannot name a variable that the default branch does not', async (t) => {
    const at = project(t, { signIn: SIGN_IN, pages: [{ path: '/private', signedIn: true }], browsers: ['chromium'] });
    const set = (signIn) => write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, signIn: { ...SIGN_IN, ...signIn } }));
    const [user, password] = SIGN_IN.fields;
    set({ fields: [user, { ...password, env: 'OTHER_SECRET' }] });
    // It is refused before the variable is looked at, set or not.
    for (const more of [{}, { OTHER_SECRET: ACCOUNT.UI_PASSWORD }]) {
      const result = await run(at, [], { ...ACCOUNT, ...more });
      refuses(result, /the variables of "signIn" not the same as on origin\/main[^]*would type the value of OTHER_SECRET into a page[^]*--new-commands/);
      assert.ok(!result.stderr.includes('p&ss'));
    }
    await leavesNothing(at, 0);
    assert.equal((await run(at, ['--new-commands'], { ...ACCOUNT, OTHER_SECRET: ACCOUNT.UI_PASSWORD })).status, 0);
    set({ fields: [password, user] });
    assert.equal((await run(at, [], ACCOUNT)).status, 0);
  });

  test('a variable that is not set is named, and nothing starts', async (t) => {
    const at = project(t, { signIn: SIGN_IN, pages: [{ path: '/private', signedIn: true }] });
    for (const UI_PASSWORD of [undefined, '']) {
      const result = await run(at, [], { UI_USER: ACCOUNT.UI_USER, UI_PASSWORD });
      refuses(result, /the environment variable UI_PASSWORD, which "signIn" names, is not set/);
      assert.ok(!result.stderr.includes(ACCOUNT.UI_USER));
    }
    await leavesNothing(at, 0);
  });

  test('the own tests run once, against the app, and fail the check', async (t) => {
    const own = `import fs from 'node:fs';
      const page = await fetch(process.env.BASE_URL + '/');
      fs.appendFileSync(process.argv[3], 'ran\\n');
      console.log(await page.text(), process.env.PLAYWRIGHT_BROWSERS_PATH ?? 'no path');
      if (['dies', 'lingers'].includes(process.argv[2])) await fetch(process.env.BASE_URL + '/dies').catch(() => {});
      if (process.argv[2] !== 'pass') process.exit(3);`;
    const cases = { pass: [0, 'PASS own tests'], fail: [2, 'FAIL own tests: ended with exit code 3, see .ui-check/'] };
    await Promise.all(['pass', 'fail', 'dies', 'lingers'].map(async (how) => {
      const at = project(t, {}, how === 'lingers' ? how : 'works');
      const ran = path.join(at.outside, 'ran.txt');
      write(at.dir, 'own.mjs', own);
      write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, tests: `"${process.execPath}" own.mjs ${how} "${ran}"` }));
      refuses(await run(at), /: tests not the same as on origin\/main[^]*tests: /);
      const result = await run(at, ['--new-commands'], { PLAYWRIGHT_BROWSERS_PATH: 'somewhere' });
      assert.equal(fs.readFileSync(ran, 'utf8'), 'ran\n');
      await leavesNothing(at, 1);
      if (!cases[how]) { refuses(result, /"serve" ended with exit code 4 during "tests"/); return; }
      assert.equal(result.status, cases[how][0], result.stderr);
      assert.ok(result.stdout.includes(`\nPASS accessibility\n${cases[how][1]}`), result.stdout);
      const { folder, tests } = reportOf(at, result);
      assert.equal(tests.ok, how === 'pass');
      assert.equal(fs.readFileSync(path.join(folder, 'tests.log'), 'utf8'), 'fine no path\n');
    }));
  });

  // A branch on top of origin/main. INSTALL shows in which folder it ran.
  const INSTALL = 'echo x> installed.txt';
  const branchOf = (t, { config, main = {}, branch = {}, mode }) => {
    const at = project(t, { install: INSTALL, browsers: ['chromium'], ...config }, mode);
    const commit = (pages, message) => {
      write(at.dir, 'pages.json', JSON.stringify(pages));
      git(at.dir, 'add', '.');
      git(at.dir, 'commit', '-q', '--allow-empty', '-m', message);
    };
    commit(main, 'main');
    git(at.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(at.dir, 'switch', '-q', '-c', 'feat/x');
    at.set = (more) => write(at.dir, '.claude/ui-check.json', JSON.stringify({ ...at.config, ...more }));
    at.commit = commit;
    commit(branch, 'branch');
    // A temporary folder of its own, to see what is left in it.
    at.temp = path.join(at.outside, 'temp');
    fs.mkdirSync(at.temp);
    Object.assign(at.env, { TMPDIR: at.temp, TEMP: at.temp, TMP: at.temp });
    return at;
  };
  const leavesNoBase = async (at, apps) => {
    await leavesNothing(at, apps);
    assert.equal(git(at.dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
    assert.deepEqual(fs.readdirSync(at.temp).filter((name) => name.startsWith('agent-pipeline-ui-check-')), []);
    assert.ok(!fs.existsSync(path.join(at.dir, 'installed.txt')));
  };

  test('what the default branch has too is only a warning', async (t) => {
    const at = branchOf(t, { config: { pages: ['/', '/error', '/wide', '/axe', '/gone', '/broken', '/hangs', '/port'] } });
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [0, ''], result.stdout);
    assert.match(result.stdout, /^UI check: PASS on [0-9a-f]{40}\n(PASS .*\n){5}WARN already on main: \/error page errors \(\+8 more\)\nReport: /);
    const report = reportOf(at, result);
    assert.equal(report.base.commit, git(at.dir, 'rev-parse', 'origin/main').trim());
    assert.deepEqual(report.results[3].known.map(({ rule }) => rule), ['image-alt', 'label']);
    // Only the failed pages are opened again.
    assert.equal(at.browsers().filter((line) => line.startsWith('open ')).length, 16 + 14);
    await leavesNoBase(at, 2);
  });

  test('a new problem next to an old one fails', async (t) => {
    const at = branchOf(t, {
      config: { pages: ['/x', '/y', '/z', '/wide'] },
      main: { '/x': 'axe:label=serious', '/y': 'error:old', '/z': 'fine' },
      branch: { '/x': 'axe:label=serious,image-alt=critical', '/y': 'error:new', '/z': 'wide:9' },
    });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    for (const line of ['FAIL page errors: /y, chromium, phone (+1 more)', 'FAIL sideways scroll: /z, chromium, phone (+1 more)',
      'FAIL accessibility: image-alt, /x, chromium, phone (+1 more)', 'WARN already on main: /x label (+1 more)']) assert.ok(result.stdout.includes(`\n${line}\n`), result.stdout);
    await leavesNoBase(at, 2);
  });

  test('a page that the base does not have stays a failure', async (t) => {
    const at = branchOf(t, { config: { pages: ['/'] }, branch: { '/new': 'axe:label=serious' } });
    // /new answers with 500 there, and /gone with 404 on both sides, but no config on main lists it.
    at.set({ pages: ['/new', '/gone'] });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /\nFAIL response status: \/gone, chromium, phone \(\+1 more\)\n[^]*\nFAIL accessibility: label, \/new, chromium, phone \(\+3 more\)\nReport: /);
    await leavesNoBase(at, 2);
  });

  test('a signed-in page is signed in on the base too', async (t) => {
    const at = branchOf(t, { config: { signIn: SIGN_IN, pages: ['/', { path: '/private-leak', signedIn: true }] } });
    const result = await run(at, [], ACCOUNT);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\nWARN already on main: \/private-leak \(signed in\) page errors\n/);
    assert.equal(at.browsers().filter((line) => line.startsWith('sign-in ')).length, 2);
    await leavesNoBase(at, 2);
  });

  test('without a failed page the base is not touched, and own tests are not compared', async (t) => {
    const at = branchOf(t, { config: { tests: 'exit 3' } });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /\nFAIL own tests: ended with exit code 3, see .*\nReport: /);
    assert.equal(reportOf(at, result).base, undefined);
    await leavesNoBase(at, 1);
  });

  test('a base that cannot be compared leaves the failures', async (t) => {
    const onBase = (command) => `node -e "if (require('fs').existsSync('installed.txt')) ${command}"`;
    const cases = [
      [{ install: undefined }, /"install" is not in \.claude\/ui-check\.json/, 1],
      [{ install: 'echo no network&& exit 7' }, /"install" ended with exit code 7\./, 1],
      [{ build: onBase('process.exit(8)') }, /"build" ended with exit code 8\./, 1],
      [{ install: `node -e "require('fs').rmSync('app.mjs')"` }, /"serve" ended with exit code 1 before the app was ready, twice\./, 1],
      [{ install: `node -e "setInterval(() => {}, 1000)"`, timeoutMinutes: 0.25 }, /the limit of 0\.25 minutes \("timeoutMinutes"\) was reached/, 1],
    ];
    await Promise.all(cases.map(async ([config, why, apps]) => {
      const at = branchOf(t, { config: { pages: ['/wide'], ...config } });
      const result = await run(at);
      assert.deepEqual([result.status, result.stderr], [2, ''], result.stdout);
      const line = result.stdout.match(/\nFAIL sideways scroll: \/wide, chromium, phone \(\+1 more\)\nPASS accessibility\nbase not compared: (.*)\nReport: /)?.[1];
      assert.match(line ?? result.stdout, why);
      await leavesNoBase(at, apps);
    }));
    const at = branchOf(t, { config: { pages: ['/wide'] } });
    git(at.dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    assert.match((await run(at, ['--new-commands'])).stdout, /\nbase not compared: git finds no common commit of this branch and origin\/main\n/);
    await leavesNoBase(at, 1);
  });

  test('a signal during the base run leaves nothing', async (t) => {
    const at = branchOf(t, { config: { pages: ['/wide'], install: `${INSTALL} && node -e "setInterval(() => {}, 1000)"` } });
    const running = start(at);
    await until(() => fs.readdirSync(at.temp).some((name) => fs.existsSync(path.join(at.temp, name, 'installed.txt'))), 'the install');
    running.signal('SIGINT');
    refuses(await running.done, /stopped by SIGINT/);
    await leavesNoBase(at, 1);
  });

  // A branch with `speed`, and a home of its own, which holds the queue of the measurements.
  const speedOf = (t, { speed = {}, config, ...more } = {}) => {
    const at = branchOf(t, { config: { speed, ...config }, ...more });
    Object.assign(at.env, { HOME: at.outside, USERPROFILE: at.outside });
    at.queue = path.join(at.outside, '.agent-pipeline/ui-check/speed-queue');
    // Which app each load was of: the branch's starts first, and the base's second.
    at.loads = () => at.browsers().filter((line) => line.startsWith('speed ')).map((line) => {
      const [, port, page] = line.split(' ');
      return `${['branch', 'base'][at.apps().findIndex((app) => app[2] === Number(port))]} ${page}`;
    });
    return at;
  };
  const speedLines = ({ stdout }) => stdout.split('\n').filter((line) => /^\w+ speed/.test(line));
  const notMeasured = (result, why) => {
    assert.deepEqual([result.status, speedLines(result).length], [0, 1], result.stdout + result.stderr);
    assert.match(result.stdout, /^UI check: PASS on [0-9a-f]{40}\n/);
    assert.match(speedLines(result)[0], why);
  };

  test('speed is measured in turns, after the other checks, and the medians are compared', async (t) => {
    const at = speedOf(t, {
      config: { pages: ['/s', '/'], tests: 'echo own' },
      main: { '/s': 'speed:91/1800/40,10/9000/900,92/1700/30,90/1900/50,100/800/45' },
      branch: { '/s': 'speed:20/9999/999,90/1900/50,91/1850/45,89/2000/55,95/1000/10' },
    });
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.match(result.stdout, /\nPASS own tests\nPASS speed \/s: score 91 -> 90, LCP 1\.8s -> 1\.9s, TBT 45ms -> 50ms\nReport: /);
    assert.deepEqual(at.loads(), Array(5).fill(['base /s', 'branch /s']).flat());
    const log = at.browsers();
    assert.ok(log.findIndex((line) => line.startsWith('speed ')) > log.findLastIndex((line) => line.startsWith('open ')));
    assert.ok(log.some((line) => /^start chromium .*--remote-debugging-port=\d+/.test(line)));
    assert.match(log.find((line) => line.startsWith('speed ')), / performance$/);
    const { speed } = reportOf(at, result);
    assert.equal(speed.commit, git(at.dir, 'rev-parse', 'origin/main').trim());
    assert.deepEqual([speed.pages[0].base.runs.length, speed.pages[0].branch.score], [5, 90]);
    assert.deepEqual(fs.readdirSync(at.queue), []);
    await leavesNoBase(at, 2);
  });

  test('a fall below warnAt passes, and one at or above it warns', async (t) => {
    const at = speedOf(t, {
      speed: { pages: ['/a', '/b', '/c', '/d'], runs: 2, warnAt: 5 },
      main: { '/a': 'speed:88/1000/0,92/2000/0', '/b': 'speed:90/1000/0', '/c': 'speed:90/1000/0', '/d': 'speed:50/1000/0' },
      branch: { '/a': 'speed:86/1000/0', '/b': 'speed:85/1000/0', '/c': 'speed:60/9000/700', '/d': 'speed:90/1000/0' },
    });
    const result = await run(at);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^UI check: PASS on /);
    assert.deepEqual(speedLines(result), [
      'PASS speed /a: score 90 -> 86, LCP 1.5s -> 1.0s, TBT 0ms -> 0ms', 'WARN speed /b: score 90 -> 85, LCP 1.0s -> 1.0s, TBT 0ms -> 0ms',
      'WARN speed /c: score 90 -> 60, LCP 1.0s -> 9.0s, TBT 0ms -> 700ms', 'PASS speed /d: score 50 -> 90, LCP 1.0s -> 1.0s, TBT 0ms -> 0ms']);
    assert.equal(at.loads().length, 16);
  });

  test('after a failed page, speed uses the base that is up, and the result stays a failure', async (t) => {
    const at = speedOf(t, { speed: { runs: 1 }, config: { pages: ['/', '/wide', '/x'] }, branch: { '/x': 'wide:3' } });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /^UI check: FAIL on [^]*\nWARN already on main: \/wide sideways scroll\nPASS speed \/: score 100 -> 100, /);
    // The branch, the base, and the branch again.
    await leavesNoBase(at, 3);
  });

  test('what keeps speed from being measured is a warning', async (t) => {
    const node = (version) => ({ imports: [`data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${version}"}})`] });
    const cases = [
      [{}, /^WARN speed: not measured: Lighthouse 13 needs Node 22\.19 or later, and this is Node 20\.11\.0$/, 1, node('20.11.0')],
      [{}, /needs Node 22\.19 or later, and this is Node 22\.18\.0$/, 1, node('22.18.0')],
      [{ config: { install: undefined } }, /not measured: "install" is not in \.claude\/ui-check\.json$/, 1],
      [{ config: { install: `node -e "require('fs').rmSync('app.mjs')"` } }, /not measured: "serve" ended with exit code 1 before the app was ready, twice/, 1],
      [{ speed: { pages: ['/gone'] } }, /not measured: the base does not have \/gone: it answers with 404$/, 2],
      [{ speed: { pages: ['/n'] }, main: { '/n': 'fine' }, branch: { '/n': 'noscore' } }, /not measured: \/n on the branch: Lighthouse gave no score$/, 2],
      [{ speed: { pages: ['/dies'] } }, /not measured: "serve" ended with exit code 4 on the base while \/dies was measured/, 2],
      // Nothing catches this one, and it must not end the run.
      [{ speed: { pages: ['/n'] }, main: { '/n': 'stray' } }, /not measured: Error: a stray error$/, 2],
      [{ config: { install: `node -e "setInterval(() => {}, 1000)"`, timeoutMinutes: 0.25 } }, /not measured: the limit of 0\.25 minutes \("timeoutMinutes"\) was reached$/, 1],
    ];
    await Promise.all(cases.map(async ([more, why, apps, options]) => {
      const at = speedOf(t, more);
      notMeasured(await run(at, [], options), why);
      await leavesNoBase(at, apps);
    }));
  });

  test('a page that cannot be measured does not stop the others', async (t) => {
    const at = speedOf(t, { speed: { pages: ['/gone', '/'], runs: 1 } });
    assert.deepEqual(speedLines(await run(at)), ['PASS speed /: score 100 -> 100, LCP 0.8s -> 0.8s, TBT 0ms -> 0ms',
      'WARN speed: not measured: the base does not have /gone: it answers with 404']);
  });

  test('a comparison that ran out of time leaves none for speed', async (t) => {
    const at = speedOf(t, { config: { pages: ['/wide'], install: `node -e "setInterval(() => {}, 1000)"`, timeoutMinutes: 0.25 } });
    const result = await run(at);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /\nbase not compared: the limit of 0\.25 [^\n]*\nWARN speed: not measured: the limit of 0\.25 /);
    await leavesNoBase(at, 1);
  });

  test('two runs measure one after the other', async (t) => {
    const both = [speedOf(t, { speed: { runs: 3 } }), speedOf(t, { speed: { runs: 3 } })];
    const [{ outside, env: { FAKE_LOG } }] = both;
    const results = await Promise.all(both.map((at) => run(at, [], { HOME: outside, USERPROFILE: outside, FAKE_LOG, FAKE_SPEED_MS: '700' })));
    for (const { status, stdout, stderr } of results) {
      assert.equal(status, 0, stderr);
      assert.match(stdout, /\nPASS speed \/: /);
    }
    const pids = both[0].browsers().filter((line) => line.startsWith('speed ')).map((line) => line.split(' ')[3]);
    assert.equal(pids.length, 12);
    assert.deepEqual([new Set(pids.slice(0, 6)).size, new Set(pids.slice(6)).size, new Set(pids).size], [1, 1, 2], pids.join(' '));
    // None waits when the first run has ended before the second one gets there.
    const told = results.map(({ stderr }) => stderr).filter(Boolean);
    assert.ok(told.length <= 1, told.join(''));
    for (const line of told) assert.equal(line, 'ui-check: another run measures speed on this machine: waiting for it to end.\n');
    assert.deepEqual(fs.readdirSync(both[0].queue), []);
  });

  test('a run that only waits for another one to choose does not say that it waits', async (t) => {
    const home = tempDir(t);
    const queue = path.join(home, '.agent-pipeline/ui-check/speed-queue');
    const other = `choosing-${process.pid}-abcdef`;
    write(queue, other, '');
    const script = `import { takeTurn } from ${JSON.stringify(pathToFileURL(path.join(plugin, 'scripts/ui-check/speed.mjs')).href)};
      const leave = await takeTurn({ signal: new AbortController().signal, onEnd() {} });
      console.log('its turn');
      leave();`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    const result = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { result[name] += text; });
    const done = new Promise((resolve) => { child.on('close', resolve); });
    await until(() => fs.readdirSync(queue).some((name) => name.startsWith('1-')), 'the run to choose');
    // Longer than it sleeps between two looks.
    await sleep(1500);
    assert.deepEqual(result, { stdout: '', stderr: '' });
    fs.rmSync(path.join(queue, other));
    assert.equal(await done, 0, result.stderr);
    assert.deepEqual(result, { stdout: 'its turn\n', stderr: '' });
    assert.deepEqual(fs.readdirSync(queue), []);
  });

  test('a stale lock does not block, and waiting for a live one counts against the limit', async (t) => {
    const at = speedOf(t, { speed: { runs: 1 } });
    // Two of a process that is gone, and one whose number belongs to another program by now.
    write(at.queue, '1-999999999-ab', '');
    write(at.queue, 'choosing-999999999-cd', '');
    write(at.queue, `1-${process.pid}-ef`, '');
    const old = new Date(Date.now() - 3600000);
    fs.utimesSync(path.join(at.queue, `1-${process.pid}-ef`), old, old);
    const result = await run(at);
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.match(speedLines(result)[0], /^PASS speed \/: /);
    assert.deepEqual(fs.readdirSync(at.queue), []);

    write(at.queue, `1-${process.pid}-ef`, '');
    at.set({ timeoutMinutes: 0.25 });
    at.commit({}, 'a short limit');
    const waited = await run(at);
    notMeasured(waited, /not measured: the limit of 0\.25 minutes/);
    assert.match(waited.stderr, /waiting for it to end/);
    assert.deepEqual(fs.readdirSync(at.queue), [`1-${process.pid}-ef`]);
    await leavesNoBase(at, 4);
  });

  test('a signal while speed is measured leaves nothing', async (t) => {
    const at = speedOf(t);
    const running = start(at, [], { FAKE_SPEED_MS: '60000' });
    await until(() => at.loads().length, 'a measurement');
    running.signal('SIGINT');
    refuses(await running.done, /stopped by SIGINT/);
    assert.deepEqual(fs.readdirSync(at.queue), []);
    await leavesNoBase(at, 2);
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
    set({ install: 'echo x> built.txt' });
    refuses(await run(at), /: install not the same/);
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
      [{ pages: [{ path: '/x', signedIn: true }] }, /the page "\/x" is "signedIn", and "signIn" is missing/],
      [{ signIn: { ...SIGN_IN, password: 'hunter2' } }, /"signIn\.password" is refused: this file is checked in, so it never holds a credential/],
      [{ signIn: { ...SIGN_IN, fields: [{ ...SIGN_IN.fields[0], value: 'hunter2' }] } }, /"signIn\.fields\[0\]\.value" is refused/],
      [{ signIn: { ...SIGN_IN, user: 'x' } }, /unknown field "signIn\.user"/], [{ accessibility: { fail: 'x' } }, /unknown field "accessibility\.fail"/],
      [{ signIn: { ...SIGN_IN, fields: [{ selector: '#user' }] } }, /"signIn\.fields\[0\]\.env" is missing/],
      [{ signIn: { ...SIGN_IN, fields: [{ selector: '#user', env: 'hunter 2' }] } }, /"signIn\.fields\[0\]\.env" must be the name/],
      ...Object.keys(SIGN_IN).map((name) => [{ signIn: { ...SIGN_IN, [name]: undefined } }, new RegExp(`"signIn\\.${name}" is missing`)]),
      [{ signIn: { ...SIGN_IN, path: 'login' } }, /"signIn\.path" must be /], [{ signIn: { ...SIGN_IN, fields: [] } }, /"signIn\.fields" must be /],
      [{ accessibility: { failOn: 'bad' } }, /"accessibility\.failOn" must be one of minor, moderate, serious, critical/],
      [{ accessibility: { ignore: 'label' } }, /"accessibility\.ignore" must be /],
      ...[['runs', 0], ['runs', 2.5], ['warnAt', 0], ['warnAt', 101], ['pages', []], ['pages', ['x']]].map(([name, value]) => [{ speed: { [name]: value } }, new RegExp(`"speed\\.${name}" must be `)]),
      [{ speed: { page: '/' } }, /unknown field "speed\.page"/],
      // Marked in "speed.pages", listed only with a sign-in in "pages", and the default.
      ...[[['/', '/x'], [{ path: '/x', signedIn: true }]], [['/', { path: '/x', signedIn: true }], ['/x']], [[{ path: '/x', signedIn: true }]]]
        .map(([pages, own]) => [{ signIn: SIGN_IN, pages, speed: { pages: own } }, /"speed\.pages" has "\/x", which is "signedIn"/]),
      [{ pages: [{ path: 'x' }] }, /"pages\[0\]\.path" must be /], [{ pages: [{ path: '/', signedIn: 'yes' }] }, /"pages\[0\]\.signedIn" must be /],
      ...[
        ['speed', true], ['install', ''], ['tests', ''], ['signIn', '/login'], ['accessibility', []], ['build', 7], ['build', ''], ['serve', ['x']], ['ready', 'x'], ['ready', '//x'], ['readySeconds', '9'], ['readySeconds', 0],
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
        const result = await run({ ...at, dir }, ['--new-commands']);
        refuses(result, message);
        assert.ok(!/hunter/.test(result.stderr), result.stderr);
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
