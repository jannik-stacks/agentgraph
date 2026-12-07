# Migration plan

Tasks in the same wave can run in parallel after their listed prerequisites. A pick is an owner decision that blocks that task. Sizes and verification steps are estimates (inferred). The D8 direction is approved and its first vertical is in progress; the remaining tasks are proposed.

## Policy implementation

The approved [D8](decisions.md#d8) direction enters the pipeline now. Exact API spellings remain open; the separate [D56](decisions.md#d56) declaration choice does not block the first vertical. None of these stages is yet built.

1. In progress: owner-scoped replacement and removal using existing run-local measure selectors, immediate comparison and admission, and a live policy wait. Prove equality, independent blockers, trusted raises, stale revisions and stale sessions.
2. Queue bounded trailing handler debounce, retry, replay and restart. Prove short crossings survive, continuous samples do not postpone delivery, and callbacks cannot act on replacement sessions.
3. Implement [D21](decisions.md#d21) cross-run daily and weekly aggregation separately after replayable usage and policy admission exist. Prove deduplication, rollover and concurrent runs.

---

## Wave 1, contracts and evidence

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | Record a workflow trace starting at the engine action. | [Workflow](names.md#name-type-workflow), [run.start](names.md#name-run-start), [run.tell](names.md#name-run-tell), [RunView](names.md#name-type-runview) | None | S | None | Compare start, question, restart, answer and final output after a plugin calls the engine. |
| T2 | Enforce durable start and mutation identity. | [key](names.md#name-key), [pendingStart](names.md#name-pendingstart), [run lock](names.md#name-run-lock), [RunRecord](names.md#name-type-runrecord) | None | M | [D1](decisions.md#d1), [D42](decisions.md#d42-what-is-the-destination-of-a-subjectless-reply) | Retry before and after initialization with matching and conflicting input. A foreign subject cannot acquire a write. |
| T3 | Measure the issue sweep and its maintenance obligations. | [instances.changed](names.md#name-instances-changed), [due](names.md#name-due), [run.list](names.md#name-run-list), [pendingChecks](names.md#name-pendingchecks) | None | S | None | Capture read counts in the three cleanup cases and order in triage. Reproduce a base-only change after completion. |
| T4 | Inventory external imports, settings and host capabilities. | [CliHost](names.md#name-type-clihost), [RunnerHost](names.md#name-type-runnerhost), [PluginRequest](names.md#name-type-pluginrequest), [RequestContext](names.md#name-type-requestcontext) | None | S | None | List callers for batch CLI, pages, tools, auth and streamed commands. Identify a production reader for each setting. |
| T25 | Decide the step shape. | [Step kinds and outcomes](steps.md) | T1 | S | U22 | Compare the three built-ins and one plugin kind across a wait and a restart. |

## Wave 2, owners and persisted work

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T5 | Register one eligible handler per tag and make ownership explicit. | [setup](names.md#name-setup), [handle](names.md#name-handle), [Subject](names.md#name-type-subject), [Refused](names.md#name-type-refused) | T1, T2, T4 | M | [D5](decisions.md#d5) | Reject duplicate and unused collisions at load. Reverse provider order and refuse a foreign write before either handler runs. |
| T6 | Save and recover accepted engine work, with checks as the first case. | [run.check](names.md#name-run-check), [continuation](names.md#name-continuation), [CheckResult](names.md#name-type-checkresult), [result.changed](names.md#name-result-changed) | T2, T3 | M | [D9](decisions.md#d9) | Crash before acceptance, during execution, after saving a result and before reply delivery. Recover accepted input and work identity; apply one transition without another agent attempt. |
| T26 | Runner as plain requests. | [Runner contract](README.md#where-commands-run) | T4, T5 | M | U21, U24 | Open a remote workspace, call a tool through its relay, interrupt a streamed command and close through its opener. Recover after a crash. |
| T7 | Bind workspace operations to the opener and move git facts behind it. | [workspace.open](names.md#name-workspace-open), [workspace.close](names.md#name-workspace-close), [command.run (sandbox: execute one process)](names.md#name-command-run), [command.replay](names.md#name-command-replay), [file.read](names.md#name-file-read), [file.write](names.md#name-file-write) | T26 | L | [D10](decisions.md#d10) | Prove plain files, Git working changes and another VCS through preparation and recovery. Preserve input and outputs, reconnect through the opener and clean up after crashes. |
| T8 | Pin saved workflow definitions; choose how parallel groups resume. | [Workflow.steps](names.md#name-type-workflow-steps), [version](names.md#name-version), [needs](names.md#name-needs), [reads](names.md#name-reads) | T1, T4 | M | [D18](decisions.md#d18-which-workflow-version-drives-a-saved-run), [D44](decisions.md#d44-how-should-parallel-steps-declare-their-report-inputs) | Save the definition and hash; recover old routes and instructions after files change or disappear. Reload the process for new versions. Separately test parallel-group recovery and reports. |

## Wave 3, intake and wake-ups

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T9 | Move discovery, comment interpretation and reply retries to the source; keep instance configuration fixed until restart. | [instances.changed](names.md#name-instances-changed), [on.comment](names.md#name-on-comment), [run.tell](names.md#name-run-tell), [thread](names.md#name-thread), [receipt](names.md#name-receipt) | T2, T5 | L | [D2](decisions.md#d2) | Replay a delivery across the engine call and tracker receipt. Refuse missing placement, drain one foreground event, and restart plugins with the fixed instance configuration. |
| T10 | Select a base-change wake-up and narrow the issue sweep. | [git.readHead](names.md#name-git-readhead), [run.check](names.md#name-run-check), [due](names.md#name-due), [run.list](names.md#name-run-list) | T3, T5, T6 | L | Blocked on [R1](rulings.md#work-intake-and-recovery) and [U1](unsures.md#issue-sweep) | Pass all 280 prototype cases, preserve cleanup and retries, and wake one finished run on a base-only change after restart. |

## Wave 4, source ownership

The file-input trial is example-only. Each plugin chooses its own trigger, so that trial does not gate migration.

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T11 | Check delivery and recovery with two plugin callers. | [run.start](names.md#name-run-start), [run.tell](names.md#name-run-tell), [status.changed](names.md#name-status-changed), [key](names.md#name-key), [RunView](names.md#name-type-runview) | T5, T9 | M | [D7](decisions.md#d7) | Choose each source explicitly, restart at the question and after delivery, and verify one result and the original reply destination. |

## Wave 5, plugin and execution migration

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T12 | Route admission through policies and publish harness failures normally. | [session.finish](names.md#name-session-finish), [session.checked](names.md#name-session-checked), [credential.read](names.md#name-credential-read), [wait](names.md#name-wait), [maximum](names.md#name-maximum) | T5, T7, T11 | M | None | Reject before chargeable sessions, including asides. Reject model access, preserve a useful safe reason and publish both a comment and persistent status without a login recovery loop. For D8, raise a trusted label limit, retain a second blocker and ignore interrupts for an old session. |
| T13 | Move CLI commands and page callbacks to typed requests: a CLI command names the request it calls, and the CLI decodes arguments with that request's schema. Keep the current Studio login working while its scope is open. | [OWNER.page.read](names.md#name-type-owner-page-read), [login.check](names.md#name-login-check), [RequestContext.signal](names.md#name-type-requestcontext-signal) | T4, T5, T11 | M | [D6](decisions.md#d6) | Exercise a prepared batch, nonzero exit and cancellation. Open two instances and break one page without hiding the other. |
| T14 | Prove temporary file delivery and tool writes across plugin processes. | [upload](names.md#name-upload), [readFile](names.md#name-readfile), [tool.call](names.md#name-tool-call), [subject.settle](names.md#name-subject-settle) | T4, T7, T11 | M | [D14](decisions.md#d14-does-a-session-upload-need-a-permanent-copy), [D36](decisions.md#d36) | Deliver image bytes to a served plugin, release the temporary transfer after receipt or failure, preserve trace metadata and old archives, and settle remote tool writes only after checks pass. |
| T15 | Move git follow-up, child recovery and external replies behind their owners. | [git-owned requests](names.md#name-git-owned-requests), [run.check](names.md#name-run-check), [origin](names.md#name-origin), [parent](names.md#name-parent), [thread](names.md#name-thread) | T6, T7, T9, T10, T11 | L | [D9](decisions.md#d9), [D45](decisions.md#d45) and [R19](rulings.md#sessions-and-effects) | Move a stacked base, resolve a conflict, retry a refused push and deliver one child outcome. Test an ended-run comment. |

## Wave 6, experiment readers

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T16 | Prove plugin-owned metadata readers and reactive budgets across runs. | [files.dir](names.md#name-files-dir), [run.history](names.md#name-run-history), [CheckResult](names.md#name-type-checkresult), [status.changed](names.md#name-status-changed) | T6, T13 | M | [D21](decisions.md#d21) | Open saved Bench and Tune runs after restart. For D21, observe and replay timestamped usage, deduplicate cumulative samples, rebuild daily/weekly totals before admission, and test concurrent runs across a day boundary. |

## Wave 7, public API

| ID | Goal | Seams and types | Depends on | Size | Owner pick | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| T17 | Ship the plugin SDK, retire migrated hosts and enforce the supported imports. | [definePlugin](names.md#name-defineplugin), [PluginRequest](names.md#name-type-pluginrequest), [RequestContext](names.md#name-type-requestcontext), [Workflow](names.md#name-type-workflow), [RunView](names.md#name-type-runview), [CheckResult](names.md#name-type-checkresult), [Refused](names.md#name-type-refused) | T8, T12, T13, T14, T15, T16 | M | [D7](decisions.md#d7), [D41](decisions.md#d41) | Reject engine-internal imports and compare the packed exports with the reviewed list. Compile external plugin examples, validate old inputs and compare engine lines. Run target type checking and the full branch check. |

## Wave 8, Studio as a plugin

This later wave follows T17. The plugin contract can be reviewed and used before Studio moves. Tasks and sizes are estimates (inferred). See [Studio as a plugin](README.md#studio-as-a-plugin) for the current readers.

| ID | Gap | Depends on | Size | Verification |
| --- | --- | --- | --- | --- |
| T18 | Complete the engine read requests. Start behind the existing Studio run Action. | T17 | L | Compare one run's record, trace and checks. Then compare labels, logs, results, graph source, validation problems and link lookup across two instances. |
| T19 | Serve Bench and page snapshots through their owners. | T18 | M | With separate data directories, open a Bench case and a plugin page. Compare labels, prices and page rows with the existing readers. |
| T20 | Stream changes to Studio. | T18, T19 | M | Change a graph, append a trace, change a label and update a page file. Disconnect and reconnect. Verify each view catches up. |
| T21 | Carry visitor access across the server boundary. | T17, [U19](unsures.md#visitor-access) | M | Exercise a read, a refused write and a live connection. Check which user the action receives. |
| T22 | Package Studio's server, routes, docs and assets. | T18, T19 | M | Start from the package outside a checkout. Open a run, a graph, the docs and a plugin page. |
| T23 | Start Studio as an engine-managed process or container and publish its port. | T20, T21, T22 | M | Reach Studio on the configured port in both modes. Stop the engine and verify the child exits. |
| ~~T24~~ | Dropped: [D52](decisions.md#d52) has the engine start Studio. ~~Support independent attachment if the owner chooses it.~~ | T21, T22, [U20](unsures.md#studio-process) | L | Start Studio against a headless engine. Restart the engine and reconnect to the same instance. Refuse an invalid credential. |

## Small tasks from the decisions

| Task | Change | Comes from | Size | Check |
| --- | --- | --- | --- | --- |
| S1 | Add a top-level `groups` key. A plugin's `group` names one of them, and `container` on a grouped plugin is refused. | [D4](decisions.md#d4) | S | Two plugins in one group share one container. An unknown group name and a `container` on a grouped plugin each fail the load with a message naming the plugin. |
| S2 | No code picks one plugin as "the tracker". Each tracker reads its own instance files and reports when it next has work due. | [D5](decisions.md#d5), [Move 2](decisions.md#move-2) | M | Load GitHub and the folder tracker together. A comment held by the folder tracker until 14:05 keeps the engine waiting until then, and each tracker only sees its own items. |
| S3 | Lower priority: a tiny example plugin that combines two sources and answers once. | [D5](decisions.md#d5) | S | The example lists items from both sources and its test passes. |
| S4 | Post a short plugin note in every thread the agent skipped, also when the run stops or fails. | [D3](decisions.md#d3) | M | Two threads, the agent answers one. The other gets a note with the commit. A failed run notes the reason in both. |
| S5 | A run waits when spending reaches the limit, not only above it. | [D20](decisions.md#d20) | S | $20 of $20 starts no new session. Other checks that use `maximum` keep their meaning. |
| S6 | Test that a hung plugin container is still removed when the engine stops. | [D25](decisions.md#d25) | S | A container that ignores stdin close is gone after the engine exits. |
| S7 | Go through the workflow fields one by one. Remove what nothing reads, and make the loader reject unknown fields with a message that names the field. | [D37](decisions.md#d37) | M | An old workflow with a removed field fails to load and says what to use instead. |
| S8 | Restart tests for the folder tracker's held and handled comments, and a crash after a post but before its receipt. | [D39](decisions.md#d39) | S | Comments held across a restart arrive once. A post is never made twice. |
| S9 | Number each output line and let a client read the lines after a number. | [D49](decisions.md#d49) | M | Drop the connection at line 20, reconnect at 300, get 21 to 500 once, then one exit. |
| S10 | Every chart on a plugin page also shows its numbers as a table, with a keyboard and screen reader check. | [D50](decisions.md#d50) | S | The Bench page reads correctly without seeing the chart. |
| S11 | `run.list` filters by plugin and item ID, and callers pass both. | [D54](decisions.md#d54) | S | GitHub 7 and folder 7 each list only their own runs. |
| S12 | Remove `runs.restore` once runs live only in the engine's own files. | [D43](decisions.md#d43) | S | A tracker restart with nothing pending does nothing, and runs still recover. |

### Moves out of the engine

| Move | Covered by | Gap the task must name |
| --- | --- | --- |
| [Move 1](decisions.md#move-1) | T9 | The engine's event type loses issue numbers and activity kinds (src/event.ts, src/run/events.ts, instruction.ts, sync.ts). |
| [Move 2](decisions.md#move-2) | T10, S2 | `scanIssuesAndRunningRuns` stops reading issues; the engine drives saved runs by ID (src/run/scan.ts, src/main.ts:160). |
| [Move 3](decisions.md#move-3) | T15, T7 | Branch updates and conflict helpers leave src/run/pull/follow.ts for the git plugin. |
| [Move 4](decisions.md#move-4) | T2, T5, S11 | The start lock and gates use plugin plus item ID, not the issue number (src/run/start.ts:111, src/run/scan.ts:15). |
| [Move 5](decisions.md#move-5) | T13, T18 | GitHub link parsing leaves Studio (studio/src/runs/locate.ts, rows.tsx), App setup leaves the engine CLI (bin/setup-app.ts). |

<a id="later"></a>

## Later

Ideas that are wanted but not needed by any decision yet. Each starts once a real plugin needs it.

| Idea | Why it waits | Comes from |
| --- | --- | --- |
| A daily budget plugin that adds up spending across runs, keeping its own counts. | No one has asked for a daily budget yet (D21 decides only who owns it). | [D21](decisions.md#d21) |
| A source check that reports imports from outside the SDK and file system use outside `files.dir`. | Nice to have; no plugin has broken this way yet. | [D7](decisions.md#d7) |
| Plugins read or search a run's trace, for example from the end to find the last reply in a thread. | Today every reply goes through the tracker as a tool call, so the tracker already knows (D3). | [D3](decisions.md#d3) |

<!-- code: src/dispatch.ts src/run/start.ts src/run/scan.ts src/run/sync.ts src/define.ts src/workflow.ts -->
