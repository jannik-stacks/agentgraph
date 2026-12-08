# Runs and data

## The data folder

| Path under `<root>/<instance>/`                                           | Contents                                                                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `instance.yaml`, `tracker/`                                               | Instance settings and the [folder tracker](plugins.md#the-folder-tracker)'s issues.                                                              |
| `data/<id>/run.json`                                                      | Current run state.                                                                                                                               |
| `data/<id>/trace.jsonl`, `checks.jsonl`, `labels.jsonl`                   | Run events, check results and label changes in the run folder.                                                                                   |
| `data/<id>/totals/<hash>.json`                                            | Saved measure values and read positions for one run.                                                                                             |
| `data/<id>/files/`, `data/<id>/<session>/output/`                         | Start files for each session's `/input/files` and saved session output. The engine keeps regular output files up to 64 MiB in total per session. |
| `data/files/`, `data/logs/`, `data/homes/`                                | Files and compressed logs by content hash, plus harness homes for session resumes and forks.                                                     |
| `data/plugins/<name>/`                                                    | Plugin files for this instance, including [poll cursors and debounce state](plugins.md#poll-files).                                              |
| `data/mirror.git`, `data/cache/`, `data/.envs/refs.jsonl`, `data/.locks/` | Hosted tracker mirror, working files, environment references and locks.                                                                          |

Keep instance data outside the repository. For ended runs, the store compresses idle trace and check files to `.zst`. `AGENTGRAPH_COMPRESS_DAYS` defaults to 14. Zero disables compression. Readers unpack compressed records, and an append restores the plain file first. [Instance selection](local.md#named-instances-and-settings). <!-- code: src/instance.ts#ensureInstance src/store.ts#fileStore src/store.ts#writeIdleRunsCompressed src/run/execute.ts#runSession src/plugin.ts#makePluginFiles src/plugins/runners/disk.ts#readEnvRefs src/services.ts#hostSettings -->

With each status header, the tracker plugin writes the issue checkpoints for its live runs, ended runs with pending checks and newest ended run. The engine sets an ended run's end time before it calls `status.changed`. Each checkpoint holds identity, subject, workflow, step, status, counters, event cursors, wait state (`{ why }` for a plugin, `{ on: run, id }` for a child or `{ on: engine }` for engine recovery), routing and branch state. It omits plugin metadata, sessions, title, body, questions, answers, feedback, reports and failure reason. The reason text of a plugin wait is blank. <!-- code: src/record.ts#Checkpoint src/plugins/status.ts#writeIssueStatus src/run/settle.ts#writeRun -->

When an instance is served, the tracker plugin asks the engine with `restoreRuns` whether the data folder needs a rebuild: it does when it holds no run records, or when an earlier rebuild stopped halfway. Only then does the plugin read its checkpoints and give them back, in its `instances.changed` hook before its first poll read, and again before each later poll read, so run records lost while the loop runs come back. The shipped trackers filter checkpoints by schema and subject. The engine starts each given run under the run lock unless a record with that id exists, supplies an empty `sessions` map, and fails the call when any given run is still missing, so the hook fails with "the tracker could not give back its runs". Until the tracker's hook has answered or the rebuild is done, the engine refuses commands that other plugins send for that instance, such as `startRun`, as busy with "instance <name> is not ready yet" and the plugin it waits for. The next sync reads the issue again. <!-- code: src/requests.ts#engine src/engine.ts#engineHandles src/plugins/starts.ts#makeRestorer src/plugins/github.ts#readSealedRuns examples/plugins/trackers/folder.ts#makeFolder -->

Run lists skip an invalid `run.json` with a warning that names the file. `getRecord` also returns no record when decoding fails. A failed restore disables new starts for that scan. Stored runs can still run. The next scan tries the restore again. Workflows with `on: feedback` or `on: conflict` write no status header, so the tracker has no checkpoint to restore for them. <!-- code: src/store.ts#fileStore src/run/scan.ts#readIssueScan src/run/sync.ts#syncIssue src/plugins/status.ts#readIssueStatus src/workflow.ts#isQuiet -->

## Backup and restore

Stop drives and loops before copying the instance folder. Include harness SQLite write-ahead logs. You can omit the working cache. Restore the folder under the data root and update `checkout` in `instance.yaml` if the repository moved. <!-- code: src/instance.ts#readInstance src/plugins/git.ts#getCachePath src/plugins/git.ts#makeGitCalls -->

## instance.yaml

| Fields                         | Use                                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `checkout`, `base`, `exported` | Repository path, base branch and last exported refs. Creation uses the checkout branch when available.                                 |
| `graph`, `env`                 | Optional graph directory and environment file. Relative paths, including `checkout`, resolve against the instance folder.              |
| `owner`, `trust`, `repo`       | Local author, trusted logins and tracker repository. The owner defaults to the Git user name or OS user. Trust defaults to that owner. |
| `runner`, `provider`           | Saved selections.                                                                                                                      |
| `loop`, `readonly`             | Include the instance in an outside-repository loop. Set `readonly` to prevent writes to the user's repository.                         |
| `image`, `limits.parallel`     | Instance image and concurrent command limit.                                                                                           |

The loader rejects unknown fields. <!-- code: src/settings.ts#InstanceFile src/instance.ts#ensureInstance src/instance.ts#readInstance src/main.ts#readInstanceEnv -->

## run.json

| Field                                                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `workflow`, `subject`, `parent`                    | Run ID, workflow, tracker item as `{ plugin, id }` and optional dispatching run.                                                                                                                                                                                                                                                                                                                                          |
| `title`, `body`                                          | Last issue text.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `metadata`                                               | Optional display facts grouped by plugin, with a label, value and optional link for each key.                                                                                                                                                                                                                                                                                                                             |
| `step`, `status`, `tries`, `rounds`, `attempt`, `passed` | Current step, run state, failed tries in the step, returns per step and the ID of the current or last attempt. `passed` marks an attempt that passed but has not landed yet, with the checked tree. The next try restores that tree and lands its frozen proposals instead of starting a session.                                                                                                                         |
| `sessions`, `judges`, `reported`                         | Saved step and judge sessions, and step reports for later steps.                                                                                                                                                                                                                                                                                                                                                          |
| `waiting`, `reason`, `feedback`                          | Wait target, reason for waiting or stopping, and context for the next try. A wait target holds a child run ID, `engine` for an engine error, or a plugin name and reason. The cause of an engine error is the reason on the parked run, and checkpoints on the tracker never carry it.                                                                                                                                    |
| `retried`, `restarted`                                   | Engine failure retry used and run stopped for a restart.                                                                                                                                                                                                                                                                                                                                                                  |
| `minutes`, `costNote`                                    | Session hook timeout in minutes and cost annotation for status.                                                                                                                                                                                                                                                                                                                                                           |
| `answers`, `replyTo`, `pendingReplies`, `pendingStatus`                   | Questions with answers and source identities for replies. `pendingReplies` is read for migration from earlier runs; `pendingStatus` keeps a terminal status hook retry.                                                                                                                                                                                                                                                                                                                       |
| `workspace`                                              | Saved workspace directory and the plugin that opened it, used to reconnect through the same owner.                                                                                                                                                                                                                                                                                                                        |
| `checkout`, `startCommit`                                | Branch and base reference, and the commit used to measure the change.                                                                                                                                                                                                                                                                                                                                                     |
| `stackBase`, `onto`, `moved`, `blocked`                  | Stacked parent pull request, target commit, old and new base with the head the catch-up pushed, and base, head and graph of a failed catch-up, with a flag while its one retry is pending.                                                                                                                                                                                                                                |
| `definition`                                             | Saved definition hash, source files with executable bits, and selected harness names. Workflow, agent, skill, check and script files are captured when the process loads the graph; engine interpretation settings are included. Plugin configuration, credentials, installed packages and task input are excluded.                                                                                                       |
| `graph`, `graphTree`, `versions`                         | Last graph hash, starting graph tree, engine version and optional config hash, Docker image ID and harness versions.                                                                                                                                                                                                                                                                                                      |
| `checkRequest`                                           | Accepted manual-check result cursor and, for an imported artifact, its saved check definition. The remaining names stay in `pendingChecks`. For a sourced run, `checkRequest` remains until completion status is acknowledged, even after the names are drained.                                                                                                                                                          |
| `started`, `ended`, `pendingChecks`, `pendingCalls`      | Timestamps, remaining [end checks](checks.md#end-checks) and told comments an ended run has not handled yet.                                                                                                                                                                                                                                                                                                              |
| `archived`, `pendingStarts`                              | Time the run was archived, and the `on: archived` workflows this archive has not started yet. Commands on an archived run are refused.                                                                                                                                                                                                                                                                                    |
| `startKey`, `startHash`, `pendingStart`                  | Key of the start call that made the run, a hash of its input and files, and `true` until its setup in `start.json` in the run folder is done. A matching start returns this run and finishes setup if needed; changed input or files are refused. A completed older keyed run without a saved hash cannot verify a retry and refuses it. Until setup finishes the run holds its issue, and sync and calls leave it alone. |

The engine locks a run for its first save. A start writes its setup to `start.json` in the run folder, saves the run with `pendingStart`, then writes the files, inputs, status hooks and call line and clears `pendingStart`. Source-bound starts remove `start.json` after setup; source-free starts retain it privately for verified restart input. The setup write runs under the new-run lock before the first run save, so a colliding ID cannot replace accepted input. A missing or unreadable `start.json` fails the setup and keeps the run pending. Catch-up leaves a pending run alone, and a workflow tell to it is refused as busy. The complete setup stays out of run lists, plugin views and traces. The store checks record schemas on read and write. Run lists report invalid records as skips. JSONL readers report an incomplete final row with its file and line. <!-- code: src/record.ts#Run src/schemas.ts#GraphDefinition src/run/definition.ts#readRunGraph src/store.ts#startRun src/store.ts#fileStore src/read.ts#parseJsonlRows src/run/steps.ts#runSteps src/run/start.ts#readRunInput src/run/start.ts#startPendingRun src/git.ts#readEngineVersions -->

Tracker checkpoints restore run identity and position. They do not contain workflow source. After losing the full run data, restore the original saved definition or migrate the run before resuming it; the current workflow is never substituted. Default intake logs permanent follow-up refusals. <!-- code: src/record.ts#Checkpoint src/engine.ts#engineHandles src/run/definition.ts#readRunGraph src/plugins/starts.ts#tellOwner -->

## Imported runs

`agi import` saves a commit or patch as an ended `import` run. The base defaults to the commit's parent or, for a patch, `HEAD`. Set it with `--from`. Optional issue text supplies context. Imports have no tracker item, sessions or workflow snapshot. Explicit checks on imported artifacts use the current check definitions. Results and checks include them. Issue loops skip them, and trace checks record them as inapplicable. <!-- code: bin/instance.ts#writeImportedRun src/store.ts#fileStore src/run/check.ts#runChecksOnEndedRun -->

## Caller data

Plugins can call `engine.setRunMetadata` to replace their own display facts on a run. The engine chooses the namespace from the caller. Each fact has a short single-line label and value and an optional HTTP or HTTPS URL; a plugin may send up to 32 facts and 16 KiB at once. The request refuses a busy run. Studio displays these facts on the run page. They do not determine run ownership or behavior. Plugins keep private receipts and retry data in their own files folder. Old `meta` fields on disk are ignored. <!-- code: src/record.ts#RunRecord src/requests.ts#engine src/engine.ts#engineHandles src/plugin.ts#makePluginFiles -->

`engine.inputRun` queues text under a caller-scoped key. It addresses the saved run by ID and optional instance, so the queue accepts opaque subject IDs and source-less run records. Saved input stays separate from tracker comments and reply-thread addresses. Input selection at a human wait or question from a workflow using a generic workspace needs no source service. Retrying that key and text returns the same call; reusing the key with other text is refused. Queued input waits for a human wait or question from a workflow using a generic workspace and does not interrupt an active step. Delivery preserves a human wait; answering a workflow question resumes its step after admission checks. Live steering is not supported. Input still queued when a run ends stays in its call history; the engine does not restart the run to deliver it. <!-- code: src/requests.ts#engine src/engine.ts#engineHandles src/verbs.ts#getCallOutcome -->

`engine.readInput({ id, instance, call })` reads the accepted input ID returned by `inputRun`. The authenticated caller
can inspect its own input IDs; engine-internal readers can inspect all of them. Unknown, foreign and non-input call IDs
are refused. The reply is one of:

```ts
{ id, status: 'queued' }
{ id, status: 'delivered' }
{ id, status: 'refused', why }
```

A saved handoff, answer or successful handled receipt proves delivery. For an input receiver session, the engine saves
the selected input IDs before opening the session, so draft placement can resolve its destination before completion.
A handoff remains visible across interruption and does not mark the input handled. Refusal requires an explicit receiver refusal. Delivery means consumption, not a reply or an answered
source thread. An input still queued when a run ends stays queued in this view; the source owns any late-input policy.
Acceptance is saved before acknowledgment. After releasing the call lock, acceptance and a keyed retry wake the existing
run waiter and instance scheduler. No new status store is created.
<!-- code: src/requests.ts#engine src/engine.ts#engineHandles src/run/events.ts#queueVerbCall src/run/events.ts#runCallWaiters src/run/events.ts#writeDelivered src/run/aside.ts#runAside -->

## Run labels

`agi label` appends a key and value to `labels.jsonl` under a lock. A null value removes the label. Keys start with a lowercase letter, allow lowercase letters, digits and hyphens, and have at most 32 characters. Values have 1 to 128 characters on one line. Result groups can use explicit labels or derive `engine`, `image`, `config` and `harnesses` from the run versions. Explicit values win. <!-- code: src/labels.ts#writeRunLabels src/labels.ts#makeVersionLabels src/store.ts#appendJsonlRows bin/results.ts#readRunResults -->

## The trace

| Fields after `at` and `step`        | What happened                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`, `sessionEvent`, `session` | Session input, streamed messages and final summary. A `key` joins them. Messages include model choice, text, thinking, tool calls, usage and exit. |
| `setup`, `env`, `cache`             | Setup duration, exit and resource use, environment choice and count of cached files.                                                               |
| `applied`, `outcome`, `saved`       | Proposal result, next state and changed fields. `cleared` lists field removals.                                                                    |
| `inputs`, `event`, `call`           | Start of input recording, received tracker events and verb calls with their source.                                                                |
| `tried`, `handled`                  | Failed aside attempts and completed handling or refusals.                                                                                          |
| `plugin`, `data`                    | A line a plugin wrote with `writeTrace`. `data` is the plugin's own JSON.                                                                          |

The engine records an event once per revision and a verb call once per ID. For a cumulative harness, it subtracts previous usage on resume. A `used` record gives peak memory, CPU time and out-of-memory status when the runner reports them. <!-- code: src/record.ts#Trace src/schemas.ts#SessionEvent src/run/events.ts#writeReceivedEvents src/run/events.ts#queueVerbCall src/harnesses.ts#subtractUsage -->

## Totals

```ts
export const Total = Schema.Struct({
  scope: Schema.Struct({ run: Schema.String }),
  read: Schema.Struct({ trace: Schema.Finite, checks: Schema.Finite }),
  measures: Schema.Record(Schema.String, Measure),
  value: Schema.Record(Schema.String, Schema.Unknown),
});
```

The engine keeps one total file per run and measure definition. It reads complete lines after the two saved byte offsets, first from the trace and then from checks. It saves the new offsets and values together. An unfinished line waits for its newline. If a saved total fails to decode or an offset loses its newline boundary, the engine starts again from the beginning. <!-- code: src/run/totals.ts#Total src/run/totals.ts#readTotal src/run/totals.ts#readTotalTail -->

Run spend sums the cost of usage events and check entries, and the input and output tokens of usage events. Check entries carry no token counts. The final session summary repeats usage and adds no charge to this total. Session hooks and the status header read stored spend. <!-- code: src/result.ts#spendMeasures src/run/events.ts#readRunSpend src/engine.ts#makeRunView -->

## The check record

Each `checks.jsonl` entry carries its version, result, findings, cost and duration. A check can record `value`, `share`, `empty`, `na`, exit code, resource use and an output log. A `later` flag marks a later evaluation. The version hashes the check file, judge file, judge harness and model, and graph scripts. [Result selection](checks.md#the-results-tab). <!-- code: src/record.ts#CheckEntry src/folder.ts#loadGraph src/trace.ts#findLatestChecks -->

## Check logs

`AGENTGRAPH_CHECK_LOGS` selects `all` (default), `failed` or `off`. The store saves full output as `logs/<hash>.gz`. Stop drives before running `agi prune-logs --data <dir>`. It reports unreferenced logs. Add `--apply` to delete them. <!-- code: src/store.ts#checkLogs src/store.ts#pruneLogs src/services.ts#hostSettings -->

## Run links

Tracker posts include a hidden run marker. `AGENTGRAPH_STUDIO_URL` turns the visible ⁂ into a link to its trace entry. Open `/<instance>/runs?gh=<link-or-comment-id>` to locate the run. The engine checks operation IDs before retrying a post. <!-- code: src/plugins/posts.ts#formatBodyWithRunLink studio/src/runs/locate.ts#findLinkedRun src/run/settle.ts#findAppliedBefore studio/src/runs/RunsPage.tsx -->

## Checkouts

The engine asks for a worktree with a `workspace.open` request and ends it with `workspace.close`. The git plugin answers both, along with the `git.*` requests for snapshots, diffs and branches: it prepares the worktree under `data/cache/work/`, saves it on close and removes it. The open request names the engine process as the checkout's owner, and the plugin keeps what close needs under its files folder, so a restarted git process still saves and removes the checkout. The engine runs the step in that folder. Git refs retain the run files under `refs/agentgraph/runs/<id>`, attempts under `refs/agentgraph/attempts/<id>/`, and the starting graph under `refs/agentgraph/graphs/<tree>`. The first `instances.changed` the git plugin gets saves each checkout whose owner is gone, in its own data folder and in each listed instance's, under `refs/agentgraph/reaped/<id>` and removes it. A failed save keeps the checkout. <!-- code: src/requests.ts#OpenWorkspace src/sandbox.ts#makeSandbox src/plugins/git.ts#openMirror src/plugins/git/requests.ts#saveWorkspace src/run/steps.ts#runSteps src/plugins/git.ts#ensureGraphRef -->

After each pass over the issues the engine sends `git.removeIdleBranches` with its data folder, the workflow branch templates and the subjects the pass read. The git plugin refuses a data folder no served instance uses. It lists the runs of every served instance on the same repository with `listRuns` and finds the merged pull request of each `agentgraph/` branch, first among the sent subjects and then through the tracker. Then it reads the runs again and removes the branch and worktrees no run needs, both under a lock per branch that `workspace.open` also takes. A run that starts after that reread opens from its base. Cleanup keeps branches for live runs or pending checks. It reports skipped worktrees with dirty files, unmerged commits, unsafe metadata or paths outside the engine root. Landed worktrees lose ignored files during cleanup. Keep manual work in the user's checkout. <!-- code: src/plugins/git.ts#removeIdleMirrorBranches src/plugins/git.ts#removeMirrorBranch src/run/scan.ts#scanIssuesAndRunningRuns -->
