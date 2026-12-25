import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { activeClaims, claimsOver, whoHolds } from '../scripts/claim.mjs';
import { plugin, tempDir } from './helpers.mjs';

const fake = pathToFileURL(path.join(plugin, 'tests/fake-gh.mjs')).href;
const AREA = 'area: db';

// A small GitHub. `issues` maps a number to { state, labels, assignees, parent, comments: [[login, body]] },
// and comment ids go up in the order given. The repository has the labels its issues carry, and
// those in `extra.labels`. `lookups` records the labels a script asked for by name.
const github = (t, issues, extra = {}) => {
  const file = path.join(tempDir(t), 'github.json');
  const state = {
    me: 'ann', permissions: { ann: 'admin', bob: 'write', eve: 'read' },
    issues: {}, comments: {}, parents: {}, nextId: 100, calls: 0, writes: 0, lookups: [], ...extra,
    labels: [...Object.values(issues).flatMap((issue) => issue.labels ?? []), ...(extra.labels ?? [])],
  };
  for (const [n, issue] of Object.entries(issues)) {
    state.issues[n] = {
      number: Number(n), state: issue.state ?? 'open', repository_url: issue.repo ?? 'here', updated_at: `u${n}`,
      labels: (issue.labels ?? []).map((name) => ({ name })), assignees: (issue.assignees ?? []).map((login) => ({ login })),
      ...(issue.pr && { pull_request: {} }),
    };
    if (issue.parent) state.parents[n] = issue.parent;
    state.comments[n] = (issue.comments ?? []).map(([login, body]) => {
      const id = state.nextId++;
      return { id, body, user: { login }, created_at: `t${id}` };
    });
  }
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = (change) => fs.writeFileSync(file, JSON.stringify({ ...read(), ...change }));
  fs.writeFileSync(file, JSON.stringify(state));
  return {
    read, save,
    claim: (args, env = {}) => spawnSync(process.execPath, ['--import', fake, path.join(plugin, 'scripts/claim.mjs'), ...args],
      { encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_HOST_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', FAKE_GH: file, ...env } }),
    bodies: (n) => read().comments[n].map((comment) => comment.body.split('\n')[0]),
    labels: (n) => read().issues[n].labels.map((label) => label.name),
    assignees: (n) => read().issues[n].assignees.map((user) => user.login),
    active: (n) => activeClaims(read().comments[n], (login) => login !== 'eve').map((claim) => `${claim.by} ${claim.kind}`),
  };
};
const says = (result, stdout) => assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${stdout}\n`, '']);
const refuses = (result, message) => {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
};
const words = (line) => line.split(' ');

test('show: free, mine, held by a claim, by a parent, and by hand', (t) => {
  const hub = github(t, {
    1: {},
    2: { comments: [['bob', 'hello'], ['bob', 'Claim: b (plan)\nmore']] },
    3: { parent: 2 },
    4: { assignees: ['bob', 'cat'], labels: ['in-progress'] },
    5: { labels: ['in-progress'] },
    6: { assignees: ['ann'] },
    7: { comments: [['ann', 'Claim: b (build)']] },
  });
  const show = (n, by) => hub.claim(['show', String(n), '--by', by]);
  says(show(1, 'a'), 'FREE #1');
  says(show(2, 'b'), 'MINE #2 b (plan)');
  says(show(2, 'a'), 'HELD #2 by bob (b) since t101 | last activity u2 | this issue');
  says(show(3, 'b'), 'MINE #3 b (plan)');
  says(show(3, 'a'), 'HELD #3 by bob (b) since t101 | last activity u2 | parent #2');
  says(show(4, 'a'), 'HELD #4 by bob, cat | last activity u4 | by hand');
  says(show(5, 'a'), 'HELD #5 by unknown | last activity u5 | by hand');
  says(show(6, 'a'), 'FREE #6');
  says(show(7, 'b'), 'MINE #7 b (build)');
  assert.equal(hub.read().writes, 0);
});

test('take claims, labels only a build, and can be repeated', (t) => {
  const hub = github(t, { 1: {}, 2: {} });
  for (let i = 0; i < 2; i++) says(hub.claim(['take', '1', '--by', 'a']), 'MINE #1 a (plan)');
  assert.deepEqual([hub.bodies(1), hub.labels(1), hub.assignees(1)], [['Claim: a (plan)'], [], ['ann']]);
  for (let i = 0; i < 2; i++) says(hub.claim(['take', '2', '--build', '--by', 'a']), 'MINE #2 a (build)');
  assert.deepEqual([hub.bodies(2), hub.labels(2), hub.assignees(2)], [['Claim: a (build)'], ['in-progress'], ['ann']]);
  assert.match(hub.read().comments[2][0].body, /\n.*agent-pipeline session holds this issue/);
  // A plan claim on top of a build claim is not needed; a build claim on top of a plan claim is.
  says(hub.claim(['take', '2', '--by', 'a']), 'MINE #2 a (build)');
  assert.equal(hub.bodies(2).length, 1);
  says(hub.claim(['take', '1', '--build', '--by', 'a']), 'MINE #1 a (build)');
  assert.deepEqual(hub.bodies(1), ['Claim: a (plan)', 'Claim: a (build)']);
});

test('the id comes from --by, then the host session, then the session', (t) => {
  const hub = github(t, { 1: {} });
  const both = { CLAUDE_CODE_HOST_SESSION_ID: 'local_1-a', CLAUDE_CODE_SESSION_ID: 'inner' };
  says(hub.claim(['take', '1'], both), 'MINE #1 local_1-a (plan)');
  assert.match(hub.claim(['show', '1', '--by', 'x'], both).stdout, /^HELD #1 by ann \(local_1-a\)/);
  assert.match(hub.claim(['show', '1'], { CLAUDE_CODE_SESSION_ID: 'inner' }).stdout, /^HELD/);
  refuses(hub.claim(['show', '1']), /no session id/);
});

test('refuses arguments it does not understand', (t) => {
  const hub = github(t, { 1: {} });
  for (const args of [[], ['show'], ['show', 'x'], ['grab', '1'], ['show', '1', '2'], ['take', '1', '--force'],
    ['take', '1', '--by'], ['take', '1', '--by', '--build'], ['take', '1', '--by', 'a b'], ['take', '1', '--serial', AREA],
    ['take', '1', '--build', '--serial'], ['take', '1', '--build', '--serial', 'a,b'], ['release', '1', '--build'],
    ['show', '1', '--takeover-by-hand'], ['release', '1', '--takeover-by-hand'], ['take', '1', '--takeover', '--takeover-by-hand']]) {
    refuses(hub.claim(args, { CLAUDE_CODE_SESSION_ID: 'a' }), /^claim: /);
  }
  assert.equal(hub.read().calls, 0);
});

test('take leaves an issue somebody else holds alone', (t) => {
  const hub = github(t, {
    1: { comments: [['bob', 'Claim: b (plan)']] },
    2: { assignees: ['bob'] },
    3: { parent: 1 },
    4: { labels: ['in-progress'], assignees: ['ann'] },
  });
  for (const n of ['1', '2', '3', '4']) assert.match(hub.claim(['take', n, '--by', 'a']).stdout, /^HELD/);
  assert.equal(hub.read().writes, 0);
});

test('two sessions post before either reads: the lower comment id wins', (t) => {
  // Both under the same account: two ids are two owners.
  const lost = github(t, { 1: {} }, { rivals: { before: [[1, 'ann', 'Claim: b (plan)']] } });
  says(lost.claim(['take', '1', '--build', '--by', 'a']), 'HELD #1 by ann (b) since t100 | last activity u1 | this issue');
  assert.deepEqual(lost.bodies(1), ['Claim: b (plan)', 'Claim: a (build)', 'Claim released: 101']);
  assert.deepEqual([lost.active(1), lost.labels(1), lost.assignees(1)], [['b plan'], [], []]);

  const won = github(t, { 1: {} }, { rivals: { after: [[1, 'ann', 'Claim: b (plan)']] } });
  says(won.claim(['take', '1', '--by', 'a']), 'MINE #1 a (plan)');
  assert.match(won.claim(['show', '1', '--by', 'b']).stdout, /^HELD #1 by ann \(a\)/);
});

test('a race between a parent and its sub-issue has one winner', (t) => {
  const hub = github(t, { 1: {}, 2: { parent: 1 } }, { rivals: { before: [[1, 'bob', 'Claim: b (plan)']] } });
  says(hub.claim(['take', '2', '--build', '--by', 'a']), 'HELD #2 by bob (b) since t100 | last activity u1 | parent #1');
  assert.deepEqual(hub.active(2), []);
});

test('a claim on a parent lets the same session take the sub-issue', (t) => {
  const hub = github(t, { 1: { comments: [['ann', 'Claim: a (plan)']] }, 2: { parent: 1 } });
  says(hub.claim(['show', '2', '--by', 'a']), 'MINE #2 a (plan)');
  says(hub.claim(['take', '2', '--build', '--by', 'a']), 'MINE #2 a (build)');
  assert.deepEqual(hub.active(2), ['a build']);
});

test('a parent in another repository does not count', (t) => {
  const hub = github(t, { 1: { repo: 'elsewhere', comments: [['bob', 'Claim: b (plan)']] }, 2: { parent: 1 } });
  says(hub.claim(['show', '2', '--by', 'a']), 'FREE #2');
});

test('--serial: an earlier build in the area wins, whoever has it, and a plan claim survives', (t) => {
  const hub = github(t, {
    1: { labels: [AREA], comments: [['ann', 'Claim: a (plan)']] },
    2: { labels: [AREA, 'in-progress'], comments: [['ann', 'Claim: a (build)']] },
  }, { labels: ['area: other'] });
  const args = ['take', '1', '--build', '--serial', 'area: other', '--serial', AREA, '--by', 'a'];
  says(hub.claim(args), `HELD #1 by ann (a) since t101 | last activity u2 | area "${AREA}" on #2`);
  assert.deepEqual(hub.active(1), ['a plan']);
  assert.deepEqual([hub.labels(1), hub.assignees(1)], [[AREA], []]);
  says(hub.claim(['release', '2', '--by', 'a']), 'RELEASED #2');
  says(hub.claim(args), 'MINE #1 a (build)');
});

