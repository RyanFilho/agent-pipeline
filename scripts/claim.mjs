#!/usr/bin/env node
// Claims an issue for one session, so that when two sessions want it at once exactly one gets it,
// and which one does not depend on a model.
//
//   node claim.mjs show <n> [--by <id>]          who holds the issue
//   node claim.mjs take <n> [--by <id>]          claim it, to plan
//     [--build]                                  claim it to build, and label it in-progress
//     [--serial "<label>"] ...                   with --build: not while another issue with it is built
//     [--takeover]                               a person decided to take it from its holder
//     [--takeover-by-hand]                       the same, but only from a claim by hand: a session
//                                                that claimed the issue in the meantime keeps it
//   node claim.mjs release <n> [--by <id>]       give it back
//
// --by defaults to CLAUDE_CODE_HOST_SESSION_ID, then CLAUDE_CODE_SESSION_ID. The owner is the
// session, not the GitHub account: one account can run two.
//
// A claim is a comment whose first line is `Claim: <id> (plan)` or `Claim: <id> (build)`. It is
// active until a comment on the same issue starts with `Claim released: <comment id>, ...`. Only
// comments by people who can push count. GitHub's comment ids increase, so the active claim with
// the lowest one wins, and every session reads the same answer. A claim on a parent holds its
// sub-issues. `in-progress` or another assignee without a claim is a claim by hand.
//
// Prints one line: MINE, FREE, HELD or RELEASED. Exit 0 for each of them; exit 1, with nothing on
// stdout, when anything could not be read or written: an error must never read as FREE.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const LOCK = 'in-progress';
const DEPLOYING = 'verify-after-deploy';
const THIS_ISSUE = 'this issue';

const hasLabel = (issue, name) => issue.labels.some((label) => label.name === name);
const logins = (issue) => issue.assignees.map((user) => user.login);

// The decision, without gh. Issues and comments are as GitHub's REST API returns them, and
// canPush(login) says whether that person's comments count.

/** The active claims among one issue's comments, the earliest first. */
export const activeClaims = (comments, canPush) => {
  const claims = [];
  const released = new Set();
  for (const { id: comment, user, body, created_at: since } of comments) {
    const [first] = (body ?? '').split(/\r?\n/, 1);
    const claim = first.match(/^Claim: ([A-Za-z0-9_-]+) \((plan|build)\)$/);
    const release = first.match(/^Claim released: (\d+(?:, ?\d+)*)$/);
    if (!(claim || release) || !user || !canPush(user.login)) continue;
    if (claim) claims.push({ comment, by: claim[1], kind: claim[2], login: user.login, since });
    else for (const id of release[1].split(',')) released.add(Number(id));
  }
  return claims.filter((claim) => !released.has(claim.comment)).sort((a, b) => a.comment - b.comment);
};

/** The claims that count on `{ issue, comments }`: none once it is closed or waits on a deploy. */
const countedClaims = ({ issue, comments }, canPush) =>
  issue.state === 'open' && !hasLabel(issue, DEPLOYING) ? activeClaims(comments, canPush) : [];

/** Every claim that counts for an issue, its own and its parent's, the winner first. */
export const claimsOver = (target, parent, canPush) => [
  ...countedClaims(target, canPush).map((claim) => ({ ...claim, issue: target.issue, where: THIS_ISSUE })),
  ...(parent ? countedClaims(parent, canPush).map((claim) => ({ ...claim, issue: parent.issue, where: `parent #${parent.issue.number}` })) : []),
].sort((a, b) => a.comment - b.comment);

/** Who holds an issue: its winning claim, a claim by hand (which has no `by`), or null when it is free. */
export const whoHolds = (target, parent, me, canPush) => {
  const [winner] = claimsOver(target, parent, canPush);
  if (winner) return winner;
  const { issue } = target;
  return hasLabel(issue, LOCK) || logins(issue).some((login) => login !== me) ? { issue, where: 'by hand' } : null;
};

const REPO = 'repos/{owner}/{repo}';
export const gh = (...args) => {
  try {
    return execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const reason = (error.stderr || error.message || '').toString().trim();
    throw Object.assign(new Error(`gh api ${args[0]} failed: ${reason}`), { notFound: /\(HTTP 404\)/.test(reason) });
  }
};
const list = (endpoint) => gh(endpoint, '--paginate', '--jq', '.[] | @json')
  .split('\n').filter((row) => row.trim()).map((row) => JSON.parse(row));

const permissions = new Map();
/** Whether that person can push. Throws, with `notFound` set, for a login GitHub does not know. */
export const canPush = (login) => {
  if (!permissions.has(login)) {
    const { permission } = JSON.parse(gh(`${REPO}/collaborators/${encodeURIComponent(login)}/permission`));
    permissions.set(login, permission === 'admin' || permission === 'write');
  }
  return permissions.get(login);
};

