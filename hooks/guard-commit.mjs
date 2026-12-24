// PreToolUse hook for Bash and PowerShell. Refuses a `git commit` that would carry local Claude
// config, or that introduces invalid UTF-8 (any text file) or a BOM (Markdown). Exit 2 blocks the
// call and hands stderr to Claude; anything else lets it through.
//
// The hook runs before the command does, so it works out what the commit will contain: what is
// staged now, what an earlier `git add` in the same command will stage, and what `-a` or a path
// on the commit takes from the working tree. It follows `cd` and `git -C` to the right repository.
// It reads the command the way a shell would, but it is not one: a path held in a variable or an
// alias is out of its reach.
//
// Encoding checks fire only on what the commit *introduces*: some tools (Visual Studio, EF, a few
// code generators) write BOMs into source files on purpose, and a file that was already broken at
// HEAD is not this commit's doing.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw || '{}');
const command = input.tool_input?.command ?? '';
if (!/\bgit\b[\s\S]*\bcommit\b/.test(command)) process.exit(0);
const powershell = input.tool_name === 'PowerShell';

// Splits a command into simple commands, each a list of words with their quotes removed.
const parse = (source) => {
  const escape = powershell ? '`' : '\\';
  const text = powershell
    ? source.replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, "''")
    : source.replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*)\n(?:[\s\S]*?\n)??\s*\3(?=\s*(?:\n|$))/g, '$1');
  const commands = [[]];
  let word = null;
  const endWord = () => { if (word !== null) commands.at(-1).push(word); word = null; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === escape && i + 1 < text.length) {
      const next = text[++i];
      if (next === '\r' && text[i + 1] === '\n') i++;
      else if (next !== '\n') word = (word ?? '') + next;
    } else if (c === "'" || c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== c) end += c === '"' && text[end] === escape ? 2 : 1;
      if (end >= text.length) { word = (word ?? '') + c; continue; } // unbalanced: an ordinary character
      let quoted = text.slice(i + 1, end);
      if (c === '"') quoted = powershell ? quoted.replace(/`(.)/g, '$1') : quoted.replace(/\\(["\\$`])/g, '$1');
      word = (word ?? '') + quoted;
      i = end;
    } else if (/[\n;&|(){}]/.test(c)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endWord();
  // Drop redirections: `> out.txt`, `2>/dev/null`, `<<EOF`.
  return commands.map((words) => words.filter((w, i) => !/^\d*[<>]/.test(w) && !/^\d*[<>]+$/.test(words[i - 1] ?? '')))
    .filter((words) => words.length);
};

const resolveDir = (from, dir) => {
  let d = dir.replace(/^~(?=$|[\\/])/, os.homedir());
  if (process.platform === 'win32') d = d.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:/'); // Git Bash's /c/...
  return path.resolve(from, d);
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } });
const names = (buf) => buf.toString('utf8').split('\0').filter(Boolean);

const forbidden = (f) => f === '.claude/settings.local.json' || f.startsWith('.claude/worktrees/') || f === 'CLAUDE.local.md';
const text = /\.(md|txt|json|ya?ml|toml|ini|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|swift|cs|razor|csproj|sln|props|targets|php|sql|sh|ps1|bicep|tf)$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });
const valid = (buf) => { try { decoder.decode(buf); return true; } catch { return false; } };
const hasBom = (buf) => buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
const attempt = (read) => { try { return read(); } catch { return null; } };

const problems = new Set();
const check = (root, file, read) => {
  if (forbidden(file)) return problems.add(`${file}: local Claude config, never committed`);
  if (!text.test(file)) return;
  const content = attempt(read);
  if (content === null) return; // a submodule, or a file that is gone
  const badBytes = !valid(content);
  const bom = /\.md$/i.test(file) && hasBom(content);
  if (!badBytes && !bom) return;
  const before = attempt(() => git(root, 'show', `HEAD:${file}`));
  if (badBytes && (before === null || valid(before))) problems.add(`${file}: introduces bytes that are not valid UTF-8`);
  if (bom && !(before && hasBom(before))) problems.add(`${file}: introduces a UTF-8 BOM`);
};