test('--serial: ignores plans, finished issues, pull requests, other areas and later builds', (t) => {
  const build = [['bob', 'Claim: b (build)']];
  const hub = github(t, {
    1: { labels: [AREA] },
    2: { labels: [AREA], comments: [['bob', 'Claim: b (plan)']] },
    3: { labels: [AREA], state: 'closed', comments: build },
    4: { labels: [AREA, 'verify-after-deploy', 'in-progress'], comments: build },
    5: { labels: ['in-progress'], comments: build },
    6: { labels: [AREA, 'in-progress'], pr: true },
    7: { labels: [AREA] },
  }, { rivals: { after: [[7, 'bob', 'Claim: b (build)']] } });
  says(hub.claim(['take', '1', '--build', '--serial', AREA, '--by', 'a']), 'MINE #1 a (build)');
});

test('--serial: in-progress by hand stops a new claim, not one that is already there', (t) => {
  const hub = github(t, {
    1: { labels: [AREA] },
    2: { labels: [AREA, 'in-progress'], assignees: ['bob'] },
    3: { labels: [AREA], comments: [['ann', 'Claim: a (build)']] },
  });
  says(hub.claim(['take', '1', '--build', '--serial', AREA, '--by', 'c']), `HELD #1 by ann (a) since t100 | last activity u3 | area "${AREA}" on #3`);
  says(hub.claim(['take', '3', '--build', '--serial', AREA, '--by', 'a']), 'MINE #3 a (build)');
  says(hub.claim(['release', '3', '--by', 'a']), 'RELEASED #3');
  says(hub.claim(['take', '1', '--build', '--serial', AREA, '--by', 'c']), `HELD #1 by bob | last activity u2 | area "${AREA}" on #2`);
  assert.deepEqual(hub.active(1), []);
});

