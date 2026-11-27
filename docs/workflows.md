# Workflows

Workflows run ordered steps on issues. [Reference](reference.md#workflows) lists their fields.

## Steps

Define `workflows/<name>.md`:

```yaml
on: issue_comment
branch: agentgraph/{issue}
steps:
  implement:
    agent: implementor
    checks: [tests]
  review:
    agent: reviewer
    back: implement
    until: the change meets the issue and tests cover it
  merge: { wait: human, back: implement }
```

`steps` run in order: `agent`, `run` or `wait: human`. Without `steps`, the body prompts one agent step. See [skill defaults](reference.md#steps).

### Gates

A `run` step passes on exit 0. Fenced proposals need [`returns` grants](proposals.md#kinds). An ungranted kind fails the try without applying proposals.

Conditional `run` proposals start children; parents wait, then repeat the step. See [trace access](checks.md#reading-traces). <!-- code: src/workflow.ts#getStepReturns --> <!-- code: src/run/attempt.ts#runAttempt src/workflow.ts#compileWorkflow -->

## What starts a run

- `issue_comment`: a trusted comment contains `/agent` or `@agent` outside quotes and code.
- `issues.label`: a trusted person adds the configured label to an open issue.
- `issues.column`: an open issue enters the configured Status column.

Runs also start through human or [agent dispatch](#dispatch), [retros](#retros) and [conflict handling](#when-the-base-or-the-graph-moves). `pull_request` and `branches` start nothing.

`/agent` selects the first comment workflow. Unmarked comments supply context unless a workflow [hears them](#what-a-live-run-hears); pull request comments belong to their issue. Taken comments retain eyes reactions.

A label starts its workflow once per issue; restart starts it again. An edited comment can answer a waiting run but never starts or restarts one. One work run holds the issue. Removing its trigger label stops it. <!-- code: src/plugins/defaults.ts#defaults --> <!-- code: src/run/instruction.ts#runInstruction --> <!-- code: src/workflow.ts#WorkflowFrontmatter --> <!-- code: src/run/sync.ts#syncIssue -->

### Commands

Every way to steer a run is a verb call: `start`, `answer`, `stop`, `cancel`, `restart` and `resume`, each with its own input. A tracker comment, the [CLI](cli.md#verbs), a router `tell` and a removed trigger label all reach the same verb table. <!-- code: src/verbs.ts#verbTable src/run/instruction.ts#runVerb -->

The shipped `comments` [plugin](plugins.md#comment-syntax) reads comments as calls. `/agent <text>` answers; colons join a workflow, a verb and a step:

| Comment                             | Call                            |
| ----------------------------------- | ------------------------------- |
| `/agent:stop [why]`                 | `stop`                          |
| `/agent:cancel`                     | `cancel`                        |
| `/agent:restart[:<step>]`           | `restart`                       |
| `/agent:<workflow> [text]`          | `answer`, or start the workflow |
| `/agent:<workflow>:<verb>[:<step>]` | The verb on that workflow's run |

[`commands`](reference.md#settingsyaml) gates trusted users for each verb and comment workflow, whatever the source. Unknown, disabled or unauthorized calls do nothing, with reasons. <!-- code: src/verbs.ts#pickVerbTarget src/workflow.ts#CommandSettings -->

Calls prefer work over routers. Restart retains answers and branch, except closed unmerged pull requests get suffixed branches. Verb names are reserved workflow names. <!-- code: src/verbs.ts#pickVerbTarget src/folder.ts#compile --> <!-- code: src/run/pull/closed.ts#readOwnBranch src/run/pull/branch.ts#readEarlierBranch src/run/attempt.ts#pickTryOutcome --> <!-- code: src/run/sync.ts#syncIssue -->

An answer-only request needs no code change. Otherwise, a first session granted `push` fails if it changes nothing. <!-- code: src/context.ts#formatRequest src/run/attempt.ts#pickTryOutcome --> <!-- code: src/verbs.ts#getEventOutcome -->

### What a live run hears

A workflow's `on` map can say what a trusted event does to its live runs:

```yaml
on: { issues: { label: agent:ready }, comment: answer, changes_requested: answer }
```

Keys are `comment`, `approved`, `changes_requested` and `merged`. Values are `answer`, `back`, `pass`, `stop` and `none`. Absent keys keep the usual outcome that the claiming plugin gives: with `comments` listed, a marked comment answers; with a tracker listed, approval or merge passes at a human wait and requested changes go back. `pass` and `back` apply only at a human wait; elsewhere the usual outcome stays. Commands, closing, the trigger label and limit labels work the same with any map. Bot and engine comments never reach a run. <!-- code: src/verbs.ts#pickEventMove src/verbs.ts#getEventOutcome src/plugins/defaults.ts#reviewTriggers src/plugins/comments.ts#comments -->

With `comment: answer`, any trusted comment on the issue or its pull request wakes the run, without `/agent`. The prompt says the comment may be meant for someone else; the agent then proposes nothing. With a router, the comment starts the router instead. An answered review carries its body and line comments. Per issue, per person or by a classifier, [event hooks](plugins.md#event-hooks) decide in code. <!-- code: src/verbs.ts#unmarkedNote src/run/events.ts#pickEventOutcome src/run/sync.ts#syncIssue src/run/aside.ts#runAside -->

## Project boards

Column triggers are read on each sync. `project` selects a board; otherwise only the repository owner's boards count. Either `label` or `column` can trigger work; the column also adds the configured label. Leaving the column does not stop work. <!-- code: src/plugins/github.ts#githubTracker src/run/sync.ts#syncIssue --> <!-- code: src/plugins/defaults.ts#defaults --> <!-- code: src/run/sync.ts#syncIssue -->

Missing access is reported; other triggers work. See [credentials](github.md#project-boards) and [board writes](plugins.md#run-hooks). <!-- code: src/plugins/github.ts#readProjectToken --> <!-- code: src/plugins/board.ts#board src/plugins/github.ts#githubTracker -->

## Trust and scope

[Instance trust](local.md#named-instances-and-settings) covers owners, members and collaborators, or the logins a `trust` list names; every actor also needs write access. On GitHub the engine keeps each write-access answer for 10 minutes, so a revoked writer stays trusted up to that long. Graphs reject `trust`. Text from anyone not trusted is withheld; invalid graphs trust nobody. <!-- code: src/plugins/github.ts#githubTracker src/harnesses.ts#getSettings src/services.ts#readSettings src/settings.ts#InstanceFile src/folder.ts#GraphSettings -->

Bots start nothing except engine-filed `XL` parts restarting triage. `milestone` scopes new runs. See [label restrictions](proposals.md#kinds). <!-- code: src/run/check.ts#runStepChecks src/run/events.ts#isInScope -->

## Dispatch

Human [`start --issue`](cli.md#verbs) needs an open, in-scope issue without live runs. Text becomes the request, recorded as a [`call`](runs.md#the-trace). A `start` call may carry `files`, plain relative paths up to 1 MiB in total; sessions read them under `/input/files`. Agents granted `run` need `on: dispatch`. <!-- code: src/run/instruction.ts#runVerb src/run/instruction.ts#startVerbRun src/context.ts#formatRequest -->

Optional `step` selects the starting step. Each try allows one `run` proposal. The parent waits until the child asks, awaits review, finishes or stops, then receives its outcome as an answer. <!-- code: src/run/start.ts#findUndispatchable src/run/start.ts#startProposedRun src/run/start.ts#formatSettled -->

### Routing

An `issue_comment` workflow whose agent has `tell` acts as a router beside work runs. When a router exists, only comment workflows hear `/agent` directly; others receive forwarded text. <!-- code: src/run/events.ts#pickEventOutcome -->

`tell` delivers maintainer feedback, answers or commands. Work precedes retros; missing recipients fail. The recipient records it as an [`event`](runs.md#the-trace) from the run. <!-- code: src/run/start.ts#findRecipient src/run/attempt.ts#runAttempt src/run/sync.ts#syncIssue -->

## The session

Prompts combine agent instructions, skills, workflow text, issue and pull request context, feedback, checks and grants. Fresh steps with `back` also receive the branch diff. <!-- code: src/context.ts#context -->

Each session gets its own `/input` and `/output`. `/input/issue.md` holds the issue and `/input/news.md` updates every minute. Resumes receive feedback, changed context and its path. <!-- code: src/context.ts#formatNews src/sandbox.ts#sandboxPaths src/run/execute.ts#openSession -->

## Tries and going back

`carry` forwards successful replies without proposal blocks; otherwise replies are omitted. <!-- code: src/run/sync.ts#syncIssue src/workflow.ts#transition src/workflow.ts#StepFile -->

Failed checks or proposals retry with findings. Exhausted `tries` make the run wait. `back` returns with a reason; agent steps with `back` require `until`. `rounds` caps returns. See [session policies and resume fallback](reference.md#sessions). <!-- code: src/workflow.ts#transition --> <!-- code: src/workflow.ts#compileWorkflow src/workflow.ts#transition -->

At `wait: human` with `back`, requested changes return to work. Approval, the `approved` label or merge passes the wait. Other comments use asides. <!-- code: src/verbs.ts#getEventOutcome -->

## Waiting

Runs wait at human steps, on `ask` or after exhausting `tries` or `rounds`. Questions go to the issue, then its pull request once available. `/agent` answers stay paired with questions for steps and checks. A reply after exhausted rounds grants one more. A stop command or issue closure ends the run. <!-- code: src/run/check.ts#formatAnswers src/context.ts#proposeQuestion -->

## Limits on an issue

`agent:usd-per-run:<n>` and `agent:minutes:<n>` apply when their last label event came from a trusted person. Duplicate limits, values that are not numbers above 0, or values above the host `limits({ max })` make the run wait with a reason. Values are never clamped. The shipped [`limits` plugin](plugins.md#run-hooks) does this. <!-- code: src/plugins/limits.ts#readLimits src/workflow.ts#findTrustedLabel src/run/check.ts#runStepChecks -->

The engine reads labels before setup and every try. End checks, asides, follows and catch-ups use the recorded `minutes`, which limit each command. <!-- code: src/run/steps.ts#runSteps src/folder.ts#makeRunGraph -->

Session, check and [event hook](plugins.md#event-hooks) costs count toward `usd-per-run`. Reaching it or timing out makes the run wait with instructions. <!-- code: src/run/events.ts#readRunSpend src/run/steps.ts#runSteps --> <!-- code: src/plugins/limits.ts#formatRaise src/context.ts#proposeQuestion -->

A trusted label change that lifts the limit, or `/agent`, resumes the run with spend, sessions and feedback retained. Limits are checked before sessions; timeouts require higher `minutes`. Retros and conflict follows stop instead. Add a label to change a limit; repository label renames produce no issue events. <!-- code: src/run/events.ts#readHookMoves src/workflow.ts#transition -->

## Asides

At human waits, asides use throwaway checkouts of the pull request head. They fork the `back` target's session or start fresh with the thread. Edits are discarded. Only granted `comment` and `back` proposals apply: `comment` keeps waiting; `back` resumes work; an empty proposal list keeps waiting without a reply. Without an open pull request, feedback returns directly to work. <!-- code: src/run/aside.ts#runAside -->

## Comments while it works

`concurrency` handles trusted comments:

- `steer`: deliver through news; missed comments get another turn.
- `queue`: apply the answer after the try and checks.
- `cancel`: interrupt and resume with feedback; interrupted tries do not count. <!-- code: src/run/attempt.ts#runAttempt -->

`/agent:cancel` parks the step; `/agent:stop` ends the run. Consecutive comments combine; the first command wins. Starts and wakeups need 30 quiet seconds. <!-- code: src/verbs.ts#getEventOutcome src/verbs.ts#mergeOutcomes src/run/sync.ts#issueDebounceMs src/run/events.ts#readEventOutcome -->

## When the base or the graph moves

Human waits configure [`follow`, `checks`, `conflict`](reference.md#steps). <!-- code: src/workflow.ts#Step src/run/pull/follow.ts#runCatchUp -->

Runs at human waits and done runs with open pull requests follow and check. Scripts precede judges. Changed work or graphs use all `back` checks; failures return to work, reopening done runs. Runs waiting on questions only follow; their next session hears what the base gained. [Stacks](proposals.md#stacks-on-and-depends-on) follow parents without checks. Graph hashes cover settings, prompts, scripts and plugins. <!-- code: src/run/sync.ts#syncIssue --> <!-- code: src/run/pull/follow.ts#runFollow src/types.ts#Run --> <!-- code: src/run/pull/follow.ts#runCatchUp src/folder.ts#loadGraph -->

The base's gains include commits, the diff, issues and pull requests named as `#N` in merged commits, and issues those pull requests close. Judges receive these with the change's diff; scripts get the old base as `AGENTGRAPH_FROM`. Return feedback includes the gains. The followed range stays until checks decide, so each base head is checked once. <!-- code: src/run/pull/follow.ts#readBaseGain src/run/checkout.ts#findFanOutItems -->

On conflict, `back` supplies a checkout with conflict markers; leftover markers fail the try. A named `on: conflict` workflow handles them quietly. `ask` or a second conflict at the same base requests a manual update. <!-- code: src/run/pull/follow.ts#moveCheckoutOnto src/run/steps.ts#runSteps -->

Catch-up errors retry after the base, branch or graph changes. Refused stacked follows retry three times, then await a branch tip change. Parked runs and older restarts never catch up. <!-- code: src/run/pull/follow.ts#runCatchUp src/workflow.ts#isQuiet -->

## Status on the issue

Run states are `running`, `waiting`, `done` and `stopped`. Issue status takes the first available: question, review, work, newest ended run. Quiet runs contribute nothing. GitHub shows labels; the folder tracker moves issues into status folders. <!-- code: src/plugins/github.ts#githubTracker src/plugins/folder.ts#folderTracker --> <!-- code: src/context.ts#findIssueStatus src/run/settle.ts#writeStatus -->

Status headers move from the issue to its pull request and track status changes, preserving other body text. See [spend records](runs.md#runjson). <!-- code: src/context.ts#formatStatusHeader --> <!-- code: src/context.ts#formatStatusHeader src/run/settle.ts#writeStatus src/event.ts#makeBodyWithStatus -->

[`status` mappings](reference.md#settingsyaml) rename/disable display; hooks still fire. <!-- code: src/folder.ts#GraphSettings src/tracker.ts#makeStatusLabel -->

| Label                | Cause                                             |
| -------------------- | ------------------------------------------------- |
| `agent:working`      | Step or child running                             |
| `agent:needs-review` | Human wait with pull request                      |
| `agent:needs-answer` | Question, no pull request, limits or engine error |
| `agent:done`         | Latest run finished                               |
| `agent:stopped`      | Latest run stopped                                |

<!-- code: src/event.ts#issueStatuses src/context.ts#findIssueStatus src/run/settle.ts#writeStatus src/tracker.ts#makeStatusLabel --> <!-- code: src/context.ts#proposeQuestion -->

## Order and limits

A loop does not cap drives; a run takes a slot only while it works. A single pass without a loop looks at `limits.parallel` issues at a time. `limits.parallel` caps commands in the sandbox: scripts, check commands, setups and checkouts. `limits.sessions` caps sessions, including judges. `agi loop --parallel <n>` caps commands across instances. A freed slot goes to the run at the latest step of its workflow, then to the one started first, so new issues wait behind runs that are nearly done. Work on ended or waiting runs goes before both. Routers take no slot. See [limits](reference.md#settingsyaml). <!-- code: src/run/sync.ts#syncIssue src/run/pool.ts#syncTracker src/run/execute.ts#makeSlots src/run/execute.ts#waitForSlot src/run/steps.ts#runSteps -->

A loop sweeps every `every` minutes. Tracker plugins deliver events between sweeps through a `watch` member into a durable inbox under `<data>/inbox/`; the loop drives the issues those events name, and a pending event replays after a crash. While events wait on a busy issue, the loop looks again every 30 seconds. On start the inbox forgets taken events older than a day. GitHub polls; folder edits wake the sweep. Background drives run oldest first under run locks. Interrupted runs resume on the next drive. `agi start` and `loop --once` run in the foreground. See [loop controls](local.md#starting-and-stopping-a-loop). <!-- code: bin/run.ts#serve src/main.ts#start src/run/scan.ts#scanInbox src/run/inbox.ts#appendInboxEvents src/run/watch.ts#makeWatchHost --> <!-- code: src/run/scan.ts#scanInbox src/run/scan.ts#scanIssuesAndRunningRuns --> <!-- code: src/run/pool.ts#syncTracker src/run/pool.ts#makeDrivePool src/main.ts#start --> <!-- code: src/run/pool.ts#syncTracker -->

Engine errors retry once, then park visibly; missing images park immediately. Rejected credentials stop. Replies or `resume --parked` retry, including quiet runs. <!-- code: src/run/steps.ts#runSteps src/run/attempt.ts#runAttempt src/main.ts#start --> <!-- code: src/run/steps.ts#runSteps src/context.ts#proposeQuestion -->

## Retros

`on: feedback` starts retros on trusted comments, reviews, commits and ended work runs. Outsider text remains withheld. Restarts need `restarts: true`. <!-- code: src/run/sync.ts#feedback src/run/events.ts#findSettledRuns --> <!-- code: src/run/events.ts#readIssueWithPull -->

Feedback is batched after 30 quiet seconds. Routers, retros, runs ended over a day ago and waiting alone trigger none. <!-- code: src/run/sync.ts#feedback src/run/sync.ts#issueDebounceMs --> <!-- code: src/run/events.ts#findSettledRuns -->

Retros skip setup, never hold issues or change status, and post no comments. They stop where ordinary runs wait. They can file graph or follow-up issues. The studio and `show` expose problems. <!-- code: src/run/sync.ts#syncIssue src/workflow.ts#isRunDone --> <!-- code: src/workflow.ts#transition -->
