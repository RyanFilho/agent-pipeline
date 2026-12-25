// PreToolUse hook for Bash and PowerShell. Approves a plain run of this plugin's own claim.mjs,
// danger-check.mjs, body-check.mjs, ui-gate.mjs or ui-check.mjs, so a lane is not asked. On anything
// else it prints nothing, and the normal permission rules decide. It never denies.
//
// A permission rule cannot do this: the plugin's path differs per user and version, so a rule needs
// a `*` before the script's name, and that `*` also takes `-e "<code>"`.
//
// This is a strict pattern, not a shell parser: what it does not recognise is not approved.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = ['claim.mjs', 'danger-check.mjs', 'body-check.mjs', 'ui-gate.mjs'];
// Approved only without arguments. Its one option, `--new-commands`, lets it run commands that are
// not on the default branch, and Bash could also make that option from a pattern such as `--new-*`.
const BARE_SCRIPTS = ['ui-check.mjs'];
const windows = process.platform === 'win32';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }
const command = input?.tool_input?.command;
const powershell = input?.tool_name === 'PowerShell';
if (typeof command !== 'string' || (!powershell && input.tool_name !== 'Bash')) process.exit(0);

// PowerShell reads typographic quotes as quotes, so they may not appear inside plain ones.
const SINGLE = String.raw`'[^'\r\n\u2018-\u201B]*'`;
// Bash drops the backslashes of a bare path, which would then name another file.
const BARE_PATH = powershell ? String.raw`[\w./:@%+=~\\-]+` : String.raw`[\w./:@%+=~-]+`;
const PATH = String.raw`"[^"$${'`'}\r\n\u201C-\u201E]*"|${SINGLE}|${BARE_PATH}`;
// `--%` makes PowerShell stop reading single quotes, so a `|` inside them would start a pipe.
const ARGUMENT = String.raw`"[^"$${'`'}\\\r\n\u201C-\u201E]*"|${SINGLE}|(?!--%)[\w./:@%+=,~*?[\]-]+`;
const found = command.match(new RegExp(`^[ \\t]*node[ \\t]+(${PATH})((?:[ \\t]+(?:${ARGUMENT}))*)[ \\t]*$`));
if (!found) process.exit(0);

// Text only: `.` and `..` stay as they are, so a path that has them does not match. Elsewhere than
// on Windows a backslash is part of a file's name. Only ASCII letters are folded, because
// toLowerCase() also turns some other characters into them.
const normal = (p) => (windows
  ? p.replaceAll('\\', '/').replace(/^\/([a-zA-Z])(?=\/)/, '$1:').replace(/[A-Z]/g, (c) => c.toLowerCase())
  : p);

// The two differ when the plugin is installed through a link.
const roots = [process.env.CLAUDE_PLUGIN_ROOT, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')]
  .filter((root) => root && path.isAbsolute(root))
  .map((root) => normal(root).replace(/\/+$/, ''));
const script = normal(found[1].replace(/^(['"])(.*)\1$/, '$2'));
const scripts = found[2] ? SCRIPTS : [...SCRIPTS, ...BARE_SCRIPTS];
if (!roots.some((root) => scripts.some((name) => script === `${root}/scripts/${name}`))) process.exit(0);

console.log(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    permissionDecisionReason: "a plain run of the agent-pipeline plugin's own script",
  },
}));
