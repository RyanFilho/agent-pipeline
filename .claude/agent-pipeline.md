# Agent pipeline: project settings

Read by `/agent-pipeline:drive`, `/agent-pipeline:plan`, `/agent-pipeline:implement`, `/agent-pipeline:verify` and the reviewer agents. Written by `/agent-pipeline:adopt`. Keep it short: every pipeline session reads it.

## Repository

- **GitHub:** `RyanFilho/agent-pipeline`
- **Default branch:** `main`
- **Merge method:** `--merge`
- **A push to the default branch deploys:** yes. The plugin sets no version, so users get whatever is on `main`.

## Commands

| Purpose | Command |
|---|---|
| Build | `claude plugin validate .` (its missing-`version` warning is expected) |
| Fast tests, the inner loop | `node --test tests/<name>.test.mjs` for the script you changed. A change to a script, the hook or the permission template comes with a test |
| Slow tests, run once at the end | `node --test tests/*.test.mjs` |

## Workflow

A setting left out of this file takes its default.

- **Test cadence:** `inner-loop`
- **Visual QA:** `none`
- **Verify after deploy:** `off`
- **No CI checks:** `blocked`. CI runs on every PR.
- **Merge:** `human`. A merge ships to every user of the plugin.
- **Reviews:** `spec, code, security`
- **Slots:** `5`
- **Shared files:** `README.md`

## Labels

| Role | Labels |
|---|---|
| Ready for an agent | `ready-for-agent`, added by the maintainer only: the repository is public, so the issue templates do not set it |
| Claim lock | `in-progress` |
| Not available | `blocked`, `deferred`, `needs-info`, `needs-approval`, `ready-for-human`, `wontfix` |
| Plan approved by the user | `plan-approved` |
| Every issue carries | one `type:`, one `area:` (`skills`, `scripts`, `templates`), and one of `P1` to `P3` |
| Type → branch prefix | `type: feature` → `feat`, `type: bug` → `fix`, `type: chore` → `chore`, `type: docs` → `docs` |
| Never two in flight at once | `area: skills` |
| Review with Opus | `P1`, `area: scripts` |

`area: skills` covers `skills/` and `agents/`; `area: scripts` covers `scripts/`, `hooks/`, `tests/`, and the packaging and CI in `.claude-plugin/` and `.github/`.

## Danger zones

Paths where a change needs your say. `/agent-pipeline:drive` checks every PR's files against them with a script, and stops unless you approved that zone for that issue, in the plan or when asked. The pipeline's own settings and permissions are always a zone.

| Zone | Paths |
|---|---|
| `guardrails` | `hooks/**`, `scripts/danger-check.mjs`, `scripts/body-check.mjs`, `templates/settings.json`, `templates/ruleset.json` |
| `release` | `.claude-plugin/**` |
| `ci` | `.github/workflows/**` |

## Gates

Project rules every PR must meet. The developer follows them and the reviewer checks them.

- A change in behaviour updates `README.md` in the same PR.
- A renamed setting, label, report line or file is changed everywhere it is used: `skills/`, `agents/`, `templates/` and `README.md`.
- Commands in skills are one literal command per call: no pipes, `&&`, `||` or shell variables.
- A new command that a lane runs is in the allow list of `templates/settings.json`.

## Read before building

- **Glossary:** none
- **Decisions:** `README.md`, *Why it is shaped like this* and *Lessons learned*
- **Specs:** none; the design goes in the issue