// The options of `git commit` that take the next word as their value.
const TAKES_VALUE = /^--(?:message|file|author|date|template|reuse-message|reedit-message|fixup|squash|cleanup|trailer|pathspec-from-file)$/;
const readCommitArgs = (args) => {
  let all = false;
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { paths.push(...args.slice(i + 1)); break; }
    if (a === '--all') all = true;
    else if (TAKES_VALUE.test(a)) i++;
    else if (/^-[a-zA-Z]/.test(a)) {
      const value = a.slice(1).search(/[mFCct]/); // in `-am msg`, everything after the m is its value
      if ((value < 0 ? a : a.slice(0, value + 1)).includes('a')) all = true;
      if (value === a.length - 2) i++;
    } else if (!a.startsWith('-')) paths.push(a);
  }
  return { all, paths };
};

const adds = []; // the `git add` calls seen so far, with the directory each runs in
const checkCommit = (cwd, args) => {
  const root = attempt(() => git(cwd, 'rev-parse', '--show-toplevel').toString('utf8').trim());
  if (!root) return; // not a repository: nothing to guard
  const { all, paths } = readCommitArgs(args);
  const fromTree = new Set();
  for (const add of adds) {
    if (attempt(() => git(add.cwd, 'rev-parse', '--show-toplevel').toString('utf8').trim()) !== root) continue;
    // Git says what the add would stage. When it cannot, say because the path is in a variable,
    // assume everything.
    const listed = attempt(() => git(add.cwd, 'add', '--dry-run', ...add.args)) ?? attempt(() => git(root, 'add', '--dry-run', '-A'));
    for (const line of (listed ?? '').toString('utf8').split('\n')) {
      const file = line.match(/^add '(.*)'$/)?.[1];
      if (file) fromTree.add(file);
    }
  }
  const changed = (...extra) => attempt(() => names(git(cwd, 'diff', '--name-only', '--no-relative', '-z', '--diff-filter=AM', 'HEAD', ...extra))) ?? [];
  if (all) changed().forEach((f) => fromTree.add(f));
  if (paths.length) changed('--', ...paths).forEach((f) => fromTree.add(f));
  const staged = attempt(() => names(git(root, 'diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'))) ?? [];
  for (const f of staged) if (!fromTree.has(f)) check(root, f, () => git(root, 'show', `:${f}`));
  for (const f of fromTree) check(root, f, () => readFileSync(path.join(root, f)));
};

const walk = (source, start, depth = 0) => {
  let cwd = start;
  for (const words of parse(source)) {
    if (/^(cd|chdir|pushd|sl|Set-Location|Push-Location)$/i.test(words[0])) {
      const dir = words.slice(1).find((w) => !/^-/.test(w));
      if (dir) cwd = resolveDir(cwd, dir);
      continue;
    }
    // Anywhere in the command, so `env X=1 git commit` and `then git commit` count too.
    const at = words.findIndex((w) => /(^|[\\/])git(\.exe)?$/i.test(w));
    if (at < 0) {
      // `bash -c "git commit ..."`: the command is inside a quoted word.
      if (depth < 3) for (const w of words) if (/\bgit\b[\s\S]*\bcommit\b/.test(w)) walk(w, cwd, depth + 1);
      continue;
    }
    let dir = cwd;
    let i = at + 1;
    for (; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C' && words[i + 1]) dir = resolveDir(dir, words[++i]);
      else if (/^(-c|--git-dir|--work-tree|--namespace)$/.test(words[i])) i++;
    }
    const args = words.slice(i + 1);
    if (words[i] === 'add' || words[i] === 'stage') adds.push({ cwd: dir, args });
    else if (words[i] === 'commit') checkCommit(dir, args);
  }
};
walk(command, input.cwd || process.cwd());

if (problems.size === 0) process.exit(0);
process.stderr.write(
  `Commit refused by the agent-pipeline commit guard:\n${[...problems].map((p) => `- ${p}`).join('\n')}\n` +
  'Unstage local config with `git restore --staged <file>`, or leave it out of the `git add`; re-save a badly encoded file as UTF-8 without a BOM.\n'
);
process.exit(2);
