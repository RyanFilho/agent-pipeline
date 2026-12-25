import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { plugin, tempDir } from './helpers.mjs';

const fake = pathToFileURL(path.join(plugin, 'tests/fake-gh.mjs')).href;
const M = 'mia';
const O = 'oto';
const GONE = null;
const time = (i) => `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`;
const account = (login) => login && { login };

// Issue 7 with this history, one event a second unless an event gives its own second:
// [who, 'creates' | 'edits' | a label they add, second?]. As on GitHub, an edited issue lists its
// creation as an edit too, newest first.
const github = (t, events, extra = {}) => {
  const all = events.map(([who, what, second], i) => ({ who: account(who), what, at: time(second ?? i) }));
  const [created] = all;
  const edits = all.filter((event) => event.what === 'edits');
  const file = path.join(tempDir(t), 'github.json');
  fs.writeFileSync(file, JSON.stringify({
    me: M, permissions: { [M]: 'write', ada: 'admin', [O]: 'read', lost: 404 }, calls: 0, writes: 0,
    histories: {
      7: {
        createdAt: created.at,
        author: created.who,
        edits: edits.length ? [created, ...edits].reverse().map((event) => ({ editedAt: event.at, editor: event.who })) : [],
        labeled: all.filter((event) => !['creates', 'edits'].includes(event.what))
          .map((event) => ({ createdAt: event.at, actor: event.who, label: { name: event.what } })),
      },
    },
    ...extra,
  }));
  return {
    check: (...args) => spawnSync(process.execPath, ['--import', fake, path.join(plugin, 'scripts/body-check.mjs'), ...args],
      { encoding: 'utf8', env: { ...process.env, FAKE_GH: file } }),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  };
};
const refuses = (result, message) => {
  assert.deepEqual([result.status, result.stdout], [1, '']);
  assert.match(result.stderr, message);
};

const APPROVED = 'APPROVED #7';
const by = (who, second) => `UNAPPROVED #7 | body written by ${who} at ${time(second)}`;
const outsiderEdited = [[O, 'creates'], [M, 'ready-for-agent'], [O, 'edits']];

for (const [name, events, expected] of [
  ['an outsider\'s issue, made ready', [[O, 'creates'], [M, 'ready-for-agent']], APPROVED],
  ['an outsider\'s issue, plan approved', [[O, 'creates'], [M, 'plan-approved']], APPROVED],
  ['an admin approves', [[O, 'creates'], ['ada', 'plan-approved']], APPROVED],
  ['an outsider edits before the approval', [[O, 'creates'], [O, 'edits'], [M, 'ready-for-agent']], APPROVED],
  ['an outsider edits after the approval', outsiderEdited, by(O, 2)],
  ['a maintainer\'s later edit does not hide it', [...outsiderEdited, [M, 'edits']], by(O, 2)],
  ['a new approval covers it', [...outsiderEdited, [M, 'edits'], [M, 'plan-approved']], APPROVED],
  ['an outsider\'s label does not', [...outsiderEdited, [O, 'plan-approved']], by(O, 2)],
  ['the newest edit at fault is named', [...outsiderEdited, [O, 'edits']], by(O, 3)],
  ['a maintainer edits after the approval', [[O, 'creates'], [M, 'ready-for-agent'], [M, 'edits']], APPROVED],
  ['a template adds the label for an outsider', [[O, 'creates'], [O, 'ready-for-agent']], by(O, 0)],
  ['another label is no approval', [[O, 'creates'], [M, 'P3']], by(O, 0)],
  ['a maintainer\'s issue nobody approved', [[M, 'creates']], APPROVED],
  ['a deleted account edits', [[M, 'creates'], [M, 'ready-for-agent'], [GONE, 'edits']], by('a deleted account', 2)],
  ['an editor GitHub no longer knows', [[M, 'creates'], [M, 'ready-for-agent'], ['lost', 'edits']], by('lost', 2)],
  ['an edit in the same second as the approval', [[O, 'creates'], [M, 'ready-for-agent', 5], [O, 'edits', 5]], by(O, 5)],
]) {
  test(name, (t) => {
    const hub = github(t, events);
    const result = hub.check('7');
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${expected}\n`, '']);
    assert.equal(hub.read().writes, 0);
  });
}

test('a history that is cut off decides only when the approval is within it', (t) => {
  const edits = (n) => Array.from({ length: n }, () => [M, 'edits', 30]);
  // GitHub gives the newest 100 edits, so the outsider's is not among them.
  refuses(github(t, [[O, 'creates'], [M, 'ready-for-agent', 10], [O, 'edits', 20], ...edits(100)]).check('7'), /more edits/);
  refuses(github(t, [[M, 'creates'], ...edits(100)]).check('7'), /more edits/);
  refuses(github(t, [[O, 'creates'], [M, 'ready-for-agent', 30], ...edits(100)]).check('7'), /more edits/);
  assert.equal(github(t, [[O, 'creates'], [O, 'edits', 20], ...edits(100), [M, 'ready-for-agent', 40]]).check('7').stdout, `${APPROVED}\n`);
});

test('a failed call never reads as an answer', (t) => {
  const total = (() => { const hub = github(t, outsiderEdited); hub.check('7'); return hub.read().calls; })();
  assert.equal(total, 3);
  for (let failAt = 1; failAt <= total; failAt++) refuses(github(t, outsiderEdited, { failAt }).check('7'), /^body-check: .*HTTP 500/);
  refuses(github(t, outsiderEdited).check('8'), /^body-check: .*Could not resolve to an Issue/);
});

test('takes exactly one issue number', (t) => {
  const hub = github(t, [[M, 'creates']]);
  for (const args of [[], ['x'], ['0'], ['-7'], ['7x'], ['#7'], ['7', '8'], ['7', '--force']]) refuses(hub.check(...args), /usage/);
  assert.equal(hub.read().calls, 0);
});