test('--serial: a label the repository does not have is an error, not a free area', (t) => {
  const hub = github(t, {
    1: { labels: [AREA] },
    2: { comments: [['bob', 'Claim: b (plan)']] },
    3: { comments: [['ann', 'Claim: a (build)']] },
  });
  for (const args of [
    ['1', '--serial', 'area: dbb'],
    ['1', '--serial', AREA, '--serial', 'area: dbb'],
    ['2', '--takeover', '--serial', 'area: dbb'],
    ['3', '--serial', 'area: dbb'],
  ]) {
    refuses(hub.claim(['take', ...args, '--build', '--by', 'a']), /^claim: label "area: dbb" does not exist in this repository\n$/);
  }
  assert.equal(hub.read().writes, 0);
});

test('--serial: a label that exists but no issue carries is a free area', (t) => {
  const hub = github(t, { 1: {} }, { labels: ['area: a/b'] });
  says(hub.claim(['take', '1', '--build', '--serial', 'area: a/b', '--by', 'a']), 'MINE #1 a (build)');
  assert.deepEqual(hub.read().lookups, ['area: a/b']);
});

test('take without --serial looks up no label', (t) => {
  const hub = github(t, { 1: { labels: [AREA] } });
  says(hub.claim(['take', '1', '--build', '--by', 'a']), 'MINE #1 a (build)');
  assert.deepEqual(hub.read().lookups, []);
});