const readComments = (n) => list(`${REPO}/issues/${n}/comments?per_page=100`);
const readIssue = (n) => ({ issue: JSON.parse(gh(`${REPO}/issues/${n}`)), comments: readComments(n) });
const readParent = (child) => {
  let issue;
  try {
    issue = JSON.parse(gh(`${REPO}/issues/${child.number}/parent`));
  } catch (error) {
    if (error.notFound) return null;
    throw error;
  }
  // A parent can be in another repository, where its number means a different issue here.
  if (issue.repository_url !== child.repository_url) return null;
  return { issue, comments: readComments(issue.number) };
};
// GitHub's issue search finds nothing for a label that does not exist, which looks like a free area.
const requireLabel = (label) => {
  try {
    gh(`${REPO}/labels/${encodeURIComponent(label)}`);
  } catch (error) {
    if (error.notFound) throw new Error(`label "${label}" does not exist in this repository`);
    throw error;
  }
};
// The issue itself is not read again: its last activity must not be this script's own comment.
const reread = (entry) => entry && { issue: entry.issue, comments: readComments(entry.issue.number) };

const post = (n, ...lines) => Number(gh(`${REPO}/issues/${n}/comments`, '-X', 'POST', '-f', `body=${lines.join('\n')}`, '--jq', '.id'));
const editAssignees = (n, method, people) =>
  gh(`${REPO}/issues/${n}/assignees`, '-X', method, ...people.flatMap((login) => ['-f', `assignees[]=${login}`]));

const heldLine = (n, held) => {
  const who = held.by ? `${held.login} (${held.by}) since ${held.since}` : logins(held.issue).join(', ') || 'unknown';
  return `HELD #${n} by ${who} | last activity ${held.issue.updated_at} | ${held.where}`;
};

const describe = (n, by, target, me) => {
  const parent = readParent(target.issue);
  const held = whoHolds(target, parent, me, canPush);
  if (!held) return `FREE #${n}`;
  if (held.by !== by) return heldLine(n, held);
  const building = countedClaims(target, canPush).some((claim) => claim.by === by && claim.kind === 'build');
  return `MINE #${n} ${by} (${building ? 'build' : 'plan'})`;
};

// Another open issue with this label that is being built, whoever builds it. `before` is this
// session's own build claim; a claim by hand has no place in that order, so it only stops a new one.
const whoBuildsIn = (label, n, before, isNew) => {
  const others = list(`${REPO}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`)
    .filter((issue) => issue.number !== n && !issue.pull_request && !hasLabel(issue, DEPLOYING))
    .map((issue) => ({ issue, where: `area "${label}" on #${issue.number}`, claims: activeClaims(readComments(issue.number), canPush) }));
  const [first] = others
    .flatMap(({ issue, where, claims }) => claims.map((claim) => ({ ...claim, issue, where })))
    .filter((claim) => claim.kind === 'build' && claim.comment < before)
    .sort((a, b) => a.comment - b.comment);
  return first ?? (isNew ? others.find(({ issue, claims }) => !claims.length && hasLabel(issue, LOCK)) : undefined);
};

// What a failure must add to its message, because something was already written.
let unfinished = '';

