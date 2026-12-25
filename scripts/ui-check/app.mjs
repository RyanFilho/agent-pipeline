// Starts commands and stops them with everything they started, and serves the app on a port of its own.
import { execFile, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withPort } from './config.mjs';

const windows = process.platform === 'win32';
const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const TAIL_LINES = 15;

const quietly = (file, args) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 8000 }, (error, stdout) => resolve(error ? '' : stdout));
});

// Windows keeps the number of a parent that has ended, and may give that number to a new process.
// So a child counts only if it is not older than the command.
const orphansOf = async (pid, since) => {
  const out = await quietly(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`]);
  return out.split(/\r?\n/).map((line) => line.trim().split(' ').map(Number))
    .filter(([child, created]) => child && created >= since - 1000).map(([child]) => child);
};

const killTree = async (child, exited, since) => {
  if (windows) {
    const running = child.exitCode === null && child.signalCode === null;
    const pids = running ? [child.pid] : await orphansOf(child.pid, since);
    await Promise.all(pids.map((pid) => quietly(path.join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'])));
    await Promise.race([exited, sleep(3000)]);
    return;
  }
  // The command leads a process group, which outlives it for as long as one of its children runs.
  for (const [signal, patience] of [['SIGTERM', 4000], ['SIGKILL', 2000]]) {
    try {
      process.kill(-child.pid, signal);
      for (let waited = 0; waited < patience; waited += 50) {
        await sleep(50);
        process.kill(-child.pid, 0);
      }
    } catch { return; } // nothing is left in the group
  }
};

/** Starts a command, or a file with arguments, that ends with the run at the latest. */
export const start = (run, command, { args, keep = 20000, ...options } = {}) => {
  run.signal.throwIfAborted();
  const since = Date.now();
  const child = spawn(command, args ?? [], {
    shell: !args, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
  let output = '';
  let cut = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (text) => {
      output += text;
      if (output.length > 2 * keep) { output = output.slice(-keep); cut = true; }
    });
  }
  child.stdin?.on('error', () => {});
  let ended = null;
  const exited = new Promise((resolve) => {
    const end = (how) => { ended ??= how; resolve(ended); };
    child.on('error', (error) => end({ ok: false, how: `could not start: ${error.message}` }));
    child.on('exit', (code, signal) => end({ ok: code === 0, how: signal ? `was stopped by ${signal}` : `ended with exit code ${code}` }));
  });
  const drained = new Promise((resolve) => { child.on('close', resolve); });
  let stopping;
  const stop = () => { stopping ??= child.pid ? killTree(child, exited, since) : Promise.resolve(); return stopping; };
  run.onEnd(stop);
  // The last output can arrive after the exit, and a child that is left can hold the pipe open.
  const written = async () => {
    if (ended) await Promise.race([drained, sleep(500)]);
    // Masked before anything is cut off, or a part of a value could stay. Where the start is gone
    // already, a part can stand there.
    return run.secrets.mask(output).slice(cut ? run.secrets.longest : 0);
  };
  return {
    exited,
    stop,
    ended: () => ended,
    // It has nothing left to stop.
    release: () => { stopping = Promise.resolve(); },
    output: written,
    tail: async () => {
      const lines = (await written()).split(/\r?\n|\r/).filter((line) => line.trim()).slice(-TAIL_LINES).map((line) => line.slice(0, 500));
      return lines.length ? `\nIts last output:\n${lines.map((line) => `  ${line}`).join('\n')}` : '\nIt printed nothing.';
    },
  };
};

/** Runs a command to its end. `name` says what it is in the error when it fails. */
export const runToEnd = async (run, name, command, options) => {
  const child = start(run, command, options);
  const { ok, how } = await child.exited;
  if (!ok) throw new Error(`${name} ${how}.${await child.tail()}`);
  child.release();
};

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

// Between finding a free port and the app taking it, another run could find the same one, and then
// check the wrong app. So each run also holds the UDP port with that number, which the app does not
// need and which the system frees when the run ends, however it ends.
export const claimPort = async (run) => {
  for (let tries = 0; tries < 50; tries++) {
    const port = await freePort();
    const claim = dgram.createSocket('udp4');
    const mine = await new Promise((resolve) => {
      claim.on('error', () => resolve(false));
      claim.bind({ port, address: '127.0.0.1', exclusive: true }, () => resolve(true));
    });
    if (mine) {
      run.onEnd(() => claim.close());
      return port;
    }
    claim.close();
  }
  throw new Error('found no free port');
};

// Any answer below 400 counts, also a redirect. A certificate made for localhost is not checked.
const answers = (url) => new Promise((resolve) => {
  const request = (url.startsWith('https:') ? https : http).get(url, { agent: false, rejectUnauthorized: false, timeout: 10000 }, (response) => {
    response.destroy();
    resolve(response.statusCode < 400);
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => resolve(false));
  request.on('close', () => resolve(false));
});

/** Starts the app in `cwd` and waits until it answers. Gives its base URL, and the process as `server`. */
export const serveApp = async (run, config, env, cwd) => {
  for (let attempt = 1; ; attempt++) {
    const port = await claimPort(run);
    const base = withPort(config.url, port).replace(/\/+$/, '');
    // Some dev servers end when their input does, so it stays open.
    const server = start(run, withPort(config.serve, port), { cwd, env: { ...env, PORT: String(port) }, stdio: ['pipe', 'pipe', 'pipe'] });
    const deadline = Date.now() + config.readySeconds * 1000;
    while (!server.ended() && Date.now() < deadline) {
      const left = sleep(deadline - Date.now(), false);
      const ready = await Promise.race([answers(base + config.ready), left, server.exited.then(() => false)]);
      if (ready && !server.ended()) return { base, server };
      await Promise.race([sleep(200), server.exited]);
    }
    const ended = server.ended();
    await server.stop();
    const tail = await server.tail();
    if (!ended) throw new Error(`the app did not answer at ${base}${config.ready} within ${config.readySeconds} seconds.${tail}`);
    if (attempt === 2) throw new Error(`"serve" ${ended.how} before the app was ready, twice.${tail}`);
  }
};
