# Workflows

```yaml
on: { issues: { label: agent:ready }, issue_comment: {} }
branch: agentgraph/{issue}
steps:
  implement:
    agent: implementor
    tries: 3
    checks: [tests]
  review:
    agent: reviewer
    back: implement
    rounds: 1
    until: the change does everything the issue asks and nothing it does not need
  merge: { wait: human, back: implement }
```

At this HEAD, the starter workflow accepts a label or a comment. The implementor has three attempts to pass the tests. The reviewer can send the change back once. The last step waits for a person. [Starter workflow](../examples/starter/workflows/issue.md) and [field reference](reference.md#steps) <!-- code: src/workflow.ts#compileWorkflow src/workflow.ts#transition -->

## Run starts

| Key in `on`     | Plugin             | What starts work                                                                                                              |
| --------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `issues`        | `defaults`         | A trusted label addition, a reopen with the label on, or entry into a board column. Removing the trigger label stops the run. |
| `issue_comment` | `defaults`         | A trusted comment that carries a call. An edited comment can answer a run but cannot start one.                               |
| `schedule`      | `schedule`         | The plugin starts a named workflow on an issue at each due time.                                                              |
| `dispatch`      | `defaults`         | A step proposes a child run.                                                                                                  |
| `closed`        | `github`, `folder` | An issue a run worked on closes, also through a merged pull request. The tracker starts the workflow on that issue.           |
| `conflict`      | `defaults`         | The engine starts a conflict workflow.                                                                                        |
| `archived`      | engine             | A run is archived. The engine starts the workflow on the run's subject.                                                       |

An unclaimed `on` key fails graph load. For keys in `src/shipped.json`, the error names the plugins to list in `agentgraph.config.ts`. The first matching workflow in file order takes the event. The shipped `pull_request` key has no start rule. <!-- code: src/folder.ts#markdown src/folder.ts#compileTriggers src/plugin.ts#readPlugins src/shipped.json src/plugins/defaults.ts#defaults src/plugins/starts.ts#takeStartEvents -->

The selected tracker alone reads events. Other plugins start runs with the `startRun` [engine command](plugins.md#engine-commands). A live run on the issue refuses the start. A start that carries a `key` returns the run that key started, also after a restart, and finishes that run's setup when it stopped halfway. Starts on one issue take a lock of their own; while another process holds it, a start is refused as busy and the tracker keeps the event for a later pass. The `closed` plugin keys each start by close and workflow, `schedule` by workflow and due time. <!-- code: src/run/watch.ts#makeWatchHost src/engine.ts#engineHandles src/run/start.ts#findUndispatchable src/run/start.ts#startWorkflowRun src/plugins/closed.ts#startOnClose src/plugins/schedule.ts -->

### Schedule

```yaml
on: { schedule: { every: 30m, issue: 7 } }
```

Use a positive whole number followed by `s`, `m`, `h` or `d`, or set `cron: '0 3 * * *'` for 03:00 UTC. Both forms name an issue that someone has already opened. The key schema checks for a positive issue number and a string. The plugin parses the time expression on each pass. <!-- code: src/plugins/schedule.ts#Schedule src/plugins/schedule.ts#findNextSlot tests/schedule.test.ts -->

Each pass starts a run for the latest due slot since the workflow was first served or last started one. The first pass records that time in `slots.json` in the plugin folder, so a restart still starts a slot it missed. A live run holds the issue, and the slot waits until the run ends. <!-- code: src/plugins/schedule.ts src/run/start.ts#findUndispatchable -->

The clone lists `schedule()`, and the package build ships its service entry. <!-- code: agentgraph.config.ts package.json src/plugins/index.ts#schedule -->

### Project boards

Set `issues.column` to a Status column. Set `project` to `owner/number` to select a board. Otherwise the GitHub tracker trusts columns on the repository owner's boards. The tracker reads the workflows' `issues` settings, which the engine passes with each events request, and marks a card on a named board trusted before its start pass reads it. With both `label` and `column`, either starts work. A column start also adds the label. Leaving the column keeps the run active. [Board credentials](github.md#project-boards) <!-- code: src/plugins/defaults.ts#defaults src/plugins/github.ts#makeGithub src/plugins/defaults.ts#findTriggerProjects src/plugins/starts.ts#takeStartEvents -->

## Trust and scope

The GitHub tracker requires write access and excludes bot accounts. An explicit instance trust list limits access to named writers. Without a list, a writer must be an owner, member or collaborator when GitHub supplies an association. The tracker caches successful permission lookups for ten minutes. It withholds text from untrusted authors. [Instance settings](local.md#named-instances-and-settings) <!-- code: src/plugins/github.ts#makeGithub src/harnesses.ts#getSettings -->

## Commands and gestures

| Gesture                                   | Effect                                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| Add the trigger label                     | Start a run. After a run of the workflow has ended, adding the label again starts a new run. |
| Remove the trigger label                  | Stop the run.                                                                                |
| Remove the trigger label and add it again | Stop the run, then start a new one.                                                          |
| Close the issue or pull request           | Stop the run.                                                                                |
| Reopen the issue                          | Start a run for each workflow whose trigger label was on the issue before the reopen.        |
| Approve or merge, request changes         | Pass a human wait, or send the change back. See [review events](#review-events).             |

Plain trusted comments answer the run. Other verbs reach the engine as calls from the CLI or from a plugin that calls an [engine command](plugins.md#engine-commands). The [comments example](plugin-examples.md#comments) turns `/agent:restart` into `restartRun`. Hints name the `agi` command. <!-- code: src/plugins/status.ts#proposeQuestion examples/plugins/comments.ts#comments -->

A label event from before the end of a run starts no other run, so a replayed event does nothing. Any trusted start gesture, an added label or a reopen with the label on, continues a run paused on an engine problem at the step where it stopped, with its earlier answers. The GitHub tracker reads a reopen as one event per label on the issue. The folder tracker has no reopen event; editing its labels works like adding and removing them. <!-- code: src/plugins/defaults.ts#defaults src/plugins/github.ts#makeGithub src/plugins/starts.ts#takeStartEvents -->

The engine reserves verb names for `start`, `answer`, `stop`, `cancel`, `move`, `restart`, `resume`. A call can name a workflow only if it declares `issue_comment`. Graph `commands` settings can restrict named workflows, verbs such as `restart`, and `archive` and `unarchive`. Restart carries earlier answers into the new run and can reuse the branch. A closed, unmerged pull request gets a replacement branch. [CLI verbs](cli.md#verbs) <!-- code: src/verbs.ts#pickVerbTarget src/verbs.ts#verbTable src/plugins/checkout.ts#pickCheckout src/run/sync.ts#startSyncRun -->

## Review events

```yaml
on: { issues: { label: ready }, comment: answer, changes_requested: answer, merged: none }
```

| Key                  | Owner              | Default move when the workflow omits the key                                  |
| -------------------- | ------------------ | ----------------------------------------------------------------------------- |
| `approved`, `merged` | `github`, `folder` | `pass` at a human wait. Adding the `approved` label also passes a human wait. |
| `changes_requested`  | `github`, `folder` | `back` at a human wait with a return step.                                    |
| `comment`            | `defaults`         | `answer` for a comment that carries a call.                                   |

The first claimant owns a shared trigger. The registry accepts a duplicate only when its schema matches by identity. <!-- code: src/plugin.ts#readPlugins -->

Each value can be `answer`, `back`, `pass`, `stop` or `none`. The tracker plugin reads pull request events and calls the engine: a close of an issue or of an unmerged pull request stops its live runs, the other keys call `engine.moveRun`, `engine.stopRun` or `engine.tellRun` with the configured move or the default, and a bot's event takes the default. A move names the issue or pull request it came from, so replies land there. The engine accepts `pass` and `back` only at human waits; while it refuses, the plugin keeps the event and offers it again on its next pass. A requested change sends the review text and its line comments as the reason. In the example, any trusted comment can answer the run and a merge leaves the run in place. <!-- code: tests/starts.test.ts tests/github-starts.test.ts src/plugins/starts.ts#takeMove src/verbs.ts#getCallOutcome -->

## Dispatch

A human can start any workflow on an in-scope issue, open or closed, that is not a pull request and has no live run. Request text enters the trace. A start can include files with plain relative paths, up to 1 MiB in total. The session reads them in `/input/files`. A step may propose one `run` per try, targeting a workflow with `on: dispatch`. An optional `step` selects the child's first step. An unknown step name starts the child at the workflow's first step. The parent waits for the child's question, review, completion or stop, then repeats the step with the outcome. <!-- code: src/run/instruction.ts#startVerbRun src/run/start.ts#findUndispatchable src/run/start.ts#startWorkflowRun src/workflow.ts#begin src/run/sync.ts#wakeParentRuns -->

### Routing

The first `issue_comment` workflow with a step granted `tell` acts as a router. With a router, ordinary comments go directly to comment workflows. The router can forward a verb and input to another live run. Plain comments still reach the run that owns them. A run parked by an engine error hears replies and `agi answer` directly, and the reply text becomes its retry feedback. A tell with no recipient fails the try. [Tell fields](proposals.md#kinds) <!-- code: src/run/events.ts#findRouter src/run/events.ts#isDeliveredTo src/run/start.ts#pickCallRun src/run/sync.ts#startTriggeredRuns src/run/events.ts#pickCallOutcome src/run/sync.ts#answerRuns -->

## Tries and waits

An agent gets its role, skills, workflow text, issue and pull request, feedback and grants. In a workflow without a branch, the pull request is the one the run replies on, else the one on the branch of the newest run on the issue that has a branch, merged or closed included. It can read `/input/issue.md` and `/input/news.md`. News updates when a plugin tells the run something while it works. A script step passes on exit zero. It calls the plugin tools its `tools` lists with `agi tool <name> '<json>'`. A failed try returns findings. When `tries` or `rounds` run out, the engine waits. An answer grants another attempt or return. [Session reuse](reference.md#sessions) <!-- code: src/plugins/context.ts#formatContext src/run/attempt.ts#runAttempt src/run/events.ts#readIssueWithPull src/workflow.ts#transition -->

The tracker plugin hands each trusted plain comment, review body and line comment to the run that owns it with `tellRun`, also with a router. The owner is the newest run that started before the comment was written: on the commented pull request's branch, else on the issue. While that run works, the comment waits in the plugin's `starts/taken.json`. A run that waits on a child run or on a plugin refuses it, and it waits the same way. A run that an engine error parked takes it as an answer and goes on. An ended run that cannot answer it refuses it, and the next older run is asked. A comment more than a day old goes to no ended run. Line comments that a requested change carries go with its `back` move instead. Once the engine takes the comment, the tracker reacts with eyes and writes the reaction to the run trace with `writeTrace`. A comment that already carries a call is left to command handling; with no comment-command plugin wired into the tracker, a raw `/agent` comment is a plain comment. An answer from a comment keeps the note that it may be meant for someone else. <!-- code: src/plugins/starts.ts#tellOwner src/run/instruction.ts#tellRun -->

At a human wait the told comments go to an aside. The aside forks the return step's session or opens a fresh one on the pull request head. The engine discards checkout edits. The aside decides what the comments need: a granted `comment` reply, a follow-up `issue` linked in the reply, `back` to resume work while the pull request is open, or nothing. An empty list is fine and does not ask again. Other kinds are refused back to the same session once; a second refusal fails the aside. Approval text also reaches the aside. Without an open pull request, the answer can send the run back directly. A comment told while a run waits on a question it was written before stays queued for the run's next human wait or its end. <!-- code: src/run/aside.ts#runAside src/run/sync.ts#answerRuns src/run/events.ts#readCallOutcome -->

The prompt shows each comment's subject and id, such as `8:123`. A reply or follow-up names the comment it answers in `under`; one without it answers the only comment given. The engine posts a reply, and the link to a follow-up, where that comment was said: the issue, the pull request, or under the line's thread. Each comment gets one reply: several replies under one comment are joined, with the follow-up links. An agent that selects tools answers with them instead of a block: `comment`, `issue` with `relation: follow-up`, and `workflow.back` while the pull request is open. Their drafts belong to the aside session, and the same rules and refusals apply. A told comment is a `call` line in the trace keyed by subject and comment id; it stays pending until its reply or refusal is posted or a successful aside was given it. A reply is keyed by the run and the comment it answers, a follow-up by the run, the comment and its order, so a retry does not post twice. No reply posts when an issue is refused or a write fails, and the comment stays pending. A failed aside is recorded against each comment it was given whose reply has not posted, and tried again at the next sync; it never parks the run. <!-- code: src/run/aside.ts#runAside src/run/events.ts#findUnansweredCalls src/run/sync.ts#runAsideOn -->

A comment with two failed tries is refused with a reply that names the error and says a new comment tries again. An aside that cannot run refuses its comments without a session: the run is at its `usd-per-run` limit, or no step answers comments. An aside that reaches the limit while it runs refuses its comments the same way, without a second try. The engine posts one plain reply per refused comment, where that comment was said, starting with `agentgraph did not answer this:` and the reason, such as the limit text that names the label to add. A comment is handled once its own reply is posted; a failed write leaves it pending for the next sync. The run stays where it was and nothing parks. <!-- code: src/run/aside.ts#runAside src/run/sync.ts#writeRefusals src/run/sync.ts#runAsideOn -->

When a run ends, its source posts a short notice in each thread it did not answer. It groups comments by their saved thread, so one answer covers comments in that thread. For a change request, the source keeps the line threads and checks that the run accepted the move before sending notices. The source keeps the outstanding delivery in its own files and retries with the same operation key after a restart. Once the source has saved the ending, another plugin's failed status hook does not hold its notices. <!-- code: src/plugins/status.ts#writeIssueStatus src/plugins/starts.ts#takeStartEvents src/run/live.ts#runUnaskedStatusHooks src/plugins/status.ts#runThreadNotices -->

An ended run stays answerable while its workflow has a human wait, or for comments written before it ended. A router run answers nothing. `tellRun` on such a run queues the comment and marks the run with `pendingCalls`; every sync answers it until each queued comment is handled, also after a close and after a day. The aside uses the ended step's return step, the workflow's human wait step when the stored step is gone, or the agent step of a workflow without a human wait. After a merge or close it checks out the base. The prompt says the run has ended, and the engine refuses `back`. The run stays ended and its event cursor never moves back. <!-- code: src/run/sync.ts#answerDoneRun src/run/instruction.ts#tellRun src/run/aside.ts#runAside -->

While a step works, it hears engine calls, not the tracker. `tellRun` on a working session goes into its news file and gives the session one more turn with the text before the checks. That turn drops the tool calls made before it, so the session makes all of them again; between sessions the text is feedback for the next session of the step. `endSession` and `stopRun` cut the session at once, and win over the outcome of a try that ends at the same time. A call is taken once, by its id. A plugin that wants a comment to cancel the try calls `endSession`, then `tellRun`. Comments and other tracker events reach the run when the try ends; a `tellRun` that hands over a comment during the session waits for the try too, and answers the question the try ends with. Answers combine in time order. The first non-answer outcome takes precedence. <!-- code: src/run/attempt.ts#runAttempt src/run/steps.ts#runSteps src/run/events.ts#readCallOutcome src/verbs.ts#mergeOutcomes -->

## Step dependencies

A step lists earlier steps in `needs`. It is entered with one `## What the <step> step reported` section for each needed step that reported, in `needs` order. A step without `needs` follows the step before it and gets no report. A pass stores a step's reply only when some step needs it, and a restart at a step gives it the same sections. A step's `needs` must name earlier steps and must include the step before it, or equal that step's `needs`. <!-- code: src/workflow.ts#transition src/workflow.ts#begin -->

Adjacent steps with the same `needs` run together. Their sessions start at once on the one shared checkout. Each writes its trace under its own step name, starts fresh and keeps no session. A pass moves to the step after them. Their proposals count as one reply, granted by the union of their agents' tools. A session error retries all of them, and a restart at any of them runs them all. These steps hold only `agent`, `skill` and `needs`. Each agent must be read-only and must not set `session: same`.

```yaml
steps:
  implement: { agent: implementor, checks: [tests] }
  review-a: { agent: reviewer-a, needs: [implement] }
  review-b: { agent: reviewer-b, needs: [implement] }
  triage: { agent: triager, needs: [review-a, review-b], back: implement, until: no finding survives triage }
  merge: { wait: human, back: implement }
```

Both reviews name `implement` because they share its checkout and must follow it. <!-- code: src/workflow.ts#getStepsTogether src/workflow.ts#transition -->

## Limits on an issue

The `limits` plugin starts with the nearest `plugins.limits` block. Its default `usd-per-run` is 10. Its `minutes` defaults to the engine command timeout. A trusted label such as `agent:usd-per-run:5` or `agent:minutes:20` replaces that value. The plugin records the value and who set the label. Duplicate or invalid labels and values above `limits-max` in `settings.yaml` make the run wait. Without `limits-max`, any trusted `usd-per-run` label counts, and `minutes` stays at most the engine command timeout. <!-- code: src/plugins/limits.ts#readLimits src/plugins/limits.ts src/keys.ts#readKey -->

Spending above the limit makes the run wait. Spending exactly the limit still passes. A timeout needs a higher minute limit. Change the label or `limits-max` as the recorded reason directs. The engine checks again on every sync and continues when all plugin checks pass, without needing an answer. [Session hooks and totals](plugins.md#reactive-totals) <!-- code: src/plugins/limits.ts#formatRaise src/run/events.ts#runSessionHooks src/run/steps.ts#runSteps src/plugins/starts.ts#takeStartEvents -->

## Base and graph changes

At a human wait, or after completion with an open pull request, a run with saved work can follow the base and run checks. If the work diff stays the same, wait-step scripts run before judges. Changed work uses the return step's checks. A failed check can reopen a completed run. A run waiting for an answer can follow the base and receive the gains on its next turn. A catch-up that fails is tried again on the next pass, and after a second failure only once the base or branch moves. Each accepted run saves its loaded workflow sources and content hash before setup. Its routes, agent and skill instructions, checks and scripts stay pinned across source edits and process restarts. New starts use the definition loaded by the current process. Restarting an existing run keeps its saved definition, including when a step is named. Operator credentials and admission settings remain current. <!-- code: src/run/pull/follow.ts#runCatchUp src/run/sync.ts#findCatchUp src/run/steps.ts#runSteps src/folder.ts#loadGraph src/folder.ts#makeGraphDefinition src/run/definition.ts#readRunGraph src/run/start.ts#startWorkflowRun -->

A run with no saved definition, or one whose saved content does not match its hash, refuses execution with a reason. Older graph archives remain preserved; they need an explicit migration before those runs can resume. Recovery never substitutes the current files. <!-- code: src/run/definition.ts#readRunGraph -->

The base update supplies commits, diffs and linked issues and pull requests. Scripts get the old base in `AGENTGRAPH_FROM`. On conflict, the default is a workflow with `on: conflict`, then `back` if the step has a return target, else `ask`. A resolver starts with conflict markers. A push with remaining markers fails. A repeated conflict can require a manual update. The engine retries a blocked catch-up when the base or head changes. [Stacked branches](proposals.md#stacks-on-and-depends-on) <!-- code: src/run/pull/follow.ts#readBaseGain src/run/pull/follow.ts#runCatchUp src/run/attempt.ts#pickTryOutcome src/run/steps.ts#runSteps -->

## Status on the issue

Run states are `running`, `waiting`, `done` and `stopped`. When a run starts or its status, step, wait or reason changes, the engine saves the run and then calls `status.changed` with the run view and the old status and step, before the next step starts. A sync also calls it once for each live run the engine process has not asked yet, so a watch works again after a restart, and again for each run, live or ended, whose last call failed. Before such a call the engine reads the stored run again. After the end checks of a run finish, the engine calls it once, also when the status and step stay the same. The tracker plugin maps the runs of an issue to an issue status. It gives `needs-answer` priority over `needs-review`, then `working`, then the newest ended run. A router run sets the ended status only when the issue has no other run. A question or engine error needs an answer. A human wait with a pull request needs review. The status header follows work to its pull request. GitHub uses labels such as `agent:working`. The folder tracker uses directories. Label names sit under `plugins.github.status` or `plugins.folder.status`, and `status: false` there disables the display. A label write that fails is written again on the plugin's next poll. <!-- code: src/plugins/status.ts#issueStatuses src/plugins/status.ts#findIssueStatus src/plugins/status.ts#formatStatusHeader src/plugins/status.ts#writeIssueStatus src/run/settle.ts#writeRun src/run/live.ts#runStatusHooks src/run/live.ts#runUnaskedStatusHooks -->

## Required outcomes

A step can require what it must leave behind on the tracker. `ensure` under `plugins.github` or `plugins.folder` on the step, the workflow or in `settings.yaml` lists `openPr`, `comment` or `label`. When the step passes, `openPr` opens a pull request from the run branch if the agent did not call its `openPr` tool. `comment` posts the step's report as a comment on the issue if the agent did not call `comment`. `label` has no text to fall back on, so the plugin only logs a step that made no `label` call. The engine writes these with the step's other proposals, so a refused write fails the step. Give the step's agent `push` without `openPr` so the step passes without a `pull_request` proposal. See [tools](plugins.md#tools). <!-- code: src/plugins/outcomes.ts#takeOutcomeDrafts -->

## Order and limits

A loop sweeps on its configured interval. The tracker plugin polls on its own and turns what it reads into engine commands; a command drives its issue at once. The GitHub tracker keeps recent event bursts in [debounce files](plugins.md#poll-files) until its `debounce` expires. After downtime the tracker catches up from its own cursor. See [scan and sync](events.md#scan-and-sync) and [loop controls](local.md#loop-controls). <!-- code: src/run/watch.ts#makeWatchHost src/run/instruction.ts#runInstruction src/plugins/poll.ts#pickReadyEvents -->

Commands and sessions take separate slots. Waiting or ended runs doing work have priority, then the latest step, then the earliest start. Routers bypass the slot queue. A failed engine operation usually retries once, then parks the run with one notice; a timer retry that fails the same way posts no new one. A missing image parks immediately. Rejected credentials stop the run. An answer or `resume --parked` can retry parked work. <!-- code: src/run/execute.ts#makeSlots src/run/steps.ts#runSteps src/run/pool.ts#syncTracker src/run/instruction.ts#runInstruction -->

## Retros

A retro is an ordinary workflow. Its `on` says when it runs: after each close, after each archive, or on a schedule.

```yaml
on: closed
steps:
  retro: { agent: retro }
```

```yaml
on: { schedule: { every: 48h, issue: 12 } }
```

`archived` starts the workflow once per archive of an ended run, on the run's subject, through `archiveRun` or `agi archive`. The run keeps the workflows the archive has not started in `pendingStarts`. A start that a live run of the workflow holds, or that fails, stays pending: a repeated archive and each engine pass start it, under a run id made from the workflow, the run and the archive time, so it starts once. An unarchive drops what is pending, and a new archive starts the workflows again. The start text names the run and how it ended. The `commands` settings apply to the archive and to each workflow it starts; a workflow the caller may not use is not started. <!-- code: src/run/archive.ts#writeArchive src/run/archive.ts#startArchivedRuns src/verbs.ts#findCommandRefusal -->

`closed` starts the workflow on the issue once per close by a trusted user or by the tracker's own bot, after the runs on it end, and retries a start the engine refused. A start whose answer was lost is not repeated. A run of a workflow that starts only on `closed` does not count as work on the issue. The start text names the run and how it ended. An agent with `reads: traces` gets the traces of the runs on its issue in `/input/traces.md`, so a scheduled retro sees only its own issue. An agent with read-only tools skips setup. <!-- code: src/plugins/closed.ts#startOnClose src/run/check.ts#writeTraces src/run/steps.ts#runSteps -->

The stored-run driver can execute script steps and stop at human wait steps without a source or harness plugin. Agent steps need their configured harness, but do not require a source or Git repository.
An explicitly configured opener also uses this path for a source-bound run; the subject does not require Git. Source descriptions and admission checks stay separate from workspace preparation. It opens the saved workspace, applies the registered admission gates and stores command results through the same
path as Git-backed scripts. Plain execution supports script and agent file checks, including command-based check slicers, on steps and at workflow completion. File judges preserve their same-session checkpoint through retry. Scripts and agents can call ordinary plugin tools through the same authenticated endpoint. The workflow plugin can ask a question or return to a configured earlier step. Checks must pass before back; the existing round limit still applies. Source drafts and source-bound workflow start/tell actions remain refused. Plain execution still refuses Git check selectors, step fan-out, trace-reading agents, parallel steps and workflow Git settings.
The public start command accepts an omitted subject, and stored-run discovery drives accepted source-free work. The [plain-folder CLI](local.md#plain-workflows) uses these same start and discovery paths. Queued input does not imply passing a human gate;
a workflow or plugin must resolve that outcome. Input at a workflow question resumes that step and its saved session. A saved answer retains its call identity so interruption before acknowledgment does not duplicate it. Monitoring gates still run before another session starts.
<!-- code: src/plugin.ts#readPlugins src/run/live.ts#runWorkflowControls src/verbs.ts#getCallOutcome src/run/steps.ts#runSteps src/run/attempt.ts#runScriptStep src/run/settle.ts#runAdmission src/run/live.ts#runStatusHooks -->

The stored-run driver delivers queued `run.input` text when it reaches a human wait. It saves each text in
`answers` with the input's call identity, then records delivery. Recovery keeps one saved answer per input even
when interrupted between those writes. Delivery preserves the human wait and its gates; it does not mean pass or back.
A workflow or plugin must explicitly choose that outcome. Active steps keep queued text for the next human wait;
live steering remains unsupported. This applies to the shared stored-run driver; the source-driven start and
input-consumer migration remains separate work.
<!-- code: src/run/steps.ts#runSteps src/record.ts#RunRecord src/engine.ts#engineHandles -->

A start without a subject creates a fresh run and keeps script output in its saved reports and history. Nothing is
posted to a source. Discovery resumes pending starts using their saved definition before driving them, and leaves
unchanged human waits alone. A repeated start key returns the saved run, including while its driver is active; changed text or files are refused.
<!-- code: src/run/start.ts#startRecordRun src/run/scan.ts#scanStoredRuns src/main.ts#start -->

Archive and unarchive also apply to source-free runs. Each archive-triggered child uses the shared keyed pending-start
record, and keeps its parent run identity. An interrupted child initialization remains pending and discovery resumes it;
repeated archive calls keep one child per workflow and archive. Existing workspace contents stay in their run folders.
<!-- code: src/run/archive.ts#writeArchive src/run/archive.ts#startArchivedRuns src/run/start.ts#startRecordRun -->

A source-free restart records its command before stopping an active parent. It creates a fresh child run from the
parent's saved definition and original accepted task input and attachments, then records the parent command's receipt. Discovery resumes an unfinished restart and
reuses any child already accepted under that key. The parent retains its workspace; the child gets a fresh workspace.
A changed step under the same restart key is refused. Adopting a newer definition explicitly remains separate work.
External script effects can repeat after interruption within a step; scripts that change other systems must tolerate
reruns. This recovery boundary prevents duplicate child runs and saved input, without promising exactly-once external effects.
<!-- code: src/run/restart.ts#runStoredRestart src/run/scan.ts#scanStoredRuns src/run/start.ts#startRecordRun -->

Plain script checks use the same pass, block, stop and informational results as Git-backed checks. End checks reopen the
saved workspace through its recorded owner and ask the runner to make check commands read-only; they do not create a
Git snapshot or run setup again. Manual `check --runs` uses the saved workflow and existing pending-check checkpoints.
Recovery after acceptance retries unfinished checks; recovery after a saved result drains its checkpoint without
executing or saving that result twice. External effects before a result is saved can repeat, so checks must tolerate reruns.
<!-- code: src/run/check.ts#runStepChecks src/run/check.ts#runLaterChecks src/run/check.ts#runPendingChecks src/run/execute.ts#runShell -->

Plain agent steps use the existing session execution path, limits, usage trace and policy watches. The engine saves the session
identity when the harness starts, so a policy wait retains it for resume along with the same workspace and step.
Accepted start input, workflow and skill text, previous reports and delivered answers form the prompt. A blocking script
check retries through that saved session. The existing stop command wakes the running session and receives its normal
queued-call receipt. Provider calls and filesystem effects before their checkpoints can repeat after interruption.
<!-- code: src/run/execute.ts#runAgentStep src/run/execute.ts#runSession src/run/steps.ts#runSteps src/run/instruction.ts#runRecordInstruction -->

A restart can be accepted while its parent is active. The response returns the parent until a child is accepted.
The active agent is interrupted; a script reaches its command boundary before the restart continues. After releasing
the parent lock, the driver starts the keyed child and runs it without another poll. The existing scheduler also wakes
when acceptance races with the old driver finishing. Retries keep the first accepted time and input, and the parent
receipt remains pending until child acceptance succeeds. Archive cannot overtake accepted restart intent.
<!-- code: src/run/restart.ts#runStoredRestart src/run/steps.ts#runSteps src/engine.ts#drive src/run/archive.ts#writeArchive -->

For a source-free start or command, an active driver keeps ownership of the run. The caller receives the accepted
record while that driver applies queued work, instead of a lock error or another session. Input mismatches and other
storage errors remain failures.
<!-- code: src/run/instruction.ts#runRecordSteps src/run/instruction.ts#runRecordInstruction -->

A source-free restart verifies the retained start setup against the run's input hash before accepting the command.
The original selected start step carries forward unless the command explicitly selects another step. Workspace progress
and later answers remain in the parent history. A run with missing or mismatched saved start input refuses restart
without stopping the parent or accepting a new restart call. This includes older runs whose setup was not retained.
<!-- code: src/run/start.ts#readRunInput src/run/restart.ts#runStoredRestart -->
