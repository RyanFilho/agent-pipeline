#!/usr/bin/env node
// Says whether the body of an issue, as it stands, was written or approved by someone who can push,
// so that a check which signs in does not depend on what an outsider wrote there afterwards.
//
//   node body-check.mjs <n>
//
// A version of the body is its creation or an edit. The approval is the newest event that added
// `ready-for-agent` or `plan-approved`, by someone who can push. The body is approved when every
// version at or after the approval was written by someone who can push. With no approval, every
// version counts. An account that no longer exists cannot push.
//
// Prints one line: APPROVED, or UNAPPROVED with the newest version that is at fault. Exit 0 for
// both; exit 1, with nothing on stdout, when anything could not be read: an error, or a history
// that is cut off, must never read as APPROVED. It only reads.
import { canPush, gh } from './claim.mjs';

const APPROVALS = ['ready-for-agent', 'plan-approved'];

// Neither the REST API nor `gh issue view` says who edited a body.
const QUERY = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){issue(number:$n){
  createdAt author{login}
  userContentEdits(first:100){pageInfo{hasNextPage} nodes{editedAt editor{login}}}
  timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name}}}}
}}}`;

/** Whether an account can push. A deleted one is null, and one GitHub does not know answers 404. */
const trusted = (account) => {
  if (!account) return false;
  try {
    return canPush(account.login);
  } catch (error) {
    if (error.notFound) return false;
    throw error;
  }
};

// Times are ISO 8601 in UTC, so they sort as text.
const newestFirst = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);

const check = (n) => {
  const { data } = JSON.parse(gh('graphql', '-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `n=${n}`, '-f', `query=${QUERY}`));
  const issue = data?.repository?.issue;
  if (!issue) throw new Error(`#${n} is not an issue in this repository`);

  // Only the newest label events are read. Missing an older approval makes the check stricter.
  const approval = issue.timelineItems.nodes
    .filter((event) => APPROVALS.includes(event.label.name))
    .map((event) => ({ at: event.createdAt, by: event.actor }))
    .sort(newestFirst)
    .find((event) => trusted(event.by));
  const counts = (at) => !approval || at >= approval.at;

  const edits = issue.userContentEdits.nodes.map((edit) => ({ at: edit.editedAt, by: edit.editor })).sort(newestFirst);
  if (issue.userContentEdits.pageInfo.hasNextPage && (!edits.length || counts(edits.at(-1).at))) {
    throw new Error(`#${n} has more edits than can be read, so who wrote its body is not known`);
  }
  const fault = [...edits, { at: issue.createdAt, by: issue.author }]
    .sort(newestFirst)
    .find((version) => counts(version.at) && !trusted(version.by));
  return fault
    ? `UNAPPROVED #${n} | body written by ${fault.by?.login ?? 'a deleted account'} at ${fault.at}`
    : `APPROVED #${n}`;
};

try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !/^[1-9]\d*$/.test(args[0])) throw new Error('usage: node body-check.mjs <n>');
  console.log(check(Number(args[0])));
} catch (error) {
  console.error(`body-check: ${error.message}`);
  process.exit(1);
}
