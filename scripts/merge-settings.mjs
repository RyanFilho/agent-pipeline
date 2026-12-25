#!/usr/bin/env node
// Merges the pipeline's settings template into a project's .claude/settings.json. Existing keys
// win (one level deep for objects) and permission lists are unioned. Nothing is removed except what
// an older template added and is RETIRED: a key that still has the value it was given, and a
// permission rule. A placeholder set to an empty value drops every permission entry that uses it.
//
// The template holds only Bash(...) rules, which do not cover Claude Code's PowerShell tool. For each
// one, this script adds the same rule as PowerShell(...) too. The project's own rules get no copy.
//
//   node merge-settings.mjs --template <settings.json> --target <.claude/settings.json>
//        --set MERGE_METHOD=--merge --set DEFAULT_BRANCH=main
//        --set "BUILD_COMMAND_PREFIX=npm run build" --set "TEST_COMMAND_PREFIX=npm test" [--dry-run]
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const templatePath = opt('--template');
const targetPath = opt('--target');
const dryRun = args.includes('--dry-run');
if (!templatePath || !targetPath) {
  console.error('usage: node merge-settings.mjs --template <file> --target <file> --set KEY=value ... [--dry-run]');
  process.exit(1);
}

const values = {};
args.forEach((a, i) => {
  if (a !== '--set') return;
  const [key, ...rest] = (args[i + 1] ?? '').split('=');
  values[key] = rest.join('=');
});

const fill = (entry) => {
  let dropped = false;
  const filled = entry.replace(/<([A-Z_]+)>/g, (m, key) => {
    if (!(key in values)) throw new Error(`no --set for placeholder ${key}`);
    if (values[key] === '') dropped = true;
    return values[key];
  });
  return dropped ? null : filled;
};

const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const exists = fs.existsSync(targetPath);
const source = exists ? fs.readFileSync(targetPath, 'utf8').replace(/^﻿/, '') : '{}';
let target;
try {
  target = JSON.parse(source);
} catch {
  // Not the parser's message: it can quote the file, which may hold a token.
  console.error(`merge-settings: ${targetPath} is not valid JSON, so it was not changed: remove any comments and trailing commas, then run this again`);
  process.exit(1);
}

// What older templates added and a project should no longer have: keys, with the value they were
// given, and permission rules. The two rules also matched `node -e "<any code>" claim.mjs`;
// hooks/allow-scripts.mjs approves the scripts instead.
const RETIRED = {
  keys: { advisorModel: 'opus' },
  allow: ['Bash(node *danger-check.mjs*)', 'Bash(node *claim.mjs*)'],
};

const bothTools = (rule) => (rule.startsWith('Bash(') ? [rule, rule.replace('Bash(', 'PowerShell(')] : [rule]);

const added = [];
const removed = [];
for (const [key, value] of Object.entries(RETIRED.keys)) {
  if (target[key] !== value) continue;
  delete target[key];
  removed.push(`${key}: ${JSON.stringify(value)}`);
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
for (const [key, value] of Object.entries(template)) {
  if (key === 'permissions') continue;
  if (target[key] === undefined) {
    target[key] = value;
    added.push(`${key}: ${JSON.stringify(value)}`);
  } else if (isObject(target[key]) && isObject(value)) {
    for (const [sub, v] of Object.entries(value)) {
      if (target[key][sub] !== undefined) continue;
      target[key][sub] = v;
      added.push(`${key}.${sub}: ${JSON.stringify(v)}`);
    }
  }
}
target.permissions ??= {};
for (const list of ['allow', 'deny']) {
  const have = new Set(target.permissions[list] ?? []);
  for (const entry of RETIRED[list] ?? []) if (have.delete(entry)) removed.push(`${list}: ${entry}`);
  for (const raw of template.permissions?.[list] ?? []) {
    const filled = fill(raw);
    if (filled === null) continue;
    for (const entry of bothTools(filled)) {
      if (have.has(entry)) continue;
      have.add(entry);
      added.push(`${list}: ${entry}`);
    }
  }
  if (have.size || target.permissions[list]) target.permissions[list] = [...have];
}

const changes = [...removed.map((r) => `- ${r}`), ...added.map((a) => `+ ${a}`)];
console.log(changes.length ? changes.join('\n') : 'nothing to change');
if (dryRun || changes.length === 0) process.exit(0);
fs.mkdirSync(path.dirname(targetPath), { recursive: true });
fs.writeFileSync(targetPath, JSON.stringify(target, null, 2) + '\n', 'utf8');
console.log(`${exists ? 'updated' : 'created'} ${targetPath}`);
