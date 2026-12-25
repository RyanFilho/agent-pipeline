import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { plugin, run, tempDir } from './helpers.mjs';

const TOOLS = ['Bash', 'PowerShell'];
const windows = process.platform === 'win32';
const root = plugin.replaceAll('\\', '/');
const claim = `${root}/scripts/claim.mjs`;
const danger = `${root}/scripts/danger-check.mjs`;
const body = `${root}/scripts/body-check.mjs`;
const gate = `${root}/scripts/ui-gate.mjs`;
const uiCheck = `${root}/scripts/ui-check.mjs`;

const send = (input, pluginRoot = plugin) =>
  run('hooks/allow-scripts.mjs', [], { input, env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot } });
const ask = (command, tool, pluginRoot) => send(JSON.stringify({ tool_name: tool, tool_input: { command } }), pluginRoot);
const approves = (command, tool, pluginRoot) => {
  const r = ask(command, tool, pluginRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout, '', `should approve in ${tool}: ${command}`);
  const { hookSpecificOutput: out } = JSON.parse(r.stdout);
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'allow');
};
const silent = (r, what) => {
  assert.equal(r.status, 0, `${what}\n${r.stderr}`);
  assert.equal(r.stdout, '', `should not approve: ${what}`);
  assert.equal(r.stderr, '', what);
};
const ignores = (command, tool, pluginRoot) => silent(ask(command, tool, pluginRoot), `${tool}: ${command}`);

for (const tool of TOOLS) {
  test(`${tool}: approves each form the skills use`, () => {
    for (const [script, args] of [
      [claim, 'show 7 --by local_1'],
      [claim, 'take 7 --build --serial "area: skills"'],
      [claim, 'release 7'],
      [body, '7'],
      [danger, '--pr 7'],
      [danger, '--files "a b.md" src/[id]/page.tsx'],
      [gate, 'needed --files "a b.md" src/[id]/page.tsx'],
      [gate, `needed --issue 7 --base origin/main --checked ${'a'.repeat(40)}`],
      [gate, 'verdict --pr 8 --issue 7'],
    ]) for (const quote of ['"', "'", '']) approves(`node ${quote}${script}${quote} ${args}`, tool);
    approves(` \tnode  "${claim}"\tshow 'a $b; c' `, tool);
  });

  test(`${tool}: approves ui-check.mjs only without arguments`, () => {
    for (const quote of ['"', "'", '']) {
      const plain = `node ${quote}${uiCheck}${quote}`;
      approves(`${plain} \t`, tool);
      ignores(`${plain} --new-commands`, tool);
    }
    for (const option of ['"--new-commands"', "'--new-commands'", '--new"-commands"', "--new'-commands'", '--new\\-commands',
      '--new-*', '--new-command?', '--new-command[s]', '--new-{commands,x}', '$X', '""', 'x', 'x --new-commands']) ignores(`node "${uiCheck}" ${option}`, tool);
    ignores(`node "${root}/scripts/ui-check/app.mjs"`, tool);
  });

  test(`${tool}: approves the ways Windows writes the path`, { skip: !windows }, () => {
    approves(`node "${claim.replaceAll('/', '\\')}" show 7`, tool);
    approves(`node '${claim.replaceAll('/', '\\')}' show 7`, tool);
    approves(`node "${claim.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`)}" show 7`, tool);
    approves(`node "${claim.toUpperCase()}" show 7`, tool);
    approves(`node "${claim.toLowerCase()}" show 7`, tool);
  });

  test(`${tool}: leaves other node commands to the permission rules`, () => {
    for (const command of [
      'node -e "process.exit()" claim.mjs',
      `node "--eval=process.exit()" "${claim}" x`,
      `node --import ./x.mjs "${claim}" show 7`,
      `node other.js "${claim}"`,
      'node',
      'node scripts/claim.mjs show 7',
      `node "${path.dirname(root)}/scripts/claim.mjs" show 7`,
      `node "${root}/scripts/../scripts/claim.mjs" show 7`,
      `node "${root}/./scripts/claim.mjs" show 7`,
      `node "${root}/scripts/merge-settings.mjs" --dry-run`,
      `node "${root}/scripts/split-claude-md.mjs" --dry-run`,
      `node "${root}/scripts/path-rules.mjs"`,
      `X=1 node "${claim}" show 7`,
      `node "${claim}"show 7`,
      `node "${claim}" "show 7`,
    ]) ignores(command, tool);
  });

  test(`${tool}: leaves anything the shell would act on to the permission rules`, () => {
    const valid = `node "${claim}" show 7`;
    for (const tail of ['; x', ';x', ' && x', ' | x', ' & x', ' &', ' > file', ' < file', '\nx', '\r\nx', '\n', ' \\\nx', ' (x)', ' {x}', ' #x']) ignores(valid + tail, tool);
    for (const part of ['$(x)', '`x`', '$X']) {
      ignores(`${valid} ${part}`, tool);
      ignores(`${valid} a${part}`, tool);
      ignores(`${valid} "${part}"`, tool);
    }
    ignores(`${valid} "a\\" ; x "`, tool);
    // PowerShell ends a string at a typographic quote, and stops reading single quotes after `--%`.
    ignores(`${valid} "a\u201D; x; \u201Cb"`, tool);
    ignores(`${valid} 'a\u2019; x; \u2018b'`, tool);
    ignores(`${valid} --% 'a | x'`, tool);
  });
}

test('a path is approved only as the shell would read it', (t) => {
  const backslashes = claim.replaceAll('/', '\\');
  // Bash drops these backslashes, and elsewhere than on Windows they are part of a file's name.
  ignores(`node ${backslashes} show 7`, 'Bash');
  if (windows) approves(`node ${backslashes} show 7`, 'PowerShell');
  else for (const tool of TOOLS) ignores(`node "${backslashes}" show 7`, tool);

  const base = tempDir(t).replaceAll('\\', '/');
  for (const tool of TOOLS) {
    ignores(`node "${base}/$X/scripts/claim.mjs" show 7`, tool, `${base}/$X`);
    ignores(`node ${base}/a&b/scripts/claim.mjs show 7`, tool, `${base}/a&b`);
    ignores(`node ${base}/a b/scripts/claim.mjs show 7`, tool, `${base}/a b`);
    approves(`node "${base}/a b/scripts/claim.mjs" show 7`, tool, `${base}/a b`);
  }
});

test('accepts the plugin folder from the environment and its own', (t) => {
  const linked = tempDir(t);
  for (const tool of TOOLS) {
    approves(`node "${linked.replaceAll('\\', '/')}/scripts/claim.mjs" show 7`, tool, linked);
    approves(`node "${claim}" show 7`, tool, linked);
    approves(`node "${claim}" show 7`, tool, '');
    ignores('node "/scripts/claim.mjs" show 7', tool, '');
  }
});

test('says nothing about input it cannot use', () => {
  for (const input of ['', 'not json', 'null', '[]', '{}', '{"tool_name":"Bash"}', '{"tool_name":"Bash","tool_input":{}}', '{"tool_name":"Bash","tool_input":{"command":7}}']) {
    silent(send(input), input);
  }
  ignores(`node "${claim}" show 7`, 'Read');
});

test('both hooks are registered for Bash and PowerShell', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8'));
  const entry = hooks.PreToolUse.find((e) => e.matcher === 'Bash|PowerShell');
  assert.deepEqual(entry.hooks.map((h) => [h.type, h.command]), [
    ['command', 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard-commit.mjs"'],
    ['command', 'node "${CLAUDE_PLUGIN_ROOT}/hooks/allow-scripts.mjs"'],
  ]);
});
