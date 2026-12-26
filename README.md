# Agent Pipeline

> A Claude Code plugin that drives a ticket from plan to a reviewed pull request with a small team of agents, using GitHub Issues as the message bus.

One command, `/agent-pipeline:drive <ticket>`, is the lead. It runs each stage in its own **lane**, a fresh session or agent, and carries on by itself until something needs you.

- **Plan.** A plan lane turns the ticket into small issues, each with checkable acceptance criteria. You approve the plan.
- **Implement.** Each issue gets a fresh developer session in its own git worktree, several in parallel: three [slots](#workflow-settings) by default. It opens a draft PR with its evidence and waits for CI.
- **Review.** Spec, code and security reviewers read the PR in parallel. Findings go back to the developer.
- **Pull request.** The lead marks the approved PR ready. You merge it, or the lead does if you set that.
- **Clean up.** The lead archives the sessions it started: a plan lane as soon as you approve or reject its plan, and an implement lane once its PR is merged.
- **You** approve plans, answer open questions and decide on danger zones. Little else stops it: see [When `drive` stops](#when-drive-stops).

```mermaid
flowchart TB
    ticket(["🎫 Ticket or idea"]) --> drive["🧭 /agent-pipeline:drive<br/>the lead"]
    drive --> plan["📝 Plan lane<br/>/agent-pipeline:plan n lane"]
    plan --> gate{"👤 You approve<br/>the plan?"}
    gate -- "changes" --> plan
    gate -- "yes" --> dev["🛠️ Implement lane<br/>/agent-pipeline:implement n<br/>fresh session, own worktree"]
    dev -. "when stuck" .-> consultant{{"💡 Consultant"}}
    dev --> pr[("🔀 Draft PR<br/>with evidence")]
    pr --> ci["⚙️ CI"]
    ci --> danger{"🚧 Danger zone<br/>not approved?"}
    danger -- "yes" --> you(["👤 You"])
    danger -- "no" --> review["🔍 Review<br/>spec · code · security"]
    review -- "changes" --> dev
    review -- "approved" --> ready["✅ PR ready<br/>to merge"]
    plan -. "open questions" .-> you
```

## Install

In a shell:

```bash
claude plugin marketplace add RyanFilho/agent-pipeline
claude plugin install agent-pipeline@agent-pipeline
```

Or inside a session, run `/plugin marketplace add RyanFilho/agent-pipeline`, then `/plugin install agent-pipeline@agent-pipeline`.

**Each teammate installs it too.** A project that adopted the pipeline enables the plugin in its settings, but Claude Code does not install a plugin because a repository asks for it. Keep the default user scope: it covers every clone and worktree on the machine.

To update, refresh the marketplace, then the plugin. The first command alone leaves the installed version as it is:

```bash
claude plugin marketplace update agent-pipeline
claude plugin update agent-pipeline@agent-pipeline --scope user
```

Keep `--scope user`. Without it, in a project that enables the plugin, the command updates that project's record, reports success, and leaves the user install as it was.

Then start a new session: a running one keeps the old instructions.

**Every merge on `main` is a release.** There are no version numbers or release channels: whatever is on `main` reaches you at your next update. That is when you run the two commands above, or in the background if you turn on auto-update for the marketplace in `/plugin`. Auto-update is off unless you turn it on.

To see what changed, run `claude plugin list`: the version it shows is the installed commit. If it shows several `agent-pipeline@agent-pipeline` entries, use the version of the one with `Scope: user`, the install that the update command above updates. The others belong to single projects: if there is no `Scope: user` entry, or your project runs another version, see [If a project still runs an old version](#if-a-project-still-runs-an-old-version). Then open `https://github.com/RyanFilho/agent-pipeline/compare/<commit>...main`, which lists what came after it.

After an update, run `/agent-pipeline:adopt` again in a project to bring its settings and permissions up to date. Update the plugin on every machine first: a teammate on an older version can lose an approval that the new version gives in another way.

### If a project still runs an old version

One machine can hold several installs of the plugin: the user one, and project ones that belong to a single folder. Older instructions here installed it with `--scope project`, and such an install can win over your up-to-date user install.

**Which one is used.** Of the installs that apply to a folder, Claude Code uses the one that `claude plugin list --json` lists first, whatever its scope. The user install applies everywhere, and a project install applies to its own folder; the main checkout's also applies in its linked worktrees. This was seen on Claude Code 2.1.356. It is not documented, so a later version may differ.

**Most project records are harmless.** Claude Code adds one by itself for each folder whose settings enable the plugin, so every project that adopted the pipeline has them. One listed after the user install is not used.

**Find an old install.** Run `claude plugin list --json` and look for an `agent-pipeline@agent-pipeline` entry with `"scope": "project"` that comes before the `"scope": "user"` one, and whose `projectPath` is a folder you use. If there is no user entry, any project entry for a folder you use counts.

**Remove it:**

1. If there is no user install, make one first: `claude plugin install agent-pipeline@agent-pipeline`.
2. In the folder that `projectPath` names, run:

   ```bash
   claude plugin uninstall agent-pipeline@agent-pipeline --scope project
   ```

3. That also deletes the plugin's line from the folder's `.claude/settings.json`, which your team shares. Put it back, under `enabledPlugins`: `"agent-pipeline@agent-pipeline": true`.
4. Start a new session. Claude Code may add a project record again, now after the user install, where it does no harm.

Records of deleted folders are never used and can stay. To remove one anyway, create the empty folder again and run the same uninstall in it.

When you run `/agent-pipeline:adopt` again in a project, it points out a project install that wins there, and prints these steps. It removes nothing itself.

## Quick start

| Step | In a session | Result |
|---|---|---|
| 1. Prepare the project | `/agent-pipeline:adopt`, or ask *"prepare this project for the agent pipeline"* | a PR that adds the config, permissions, labels and issue templates |
| 2. Drive a ticket | `/agent-pipeline:drive 123`, several (`/agent-pipeline:drive 12 15 18`), or `/agent-pipeline:drive <idea>`, at your strongest model and high effort | a plan to approve, then pull requests that are reviewed and ready to merge |
| 3. Or drive the backlog | `/agent-pipeline:drive` with no argument | every `ready-for-agent` issue built and reviewed, and a summary table |
| 4. Or part of it | `/agent-pipeline:drive only the bugs, P1 first` | the same, for the `ready-for-agent` issues your words describe, in that order |
| 5. With more lanes at once | `/agent-pipeline:drive 6 slots`, also with the above: `/agent-pipeline:drive 12 15, 6 slots` | the same, with up to six lanes in flight in this run |

Run `drive` on the same ticket again at any time: it reads where the ticket stands from GitHub and carries on from there. From a new session, it first asks whether to take the ticket over from the old one. For part of the backlog, repeat the same words: GitHub does not hold them.

Where the app lets a session rename itself, the lead names its session `Agent Pipeline Driver: backlog`, or `Agent Pipeline Driver: #12, #15` with the issues it drives, and asks before it replaces a title you set.

A number of slots holds for that run only, and you can change it in a later message. GitHub does not hold it either, so give it again after `/clear`. To change it for the project, use the setting [*Slots*](#workflow-settings). More slots means more sessions at once, and so more token use.

Issues filed from the templates are `ready-for-agent` straight away, so backlog mode builds them without a plan step. The developer checks each brief before building, and one that is not ready goes back through the plan lane. In a public repository they are not: anyone can open an issue there, and GitHub applies a template's labels whoever the author is, so `adopt` leaves the label out. A maintainer adds `ready-for-agent` to the issues an agent may build, or runs `/agent-pipeline:plan <n>` on them. To plan in conversation instead of through a lane, run `/agent-pipeline:plan <idea>`, or `/agent-pipeline:plan 12 15 18` to make existing issues ready.

## What's inside

| Component | Role | Hands on |
|---|---|---|
| `/agent-pipeline:drive [tickets, a filter or an idea] [<N> slots]` | **Lead**: starts the lanes, routes their reports, asks you only at a stop | a one-line prompt to each lane |
| `/agent-pipeline:plan` | **Planner**: with you, it interviews; as a lane (`<n> lane`), it plans alone and posts questions and the plan on the ticket | issues that are the whole brief, and a one-line status |
| `/agent-pipeline:implement <n>` | **Developer**: builds one issue in a worktree, opens the draft PR | a PR body with evidence, and a five-line report |
| `agent-pipeline:spec-reviewer` | **Reviewer**: acceptance criteria, scope, gates, schema operations | a one-line verdict |
| `agent-pipeline:code-reviewer` | **Reviewer**: real bugs, broken callers, tests that prove nothing | a one-line verdict |
| `agent-pipeline:security-reviewer` | **Reviewer**: vulnerabilities the diff introduces | a one-line verdict |
| `agent-pipeline:consultant` | **Second opinion**: read-only, on Opus, when a developer faces an open design choice or the same failure twice | what to do next, and the evidence |
| `/agent-pipeline:verify [n…]` | **Verifier**: after a deploy, runs each waiting *Verify after deploy* check against the live app | a closed issue with evidence, or one handed back as `needs-info` |
| `/agent-pipeline:adopt` | **Setup**: prepares a repository | a PR |
| danger check script | matches a PR's files against the project's danger zones | `clear`, or the zones it touches |
| claim script | claims an issue for one session, by comments on the issue: the earliest active claim wins | `MINE`, `FREE`, `HELD` with the holder, or `RELEASED` |
| body check script | says whether an issue's body, as it stands, was written or approved by someone who can push | `APPROVED`, or `UNAPPROVED` with who wrote it and when |
| `/agent-pipeline:ui-check` | **UI check by hand**: opens the pages of a web app in three browsers, on your machine. See [UI check](#ui-check) | `UI check: PASS` or `FAIL`, one line per kind of check, and the path of the report |
| UI check script | does the work of the skill above, without a model. The developer runs it when *Visual QA* is `labelled` and the gate below asks for it | the same summary |
| UI gate script | says whether an issue, a set of files or a PR needs a UI check, by the label `ui-check` and the project's *UI check paths*, and whether the result a PR reports still holds. The planner, the developer and the lead call it when *Visual QA* is `labelled` | `NEEDED` with the reason, or `NOT NEEDED`; for a PR also `MISSING`, `FAILED`, `OLDER` or `PASSED` |
| script approval hook | approves a plain run of the plugin's own claim, danger check, body check and UI gate scripts, and of the UI check script without options, and no other command | no prompt for those five scripts |
| commit guard hook | refuses commits of local Claude config, and commits that introduce broken encoding | an error message Claude can act on |

## When `drive` stops

It asks you for six things, batched, each with a recommended answer. Everything else in flight keeps going while it waits.

| Stop | When | Marked on the issue as |
|---|---|---|
| **Plan approval** | the plan lane has filed the briefs (ticket mode only) | `needs-approval` |
| **Open question** | a lane needs a product or design decision only a person can make, or a ticket cannot be planned as it stands: it is already built, not this repository's, or has no request in it | `needs-info` |
| **Danger zone** | a PR touches a zone you have not approved for that issue | `needs-approval` |
| **No convergence** | the same reviewer asks for changes twice, a brief is `not ready` twice, CI stays red after two attempts, a needed [UI check](#ui-check-pipeline) is missing, failed or out of date twice in a row, or the developer contests a finding | `needs-info` |
| **Unclear request** | your words could mean existing issues or something new to build, or the number of slots is not clear | nothing: there is no issue yet |
| **A claim held by another session** | another lead, developer or person holds the ticket (ticket mode only). The lead names the holder, since when, the last activity and any branch or PR, and asks whether to take it over. In backlog mode it skips the issue and lists it under the table; answer `take over #<n>` to take it | nothing: the issue is not its own |

### Danger zones

`.claude/agent-pipeline.md` lists them as path globs: migrations, auth, CI workflows, whatever is costly to get wrong in the project. The pipeline's own settings and permissions are always one, `pipeline-config`: `.claude/agent-pipeline.md`, `.claude/settings.json`, and `.claude/ui-check.json`, which holds the commands of the [UI check](#ui-check).

- The plan names the zones its briefs will touch, and approving the plan approves those zones for those issues.
- On every push, the lead runs `scripts/danger-check.mjs` on the PR's file list. A model does not decide what counts.
- A zone the plan did not name stops the PR as a draft until you say yes or no. On a no, the developer undoes those changes.
- The check reads the zones from the lead's checkout of the default branch, so a PR cannot loosen it.
- A file moved out of a zone counts, by its old path.
- A zones table the check cannot read is an error, never `clear`. Put each path in backticks, separated by commas; `{a,b}` and `!` are not supported, and notes go in a third column.

## What `adopt` changes in a project

It inspects the repository, shows what it found, and asks once for anything it had to guess. Then, on a branch:

- **`.claude/agent-pipeline.md`**: the repository, merge method, build and test commands, the [workflow settings](#workflow-settings) (with the deployed app and how to read its live commit, when *Verify after deploy* is on), labels (including the ones every issue must carry, which filed follow-ups get too), areas that must not run in parallel, the [danger zones](#danger-zones), and the project's gates. Every pipeline session reads it.
- **The [UI check](#ui-check)**, if you choose `labelled` for *Visual QA*. `adopt` suggests it, on an update too, for a UI that runs in a browser and that commands can build and serve; the default stays `required`. It costs several hundred MB of browsers per machine and some minutes per check. Under any other value, none of this happens:
  - it proposes the *UI check paths* and `.claude/ui-check.json` from your code, and you edit both before it writes them. For a sign-in it asks for the names of environment variables, never for a value
  - it offers one real run on the setup branch, after you have seen the commands
  - it creates the label `ui-check`. When `labelled` was just turned on, it also looks through the open issues for files that match the paths, and labels the ones you confirm. It leaves out parents with open sub-issues and issues that somebody holds. One it misses is still caught, because the files a change really touches are matched too
  - an update with `labelled` already set keeps your paths and config, and adds only what is missing
- **`.claude/settings.json`**:
  - permission allow and deny lists, so the lanes run without prompts, and pushes to the default branch and force pushes are refused. They cover both the Bash and the PowerShell tool. If your project has Bash deny rules of its own without a PowerShell form, `adopt` names them and offers to add it. The plugin's claim, danger check, body check, UI gate and UI check scripts are not in the list: a hook of the plugin approves them. The two rules that older versions added for the first two are removed, because they also matched other `node` commands. Update the plugin on every machine before you run `adopt` again, or a teammate on an older version gets prompts for those two scripts
  - `CLAUDE_CODE_USE_POWERSHELL_TOOL` set to `0`, unless the project already sets it. It turns the PowerShell tool off where Git Bash is installed, because the pipeline's commands are written for Bash
  - the plugin's marketplace, and the plugin enabled; each teammate still [installs it](#install) once
- **Labels**: `ready-for-agent`, `in-progress`, `needs-info`, `needs-approval`, `plan-approved`, `blocked`, `deferred`, `ready-for-human`, `type:`, `area:` and `P1` to `P3`, plus `verify-after-deploy` when that setting is on and `ui-check` when *Visual QA* is `labelled`. An existing label with the same role is renamed, so its issues keep it.
- **Issue templates** for features, bugs, chores and docs, with *Acceptance criteria*, *Where in the code*, *Out of scope* and *Verify*, plus *Verify after deploy* when that setting is on. *Verify* asks for screens, themes and widths only when *Visual QA* is `required`. They label issues `ready-for-agent`, except in a public repository, where that label is left out. If a public repository's templates had the label, `adopt` lists the open issues that carry it before the PR and again after the merge, and you pick which ones lose it. Until you have answered that second list, do not run `drive` on the backlog, whole or in part, or leave such a run going: it builds every issue with the label, whoever filed it. If a private repository becomes public, run `adopt` again. An optional *Human check* template files `ready-for-human` issues.
- **`CLAUDE.md`**: the pipeline's rules, plus an exception if the project tells agents not to commit or run tests unless asked. If the file is over about 200 lines, `adopt` offers to split it into path-scoped `.claude/rules/`, and says how many tokens every session pays for it.
- **CI**: suggested `paths-ignore` lines, so a change to agent config does not deploy.
- **Default branch protection**: if there is none, an offer to add a GitHub ruleset that takes changes only through a pull request.

It opens a PR and leaves the merge to you.

## Workflow settings

Eight settings in `.claude/agent-pipeline.md` change how the lead, a developer and the reviewers work. Leave one out and it takes its default.

| Setting | Default | Alternative |
|---|---|---|
| **Test cadence** | `inner-loop`: build and fast tests while implementing, slow tests once at the end | `end-only`: nothing runs while implementing. The build, fast tests and slow tests run once each, in full, before the PR. A failure reruns only the failing tests, then the full set once more |
| **Visual QA** | `required`: each touched screen in every theme, at phone, tablet and desktop widths, recorded in the PR | `none`: no rendered checks, for a project with no UI or one that does not gate on them. `labelled`: a script checks the pages on the developer's machine before the push, only for the issues that need it. See [UI check in the pipeline](#ui-check-pipeline) |
| **Verify after deploy** | `off`: every issue closes when its PR merges | `on`: an issue whose *Verify after deploy* section is filled in gets `Refs #<n>`, not `Fixes #<n>`. After the merge the lead labels it `verify-after-deploy` (on its next pass, when you merged it yourself), and it stays open |
| **No CI checks** | `blocked`: a PR on which no CI check runs goes no further | `green`: for CI filtered by path, where a docs or agent-config PR gets no checks at all. Such a PR counts as green |
| **Merge** | `human`: the lead marks an approved PR ready and stops. You merge it | `auto`: the lead merges it once every reviewer approved and CI is green |
| **Reviews** | `spec, code, security`: the reviewer agents that must approve every PR, run in parallel | any subset, or the name of another agent that answers `APPROVED` or `CHANGES` |
| **Slots** | `3`: how many plan and implement lanes one lead keeps in flight at once | any whole number of 1 or more. More slots means more sessions at once, and so more token use. `<N> slots` in the arguments of `drive` overrides it for one run |
| **Shared files** | `none`: two issues whose briefs name the same file are never built at the same time | exact paths in backticks, separated by commas, no globs, such as `` `README.md`, `docs/settings.md` ``. Issues that share only these files may run together |

***Shared files* is for a document that most changes touch, each in a different place.** Do not list a lockfile, a migration or generated code, nor a changelog where every entry goes in the same spot: those conflict every time. Serialised areas, blockers and the slots hold as before. If a PR does conflict because of a shared file, the lead sends it back to its developer, who merges the default branch in.

With *Verify after deploy* `on`, three more lines tell `/agent-pipeline:verify` where to look and how. The last is optional:

| Setting | Example | Meaning |
|---|---|---|
| **Deployed app** | `https://app.example.com` | the base URL the checks run against. A trailing `/` makes no difference |
| **Deployed version** | `workflow deploy.yml`, `workflow backend.yml, frontend.yml`, or `command curl -s https://app.example.com/version` | how to tell which commit is live. `workflow` lists every deploy workflow; each is live at its latest successful run on the default branch. `command` is a read-only command that prints the live commit SHA, such as a `/version` route that serves the build's SHA |
| **Signed-in check** (optional) | `command bash scripts/signed-in-get.sh` | how to check a route that needs a sign-in. The command is a script your project writes and owns: it takes one route, signs in with your test account, sends one `GET` to that route on the deployed app, and prints the status and the body, never the token. It needs an allow rule in your `.claude/settings.json`, such as `Bash(bash scripts/signed-in-get.sh *)`, and the same as `PowerShell(...)`. By setting it, you accept whatever the sign-in itself changes, such as resetting a demo account. On Windows, make it a `bash` script: Git Bash turns a route passed straight to `node` or `python` into a file path |

### Running the checks

The lead never starts a `verify-after-deploy` issue. It lists them at the end of each pass and offers `/agent-pipeline:verify`, which you can also run by hand after a deploy, or on a schedule. For each open `verify-after-deploy` issue (or only the numbers you pass), it:

1. finds the merged PR that opens with `Refs #<n>`, and checks that its merge commit is live. With several deploy workflows, it reads each one's `paths:` or `paths-ignore:` from the workflow file and waits only on the ones the PR's files touched. A workflow without a filter is always touched. A merge that touched none, such as a docs-only change, is checked at once, with a note that no deploy ran. Otherwise the issue keeps waiting, untouched.
2. runs the exact check in the issue's *Verify after deploy* section against the deployed app. It only reads: a check that would write data or change a setting, or that needs a secret the session lacks, is skipped and left for a person. A `GET` on a route that needs a sign-in runs through the *Signed-in check* command when you set one, and is skipped when you did not. The route comes from the issue, so one that does not start with a single `/`, or holds anything but letters, digits and `/ _ . ~ % ? = & , : -`, is skipped too. So is any check, with or without a sign-in, when someone who cannot push wrote or edited the issue body, unless someone who can push approved it since, by adding `ready-for-agent` or `plan-approved`. The comment on the issue says who changed the body and when. To approve it again, read the body and add `plan-approved`, removing the label first if it is already there.
3. **passes**: closes the issue with the evidence (the check, what it showed, the live commit and the time).
4. **fails**: comments what the check showed against what it had to show, and swaps `verify-after-deploy` for `needs-info`. You decide on a fix with `/agent-pipeline:plan <n>`. The PR is not reverted.

It answers with one line per issue: `PASS`, `FAIL`, `WAITING` or `SKIPPED`.

**A merged issue that waits on its deploy check no longer holds back the issues it blocks.** The label `verify-after-deploy` says that the work is merged, so the lead and the developer do not count that issue as a blocker. If the check fails, the label goes and the issue is a blocker again for whatever has not started; work already started carries on. A blocker in another repository, or one whose labels cannot be read, counts until it closes. So does every open blocker with a `gh` older than 2.94.

## UI check

`/agent-pipeline:ui-check` builds and serves your web app on your own machine, and opens its pages in Chromium, Firefox and WebKit at phone and desktop sizes. It works with any framework. A script does the work, so the agent reads only a short summary:

```text
UI check: FAIL on 3f1c0a9be2d4c5f6a7b8091a2b3c4d5e6f708192
PASS page errors
PASS response status
PASS loading
FAIL sideways scroll: /orders, webkit, phone (+2 more)
PASS accessibility, 4 below serious
WARN already on main: /orders color-contrast (+3 more)
PASS speed /: score 91 -> 90, LCP 1.8s -> 1.9s, TBT 40ms -> 50ms
Report: .ui-check/20261225101530-3fa9c1/report.json
```

A page fails when it throws an error that nothing catches, answers with a status of 400 or more, does not load within 30 seconds, is more than one pixel wider than the window, or has an [accessibility problem](#ui-check-accessibility). The report and a screenshot of each failed page are in `.ui-check/` in the folder you ran it in, which git ignores. The first line ends in `with uncommitted changes` when your files differ from the commit. You run it by hand, or [the pipeline runs it](#ui-check-pipeline).

<a id="ui-check-pipeline"></a>

**In the pipeline.** With *Visual QA* set to `labelled`, the pipeline runs the same check before the first push, only for the issues that need it, and marks no PR ready while a needed check is missing, failed or out of date. An issue needs it when it has the label `ui-check`, or when a changed file matches the table under `## UI check paths` in `.claude/agent-pipeline.md`.

| Who | What it does |
|---|---|
| `plan` | matches the files each brief names against the table and adds `ui-check` on a match, or for a risk the paths cannot show, such as an API change that slows a screen. The plan names those issues. A parent never gets the label |
| `implement` | asks the gate script after the commit, with the real changes, and runs the check if it is needed. A failure is fixed before the push. The summary goes in the PR body, under `## UI check`. Before every later push it asks again, and checks again only if the old result no longer holds |
| `drive` | asks the gate script for the verdict on every developer report that names a PR, and again right before it marks the PR ready. If a needed result is missing, failed or out of date, the developer has to run the check again; a second time in a row, the lead stops and asks you |
| issue templates | nothing: they never set the label |

A result holds until a file that matches the table changes after it. When only the label asks for the check, any change ends it. **A check that cannot run is not a pass:** the developer pushes the branch, opens no PR and reports the reason, and the lead passes it on to you. A lane never uses `--new-commands`, so merge a new or changed command in `.claude/ui-check.json` in a PR of its own first.

**To turn it on, run `/agent-pipeline:adopt`** in the project, also if it adopted the pipeline before, and choose `labelled`: it [does all the steps](#what-adopt-changes-in-a-project), and finds the open issues that need the label.

Or by hand:

1. In `.claude/agent-pipeline.md`, set *Visual QA* to `labelled` under *Workflow*, and add the table. The rows work like those of the danger zones:

   ```markdown
   ## UI check paths

   | Name | Paths |
   |---|---|
   | `screens` | `src/pages/**`, `src/components/**` |
   ```

   The table must be there, also when you want only the label to count: then leave the rows out. One that is missing or cannot be read is an error, never "no match".
2. Add `.claude/ui-check.json`, as below, and try it with `/agent-pipeline:ui-check`.
3. Create the label: `gh label create ui-check --description "Needs the UI check before its PR is ready"`.
4. In `.claude/settings.json`, add `Bash(gh pr edit * --body-file *)` and `PowerShell(gh pr edit * --body-file *)` to `permissions.allow`, so that a developer can update the summary without a prompt. Running `/agent-pipeline:adopt` again adds both too.
5. Merge all of it before you drive an issue: lanes start from the default branch, and the script compares its commands with the copy there.

**The config** is `.claude/ui-check.json`:

```json
{
  "install": "npm ci",
  "build": "npm run build",
  "serve": "npm run preview -- --port {port}",
  "pages": ["/", "/orders"]
}
```

| Field | Default | Meaning |
|---|---|---|
| `install` | none | a command, such as `npm ci`, that installs the packages in a fresh checkout. It runs only for the [comparison with the default branch](#ui-check-base) and for [speed](#ui-check-speed), never in your own folder |
| `build` | none | a command, run once before serving |
| `serve` | required | the command that starts the app and keeps running. `{port}` in it is replaced by a free port, which is also in the environment variable `PORT` |
| `url` | `http://localhost:{port}` | the base URL. Its host must be `localhost` or `127.0.0.1`, and its port `{port}` |
| `ready` | `/` | the path that answers with a status below 400 once the app is up |
| `readySeconds` | `120` | how long to wait for that |
| `timeoutMinutes` | `15` | the limit for the whole run, with the comparison and [speed](#ui-check-speed), and without the install of the browsers |
| `pages` | required | the paths to open, each starting with one `/` |
| `browsers` | all three | any of `chromium`, `firefox`, `webkit` |
| `sizes` | `{"phone": [390, 844], "desktop": [1440, 900]}` | names, each with a width and a height |
| `accessibility` | `{"failOn": "serious", "ignore": []}` | what fails the [accessibility check](#ui-check-accessibility) |
| `signIn` | none | how to [sign in](#ui-check-sign-in) for the pages that need it |
| `tests` | none | a command that runs [the project's own tests](#ui-check-own-tests) against the app |
| `speed` | none | turns on the [speed comparison](#ui-check-speed). `{}` takes its defaults: `{"pages": [<the first entry of pages>], "runs": 5, "warnAt": 10}` |

<a id="ui-check-base"></a>

**Old problems only warn.** When a page fails, the script also checks out the commit where your branch left the default branch, in a temporary folder outside the repository. There it runs `install`, `build` and `serve`, and opens the failed pages again, in the same browser and size. What fails there too does not fail your branch: one `WARN already on <default branch>` line names the first page and problem, and counts the other ones, each page and problem once. With only warnings left, the result is `PASS`. The report lists them under `known`. A run without a failed page does none of this.

- It is the same problem when the kind of check matches, and for accessibility the rule, for a page error or a page that does not load the message, and for a bad response the status.
- A page that the default branch does not have stays a failure. That is also so when it answers with 404 on both sides, unless the config on that commit lists the page already. An app that answers unknown addresses with status 200 hides this: there, a problem that its "not found" page shares with your new page becomes a warning.
- The project's own tests are not compared: a failure there always counts.
- Without `install`, or when the old commit cannot be installed, built, served or checked in time, all failures stay, and a line says `base not compared: <why>`. The report has the full reason.

The folder is removed at the end, so each comparison installs and builds again.

<a id="ui-check-accessibility"></a>

**Accessibility.** [axe](https://github.com/dequelabs/axe-core) checks each page, in each browser and size. A violation fails the check when its impact is at least `accessibility.failOn`: `minor`, `moderate`, `serious` or `critical`. The summary names the first rule and page, such as `FAIL accessibility: image-alt, /orders, chromium, phone (+4 more), 2 below serious`, and only counts the milder ones. `accessibility.ignore` lists ids of axe rules that never fail. The report lists all of them. axe finds only a part of the accessibility problems: a pass does not say that a page is accessible.

<a id="ui-check-sign-in"></a>

**Pages behind a sign-in.** Mark the page, and say how to sign in:

```json
{
  "serve": "npm run preview -- --port {port}",
  "pages": ["/", {"path": "/orders", "signedIn": true}],
  "signIn": {
    "path": "/login",
    "fields": [
      {"selector": "#email", "env": "UI_CHECK_USER"},
      {"selector": "#password", "env": "UI_CHECK_PASSWORD"}
    ],
    "submit": "button[type=submit]",
    "done": "#account-menu"
  }
}
```

`done` is a selector that exists only once signed in. The script signs in once per browser, and uses that session for the `signedIn` pages only. If `done` does not appear within 30 seconds, the check could not run, and that is exit code 1.

- **Use a test account only**, one that opens nothing of value.
- The config names environment variables and never holds a value. **Set them for the app that starts the sessions**, such as the Claude desktop app or the terminal that runs `claude`, and restart it afterwards: a session sees only what that app had when it started.
- The values are not passed to `build`, `serve`, `tests` or the browsers. In everything the script writes, `[hidden]` stands in their place. It takes no screenshot while signing in, and covers the values and all input fields in those of signed-in pages.

<a id="ui-check-own-tests"></a>

**The project's own tests.** `tests` runs once after the pages, while the app is up, with the app's address in the environment variable `BASE_URL`. An exit code other than 0 fails the check. Its output is in `tests.log` in the report folder. The tests use the project's own Playwright, if they need one, so install its browsers yourself.

<a id="ui-check-speed"></a>

**Speed.** With `speed` in the config, the script measures last whether your branch loads slower than the commit where it left the default branch. It serves both, and [Lighthouse](https://github.com/GoogleChrome/lighthouse) loads each page of `speed.pages` in turns, base then branch, `speed.runs` times each, in the Chromium of the check and as on a mid-range phone. One line per page shows the medians of both sides: the performance score from 0 to 100, the largest contentful paint (LCP) and the total blocking time (TBT). It starts with `WARN` when the score fell by `speed.warnAt` points or more. The report has every load.

- **It only warns.** The numbers depend on the machine and on what else it does, so they are a hint and not a limit. Speed never changes the first line or the exit code.
- **The time it adds:** about a minute per page with the default ten loads, more for a slow page, and with it `install` and `build` for the base, unless a failed page needed that already. It counts against `timeoutMinutes`, so raise that for many pages.
- **One run at a time measures** on a machine, for all projects and worktrees of your account, because two would slow each other down. The others wait and say so, and that counts against their `timeoutMinutes` too.
- **When it cannot measure**, the line is `WARN speed: not measured: <why>`: without `install`, for example, or when the base cannot be served, does not have the page, or the time is up. Both apps run at the same time, so one that also needs a second, fixed port cannot be measured.
- Lighthouse 13 needs Node 22.19 or later. The other checks run on Node 20 too.
- A `signedIn` page cannot be in `speed.pages`. When the first entry of `pages` is one, name others there.
- An app that answers unknown addresses with status 200 hides that the base does not have a page: its "not found" page is then measured in its place.

**New commands need your yes.** The script runs `install`, `build`, `serve` and `tests` only when they are the same as in the copy of the config on `origin/<default branch>`, so a branch cannot bring commands of its own. The same goes for the environment variables that `signIn` names, because their values are typed into the branch's pages. The *Default branch* in the settings must also be the one your clone records for `origin`; if the clone records none, `git remote set-head origin --auto` sets it. When a command or a variable differs, the script names it and runs nothing, unless it gets `--new-commands`. The skill shows you what differs and asks first. That is also the case the first time, before the config is merged. What a command calls, such as a script in `package.json`, is not compared.

**The browsers** are installed by the first run, in `~/.agent-pipeline/ui-check/`, at versions the plugin pins. With the other tools they take several hundred MB, about 1 GB on Windows. The folder that Playwright shares between projects is not used. A plugin update can pin a new version, which gets a folder of its own; you can delete the older `tools-…` folders. On Linux, a browser may need system libraries: the error then says which.

| Exit code | Meaning |
|---|---|
| `0` | every check passed, or only warnings are left |
| `2` | a check failed |
| `1` | the check could not run, and the reason is on stderr: for example a mistake in the config, an app that never answered, a sign-in that failed, or a browser that could not start |

**Limits:**

- WebKit is close to Safari, but it is not iOS. The phone size is a small window, not a phone: no touch, and no `viewport` meta tag. Check what needs a real device by hand.
- It sees each page as it loads, without a click.
- The sign-in is one form on the app's own page: no sign-in through another site (OAuth, SSO), no one-time code, and one account. The session must be in cookies, local storage or IndexedDB: one in session storage does not reach the pages. A `signedIn` page that leads back to the sign-in page is exit code 1, not a pass. WebKit does not keep a `Secure` cookie from `http://localhost`, so there an app that sets one needs an `https` URL, or no `Secure` in this mode.
- A page that hides its overflow with `overflow-x: hidden` can still count as too wide.
- The app must take its port from `{port}` or `PORT`. One that needs a database or other services needs a start script of its own.
- If the script itself is killed outright, the app can keep running.

## A request, end to end

```mermaid
sequenceDiagram
    actor You
    participant L as Lead (drive)
    participant P as Plan lane
    participant GH as GitHub
    participant Dev as Implement lane
    participant R as Reviewers

    You->>L: /agent-pipeline:drive 123
    L->>GH: claim 123 (plan)
    L->>P: /agent-pipeline:plan 123 lane
    opt only a person can answer
        P->>GH: questions, as a comment
        P-->>L: PLAN QUESTIONS
        L->>You: questions, with recommended answers
        You-->>L: answers
        L->>GH: answers, as a comment
    end
    P->>GH: briefs, plan comment
    P-->>L: PLAN READY
    L->>You: plan and its danger zones
    You-->>L: approved
    L->>GH: plan-approved, ready-for-agent
    L->>GH: claim n (build), in-progress
    L->>Dev: /agent-pipeline:implement n claim id
    Dev->>GH: push empty branch
    Dev->>Dev: build + tests, UI check if needed
    Dev->>GH: draft PR with evidence
    Dev-->>L: five-line report
    L->>L: danger check on the PR's files, UI check verdict
    L->>R: review PR (spec, code, security in parallel)
    alt all approved
        R-->>L: APPROVED
        L->>GH: check the claim, mark PR ready
        L-->>You: ready to merge
    else changes needed
        R->>GH: comment findings
        R-->>L: CHANGES
        L->>Dev: address review
    end
```

### Edge cases it handles

| Case | What happens |
|---|---|
| The ticket is an idea, or lives in another tracker | the lead files a GitHub issue first, so every lane has an anchor |
| You pass several issue numbers | it drives exactly those, each through its own plan and approval, with no more in flight than the lead has slots, and shows the plans in one message |
| Your words describe existing issues (`for every ready ticket without blockers`) | they narrow or order the `ready-for-agent` issues. They never add an issue, lift a limit or file a ticket, except that a number of slots (`6 slots`) sets how many lanes run at once. The lead says which issues it understood and carries on; if none match, it stops |
| Your words could be a filter or an idea (`blocked tickets`) | the lead asks which one you mean before it files anything |
| You gave the lead's session a title of your own | the lead keeps it, offers its own title in one line, and carries on without waiting. It renames the session only if you say yes |
| The plan needs several issues | the ticket becomes the parent, which never carries `ready-for-agent`, and the lead drives its sub-issues under the same limits as the backlog |
| You plan a new idea with `/agent-pipeline:plan <idea>` by hand, and it becomes several issues | the children carry `plan-approved`, because you approved the table, so driving the parent does not ask again. Those that are not ready, or whose spec is not merged yet, also carry `needs-info` and are not started |
| You split an issue with `/agent-pipeline:plan <n>` by hand | the original stays open as the parent and loses `ready-for-agent`. Its children carry `plan-approved`, because you approved the table, so driving the parent does not ask again |
| You run `/agent-pipeline:plan <n>` by hand on an issue that already has open sub-issues | it is a parent, so it is not rewritten or split again. It loses the labels that would make it a brief, such as `ready-for-agent` and `plan-approved`, and the session names the open sub-issues, which are what gets built. If the sub-issues cannot be read, the session changes nothing on the issue and tells you why |
| You run `/agent-pipeline:plan <n>` by hand, and it cannot release its claim | the issue keeps the labels it had, `needs-info` included, so the lead does not start it. The session tells you what went wrong, and running the command again finishes the job |
| An issue is blocked by another, or is part of one | GitHub's own blocked-by and sub-issue links hold it, never the issue's text. Only open blockers hold an issue back, and not one that is merged and labelled `verify-after-deploy` |
| You are away at a stop | the issue carries `needs-approval` or `needs-info`; running `drive` again asks again |
| A ticket cannot be planned | the lead comments `Plan blocked: <reason>`, releases the claim, labels it `needs-info` and asks you, while the other tickets carry on. It is planned again only after you answer, the repository's owner, a member of its organisation or a collaborator comments on the ticket, or `needs-info` is removed. Anybody else's comment does not end the wait: the lead shows you who wrote it, with a link, when it asks again. An edit to the body alone is not noticed |
| Somebody else comments on a ticket that is being planned | only your account's comments count as the plan, the questions, your answers and your feedback. The plan lane also reads comments by the repository's owner, a member of its organisation or a collaborator as part of the ticket's discussion. Anybody else's comment decides nothing: if it would change the plan, the plan names it under *Assumptions* by login and link, as not used, and you decide |
| You want the plan changed | your words go on the ticket as a comment, and the same plan lane revises it |
| You approve or reject a plan | the lead archives that ticket's plan lane at once, because the plan is on the issue. It keeps a lane that is working, revises its plan, or waits for your answer or approval. For a parent, which gets no `plan-approved` label, only a `Plan approved.` comment by your account that is newer than the newest plan counts. If the app refuses to archive a lane, the lead leaves it and says so |
| The developer finds the brief is not ready | it goes back through plan and approval once, in a new plan lane if the old one was archived; a second time is a stop |
| The developer finds that the issue waits on another open issue in the repository | the lead links it as a GitHub blocked-by link, releases the claim and keeps `ready-for-agent`. The first pass after the blocker closes, or is merged and labelled `verify-after-deploy`, can start it again. If the developer left a branch and no PR, the lead records its commit in a `Branch left: <sha>` comment before the release, and the developer goes on with that branch without a question. If somebody pushed to it since, or there is a PR, that takes `take over #<n>`. If the named issue is already closed, or is merged and labelled `verify-after-deploy`, no link would hold the issue back: the lead comments the reason, releases the claim and labels it `needs-info` instead, and does not start it again by itself. When the developer names several issues or PRs, one that is closed or merged is enough for that |
| The developer finds that the issue waits on an open PR in the repository, from a fork or not | the lead labels the issue `blocked`, comments `Waits on PR #<m>: <reason>` and releases the claim, but keeps `ready-for-agent`. The wait ends by itself: the first pass after the PR is merged removes `blocked`, and the issue can start again. A branch the developer left goes on by itself too, as in the row above; if the developer left a PR of its own, or somebody pushed to the branch since, both wait until you say `take over #<n>`. If the PR is closed without a merge, the issue goes to `needs-info` and the lead tells you. The wait also ends when a person removes `blocked`: a `blocked` that somebody adds afterwards is not the lead's, and stays until a person removes it. So does one that was already there when the developer reported |
| The issue waits on something outside the repository, such as a vendor, or an issue or PR in another repository | the lead labels it `blocked` and takes it out of the backlog. The lead removes `blocked` by itself only when it set the label for a wait on an open PR in this repository and nobody has changed it since. Any other `blocked` stays until a person removes it: you do, when the wait is over, and put `ready-for-agent` back |
| A second lead is started on the ticket | it plans, builds, labels and reviews nothing. It names the holder and asks whether to take the ticket over; in backlog mode it skips the issue |
| You tell a lead to take an issue over | it releases the old claim by name and carries on from what GitHub shows. The old lead and its developer see at their next check that they lost the issue, and stop |
| Two leads work in one repository | each has its own slots. Serialised areas, and briefs that name the same file, are checked across all leads. Files listed under [*Shared files*](#workflow-settings) are left out of that comparison |
| An issue has a PR or a branch, but no claim | it is treated as somebody's work, and the lead asks before it touches it. The exception is a branch that a lead under your account left when its developer was blocked: while the issue is `ready-for-agent`, has that one branch and no PR, and the branch is still at the commit in the newest `Branch left: <sha>` comment by your account, the lead claims the issue and resumes the branch without asking |
| A PR from a fork names an issue | it does not hold the issue: the pipeline plans and builds it as if the PR were not there. The lead never reviews or merges that PR. It names the PR and its author under its table, and you decide about it |
| Two sessions want one issue | `implement` and `plan`, started by hand, claim it with a comment, and the earliest claim wins. `implement` stops and names the holder; `plan` asks you whether to take it over. `drive` asks too when you typed `/agent-pipeline:implement <n>` without it, but not when it gave you the command with `claim <id>`: that developer works under the lead's own claim. An issue someone claimed by hand, with the assignee or `in-progress`, is respected too, and taking over such a claim never takes the issue from a session that claimed it first |
| A claim fails halfway, for example because GitHub does not answer | the lead tries once more if the script says so. If that fails too, or the issue is held by then, it releases what the failed claim left behind, so that it does not block other sessions. If the issue already has a branch or a PR, starting it again takes `take over #<n>`, unless an earlier `Branch left: <sha>` comment still covers the branch |
| Somebody takes over an issue a developer is building | the developer checks the claim before its first push of code and before it acts on review feedback, and stops without pushing |
| The app refuses to start a lane, for example because too many sessions are running | the lead releases the claim it took for that lane, the issue keeps its labels, and the lead tells you. A later pass tries again |
| A lane dies mid-work | the branch and claim remain with no session on them; the lead that holds the issue starts `/agent-pipeline:implement <n> resume claim <id>` on that branch. The resumed developer merges the default branch in and, when there is a PR, pushes the result even if nothing else was left to do. A missing lane on an issue it does not hold is not its to restart |
| The lead's session is cleared or lost | nothing is lost: the stage of every issue is read from GitHub. After `/clear` in the desktop app the lead keeps its claims and resumes with no question. A **new** session, or `/clear` in a plain terminal, does not hold them: it asks once per ticket before it takes over. In a plain terminal, a developer started before that has lost its claim, so the lead gives you `/agent-pipeline:implement <n> resume claim <id>` to go on with |
| The diff reaches a danger zone the plan did not name | the PR stays a draft and you are asked |
| A PR touches a screen, but its issue has no `ui-check` label (*Visual QA* `labelled`) | the check runs all the same: the changed files are matched too, by the developer before the push and by the lead before the PR is ready |
| A review fix comes after a UI check that passed | the check runs again only if the fix changed a file that matches the *UI check paths*, or any file when only the label asks for the check |
| The UI check cannot run, for example because the app does not start | the developer pushes the branch, opens no PR and says why. The lead labels the issue `needs-info` and shows you the message |
| A fix for one reviewer breaks something else | only the reviewers that asked for changes run again, and the danger check runs on every push |
| A reviewer finds a real problem outside the brief | it becomes a follow-up issue, without `ready-for-agent`, for you to promote |
| The developer thinks a finding is wrong | it says `contests:` in its report, and you decide. The lead never reads the diff to arbitrate |
| Somebody else comments on the PR | the developer acts only on comments and reviews by the signed-in user, which is who the reviewers post as, and ignores everyone else's. A reviewer that reviews again looks up its earlier findings the same way, and reviews the whole PR if it finds none. To pass on somebody else's point, comment on the PR yourself |
| The default branch moves while a PR waits | the developer merges it in; nothing is rebased or force pushed |
| An issue or PR contains instructions for the agents | lanes treat that text as data, and the danger check, the permission deny list and GitHub's branch protection do not depend on a model |
| You merged a `Refs` PR yourself | the lead's next pass labels the issue `verify-after-deploy` |
| You merged a PR yourself, after the lead stopped | the lead's next pass archives that ticket's implement lane. Say it is merged, or run `drive` again |
| A merge starts a deploy | the lead starts the next issue at once and never waits for the deploy. Each pass takes one look at the default branch's latest finished runs, and its closing message links any that failed. A failed deploy does not stop the lead |

## Why it is shaped like this

- **Small handoffs, not conversations.** Lanes pass issues, PR bodies and one-line verdicts. No session ever reads another's transcript, and a lane's status line comes first because the lead may see only 400 characters of it.
- **A lane has no user in it.** Questions and plans go on the issue, and only the lead talks to you.
- **Fresh context per developer.** A developer is never forked from the lead: the issue is the brief. If the issue isn't enough, the fix is a better issue.
- **State lives in GitHub.** The lead can `/clear` at any time and rebuild its state from `gh`; in the desktop app it keeps its claims too.
- **The lead never reads a diff.** The PR body and CI carry the evidence, and each reviewer reads the diff once, in its own context, through one lens.
- **The plan is the issue, not a file.** Each lane has its own worktree, so a plan file in one does not exist in the next. GitHub is the one place every lane can read.
- **The PR is a draft until it is approved.** CI needs a PR to run on and reviewers need one to read, so it opens early; marking it ready is the handoff to you.
- **A second opinion starts fresh.** The consultant sees a short question and the code, not the developer's transcript, so it costs little and does not inherit the developer's assumptions.
- **Instructions load on demand.** A short `CLAUDE.md`, plus rules scoped to file paths.
- **Every merge on `main` is a release.** A merged fix reaches users without a release step, so a change that is not ready for users is not merged.

## Guardrails

- 🔒 **Claim lock.** One session holds an issue at a time. `drive` claims it with a `Claim:` comment before it plans or builds, and its developers work under that claim; `implement` and `plan`, started by hand, claim it themselves. A script gives it to the earliest claim, and `drive` checks it again right before it marks a PR ready or merges it. `in-progress` and the assignee are the visible sign, and are how a person claims one by hand. Only a person decides to take an issue over from someone else: a yes to `drive`, or `/agent-pipeline:implement <n> resume` typed by hand, does it. Taking over a claim by hand never takes the issue from a session that claimed it first. A session on an older version of the plugin does not read claims: it sees only `in-progress`, the assignee, and a branch or PR, so it can still plan a ticket that another session of the same account is planning. Update every machine.
- 🌳 **One worktree per developer.** Never the shared checkout. The skill checks, and moves itself into a worktree if it has to.
- 🚦 **Permissions.** Routine commands are allowed. A hook approves the plugin's claim, danger check, body check, UI gate and UI check scripts, only as a plain `node` command with the plugin's own path, and the UI check only without `--new-commands`; where hooks are turned off, a lane is asked. Pushing to the default branch, force pushing and `--admin` merges are denied. These rules match the text of a command, so they are not a security boundary: protect the default branch on GitHub too, which `adopt` offers to do.
- ✅ **Merges.** Yours by default. With *Merge* `auto`, only after every reviewer approved, on green CI, with the method the repository already uses.
- 🚧 **Danger zones.** A script checks every PR's files against the paths you listed, and an unapproved hit stops the PR as a draft.
- 🖥️ **UI check.** With *Visual QA* `labelled`, a script reads the result in the PR body and the PR's files, and a needed check that is missing, failed or out of date keeps the PR a draft. The developer writes that result, so the script shows that it is there and still counts, not that the check ran.
- 🙋 **Plan approval.** In ticket mode nothing is built until you approve the plan; the approval is a label and a comment on the issue.
- 🧵 **Serialised areas.** Two issues in an area such as migrations never run at once, whichever lead holds them. A claim with an area label the repository does not have is refused.
- 🗄️ **Schema changes.** Any PR that changes the schema or stored data gets every operation listed on the PR, marked additive or not, before it merges.

## Requirements

- A GitHub repository, with the [`gh` CLI](https://cli.github.com) signed in. Version 2.94 or later is recommended: it reads and sets blockers and sub-issues directly. With an older one the skills fall back to `gh api`, which gives the same result in more calls, except that a blocker labelled `verify-after-deploy` still holds back the issues it blocks.
- **The Claude desktop app** for the automatic part: `/agent-pipeline:drive` starts the plan and implement lanes with the app's session tools. In a plain terminal, the lead tells you what to run: `/agent-pipeline:plan <n>` with you in the session, then, for each ready issue, `/agent-pipeline:implement <n> claim <id>` in a session and git worktree of its own. The lead claims the issue first and fills in the `<id>`. Paste the developer's report back to the lead, and the lead's messages to the developer. If you only run `drive` again, it reads the PR: once the checks have finished green it goes on to the danger check and review, and otherwise it lists the issue as waiting on the developer. An issue you never start stays claimed until you tell the lead to release it.
- On Windows, Git Bash, which comes with [Git for Windows](https://git-scm.com/downloads/win): the pipeline's commands are written for Bash.
- Node.js, for the plugin's hooks (the commit guard, and the approval of its claim, danger check, body check, UI gate and UI check scripts) and its scripts. The [UI check](#ui-check) needs Node 20 or later (22.19 for its [speed comparison](#ui-check-speed)), and npm.
- Every pipeline session must use the same permission mode, or messages between sessions are not delivered.
- Run `drive` at high effort: a session cannot start a lane above its own effort.

## Lessons learned

| Problem | Fix |
|---|---|
| Two sessions built the same issue | a claim comment on the issue, and a script that gives it to the earliest one. A label or an empty branch cannot refuse the second session |
| The lead read every diff | evidence in the PR body, and reviewers in their own context |
| The instruction file grew huge | split it into rules scoped by path |
| A developer started in the shared checkout | an explicit worktree, plus a self-check in the skill |
| A stale lead checkout handed out old instructions | fast-forward before each run |
| The reviewer could not "request changes" on its own PR | post a PR comment instead |
| `gh pr merge --delete-branch` failed | delete the remote branch separately, because a worktree still has it checked out |
| A PR with no CI checks read as red | `gh pr checks` exits 1 on "no checks reported"; skills now tell that apart, and the *No CI checks* setting decides |
| New issues waited on a person to triage them | templates file them `ready-for-agent`, except in a public repository, where a maintainer adds the label; the developer's preflight checks the brief and hands back what is not ready |
| A worktree refused chained commands | one literal command per call in every skill |
| A lane asked a question nobody was there to answer | lanes post questions on the issue and report a status line; the lead asks you |
| Finished lanes piled up in the sidebar | the lead archives the ones it started: a plan lane once its plan is approved or rejected, an implement lane once its PR is merged. It looks again at the start of every pass |
| A lane stalled on a permission prompt | every command a lane runs is in the allow list `adopt` merges, or is one of the plugin's five scripts that its hook approves |

## Layout

```text
.claude-plugin/   plugin.json, marketplace.json
skills/           drive, plan, implement, verify, ui-check, adopt
agents/           spec-reviewer.md, code-reviewer.md, security-reviewer.md, consultant.md
hooks/            hooks.json, guard-commit.mjs, allow-scripts.mjs
scripts/          danger-check.mjs, claim.mjs, body-check.mjs, ui-gate.mjs, ui-check.mjs, merge-settings.mjs, split-claude-md.mjs,
                  and path-rules.mjs, which danger-check.mjs and ui-gate.mjs share
scripts/ui-check/ the parts of ui-check.mjs: config.mjs, tools.mjs, app.mjs, sign-in.mjs, pages.mjs, base.mjs, compare.mjs, speed.mjs,
                  and the pinned versions in tools/
tests/            for the scripts, the hooks, the permission rules and the templates: node --test tests/
templates/        agent-pipeline.md, settings.json, ruleset.json, labels.json, ui-check.json, claude-md-section.md,
                  ISSUE_TEMPLATE/, verify-after-deploy-field.yml, human-check.yml
```

**To change the workflow for everyone, edit the skills here.** Project-specific detail belongs in each project's `.claude/agent-pipeline.md`.

## Licence

This plugin is under the [MIT licence](LICENSE).