const take = ({ n, by, build, serial, takeover, takeoverByHand }, me) => {
  if (!canPush(me)) throw new Error(`${me} cannot push to this repository, so a claim would not count`);
  let target = readIssue(n);
  if (target.issue.state !== 'open') throw new Error(`#${n} is closed`);
  if (hasLabel(target.issue, DEPLOYING)) throw new Error(`#${n} is labelled ${DEPLOYING}, where claims do not count`);
  serial.forEach(requireLabel);
  let parent = readParent(target.issue);

  const own = countedClaims(target, canPush).filter((claim) => claim.by === by);
  const existing = own.find((claim) => !build || claim.kind === 'build');
  const areaHolder = (before) => {
    for (const label of serial) {
      const held = whoBuildsIn(label, n, before, !existing);
      if (held) return held;
    }
    return null;
  };

  const removeOtherAssignees = () => {
    const people = logins(target.issue).filter((login) => login !== me);
    if (people.length) editAssignees(n, 'DELETE', people);
  };

  if (takeover || takeoverByHand) {
    // What is ahead of this session. --takeover first discounts the others' claims on the issue, which it releases.
    const [ahead] = claimsOver(target, parent, canPush).filter((claim) => takeoverByHand || claim.where !== THIS_ISSUE || claim.by === by);
    const held = ahead && ahead.by !== by ? ahead : areaHolder(existing?.comment ?? Infinity);
    if (held) return heldLine(n, held);
  } else {
    const held = whoHolds(target, parent, me, canPush);
    if (held && held.by !== by) return heldLine(n, held);
  }
  if (takeover) {
    const others = countedClaims(target, canPush).filter((claim) => claim.by !== by);
    if (others.length) {
      post(n, `Claim released: ${others.map((claim) => claim.comment).join(', ')}`, `A person decided that agent-pipeline session ${by} takes over this issue.`);
      unfinished = 'the other claims are released: run take --takeover again to finish';
    }
    removeOtherAssignees();
  }

  let posted;
  if (!existing) {
    const before = unfinished;
    unfinished = 'the claim may have been posted: run take again to finish, or release to withdraw it';
    if (before) unfinished += ` (${before})`;
    posted = post(n, `Claim: ${by} (${build ? 'build' : 'plan'})`,
      'An agent-pipeline session holds this issue. Please leave it to that session until the claim is released.');
    unfinished = `claim comment ${posted} is posted: run take again to finish, or release to withdraw it`;
  }
  const lose = (held) => {
    if (posted) {
      unfinished = `claim comment ${posted} lost but is still active: run release to withdraw it`;
      post(n, `Claim released: ${posted}`, 'Another session was first.');
    }
    return heldLine(n, held);
  };

  target = reread(target);
  parent = reread(parent);
  if (posted && !target.comments.some((comment) => comment.id === posted)) throw new Error('GitHub does not list the new claim yet');
  const [winner] = claimsOver(target, parent, canPush);
  if (!winner) throw new Error(`the claim on #${n} was released by someone else`);
  if (winner.by !== by) return lose(winner);
  const held = areaHolder(posted ?? existing.comment);
  if (held) return lose(held);

  // Only now: an assignee may be the person whose session was first.
  if (takeoverByHand) removeOtherAssignees();
  editAssignees(n, 'POST', [me]);
  if (build) gh(`${REPO}/issues/${n}/labels`, '-X', 'POST', '-f', `labels[]=${LOCK}`);
  const building = build || own.some((claim) => claim.kind === 'build');
  return `MINE #${n} ${by} (${building ? 'build' : 'plan'})`;
};

const release = ({ n, by }, me) => {
  const target = readIssue(n);
  // Also on a closed issue, where claims no longer count: that is when a finished one is cleaned up.
  const claims = activeClaims(target.comments, canPush);
  const own = claims.filter((claim) => claim.by === by);
  if (!own.length) return describe(n, by, target, me);
  // The claim goes last. Until then nobody else can take the issue, so this cannot remove their
  // label, and after a failure the claim is still there for a second try.
  unfinished = 'the claim may still be active: run release again to finish';
  if (own.length === claims.length) {
    if (hasLabel(target.issue, LOCK)) gh(`${REPO}/issues/${n}/labels/${LOCK}`, '-X', 'DELETE');
    if (logins(target.issue).includes(me)) editAssignees(n, 'DELETE', [me]);
  }
  post(n, `Claim released: ${own.map((claim) => claim.comment).join(', ')}`);
  return `RELEASED #${n}`;
};

const USAGE = 'usage: node claim.mjs (show | take | release) <n> [--by <id>], and for take [--build] [--serial "<label>"] [--takeover | --takeover-by-hand]';
const parse = (args) => {
  const options = { serial: [] };
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--build' || arg === '--takeover') options[arg.slice(2)] = true;
    else if (arg === '--takeover-by-hand') options.takeoverByHand = true;
    else if (arg === '--by' || arg === '--serial') {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--by') options.by = value; else options.serial.push(value);
    } else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else words.push(arg);
  }
  const [command, number] = words;
  if (words.length !== 2 || !['show', 'take', 'release'].includes(command) || !/^[1-9]\d*$/.test(number)) throw new Error(USAGE);
  if (command !== 'take' && (options.build || options.takeover || options.takeoverByHand || options.serial.length)) throw new Error(`${command} takes only --by\n${USAGE}`);
  if (options.takeover && options.takeoverByHand) throw new Error('use --takeover or --takeover-by-hand, not both');
  if (options.serial.length && !options.build) throw new Error('--serial needs --build');
  // GitHub reads a comma as "and": the search would find nothing, and look like a free area.
  if (options.serial.some((label) => label.includes(','))) throw new Error('--serial takes one label: repeat it for more');
  const by = options.by || process.env.CLAUDE_CODE_HOST_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID;
  if (!by) throw new Error('no session id: pass --by <id>');
  if (!/^[A-Za-z0-9_-]+$/.test(by)) throw new Error(`"${by}" is not a session id: use only letters, digits, _ and -`);
  return { ...options, command, by, n: Number(number) };
};

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    const options = parse(process.argv.slice(2));
    const me = JSON.parse(gh('user')).login;
    const act = { take, release, show: ({ n, by }) => describe(n, by, readIssue(n), me) }[options.command];
    console.log(act(options, me));
  } catch (error) {
    console.error(`claim: ${error.message}${unfinished && `\n${unfinished}`}`);
    process.exit(1);
  }
}
