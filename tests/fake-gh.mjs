// Loaded with `node --import` before a script: answers its `gh api` calls from the JSON file in
// FAKE_GH, which holds a small GitHub, and lets `git` through. Unlike a stand-in `gh` on PATH, this also runs on Windows.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const file = process.env.FAKE_GH;
const refuse = (message) => { throw Object.assign(new Error('Command failed: gh'), { stderr: `gh: ${message}\n` }); };

const answer = (state, args) => {
  const endpoint = args[1];
  const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const method = option('-X') ?? 'GET';
  const fields = args.filter((arg, i) => args[i - 1] === '-f').map((field) => field.match(/^(.*?)=(.*)$/s).slice(1));
  if (endpoint === 'graphql') {
    // Only the query of body-check.mjs, with the parts of the history that its page sizes give.
    const variables = Object.fromEntries(args.filter((arg, i) => args[i - 1] === '-F').map((field) => field.split('=')));
    const [[, query]] = fields;
    if (!/^query\b/.test(query)) state.writes += 1;
    if (variables.owner !== '{owner}' || variables.repo !== '{repo}') refuse('the fake knows only the current repository');
    const history = state.histories[variables.n] ?? refuse(`Could not resolve to an Issue with the number of ${variables.n}.`);
    const first = Number(query.match(/userContentEdits\(first:(\d+)\)/)[1]);
    const last = Number(query.match(/timelineItems\(last:(\d+),itemTypes:\[LABELED_EVENT\]\)/)[1]);
    return JSON.stringify({ data: { repository: { issue: {
      createdAt: history.createdAt, author: history.author,
      userContentEdits: { pageInfo: { hasNextPage: history.edits.length > first }, nodes: history.edits.slice(0, first) },
      timelineItems: { nodes: history.labeled.slice(-last) },
    } } } });
  }
  const url = new URL(endpoint.replace('{owner}/{repo}', 'o/r'), 'https://api.github.com/');
  const rows = (all) => {
    if (!args.includes('--paginate') || option('--jq') !== '.[] | @json') refuse('the fake lists only with --paginate and the usual --jq');
    return all.map((row) => `${JSON.stringify(row)}\n`).join('');
  };
  if (endpoint === 'user') return JSON.stringify({ login: state.me });
  const route = url.pathname.replace('/repos/o/r/', '');
  const person = route.match(/^collaborators\/(.+)\/permission$/);
  if (person) {
    const permission = state.permissions[decodeURIComponent(person[1])] ?? 'read';
    return permission === 404 ? refuse('Not Found (HTTP 404)') : JSON.stringify({ permission });
  }
  // For ui-gate.mjs. A file is the list of its names: the new one, then the old one if it moved.
  const pull = route.match(/^pulls\/(\d+)(\/files)?$/);
  if (pull) {
    const { files, ...rest } = state.pulls[pull[1]] ?? refuse('Not Found (HTTP 404)');
    if (!pull[2]) return JSON.stringify(rest);
    if (!args.includes('--paginate') || !option('--jq').includes('previous_filename')) refuse('the fake lists files only with --paginate and both names');
    return files.map((names) => `${JSON.stringify(names)}\n`).join('');
  }
  const compare = route.match(/^compare\/(.+)$/);
  if (compare) return JSON.stringify(state.compares[compare[1]] ?? refuse('Not Found (HTTP 404)'));
  const label = route.match(/^labels\/([^/]+)$/);
  if (label) {
    const name = decodeURIComponent(label[1]);
    state.lookups.push(name);
    return state.labels.includes(name) ? JSON.stringify({ name }) : refuse('Not Found (HTTP 404)');
  }
  const issues = Object.values(state.issues);
  if (route === 'issues') {
    return rows(issues.filter((issue) => issue.state === url.searchParams.get('state')
      && issue.labels.some((label) => label.name === url.searchParams.get('labels'))));
  }
  const [, n, what, name] = route.match(/^issues\/(\d+)(?:\/(\w+)(?:\/(.+))?)?$/) ?? refuse(`unknown endpoint ${endpoint}`);
  const issue = state.issues[n] ?? refuse('Not Found (HTTP 404)');
  if (method !== 'GET') issue.updated_at = 'just now';
  const comment = (target, login, body) => {
    const id = state.nextId++;
    state.comments[target].push({ id, body, user: { login }, created_at: `t${id}` });
    return id;
  };
  switch (`${method} ${what ?? ''}`) {
    case 'GET ': return JSON.stringify(issue);
    case 'GET parent': return JSON.stringify(state.issues[state.parents[n]] ?? refuse('No parent issue found (HTTP 404)'));
    case 'GET comments': return rows(state.comments[n]);
    case 'POST comments': {
      // Another session that posts at the same moment, just before or just after this one.
      const { before = [], after = [] } = state.rivals ?? {};
      delete state.rivals;
      for (const [target, login, body] of before) comment(target, login, body);
      const id = comment(n, state.me, fields[0][1]);
      for (const [target, login, body] of after) comment(target, login, body);
      return `${id}\n`;
    }
    case 'POST assignees':
      for (const [, login] of fields) if (!issue.assignees.some((user) => user.login === login)) issue.assignees.push({ login });
      return '{}';
    case 'DELETE assignees':
      issue.assignees = issue.assignees.filter((user) => !fields.some(([, login]) => login === user.login));
      return '{}';
    case 'POST labels':
      for (const [, label] of fields) if (!issue.labels.some((l) => l.name === label)) issue.labels.push({ name: label });
      return '[]';
    case 'DELETE labels':
      if (!issue.labels.some((label) => label.name === name)) refuse('Label does not exist (HTTP 404)');
      issue.labels = issue.labels.filter((label) => label.name !== name);
      return '[]';
    default: return refuse(`unknown call ${method} ${endpoint}`);
  }
};

const { execFileSync } = childProcess;
childProcess.execFileSync = (command, args, options) => {
  if (command === 'git') return execFileSync(command, args, options);
  if (command !== 'gh' || args[0] !== 'api') throw new Error(`unexpected command ${command} ${args}`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.calls += 1;
  if (args.includes('-X')) state.writes += 1;
  try {
    if (state.calls === state.failAt) refuse('Server Error (HTTP 500)');
    return answer(state, args);
  } finally {
    fs.writeFileSync(file, JSON.stringify(state));
  }
};
syncBuiltinESMExports();