test('--takeover releases the others by name and removes their assignment', (t) => {
  const hub = github(t, {
    1: { assignees: ['bob', 'ann'], comments: [['bob', 'Claim: b (plan)'], ['bob', 'Claim: b (build)']] },
    2: { assignees: ['bob'], labels: ['in-progress'] },
  });
  says(hub.claim(['take', '1', '--build', '--takeover', '--by', 'a']), 'MINE #1 a (build)');
  assert.deepEqual(hub.bodies(1).slice(2), ['Claim released: 100, 101', 'Claim: a (build)']);
  assert.match(hub.read().comments[1][2].body, /\n.*session a /);
  assert.deepEqual([hub.active(1), hub.assignees(1)], [['a build'], ['ann']]);
  says(hub.claim(['take', '2', '--takeover', '--by', 'a']), 'MINE #2 a (plan)');
  assert.deepEqual([hub.bodies(2), hub.assignees(2)], [['Claim: a (plan)'], ['ann']]);
});

test('--takeover does not take an issue held through its parent or its area', (t) => {
  const hub = github(t, {
    1: { comments: [['bob', 'Claim: b (plan)']] },
    // The issue itself has an earlier holder than its parent: taking that one over is not enough.
    2: { parent: 3, comments: [['bob', 'Claim: c (plan)']] },
    3: { comments: [['bob', 'Claim: b (plan)']] },
    4: { labels: [AREA], comments: [['bob', 'Claim: b (build)']] },
    5: { labels: [AREA], comments: [['bob', 'Claim: c (build)']] },
    6: { labels: ['area: ui', 'in-progress'] },
  });
  const take = (n, ...more) => hub.claim(['take', n, '--takeover', '--by', 'a', ...more]);
  assert.match(take('2').stdout, /^HELD #2 by bob \(b\) .* parent #3\n$/);
  assert.match(take('5', '--build', '--serial', AREA).stdout, /^HELD #5 by bob \(b\) .* on #4\n$/);
  assert.match(take('1', '--build', '--serial', 'area: ui').stdout, /^HELD #1 by unknown .* on #6\n$/);
  assert.equal(hub.read().writes, 0);
});

test('--takeover-by-hand leaves an issue that a session claimed in the meantime alone', (t) => {
  const hub = github(t, { 1: { labels: ['in-progress'], assignees: ['ann'], comments: [['ann', 'Claim: a (build)']] } });
  says(hub.claim(['take', '1', '--build', '--takeover-by-hand', '--by', 'b']), 'HELD #1 by ann (a) since t100 | last activity u1 | this issue');
  assert.equal(hub.read().writes, 0);
});

test('--takeover-by-hand takes over an assignee and a bare in-progress, and releases nothing', (t) => {
  const hub = github(t, { 1: { assignees: ['bob', 'ann'] }, 2: { labels: ['in-progress'] } });
  for (const n of ['1', '2']) {
    says(hub.claim(['take', n, '--build', '--takeover-by-hand', '--by', 'a']), `MINE #${n} a (build)`);
    assert.deepEqual([hub.bodies(n), hub.labels(n), hub.assignees(n)], [['Claim: a (build)'], ['in-progress'], ['ann']]);
  }
});

test('--takeover-by-hand: of two sessions at the same moment, the loser withdraws only its own claim', (t) => {
  const hub = github(t, { 1: { labels: ['in-progress'], assignees: ['bob'] } }, { rivals: { before: [[1, 'bob', 'Claim: b (build)']] } });
  says(hub.claim(['take', '1', '--build', '--takeover-by-hand', '--by', 'a']), 'HELD #1 by bob (b) since t100 | last activity u1 | this issue');
  assert.deepEqual(hub.bodies(1), ['Claim: b (build)', 'Claim: a (build)', 'Claim released: 101']);
  assert.deepEqual([hub.active(1), hub.labels(1), hub.assignees(1)], [['b build'], ['in-progress'], ['bob']]);
});

test('--takeover-by-hand does not take an issue held through its parent or its area', (t) => {
  const hub = github(t, {
    1: { parent: 2, assignees: ['bob'] },
    2: { comments: [['bob', 'Claim: b (plan)']] },
    3: { labels: [AREA, 'in-progress'] },
    4: { labels: [AREA], comments: [['bob', 'Claim: b (build)']] },
  });
  const take = (n, ...more) => hub.claim(['take', n, '--build', '--takeover-by-hand', '--by', 'a', ...more]);
  assert.match(take('1').stdout, /^HELD #1 by bob \(b\) .* parent #2\n$/);
  assert.match(take('3', '--serial', AREA).stdout, /^HELD #3 by bob \(b\) .* on #4\n$/);
  assert.equal(hub.read().writes, 0);
});

test('release gives the issue back, also when it is closed or waits on a deploy', (t) => {
  const mine = { assignees: ['ann', 'bob'], comments: [['ann', 'Claim: a (plan)'], ['ann', 'Claim: a (build)']] };
  const hub = github(t, {
    1: { ...mine, labels: ['in-progress', 'P1'] },
    2: { ...mine, labels: ['in-progress'], state: 'closed' },
    3: { ...mine, labels: ['verify-after-deploy'] },
  });
  for (const n of [1, 2, 3]) {
    says(hub.claim(['release', String(n), '--by', 'a']), `RELEASED #${n}`);
    assert.deepEqual([hub.active(n), hub.assignees(n)], [[], ['bob']]);
    assert.ok(!hub.labels(n).includes('in-progress'));
  }
  assert.deepEqual(hub.labels(1), ['P1']);
});

test('release keeps the label and the assignee while another claim is active', (t) => {
  const hub = github(t, { 1: {
    labels: ['in-progress'], assignees: ['ann'], comments: [['ann', 'Claim: a (build)'], ['ann', 'Claim: b (build)']],
  } });
  says(hub.claim(['release', '1', '--by', 'b']), 'RELEASED #1');
  assert.deepEqual([hub.active(1), hub.labels(1), hub.assignees(1)], [['a build'], ['in-progress'], ['ann']]);
  const { writes } = hub.read();
  assert.match(hub.claim(['release', '1', '--by', 'b']).stdout, /^HELD #1 by ann \(a\)/);
  assert.equal(hub.read().writes, writes);
});

test('claims and releases by people who cannot push are ignored', (t) => {
  const hub = github(t, { 1: { comments: [['eve', 'Claim: e (plan)'], ['bob', 'Claim: b (plan)'], ['eve', 'Claim released: 101']] }, 2: { comments: [['eve', 'Claim: e (plan)']] } });
  assert.match(hub.claim(['show', '1', '--by', 'a']).stdout, /^HELD #1 by bob \(b\)/);
  says(hub.claim(['show', '2', '--by', 'a']), 'FREE #2');
  hub.save({ me: 'eve' });
  refuses(hub.claim(['take', '2', '--by', 'e']), /cannot push/);
  assert.equal(hub.read().writes, 0);
});

test('claims on a closed issue, or one that waits on a deploy, do not count and cannot be made', (t) => {
  const comments = [['bob', 'Claim: b (plan)']];
  const hub = github(t, {
    1: { state: 'closed', comments }, 2: { labels: ['verify-after-deploy'], comments }, 3: { parent: 1 }, 4: { parent: 2 },
  });
  for (const n of [1, 2, 3, 4]) says(hub.claim(['show', String(n), '--by', 'a']), `FREE #${n}`);
  refuses(hub.claim(['take', '1', '--by', 'a']), /is closed/);
  refuses(hub.claim(['take', '2', '--by', 'a']), /verify-after-deploy/);
});

test('any gh failure is an error, and the same command run again finishes the job', (t) => {
  const issues = {
    1: { labels: [AREA], assignees: ['ann'] }, 2: { labels: [AREA] },
    3: { labels: ['in-progress'], assignees: ['ann'], comments: [['ann', 'Claim: a (build)']] },
    4: { assignees: ['bob'], comments: [['bob', 'Claim: b (plan)']] },
    5: { parent: 2 },
    6: { labels: ['in-progress'], assignees: ['bob'] },
  };
  for (const [args, done] of [
    ['show 5', 'FREE #5'],
    [`take 1 --build --serial`, 'MINE #1 a (build)'],
    ['take 4 --takeover', 'MINE #4 a (plan)'],
    ['take 6 --takeover-by-hand', 'MINE #6 a (plan)'],
    ['release 3', 'RELEASED #3'],
  ]) {
    const command = [...words(args), ...(args.endsWith('--serial') ? [AREA] : []), '--by', 'a'];
    const n = command[1];
    const whole = github(t, issues);
    says(whole.claim(command), done);
    const { calls } = whole.read();
    for (let failAt = 1; failAt <= calls; failAt++) {
      const hub = github(t, issues, { failAt });
      const failed = hub.claim(command);
      refuses(failed, /HTTP 500/);
      if (args !== 'release 3' && hub.active(n).includes(done.endsWith('(build)') ? 'a build' : 'a plan')) {
        assert.match(failed.stderr, /claim comment \d+ is posted: run take again to finish/);
      }
      says(hub.claim(command), done);
      assert.deepEqual([hub.active(n), hub.labels(n), hub.assignees(n)], [whole.active(n), whole.labels(n), whole.assignees(n)], `${args}, call ${failAt}`);
      if (args.startsWith('take')) assert.equal(hub.bodies(n).filter((body) => body.startsWith('Claim: a')).length, 1);
    }
  }
});

test('a lost claim that could not be released says so', (t) => {
  // user, permission, issue, comments, parent, post, comments, then the release.
  const hub = github(t, { 1: {} }, { failAt: 8, rivals: { before: [[1, 'ann', 'Claim: b (plan)']] } });
  refuses(hub.claim(['take', '1', '--by', 'a']), /claim comment 101 lost but is still active: run release/);
  says(hub.claim(['release', '1', '--by', 'a']), 'RELEASED #1');
  assert.deepEqual(hub.active(1), ['b plan']);
});

test('reads more than 100 comments', (t) => {
  const hub = github(t, { 1: { comments: [...Array(150).fill(['bob', 'chat']), ['bob', 'Claim: b (plan)']] } });
  assert.match(hub.claim(['show', '1', '--by', 'a']).stdout, /^HELD #1 by bob \(b\) since t250/);
});

test('only the exact first line of a comment counts', () => {
  const anyone = () => true;
  const active = (...bodies) => activeClaims(bodies.map((body, i) => ({ id: i + 1, body, user: { login: 'x' }, created_at: '' })), anyone).map((claim) => claim.comment);
  assert.deepEqual(active('Claim: a (plan)\r\ntext', 'Claim: b (build)'), [1, 2]);
  assert.deepEqual(active(' Claim: a (plan)', 'Claim: a (plan) now', 'claim: a (plan)', 'Claim: a b (plan)', 'Claim: a (ship)', '> x\nClaim: a (plan)', '', null), []);
  assert.deepEqual(active('Claim: a (plan)', 'Claim: b (plan)', 'Claim: c (plan)', 'Claim released: 1, 3\nwhy'), [2]);
  assert.deepEqual(active('Claim: a (plan)', 'Claim released: 1 please', 'x\nClaim released: 1', 'Claim released: 10'), [1]);
});

test('the decision works without gh', () => {
  const issue = (number, more) => ({ number, state: 'open', labels: [], assignees: [], ...more });
  const claim = (id, by) => ({ id, body: `Claim: ${by} (plan)`, user: { login: 'x' }, created_at: '' });
  const everyone = () => true;
  const target = { issue: issue(2), comments: [claim(9, 'late')] };
  const parent = { issue: issue(1), comments: [claim(5, 'early')] };
  assert.deepEqual(claimsOver(target, parent, everyone).map((c) => [c.by, c.where]), [['early', 'parent #1'], ['late', 'this issue']]);
  assert.equal(whoHolds(target, null, 'x', everyone).by, 'late');
  assert.equal(whoHolds({ issue: issue(2), comments: [] }, null, 'x', everyone), null);
});
